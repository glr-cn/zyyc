// ============================================================================
//  店铺管理（基础资料 → 店铺）—— 幂等启动迁移
//  ----------------------------------------------------------------------------
//  铁律：绝不 DROP TABLE / 重建表 / 清空业务数据。本迁移只做两件事：
//    1. CREATE TABLE IF NOT EXISTS shops (...)（新装环境）
//    2. 已有表补 last_enter_* 列（进入记录：上次由哪个 ERP 账号进入 + 时间，
//       用于区分平台登录态与 ERP 凭证，防止误认——店铺负责人是外部人员不登录本系统）
//  重复执行无副作用；被 src/db/index.js 启动时调用（建表之后、种子之前）。
// ============================================================================
const crypto = require('crypto');

function tableExists(db, name) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
}

function columnExists(db, table, column) {
  return !!db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === column);
}

// 已存在的表补列（幂等）：进入记录三列
const ENTER_COLUMNS = [
  { name: 'last_enter_by', ddl: "ALTER TABLE shops ADD COLUMN last_enter_by TEXT NOT NULL DEFAULT ''" },
  { name: 'last_enter_by_id', ddl: 'ALTER TABLE shops ADD COLUMN last_enter_by_id INTEGER' },
  { name: 'last_enter_at', ddl: "ALTER TABLE shops ADD COLUMN last_enter_at TEXT NOT NULL DEFAULT ''" },
];

const TABLE_SQL = `
CREATE TABLE IF NOT EXISTS shops (
  shop_id       INTEGER PRIMARY KEY AUTOINCREMENT,
  platform      TEXT NOT NULL DEFAULT '',        -- 平台
  shop_name     TEXT NOT NULL DEFAULT '',        -- 店铺名称
  account       TEXT NOT NULL DEFAULT '',        -- 账号
  password_enc  TEXT NOT NULL DEFAULT '',        -- 密码（AES-256-GCM 加密串；空串=未设置）
  contact       TEXT NOT NULL DEFAULT '',        -- 联系人
  contact_phone TEXT NOT NULL DEFAULT '',        -- 联系人手机号
  remark        TEXT NOT NULL DEFAULT '',        -- 备注
  link          TEXT NOT NULL DEFAULT '',        -- 进入链接
  sort_order    INTEGER NOT NULL DEFAULT 0,
  last_enter_by TEXT NOT NULL DEFAULT '',        -- 上次进入的 ERP 账号显示名
  last_enter_by_id INTEGER,                      -- 上次进入的 ERP user_id
  last_enter_at TEXT NOT NULL DEFAULT '',        -- 上次进入时间
  created_at    TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  updated_at    TEXT NOT NULL DEFAULT (datetime('now','localtime'))
)`;

function run(db, { verbose = false } = {}) {
  const log = (...a) => { if (verbose) console.log('[shops-migrate]', ...a); };
  if (!tableExists(db, 'shops')) {
    db.exec(TABLE_SQL);
    log('shops 表已创建（含进入记录列）');
    return { changed: true };
  }
  // 旧表补列（幂等，绝不重建表）
  let changed = false;
  for (const col of ENTER_COLUMNS) {
    if (!columnExists(db, 'shops', col.name)) {
      db.exec(col.ddl);
      log(`shops 表补列 ${col.name}`);
      changed = true;
    }
  }
  if (!changed) log('shops 表已存在且列齐全，跳过');
  return { changed };
}

module.exports = { run, TABLE_SQL };
