#!/usr/bin/env node
// ============================================================================
//  stats-rebuild-worker.js · 看板统计表异步重建子进程（2026-11-28）
// ----------------------------------------------------------------------------
//  由 POST /stats/rebuild 或 /stream/finish 后拉起，独立进程执行：
//    1) 创建复合索引（idx_oih_date_rowid / idx_oih_prov_city / 统计表索引）
//       —— 放子进程，避免建索引阻塞 Web 主进程几秒
//    2) 全量重建 oih_stats_province / oih_stats_trend
//       —— 从 oih_rows 扫描聚合，230 万行实测约 1~2 秒
//    3) 写 oih_stats_meta 状态（status / last_build_at / row_count）
//
//  ★ 安全性：
//    · 只读 oih_rows，绝不 DELETE/UPDATE 任何明细数据
//    · 统计表先清后建（在事务内），中途崩溃 = 事务回滚，旧数据仍在
//    · 崩溃/超时由父进程管理器兜底（同 vacuum-worker 模式）
//
//  用法：node stats-rebuild-worker.js <dbPath>
//  成功时 stdout 打印 STATS_REBUILD_OK
// ============================================================================
'use strict';

const path = require('path');
const fs = require('fs');

const dbPath = process.argv[2];
if (!dbPath) { console.error('用法：node stats-rebuild-worker.js <dbPath>'); process.exit(2); }

const ROOT = path.join(__dirname, '..');
const { openDatabase } = require(path.join(ROOT, 'src', 'db', 'driver'));
const regionNormalize = require(path.join(ROOT, 'src', 'services', 'regionNormalize'));
const migrateStats = require(path.join(ROOT, 'src', 'db', 'migrateOihStats'));

const SELF_TIMEOUT_MS = 10 * 60 * 1000;
const watchdog = setTimeout(() => {
  console.error('stats rebuild 自身超时，主动退出');
  process.exit(3);
}, SELF_TIMEOUT_MS);
if (typeof watchdog.unref === 'function') watchdog.unref();

function pad(n) { return String(n).padStart(2, '0'); }
function nowStr() {
  const d = new Date();
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' +
    pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
}

let db = null;

function main() {
  const t0 = Date.now();
  db = openDatabase(dbPath);
  db.exec('PRAGMA busy_timeout = 30000');

  // 0) 确保统计表存在（若启动迁移还没跑，或手动单独跑 worker，这里兜底建表）
  migrateStats.run(db, { verbose: false });

  // 0.5) 明细表不存在（如测试内存库/全新库）：只标记 ready（空统计）后正常退出，
  //      避免后台重建报「no such table」噪音——等首次导入建表后重建即为全量。
  const hasOihRows = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='oih_rows'").get();
  if (!hasOihRows) {
    db.exec('BEGIN');
    try {
      db.exec('DELETE FROM oih_stats_province');
      db.exec('DELETE FROM oih_stats_trend');
      db.exec('DELETE FROM oih_stats_platforms');
      db.prepare("INSERT OR REPLACE INTO oih_stats_meta (key,value,updated_at) VALUES ('status','ready',datetime('now','localtime'))").run();
      db.prepare("INSERT OR REPLACE INTO oih_stats_meta (key,value,updated_at) VALUES ('last_build_at',?,datetime('now','localtime'))").run(nowStr());
      db.prepare("INSERT OR REPLACE INTO oih_stats_meta (key,value,updated_at) VALUES ('row_count','0',datetime('now','localtime'))").run();
      db.exec('COMMIT');
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch (e2) { /* ignore */ }
      throw e;
    }
    try { db.close(); } catch (e) { /* ignore */ }
    console.log('[skip] oih_rows 明细表不存在，已写空统计并标记 ready');
    console.log('STATS_REBUILD_OK');
    return;
  }

  // -------------------------------------------------------------------------
  // 1) 复合索引（IF NOT EXISTS，幂等；放子进程避免阻塞主进程）
  // -------------------------------------------------------------------------
  console.log('[1/3] 创建复合索引…');
  let idxMs = Date.now();
  db.exec('CREATE INDEX IF NOT EXISTS idx_oih_date_rowid ON oih_rows(order_date DESC, row_id DESC)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_oih_prov_city   ON oih_rows(to_province, to_city)');
  // 平台+日期复合索引：平台过滤 ORDER BY 从 2.8s → ~0ms（实测 128 万行命中场景）
  db.exec('CREATE INDEX IF NOT EXISTS idx_oih_plat_date  ON oih_rows(platform, order_date DESC, row_id DESC)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_osp_province    ON oih_stats_province(province, stat_date)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_osp_date        ON oih_stats_province(stat_date)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_osp_carrier     ON oih_stats_province(carrier, stat_date)');
  // ★ 覆盖索引：让 dashboard 的 GROUP BY province / DISTINCT platform 走索引而非扫 5.2 万行
  //   实测：GROUP BY 10.9ms → 1.9ms，DISTINCT 8.9ms → 1.2ms，整条 dashboard 28ms → 10.6ms
  db.exec('CREATE INDEX IF NOT EXISTS idx_osp_carrier_prov ON oih_stats_province(carrier, province, cnt)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_osp_carrier_plat ON oih_stats_province(carrier, platform)');
  console.log('      索引就绪，用时 ' + (Date.now() - idxMs) + 'ms');

  // -------------------------------------------------------------------------
  // 2) 构建省份 → 分类映射（与 dashboard 现有逻辑一字不差）
  // -------------------------------------------------------------------------
  const provinceClass = new Map();
  try {
    if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='express_region_rules'").get()) {
      const rules = db.prepare('SELECT province, region_class FROM express_region_rules ORDER BY region_class').all();
      const PRIORITY = { '大偏远': 3, '小偏远': 2, '正常': 1 };
      for (const r of rules) {
        const p = regionNormalize.resolveProvince(r.province);
        if (!p || p === '正常') continue;
        const cls = r.region_class === '大偏远' || r.region_class === '小偏远' ? r.region_class : '正常';
        const prev = provinceClass.get(p);
        if (!prev || (PRIORITY[cls] || 0) > (PRIORITY[prev] || 0)) provinceClass.set(p, cls);
      }
    }
  } catch (e) { console.log('      规则表读取跳过：' + e.message); }

  // -------------------------------------------------------------------------
  // 3) 全量重建（单事务，崩溃自动回滚）
  // -------------------------------------------------------------------------
  console.log('[2/3] 全量聚合 oih_rows（只读，230 万行约 1~2 秒）…');
  idxMs = Date.now();

  // 一次性把满足条件的原始分组拉出来（按原始 province，之后在 JS 里归一化）
  const rows = db.prepare(`
    SELECT order_date AS d, platform, carrier, to_province AS prov, owner_name AS owner,
           COUNT(*) AS c
    FROM oih_rows
    WHERE to_province IS NOT NULL AND TRIM(to_province) <> ''
    GROUP BY order_date, platform, carrier, to_province, owner_name
  `).all();

  // ★ 2026-11-29 冷热分离：平台清单快照（冷路径绝不查 oih_rows）。
  //   DISTINCT platform 走覆盖索引，实测 350 万行 <2ms。
  //   has_region = 该平台在 oih_rows 中是否存在「有收件省份」的行；
  //   查询时结合当前 express_region_rules 判定 excluded.reason。
  const allPlatforms = db.prepare(
    'SELECT DISTINCT platform FROM oih_rows WHERE platform IS NOT NULL'
  ).all().map((r) => r.platform);
  const platformWithRegion = new Set(rows.map((r) => r.platform || ''));

  // 在 JS 里做省份归一化 + 分类（与主系统口径一致），合并同一规范省份
  const agg = new Map();
  for (const r of rows) {
    const province = regionNormalize.resolveProvince(r.prov) || r.prov;
    if (!province) continue;
    const cls = provinceClass.get(province) || '正常';
    const key = [r.d || '', r.platform || '', r.carrier || '', province, r.owner || '', cls].join('\u0001');
    const cur = agg.get(key);
    if (cur) cur.c += r.c;
    else agg.set(key, { d: r.d || '', platform: r.platform || '', carrier: r.carrier || '', province, owner: r.owner || '', cls, c: r.c });
  }

  db.exec('BEGIN');
  try {
    db.exec('DELETE FROM oih_stats_province');
    db.exec('DELETE FROM oih_stats_trend');
    db.exec('DELETE FROM oih_stats_platforms');
    const insP = db.prepare(`
      INSERT INTO oih_stats_province (stat_date,platform,carrier,province,owner_name,region_class,cnt)
      VALUES (?,?,?,?,?,?,?)`);
    for (const v of agg.values()) {
      insP.run(v.d, v.platform, v.carrier, v.province, v.owner, v.cls, v.c);
    }

    // 趋势表：按日汇总
    const trend = new Map();
    for (const v of agg.values()) {
      const t = trend.get(v.d) || { total: 0, remote: 0, plats: new Set() };
      t.total += v.c;
      if (v.cls === '大偏远' || v.cls === '小偏远') t.remote += v.c;
      t.plats.add(v.platform);
      trend.set(v.d, t);
    }
    const insT = db.prepare(`
      INSERT INTO oih_stats_trend (stat_date,total_cnt,remote_cnt,platform_cnt,updated_at)
      VALUES (?,?,?,?,?)`);
    const ts = nowStr();
    for (const [d, t] of trend) insT.run(d, t.total, t.remote, t.plats.size, ts);

    // 平台清单快照（含无地址平台，冷路径据此给出准确的 excluded 原因）
    const insPlat = db.prepare('INSERT INTO oih_stats_platforms (platform,has_region,reason) VALUES (?,?,?)');
    for (const p of allPlatforms) {
      insPlat.run(p, platformWithRegion.has(p) ? 1 : 0, '');
    }

    db.prepare("INSERT OR REPLACE INTO oih_stats_meta (key,value,updated_at) VALUES ('status','ready',datetime('now','localtime'))").run();
    db.prepare("INSERT OR REPLACE INTO oih_stats_meta (key,value,updated_at) VALUES ('last_build_at',?,datetime('now','localtime'))").run(ts);
    db.prepare("INSERT OR REPLACE INTO oih_stats_meta (key,value,updated_at) VALUES ('row_count',?,datetime('now','localtime'))").run(String(agg.size));
    db.exec('COMMIT');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch (e2) { /* ignore */ }
    throw e;
  }
  console.log('      聚合完成 ' + agg.size + ' 行统计，用时 ' + (Date.now() - idxMs) + 'ms');

  try { db.close(); } catch (e) { /* ignore */ }
  db = null;

  console.log('[3/3] 完成，总用时 ' + ((Date.now() - t0) / 1000).toFixed(1) + 's');
  console.log('STATS_REBUILD_OK');
}

try {
  main();
} catch (e) {
  console.error('STATS_REBUILD_FAIL: ' + (e && e.message));
  if (e && e.stack) console.error(e.stack);
  try { if (db) db.close(); } catch (e2) { /* ignore */ }
  process.exit(1);
}

['SIGTERM', 'SIGINT'].forEach((sig) => {
  process.on(sig, () => {
    try { if (db) db.close(); } catch (e) { /* ignore */ }
    process.exit(130);
  });
});
