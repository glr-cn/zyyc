// ============================================================================
//  盘点单（顶级直达主菜单）—— 归档表幂等启动迁移
//  ----------------------------------------------------------------------------
//  铁律：绝不 DROP TABLE / 重建表 / 清空业务数据。只 CREATE TABLE IF NOT EXISTS。
//  说明：盘点数据由前端导入 Excel 并清洗分析后，作为 JSON 快照归档到这里；
//        归档记录可供所有有菜单权限的人查看 / 再次打印 / 删除。
//  字段：货主名称 / 类型筛选 / 每页行数 / 分析行数 / 行数据 JSON / 归档人。
// ============================================================================

const TABLE_SQL = `
CREATE TABLE IF NOT EXISTS stocktake_archives (
  archive_id     INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_name     TEXT NOT NULL DEFAULT '',       -- 表头【货主名称】（数据里的值或多货主合并）
  type_filter    TEXT NOT NULL DEFAULT '',       -- 选中的库位类型，如「拣选库位,存储库位」
  stocktake_mode TEXT NOT NULL DEFAULT 'location', -- 盘点方式：location=库位盘点 / goods=货品盘点（v180 起；★新库必须建，否则归档写入报错）
  source         TEXT NOT NULL DEFAULT 'bests',   -- 数据来源：bests=百世WMS / wdt=旺店通WMS（v200 起；★新库必须建，否则归档写入报错）
  rows_per_page  INTEGER NOT NULL DEFAULT 20,    -- 打印每页行数
  total_count    INTEGER NOT NULL DEFAULT 0,     -- 归档行数
  rows_json      TEXT NOT NULL DEFAULT '[]',     -- 清洗分析后的行数据 JSON 数组
  archive_name   TEXT NOT NULL DEFAULT '',       -- 归档名：货主名称-YYYY-MM-DD
  batch_no       TEXT NOT NULL DEFAULT '',       -- 归档时的打印批次号（v97 起；★新库必须建，否则归档写入报错）
  printed_at     TEXT NOT NULL DEFAULT '',       -- 归档时的打印时间快照（展示用）
  remark         TEXT NOT NULL DEFAULT '',       -- 归档备注（用户在列表点「备注」填写）
  remark_by      TEXT NOT NULL DEFAULT '',       -- 最后修改备注人
  remark_time    TEXT NOT NULL DEFAULT '',       -- 最后修改备注时间
  created_by     TEXT NOT NULL DEFAULT '',       -- 归档人显示名快照
  created_by_id  INTEGER,                        -- 归档人 user_id
  created_at     TEXT NOT NULL DEFAULT (datetime('now','localtime'))
)`;

// 盘点报告表：每次「录入盘点→提交」生成一份报告（含实盘数/差异），可反复查看/导出
const REPORT_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS stocktake_reports (
  report_id      INTEGER PRIMARY KEY AUTOINCREMENT,
  archive_id     INTEGER NOT NULL,               -- 来源归档
  report_name    TEXT NOT NULL DEFAULT '',       -- 报告名（同归档名）
  rows_json      TEXT NOT NULL DEFAULT '[]',     -- 含实盘数/差异的完整行数据
  submitted_batches TEXT NOT NULL DEFAULT '[]',  -- 已提交批次 JSON（'all'/批次id/'unprinted'；★新库必须建）
  created_by     TEXT NOT NULL DEFAULT '',
  created_by_id  INTEGER,
  created_at     TEXT NOT NULL DEFAULT (datetime('now','localtime'))
)`;

// 打印批次表：每次「点击打印」生成一条批次记录（PD+日期+序号），不做内容去重。
// 录入时同一行数据只归属到最后打印它的批次（行指纹匹配见 stocktakeEntry.assignRowsToLastBatch）。
const BATCH_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS stocktake_print_batches (
  batch_id       INTEGER PRIMARY KEY AUTOINCREMENT,
  batch_no       TEXT NOT NULL,                   -- PD20261124001
  owner_name     TEXT NOT NULL DEFAULT '',        -- 货主
  content_hash   TEXT NOT NULL DEFAULT '',        -- 货主+内容指纹（仅记录，不再作去重键）
  rows_json      TEXT NOT NULL DEFAULT '[]',      -- 打印时的行数据快照
  rows_per_page  INTEGER NOT NULL DEFAULT 20,
  archive_id     INTEGER,                         -- 关联的归档（若已归档）
  print_time     TEXT NOT NULL DEFAULT '',
  created_by     TEXT NOT NULL DEFAULT '',
  created_by_id  INTEGER,
  created_at     TEXT NOT NULL DEFAULT (datetime('now','localtime'))
)`;
const BATCH_INDEX_SQL = "CREATE INDEX IF NOT EXISTS idx_stk_batch_hash ON stocktake_print_batches(content_hash)";

// 旧归档表补列：v86 建的表没有 archive_name；v97 归档携带打印批次号
const EXTRA_COLUMNS = [
  { name: 'archive_name', ddl: "ALTER TABLE stocktake_archives ADD COLUMN archive_name TEXT NOT NULL DEFAULT ''" },
  { name: 'batch_no',     ddl: "ALTER TABLE stocktake_archives ADD COLUMN batch_no TEXT NOT NULL DEFAULT ''" },
  // 归档备注（2026-11-25 用户新增）：列表点击「备注」填写保存
  { name: 'remark',      ddl: "ALTER TABLE stocktake_archives ADD COLUMN remark TEXT NOT NULL DEFAULT ''" },
  { name: 'remark_by',   ddl: "ALTER TABLE stocktake_archives ADD COLUMN remark_by TEXT NOT NULL DEFAULT ''" },
  { name: 'remark_time', ddl: "ALTER TABLE stocktake_archives ADD COLUMN remark_time TEXT NOT NULL DEFAULT ''" },
  // 盘点方式（2026-11-26 用户新增）：location=库位盘点（默认，向后兼容）/ goods=货品盘点
  { name: 'stocktake_mode', ddl: "ALTER TABLE stocktake_archives ADD COLUMN stocktake_mode TEXT NOT NULL DEFAULT 'location'" },
  // 数据来源（2026-11-26 用户新增）：bests=百世WMS / wdt=旺店通WMS（默认 bests，向后兼容）
  { name: 'source', ddl: "ALTER TABLE stocktake_archives ADD COLUMN source TEXT NOT NULL DEFAULT 'bests'" },
];
// 报告表补列：v102 每归档一份「累积报告」，记录已提交批次（JSON 数组：'all'/批次id/'unprinted'）
const REPORT_EXTRA_COLUMNS = [
  { name: 'submitted_batches', ddl: "ALTER TABLE stocktake_reports ADD COLUMN submitted_batches TEXT NOT NULL DEFAULT '[]'" },
];

function tableExists(db, name) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
}
function columnExists(db, table, column) {
  return !!db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === column);
}

function run(db, { verbose = false } = {}) {
  const log = (...a) => { if (verbose) console.log('[stocktakes-migrate]', ...a); };
  let changed = false;
  if (!tableExists(db, 'stocktake_archives')) {
    db.exec(TABLE_SQL);
    log('stocktake_archives 表已创建');
    changed = true;
  } else {
    for (const col of EXTRA_COLUMNS) {
      if (!columnExists(db, 'stocktake_archives', col.name)) {
        db.exec(col.ddl);
        log(`stocktake_archives 补列 ${col.name}`);
        changed = true;
      }
    }
  }
  if (!tableExists(db, 'stocktake_reports')) {
    db.exec(REPORT_TABLE_SQL);
    log('stocktake_reports 表已创建');
    changed = true;
  } else {
    for (const col of REPORT_EXTRA_COLUMNS) {
      if (!columnExists(db, 'stocktake_reports', col.name)) {
        db.exec(col.ddl);
        log(`stocktake_reports 补列 ${col.name}`);
        changed = true;
      }
    }
  }
  if (!tableExists(db, 'stocktake_print_batches')) {
    db.exec(BATCH_TABLE_SQL);
    db.exec(BATCH_INDEX_SQL);
    log('stocktake_print_batches 表已创建');
    changed = true;
  }
  if (!changed) log('盘点表已存在且列齐全，跳过');
  return { changed };
}

module.exports = { run, TABLE_SQL, REPORT_TABLE_SQL, BATCH_TABLE_SQL, BATCH_INDEX_SQL, REPORT_EXTRA_COLUMNS };
