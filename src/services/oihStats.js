// ============================================================================
//  oihStats.js · 看板预聚合服务（2026-11-28）
// ----------------------------------------------------------------------------
//  职责：
//    1) rebuild()：拉起独立子进程全量重建统计表（不阻塞 Web 主进程）
//    2) dashboardFromStats()：从统计表（约 4 万行）聚合出与主系统完全一致
//       的 dashboard 响应结构，替代原来扫 242 万行的 9 条 SQL
//    3) getStatus()：查询重建状态（供前端提示「统计报表正在后台更新中」）
//
//  ★ 数据回退：统计表不存在 / 状态非 ready 时，调用方应回退到原 oih_rows
//    实时查询路径（见 routes/order-import-hub.js 的 dashboard 路由），
//    保证「统计表刚建还没重建完」时看板依然可用。
// ============================================================================
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');
const { PLATFORM_ALIASES } = require('./orderImportHub');

const REBUILD_TIMEOUT_MS = 15 * 60 * 1000;

// ---------------------------------------------------------------------------
// 平台名规范化（仅展示层，不改 oih_rows 历史数据）
// ---------------------------------------------------------------------------
// 线上出现过脏平台值「吉克云」（错字，187 行），与「吉客云」并存，
// 导致前端出现两个几乎一样的标签、参与数虚高。这里在展示层把它们合并。
// 已知的其它别名（如 吉客云ERP）也一并归一到标准平台名。
const PLATFORM_TYPO = {
  '吉克云': '吉客云',   // 线上实际出现的错字
  '吉克云ERP': '吉客云',
  '吉客云erp': '吉客云',
};

function canonPlatform(p) {
  const s = String(p == null ? '' : p).trim();
  if (!s) return '';
  if (PLATFORM_TYPO[s]) return PLATFORM_TYPO[s];
  for (const [key, aliases] of Object.entries(PLATFORM_ALIASES || {})) {
    if (aliases.some((a) => String(a).toLowerCase() === s.toLowerCase())) return key;
  }
  return s;   // 未知平台原样保留
}

function dbPathOf(db) {
  return db.DB_PATH || db.path || db._path || (db._raw && db._raw._path) || null;
}

function tableExists(db, name) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
}

function getMeta(db, key, fallback) {
  try {
    if (!tableExists(db, 'oih_stats_meta')) return fallback;
    const r = db.prepare('SELECT value FROM oih_stats_meta WHERE key=?').get(key);
    return r ? r.value : fallback;
  } catch (e) { return fallback; }
}

/** 统计表是否可安全使用（表齐全 + 已成功重建过） */
function isReady(db) {
  if (!tableExists(db, 'oih_stats_province') || !tableExists(db, 'oih_stats_trend')) return false;
  return getMeta(db, 'status', 'never') === 'ready';
}

function getStatus(db) {
  return {
    ready: isReady(db),
    status: getMeta(db, 'status', 'never'),
    lastBuildAt: getMeta(db, 'last_build_at', ''),
    rowCount: Number(getMeta(db, 'row_count', '0')) || 0,
  };
}

// ---------------------------------------------------------------------------
// 异步重建（子进程）
// ---------------------------------------------------------------------------
function rebuild(dbPath, opts = {}) {
  const worker = opts.workerScript || path.join(__dirname, '..', '..', 'scripts', 'stats-rebuild-worker.js');
  if (!fs.existsSync(worker)) {
    return Promise.reject(new Error('找不到 stats-rebuild-worker.js：' + worker));
  }
  const onStatus = typeof opts.onStatus === 'function' ? opts.onStatus : () => {};
  onStatus({ phase: 'rebuild', message: '统计报表正在后台更新中…' });

  return new Promise((resolve, reject) => {
    let settled = false;
    const t0 = Date.now();
    const child = spawn(process.execPath, [worker, dbPath], {
      cwd: path.dirname(worker), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    });
    let stdout = '', stderr = '';
    if (child.stdout) child.stdout.on('data', (d) => {
      stdout += d.toString();
      const lines = stdout.split('\n').filter((l) => /^\[\d\/3\]/.test(l));
      if (lines.length) onStatus({ phase: 'rebuild', message: lines[lines.length - 1] });
    });
    if (child.stderr) child.stderr.on('data', (d) => { stderr += d.toString(); });

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill('SIGKILL'); } catch (e) { /* ignore */ }
      const err = new Error('统计重建超时，已终止子进程（明细数据未受影响）');
      err.code = 'STATS_TIMEOUT';
      reject(err);
    }, REBUILD_TIMEOUT_MS);
    if (typeof timer.unref === 'function') timer.unref();

    child.on('error', (e) => {
      if (settled) return;
      settled = true; clearTimeout(timer);
      reject(new Error('无法启动统计重建子进程：' + e.message));
    });
    child.on('exit', (code, signal) => {
      if (settled) return;
      settled = true; clearTimeout(timer);
      if (code === 0 && /STATS_REBUILD_OK/.test(stdout)) {
        resolve({ ok: true, ms: Date.now() - t0 });
      } else {
        const detail = (stderr || stdout || '').trim().split('\n').slice(-4).join(' | ');
        const err = new Error(`统计重建子进程异常退出 (code=${code}, signal=${signal || 'none'})：${detail}。明细数据未受影响，可重试。`);
        err.code = 'STATS_REBUILD_FAILED';
        reject(err);
      }
    });
  });
}

// ---------------------------------------------------------------------------
// 从统计表生成 dashboard 响应（结构必须与实时路径完全一致）
// ---------------------------------------------------------------------------
function dashboardFromStats(db, q) {
  const { where, args } = q.parseFilters(q.rawQuery);

  // 1) 已配置偏远规则的快递公司（与实时路径一致）
  let configuredCarriers = [];
  try {
    configuredCarriers = db.prepare('SELECT DISTINCT carrier FROM express_region_rules ORDER BY carrier')
      .all().map((r) => r.carrier);
  } catch (e) { /* ignore */ }
  const carrierScope = { filtered: configuredCarriers.length > 0, carriers: configuredCarriers };
  const scopeClause = configuredCarriers.length
    ? 'carrier IN (' + configuredCarriers.map(() => '?').join(',') + ')'
    : "carrier = '申通快递'";   // ★ 统计表的 carrier 是规范化名称（申通快递），不是 is_shentong 位

  // 2) 统计表的筛选条件：日期/平台/地区/货主用原 where（字段名兼容），加上 carrier 口径
  //    注意 parseFilters 生成的 owner_name LIKE 在统计表里字段同名，直接复用。
  const statWhere = where.concat([scopeClause]);
  const statSql = 'WHERE ' + statWhere.join(' AND ');
  const statArgs = [...args, ...(configuredCarriers.length ? [...configuredCarriers] : [])];

  // 3) 省份 → 分类映射（规则表；统计表已存 region_class 作兜底）
  const provinceClass = new Map();
  try {
    const rules = db.prepare('SELECT province, region_class FROM express_region_rules ORDER BY region_class').all();
    const PRIORITY = { '大偏远': 3, '小偏远': 2, '正常': 1 };
    for (const r of rules) {
      const p = q.resolveProvince(r.province);
      if (!p || p === '正常') continue;
      const cls = r.region_class === '大偏远' || r.region_class === '小偏远' ? r.region_class : '正常';
      const prev = provinceClass.get(p);
      if (!prev || (PRIORITY[cls] || 0) > (PRIORITY[prev] || 0)) provinceClass.set(p, cls);
    }
  } catch (e) { /* ignore */ }

  // 4) 核心：按省聚合（只查 4 万行小表！）
  const provRows = db.prepare(`
    SELECT province, SUM(cnt) c FROM oih_stats_province ${statSql}
    GROUP BY province
  `).all(...statArgs);
  const total = provRows.reduce((s, r) => s + (Number(r.c) || 0), 0);

  const byClass = { '大偏远': 0, '小偏远': 0, '正常': 0, '其他': 0 };
  const byClassProvince = { '大偏远': [], '小偏远': [], '正常': [] };
  for (const r of provRows) {
    const province = q.resolveProvince(r.province) || r.province;
    const cls = provinceClass.get(province) || '正常';
    byClass[cls] = (byClass[cls] || 0) + Number(r.c);
    if (byClassProvince[cls]) {
      byClassProvince[cls].push({
        province, count: Number(r.c),
        pct: total ? +(Number(r.c) * 100 / total).toFixed(2) : 0,
      });
    }
  }
  for (const k of Object.keys(byClassProvince)) byClassProvince[k].sort((a, b) => b.count - a.count);

  // 5) 周期文本（直接 MIN/MAX 小表的 stat_date，毫秒级）
  let periodText = '';
  const dr = db.prepare(`SELECT MIN(stat_date) mn, MAX(stat_date) mx FROM oih_stats_province ${statSql}`).get(...statArgs);
  const fmt = (s) => {
    if (!s) return '';
    const m = String(s).match(/(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
    return m ? `${Number(m[2])}月${Number(m[3])}日` : String(s).slice(0, 10);
  };
  if (dr && dr.mn) periodText = dr.mn === dr.mx ? fmt(dr.mx) : fmt(dr.mn) + '-' + fmt(dr.mx);

  // 6) 平台统计（★ 2026-11-28 修复口径异常）
  //    ★ 全量清单必须从【原始明细 oih_rows】取，不能从统计表取！
  //      统计表在建表时已 WHERE to_province 非空，把快麦/聚水潭这类「无地址平台」
  //      整个过滤掉了 → 从统计表取全量会导致 excluded 恒为 0（线上曾显示 7参与/0未参与）。
  //      这是一条轻量 DISTINCT（8 个值，走 idx_oih_platform 覆盖索引，实测 <1ms）。
  const allPlatformsRaw = db.prepare(
    'SELECT DISTINCT platform FROM oih_rows WHERE platform IS NOT NULL ORDER BY platform'
  ).all().map((r) => canonPlatform(r.platform));
  // 合并别名/错字后去重（吉克云 → 吉客云）
  const allPlatforms = [...new Set(allPlatformsRaw)].sort((a, b) => a.localeCompare(b, 'zh'));

  // 参与清单：统计表里有该平台行 = 有地址且在统计口径内
  const countedSet = new Set(db.prepare(`SELECT DISTINCT platform FROM oih_stats_province ${statSql}`)
    .all(...statArgs).map((r) => canonPlatform(r.platform)));

  const platformStats = {
    counted: allPlatforms.filter((p) => countedSet.has(p)),
    excluded: allPlatforms.filter((p) => !countedSet.has(p)).map((p) => {
      // ★ 恢复优化前的逐平台排除原因判定：是否真的没有任何有地址的行
      //   （注意用 canonPlatform 归一化后的原始表查询，兼容吉克云错字）
      let hasRegion = false;
      try {
        const variants = Object.keys(PLATFORM_TYPO).filter((k) => PLATFORM_TYPO[k] === p);
        const names = [p, ...variants];
        hasRegion = !!db.prepare(
          `SELECT 1 FROM oih_rows WHERE platform IN (${names.map(() => '?').join(',')})
             AND to_province IS NOT NULL AND TRIM(to_province) <> '' LIMIT 1`
        ).get(...names);
      } catch (e) { /* ignore */ }
      let reason;
      if (!hasRegion) reason = '无收件省市区数据';
      else reason = configuredCarriers.length ? '快递公司未配置偏远规则' : '非申通快递';
      return { platform: p, reason };
    }),
  };

  // 7) 配置摘要（与原路径一致）
  let configSummary = { regionCarriers: [], expressMapCount: 0 };
  try {
    configSummary.regionCarriers = db.prepare(
      'SELECT carrier, COUNT(*) count FROM express_region_rules GROUP BY carrier ORDER BY carrier'
    ).all();
    configSummary.expressMapCount = q.expressMapGetItems(db).length;
  } catch (e) { /* ignore */ }

  return {
    total,
    remote_total: (byClass['大偏远'] || 0) + (byClass['小偏远'] || 0),
    by_class: byClass,
    by_class_province: byClassProvince,
    carrier_scope: carrierScope,
    platform_stats: platformStats,
    config_summary: configSummary,
    period_text: periodText,
    _source: 'stats',       // 标记来源，便于基准测试/排障核对
  };
}

module.exports = {
  dbPathOf, tableExists, getMeta, isReady, getStatus,
  rebuild, dashboardFromStats,
  canonPlatform,
};
