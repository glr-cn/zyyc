// ============================================================================
// migrateCrabAdjustments.js · 蟹卡盘盈盘亏流水表（2026-11-30）
// ----------------------------------------------------------------------------
// 需求：SKU（货物代码）级别的盘盈/盘亏调整，纯账面记账（不动实体卡行）。
//   可用数量（汇总口径）= status=available 卡行数 + 盘盈合计 - 盘亏合计
// 存储：独立流水表逐笔记录（时间/操作人/原因/调整量），可追溯可撤销。
//   老 SKU 无记录时 SUM 为 NULL → COALESCE(...,0) → 天然显示 0。
// 铁律：只 CREATE TABLE IF NOT EXISTS，绝不 DROP / 重建 / 清空业务数据。
// ============================================================================

const FINGERPRINT_NAME = 'crab_card_adjustments_20261130';

const TABLE_SQL = `
CREATE TABLE IF NOT EXISTS crab_card_adjustments (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  product_code   TEXT NOT NULL DEFAULT '',        -- 货物代码（SKU）
  product_name   TEXT NOT NULL DEFAULT '',        -- 货物名称（快照）
  adjust_type    TEXT NOT NULL,                   -- surplus=盘盈 / deficit=盘亏
  qty            INTEGER NOT NULL DEFAULT 0,      -- 调整数量（正整数，符号由 adjust_type 决定）
  reason         TEXT NOT NULL DEFAULT '',        -- 原因（下拉+备注）
  operator       TEXT NOT NULL DEFAULT '',        -- 操作人显示名快照
  operator_id    INTEGER,                         -- 操作人 user_id
  created_at     TEXT NOT NULL DEFAULT (datetime('now','localtime'))
)`;

const INDEX_SQL = "CREATE INDEX IF NOT EXISTS idx_crab_adj_code ON crab_card_adjustments(product_code)";

function tableExists(db, name) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
}
function ensureFingerprint(db) {
  if (!tableExists(db, '_erp_migrations')) {
    db.exec(`CREATE TABLE _erp_migrations (
      name TEXT PRIMARY KEY,
      applied_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
    )`);
  }
}
function isApplied(db) {
  ensureFingerprint(db);
  return !!db.prepare('SELECT 1 FROM _erp_migrations WHERE name=?').get(FINGERPRINT_NAME);
}
function markApplied(db) {
  ensureFingerprint(db);
  db.prepare("INSERT OR IGNORE INTO _erp_migrations (name, applied_at) VALUES (?, datetime('now','localtime'))")
    .run(FINGERPRINT_NAME);
}

function run(db, { verbose = false } = {}) {
  const log = (...a) => { if (verbose) console.log('[crab-adjust]', ...a); };
  let changed = false;
  if (!tableExists(db, 'crab_card_adjustments')) {
    db.exec(TABLE_SQL);
    db.exec(INDEX_SQL);
    log('crab_card_adjustments 表已创建');
    changed = true;
  }
  if (!isApplied(db)) { markApplied(db); changed = true; }
  if (!changed) log('盘点流水表已存在，跳过');
  return { changed };
}

module.exports = { run, TABLE_SQL, INDEX_SQL };
