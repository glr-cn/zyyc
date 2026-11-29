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
  // ★ 快递公司×店铺绑定关系（2026-11-29）：只有绑定过的店铺才能在快递充值录入时选择。
  //   PRIMARY KEY 幂等防重复；历史回填见 run() 内的 BACKFILL。
  rc_company_shops: `CREATE TABLE IF NOT EXISTS rc_company_shops (
    company_id INTEGER NOT NULL REFERENCES rc_express_companies(company_id),
    customer_id INTEGER NOT NULL REFERENCES customers(customer_id),
    created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
    PRIMARY KEY (company_id, customer_id)
  )`,
};

  // ★ 快递公司×店铺绑定索引（反查：某店铺绑定了哪些快递公司）
const INDEXES = [
  'CREATE INDEX IF NOT EXISTS idx_rc_cs_customer ON rc_company_shops(customer_id)',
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
  // ★ 历史回填：快递充值流水里已用过的 公司×店铺 组合一键补进绑定表（幂等 OR IGNORE），
  //   线上已有的批量记录涉及的店铺自动视为「已绑定」，财务无需重新维护即可继续录入。
  if (tableExists(db, 'rc_recharge_records') && tableExists(db, 'rc_company_shops')) {
    db.exec(`INSERT OR IGNORE INTO rc_company_shops (company_id, customer_id)
      SELECT DISTINCT r.company_id, r.customer_id FROM rc_recharge_records r
      JOIN rc_express_companies c ON c.company_id = r.company_id AND c.is_deleted = 0
      JOIN customers cu ON cu.customer_id = r.customer_id AND cu.is_deleted = 0
      WHERE r.scope = 'express' AND r.customer_id IS NOT NULL AND r.is_deleted = 0`);
  }
  if (!changed) log('充值记录相关表已存在，跳过');
  return { changed };
}

module.exports = { run, TABLES };
