// ============================================================================
// migrateRechargeAccounts.js · 充值账号（全局维护表，2026-12-05）
// ----------------------------------------------------------------------------
// 充值记录页「充值账号」Tab 维护的账号卡片：账号名称 / 账号 / 开户行 / 备注。
// 铁律：只 CREATE TABLE IF NOT EXISTS，绝不 DROP / 重建 / 清空业务数据。
// schema.sql 已含同款建表 DDL；老库升级由本迁移幂等创建。
// ============================================================================
'use strict';

const FINGERPRINT_NAME = 'recharge_accounts_20261205';
const CREATE_SQL = `CREATE TABLE IF NOT EXISTS rc_recharge_accounts (
  account_id   INTEGER PRIMARY KEY AUTOINCREMENT,
  account_name TEXT NOT NULL DEFAULT '',      -- 账号名称（如 支付宝 / 工行卡）
  account_no   TEXT NOT NULL DEFAULT '',      -- 账号（卡片点击复制此文本）
  bank_name    TEXT NOT NULL DEFAULT '',      -- 开户行
  remark       TEXT NOT NULL DEFAULT '',
  sort         INTEGER NOT NULL DEFAULT 0,
  created_at   TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  updated_at   TEXT NOT NULL DEFAULT (datetime('now','localtime'))
)`;

function tableExists(db, name) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
}
function run(db, { verbose = false } = {}) {
  const log = (...a) => { if (verbose) console.log('[recharge-accounts-migrate]', ...a); };
  let changed = false;
  if (!tableExists(db, 'rc_recharge_accounts')) {
    db.exec(CREATE_SQL);
    log('rc_recharge_accounts 表已创建');
    changed = true;
  }
  if (!tableExists(db, '_erp_migrations')) {
    db.exec(`CREATE TABLE _erp_migrations (
      name TEXT PRIMARY KEY,
      applied_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
    )`);
  }
  if (!db.prepare('SELECT 1 FROM _erp_migrations WHERE name=?').get(FINGERPRINT_NAME)) {
    db.prepare("INSERT OR IGNORE INTO _erp_migrations (name, applied_at) VALUES (?, datetime('now','localtime'))").run(FINGERPRINT_NAME);
    changed = true;
  }
  return { changed };
}
module.exports = { run, CREATE_SQL };
