// ============================================================================
//  migrateOihStats.js · 看板预聚合统计表（2026-11-28）
// ----------------------------------------------------------------------------
//  目的：把「地区分析」从 242 万行实时 GROUP BY（实测 1689ms 冷路径）
//        改造成查询 4.1 万行的小表（毫秒级）。
//
//  ★ 关键设计：
//    1) 本迁移**只建表**，不做任何数据扫描/建索引 —— 秒开，不阻塞启动。
//       复合索引与首次全量重建都放在独立子进程里异步执行（见 scripts/stats-rebuild-worker.js）。
//    2) 三张表全部是**纯新增**，随时 DROP 回退，对 oih_rows 零改动。
//    3) 不用 _erp_migrations 指纹：CREATE TABLE IF NOT EXISTS 天然幂等，
//       且「表是否存在」是唯一可靠的事实来源。
// ============================================================================

function tableExists(db, name) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
}

/**
 * @returns {{created: string[]}}
 */
function run(db, { verbose = false } = {}) {
  const created = [];
  const create = (name, ddl) => {
    if (tableExists(db, name)) return;
    db.exec(ddl);
    created.push(name);
    if (verbose) console.log('[oih-stats] 已建表 ' + name);
  };

  // -------------------------------------------------------------------------
  // 1) 核心聚合表：日期 × 平台 × 快递 × 规范省份 × 货主
  //    实测基数：41,872 行（申通口径）/ 52,703 行（全量有省份数据）
  //    region_class 存「导入时入库的分类值」，与现有 /query 的 region 筛选口径一致；
  //    看板展示用的分类在查询时按 express_region_rules 重新归类（与主系统现有逻辑一致）。
  // -------------------------------------------------------------------------
  create('oih_stats_province', `
    CREATE TABLE IF NOT EXISTS oih_stats_province (
      stat_date    TEXT NOT NULL,        -- 业务日期 YYYY-MM-DD
      platform     TEXT NOT NULL DEFAULT '',
      carrier      TEXT NOT NULL DEFAULT '',
      province     TEXT NOT NULL,        -- 规范省份名（临沂市 → 山东省）
      owner_name   TEXT NOT NULL DEFAULT '',
      region_class TEXT NOT NULL DEFAULT '正常',
      cnt          INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (stat_date, platform, carrier, province, owner_name)
    )`);

  create('oih_stats_trend', `
    CREATE TABLE IF NOT EXISTS oih_stats_trend (
      stat_date    TEXT PRIMARY KEY,
      total_cnt    INTEGER NOT NULL DEFAULT 0,
      remote_cnt   INTEGER NOT NULL DEFAULT 0,
      platform_cnt INTEGER NOT NULL DEFAULT 0,
      updated_at   TEXT NOT NULL DEFAULT (datetime('now','localtime'))
    )`);

  // ★ 2026-11-29 冷热分离：平台清单快照。
  //   冷路径「绝对不查 oih_rows」，平台全量清单与排除原因在 worker 重建时一次性写入此表。
  //   仅 8~10 行，查询毫秒级；热路径仍从 oih_rows 实时取（最近 3 天走索引）。
  create('oih_stats_platforms', `
    CREATE TABLE IF NOT EXISTS oih_stats_platforms (
      platform   TEXT PRIMARY KEY,
      has_region INTEGER NOT NULL DEFAULT 0,
      reason     TEXT NOT NULL DEFAULT ''
    )`);

  create('oih_stats_meta', `
    CREATE TABLE IF NOT EXISTS oih_stats_meta (
      key        TEXT PRIMARY KEY,
      value      TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
    )`);

  // 状态种子（INSERT OR IGNORE，绝不覆盖已有进度）
  if (tableExists(db, 'oih_stats_meta')) {
    db.prepare("INSERT OR IGNORE INTO oih_stats_meta (key,value) VALUES ('status','never')").run();
    db.prepare("INSERT OR IGNORE INTO oih_stats_meta (key,value) VALUES ('last_build_at','')").run();
    db.prepare("INSERT OR IGNORE INTO oih_stats_meta (key,value) VALUES ('row_count','0')").run();
  }

  return { created };
}

module.exports = { run, tableExists };
