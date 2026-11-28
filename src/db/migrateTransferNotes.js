// ============================================================================
//  调拨单（单据 → 调拨单）—— 幂等启动迁移
//  ----------------------------------------------------------------------------
//  铁律：绝不 DROP TABLE / 重建表 / 清空业务数据。只 CREATE TABLE IF NOT EXISTS
//  与「旧表幂等补列」。重复执行无副作用；被 src/db/index.js runMigrations() 调用。
//  字段：日期 / 出库货主 / 出库单号 / 入库货主 / 入库单号 / 填写人 / 归档状态。
//  行级权限依据：仅填写人本人与超级管理员可改删（filled_by_id）。
// ============================================================================

const TABLE_SQL = `
CREATE TABLE IF NOT EXISTS transfer_notes (
  transfer_id   INTEGER PRIMARY KEY AUTOINCREMENT,
  transfer_date TEXT NOT NULL DEFAULT '',        -- 日期（YYYY-MM-DD）
  out_owner     TEXT NOT NULL DEFAULT '',        -- 出库货主
  out_no        TEXT NOT NULL DEFAULT '',        -- 出库单号
  in_owner      TEXT NOT NULL DEFAULT '',        -- 入库货主
  in_no         TEXT NOT NULL DEFAULT '',        -- 入库单号
  pieces        TEXT NOT NULL DEFAULT '',        -- 件数（选填）
  filled_by     TEXT NOT NULL DEFAULT '',        -- 填写人（显示名快照）
  filled_by_id  INTEGER,                         -- 填写人 user_id（行级权限判定）
  status        TEXT NOT NULL DEFAULT 'pending', -- 归档状态：pending 未归档 / archived 已归档（与工时管理一致）
  submitter     TEXT,                            -- 归档人快照
  submit_time   TEXT,                            -- 归档时间
  created_at    TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  updated_at    TEXT NOT NULL DEFAULT (datetime('now','localtime'))
)`;

// 旧表补列（幂等）：v75 建的表没有归档三列，启动时补上
const EXTRA_COLUMNS = [
  { name: 'pieces', ddl: "ALTER TABLE transfer_notes ADD COLUMN pieces TEXT NOT NULL DEFAULT ''" },
  { name: 'status', ddl: "ALTER TABLE transfer_notes ADD COLUMN status TEXT NOT NULL DEFAULT 'pending'" },
  { name: 'submitter', ddl: 'ALTER TABLE transfer_notes ADD COLUMN submitter TEXT' },
  { name: 'submit_time', ddl: 'ALTER TABLE transfer_notes ADD COLUMN submit_time TEXT' },
];

function tableExists(db, name) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
}
function columnExists(db, table, column) {
  return !!db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === column);
}

function run(db, { verbose = false } = {}) {
  const log = (...a) => { if (verbose) console.log('[transfer-notes-migrate]', ...a); };
  if (!tableExists(db, 'transfer_notes')) {
    db.exec(TABLE_SQL);
    log('transfer_notes 表已创建（含归档列）');
    return { changed: true };
  }
  let changed = false;
  for (const col of EXTRA_COLUMNS) {
    if (!columnExists(db, 'transfer_notes', col.name)) {
      db.exec(col.ddl);
      log(`transfer_notes 表补列 ${col.name}`);
      changed = true;
    }
  }
  if (!changed) log('transfer_notes 表已存在且列齐全，跳过');
  return { changed };
}

module.exports = { run, TABLE_SQL };
