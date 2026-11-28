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
//
// ★ 2026-11-29 冷热分离：
//   · q.coldOnly=true        → 平台清单只读 oih_stats_platforms 快照，绝不碰 oih_rows
//   · q.hotParseFilters=fn   → 额外查一次 oih_rows（仅限最近 3 天热段）并合并省份计数
//   · 两者都不传            → 旧行为（平台 DISTINCT 查 oih_rows），保持向后兼容
// ---------------------------------------------------------------------------
function platformReason(hasRegion, configuredCarriers) {
  if (!hasRegion) return '无收件省市区数据';
  return configuredCarriers.length ? '快递公司未配置偏远规则' : '非申通快递';
}

function fmtPeriod(s) {
  if (!s) return '';
  const m = String(s).match(/(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
  return m ? `${Number(m[2])}月${Number(m[3])}日` : String(s).slice(0, 10);
}

function dashboardFromStats(db, q) {
  const { where, args } = q.parseFilters(q.rawQuery);
  const coldOnly = !!q.coldOnly;
  const hotParse = typeof q.hotParseFilters === 'function' ? q.hotParseFilters : null;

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

  // 2) 统计表（冷段）筛选条件
  const statWhere = where.concat([scopeClause]);
  const statSql = 'WHERE ' + statWhere.join(' AND ');
  const statArgs = [...args, ...(configuredCarriers.length ? [...configuredCarriers] : [])];

  // 3) 省份 → 分类映射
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

  // 4) 省份计数汇总（冷段来自统计表，热段来自 oih_rows 最近 3 天）
  const provCount = new Map();
  for (const r of db.prepare(`
    SELECT province, SUM(cnt) c FROM oih_stats_province ${statSql}
    GROUP BY province
  `).all(...statArgs)) {
    const p = q.resolveProvince(r.province) || r.province;
    provCount.set(p, (provCount.get(p) || 0) + Number(r.c));
  }

  let periodMin = null, periodMax = null;
  const dr = db.prepare(`SELECT MIN(stat_date) mn, MAX(stat_date) mx FROM oih_stats_province ${statSql}`).get(...statArgs);
  if (dr && dr.mn) { periodMin = dr.mn; periodMax = dr.mx; }

  // 平台集合：全量清单(existsSet) + 有地址标记(platformHasRegion) + 参与(countedSet)
  const existsSet = new Set();             // 全量平台清单（含无地址平台）
  const platformHasRegion = new Map();     // platform(canon) → 是否有收件地址（用于排除原因）
  const countedSet = new Set();
  try {
    for (const r of db.prepare(`SELECT DISTINCT platform FROM oih_stats_province ${statSql}`).all(...statArgs)) {
      countedSet.add(canonPlatform(r.platform));
    }
  } catch (e) { /* ignore */ }

  // 全量平台清单来源：
  //   · coldOnly  → 只读 oih_stats_platforms 快照（★ 冷路径绝不查 oih_rows）
  //   · hotParse  → 快照 + 热段 oih_rows 的 DISTINCT（热段走索引，毫秒级）
  //   · 默认      → 旧行为，直接 DISTINCT oih_rows
  let usedSnapshot = false;
  if (coldOnly || hotParse) {
    try {
      for (const r of db.prepare('SELECT platform, has_region FROM oih_stats_platforms').all()) {
        const p = canonPlatform(r.platform);
        existsSet.add(p);
        platformHasRegion.set(p, !!r.has_region);
      }
      usedSnapshot = true;
    } catch (e) { /* 快照表不存在（旧库未重建）→ 降级为空 */ }
  }
  if (!usedSnapshot) {
    // 旧行为：全量清单与「有地址平台」都从 oih_rows 取（保持原 excluded.reason 口径）
    for (const r of db.prepare('SELECT DISTINCT platform FROM oih_rows WHERE platform IS NOT NULL').all()) {
      existsSet.add(canonPlatform(r.platform));
    }
    for (const r of db.prepare(`
      SELECT DISTINCT platform FROM oih_rows
      WHERE platform IS NOT NULL AND to_province IS NOT NULL AND TRIM(to_province) <> ''
    `).all()) {
      platformHasRegion.set(canonPlatform(r.platform), true);
    }
  }

  // 热段（最近 3 天）合并：额外查一次 oih_rows，限定日期范围
  if (hotParse) {
    const h = hotParse(q.rawQuery);
    // h.where 的日期字段是 order_date；复用平台/地区/货主/单号条件 + carrier 口径
    const hWhere = h.where.concat([scopeClause, "(to_province IS NOT NULL AND TRIM(to_province) <> '')"]);
    const hSql = 'WHERE ' + hWhere.join(' AND ');
    const hArgs = [...h.args, ...(configuredCarriers.length ? [...configuredCarriers] : [])];

    // 热段省份计数
    for (const r of db.prepare(`
      SELECT to_province AS province, COUNT(*) c FROM oih_rows ${hSql}
      GROUP BY to_province
    `).all(...hArgs)) {
      const p = q.resolveProvince(r.province) || r.province;
      if (!p) continue;
      provCount.set(p, (provCount.get(p) || 0) + Number(r.c));
    }

    // 热段周期（含无省份的行也计入周期，与实时路径口径一致）
    const hotWhere = h.where.concat([scopeClause]);
    const hotSql = 'WHERE ' + hotWhere.join(' AND ');
    const hotArgs = [...h.args, ...(configuredCarriers.length ? [...configuredCarriers] : [])];
    const hd = db.prepare(`SELECT MIN(order_date) mn, MAX(order_date) mx FROM oih_rows ${hotSql}`).get(...hotArgs);
    if (hd && hd.mn) {
      if (!periodMin || hd.mn < periodMin) periodMin = hd.mn;
      if (!periodMax || hd.mx > periodMax) periodMax = hd.mx;
    }

    // 热段平台清单（含无地址平台，用于 excluded）
    for (const r of db.prepare(`SELECT DISTINCT platform FROM oih_rows ${hotSql}`).all(...hotArgs)) {
      existsSet.add(canonPlatform(r.platform));
    }
    // 热段参与平台（有地址、在口径内）
    for (const r of db.prepare(`SELECT DISTINCT platform FROM oih_rows ${hSql}`).all(...hArgs)) {
      countedSet.add(canonPlatform(r.platform));
    }
  }

  const total = [...provCount.values()].reduce((s, c) => s + c, 0);
  const byClass = { '大偏远': 0, '小偏远': 0, '正常': 0, '其他': 0 };
  const byClassProvince = { '大偏远': [], '小偏远': [], '正常': [] };
  for (const [province, count] of provCount) {
    const cls = provinceClass.get(province) || '正常';
    byClass[cls] = (byClass[cls] || 0) + count;
    if (byClassProvince[cls]) {
      byClassProvince[cls].push({
        province, count,
        pct: total ? +(count * 100 / total).toFixed(2) : 0,
      });
    }
  }
  for (const k of Object.keys(byClassProvince)) byClassProvince[k].sort((a, b) => b.count - a.count);

  // 周期文本
  let periodText = '';
  if (periodMin) periodText = periodMin === periodMax ? fmtPeriod(periodMax) : fmtPeriod(periodMin) + '-' + fmtPeriod(periodMax);

  // 平台统计
  const allPlatforms = [...existsSet].sort((a, b) => a.localeCompare(b, 'zh'));
  const platformStats = {
    counted: allPlatforms.filter((p) => countedSet.has(p)),
    excluded: allPlatforms.filter((p) => !countedSet.has(p)).map((p) => ({
      platform: p,
      reason: platformReason(!!platformHasRegion.get(p), configuredCarriers),
    })),
  };

  // 配置摘要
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
    _source: hotParse ? 'stats+hot' : (coldOnly ? 'stats-cold' : 'stats'),
  };
}

// ---------------------------------------------------------------------------
// 冷热边界（2026-11-29）
//   HOT_DAYS=3：最近 3 天（今天/昨天/前天）为热数据；今天-3 天及更早为冷数据。
//   返回 { coldCutoff, hotStart } —— 日期字符串 YYYY-MM-DD（本地时区）。
// ---------------------------------------------------------------------------
const HOT_DAYS = 3;
function ymd(d) {
  const pad = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
}
function shiftDays(ymdStr, delta) {
  const [y, m, d] = ymdStr.split('-').map(Number);
  const dt = new Date(y, m - 1, d);
  dt.setDate(dt.getDate() + delta);
  return ymd(dt);
}
function coldHotBoundary(now = new Date()) {
  const today = ymd(now);
  return {
    today,
    coldCutoff: shiftDays(today, -HOT_DAYS),       // <= 此日为冷
    hotStart: shiftDays(today, -(HOT_DAYS - 1)),   // >= 此日为热
  };
}

// 判断查询范围落在冷/热/混合，并给出冷段与热段的实际日期边界。
// q: { start, end }（可为空）；返回 { mode:'cold'|'hot'|'mixed', cold:{start,end}|null, hot:{start,end}|null }
function splitColdHot(q, now = new Date()) {
  const b = coldHotBoundary(now);
  const start = String(q.start || '').trim();
  const end = String(q.end || '').trim();

  // 无日期：全部视为冷（统计表快照即完整历史）
  if (!start && !end) {
    return { mode: 'cold', cold: { start: '', end: b.coldCutoff }, hot: null, boundary: b };
  }
  // 完全冷：查询上界 <= 冷截止日
  if (end && end <= b.coldCutoff) {
    return { mode: 'cold', cold: { start, end }, hot: null, boundary: b };
  }
  // 完全热：查询下界 >= 热起点（最近 3 天内）
  if (start && start >= b.hotStart) {
    return { mode: 'hot', cold: null, hot: { start, end: end || b.today }, boundary: b };
  }
  // 混合：冷段 = [start, coldCutoff]，热段 = [hotStart 或 start, end]
  const coldEnd = b.coldCutoff;
  const hotS = start && start > b.hotStart ? start : b.hotStart;
  const hotE = end || b.today;
  const cold = (start && start > coldEnd) ? null : { start, end: coldEnd };
  const hot = (hotS > hotE) ? null : { start: hotS, end: hotE };
  return { mode: hot ? 'mixed' : 'cold', cold, hot, boundary: b };
}

module.exports = {
  dbPathOf, tableExists, getMeta, isReady, getStatus,
  rebuild, dashboardFromStats,
  canonPlatform, coldHotBoundary, splitColdHot, HOT_DAYS,
};
