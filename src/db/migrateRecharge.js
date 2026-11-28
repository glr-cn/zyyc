// ============================================================================
//  充值记录（顶级直达主菜单）：幂等启动迁移
//  ----------------------------------------------------------------------------
//  铁律：绝不 DROP TABLE / 重建表 / 清空业务数据。只 CREATE TABLE IF NOT EXISTS。
//  重复执行无副作用；被 src/db/index.js runMigrations() 调用。
//  六张表：快递公司 / 快递单价历史 / 客户-快递关系 / 客户单价历史 /
//          充值记录（快照 + 截图 BLOB） / 面单领用记录。
// ============================================================================
const TABLES = {
  rc_express_companies: `CREATE TABLE IF NOT EXISTS rc_express_companies (
    company_id    INTEGER PRIMARY KEY AUTOINCREMENT,
    company_name  TEXT NOT NULL,
    current_price REAL NOT NULL DEFAULT 0,
    remark        TEXT NOT NULL DEFAULT '',
    is_deleted    INTEGER NOT NULL DEFAULT 0,
    created_at    TEXT NOT NULL DEFAULT (datetime('now','localtime')),
    updated_at    TEXT NOT NULL DEFAULT (datetime('now','localtime'))
  )`,
  rc_express_price_history: `CREATE TABLE IF NOT EXISTS rc_express_price_history (
    history_id   INTEGER PRIMARY KEY AUTOINCREMENT,
    company_id   INTEGER NOT NULL REFERENCES rc_express_companies(company_id),
    old_price    REAL NOT NULL DEFAULT 0,
    new_price    REAL NOT NULL,
    effective_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
    operator     TEXT NOT NULL DEFAULT '',
    created_at   TEXT NOT NULL DEFAULT (datetime('now','localtime'))
  )`,
  rc_customer_carriers: `CREATE TABLE IF NOT EXISTS rc_customer_carriers (
    link_id       INTEGER PRIMARY KEY AUTOINCREMENT,
    customer_id   INTEGER NOT NULL REFERENCES customers(customer_id),
    customer_name TEXT NOT NULL DEFAULT '',
    carrier       TEXT NOT NULL DEFAULT '',
    current_price REAL NOT NULL DEFAULT 0,
    remark        TEXT NOT NULL DEFAULT '',
    is_deleted    INTEGER NOT NULL DEFAULT 0,
    created_at    TEXT NOT NULL DEFAULT (datetime('now','localtime')),
    updated_at    TEXT NOT NULL DEFAULT (datetime('now','localtime')),
    UNIQUE (customer_id, carrier)
  )`,
  rc_customer_price_history: `CREATE TABLE IF NOT EXISTS rc_customer_price_history (
    history_id   INTEGER PRIMARY KEY AUTOINCREMENT,
    link_id      INTEGER NOT NULL REFERENCES rc_customer_carriers(link_id),
    old_price    REAL NOT NULL DEFAULT 0,
    new_price    REAL NOT NULL,
    effective_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
    operator     TEXT NOT NULL DEFAULT '',
    created_at   TEXT NOT NULL DEFAULT (datetime('now','localtime'))
  )`,
  rc_recharge_records: `CREATE TABLE IF NOT EXISTS rc_recharge_records (
    record_id     INTEGER PRIMARY KEY AUTOINCREMENT,
    scope         TEXT NOT NULL CHECK(scope IN ('express','customer')),
    company_id    INTEGER,
    customer_id   INTEGER,
    link_id       INTEGER,
    carrier       TEXT NOT NULL DEFAULT '',
    company_name  TEXT NOT NULL DEFAULT '',
    customer_name TEXT NOT NULL DEFAULT '',
    amount        REAL NOT NULL,
    unit_price    REAL NOT NULL,
    waybill_count INTEGER NOT NULL,
    recharge_time TEXT NOT NULL DEFAULT '',
    image_blob    BLOB,
    image_mime    TEXT,
    image_name    TEXT NOT NULL DEFAULT '',
    remark        TEXT NOT NULL DEFAULT '',
    created_by    TEXT NOT NULL DEFAULT '',
    created_by_id INTEGER,
    is_deleted    INTEGER NOT NULL DEFAULT 0,
    deleted_at    TEXT,
    created_at    TEXT NOT NULL DEFAULT (datetime('now','localtime')),
    updated_at    TEXT NOT NULL DEFAULT (datetime('now','localtime'))
  )`,
  rc_label_issues: `CREATE TABLE IF NOT EXISTS rc_label_issues (
    issue_id      INTEGER PRIMARY KEY AUTOINCREMENT,
    customer_id   INTEGER NOT NULL REFERENCES customers(customer_id),
    link_id       INTEGER NOT NULL REFERENCES rc_customer_carriers(link_id),
    customer_name TEXT NOT NULL DEFAULT '',
    carrier       TEXT NOT NULL DEFAULT '',
    quantity      INTEGER NOT NULL,
    issue_time    TEXT NOT NULL DEFAULT '',
    remark        TEXT NOT NULL DEFAULT '',
    created_by    TEXT NOT NULL DEFAULT '',
    created_by_id INTEGER,
    is_deleted    INTEGER NOT NULL DEFAULT 0,
    deleted_at    TEXT,
    created_at    TEXT NOT NULL DEFAULT (datetime('now','localtime')),
    updated_at    TEXT NOT NULL DEFAULT (datetime('now','localtime'))
  )`,
};

const INDEXES = [
  'CREATE INDEX IF NOT EXISTS idx_rc_exp_ph_company ON rc_express_price_history(company_id, effective_at)',
  'CREATE INDEX IF NOT EXISTS idx_rc_cust_ph_link ON rc_customer_price_history(link_id, effective_at)',
  'CREATE INDEX IF NOT EXISTS idx_rc_rec_scope_time ON rc_recharge_records(scope, recharge_time)',
  'CREATE INDEX IF NOT EXISTS idx_rc_rec_company ON rc_recharge_records(company_id)',
  'CREATE INDEX IF NOT EXISTS idx_rc_rec_link ON rc_recharge_records(link_id)',
  'CREATE INDEX IF NOT EXISTS idx_rc_rec_customer ON rc_recharge_records(customer_id)',
  'CREATE INDEX IF NOT EXISTS idx_rc_issue_link ON rc_label_issues(link_id)',
  'CREATE INDEX IF NOT EXISTS idx_rc_issue_time ON rc_label_issues(issue_time)',
  // 按月对账：客户+快递分组 + 时间范围聚合（CASE WHEN 单次扫描）
  'CREATE INDEX IF NOT EXISTS idx_rc_rec_link_time ON rc_recharge_records(link_id, recharge_time)',
  'CREATE INDEX IF NOT EXISTS idx_rc_issue_link_time ON rc_label_issues(link_id, issue_time)',
];

function tableExists(db, name) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
}

function run(db, { verbose = false } = {}) {
  const log = (...a) => { if (verbose) console.log('[recharge-migrate]', ...a); };
  let changed = false;
  for (const [name, sql] of Object.entries(TABLES)) {
    if (!tableExists(db, name)) {
      db.exec(sql);
      log(`表 ${name} 已创建`);
      changed = true;
    }
  }
  for (const sql of INDEXES) db.exec(sql);
  if (!changed) log('充值记录相关表已存在，跳过');
  return { changed };
}

module.exports = { run, TABLES };
