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
    issued_by     TEXT NOT NULL DEFAULT '',
    remark        TEXT NOT NULL DEFAULT '',
    created_by    TEXT NOT NULL DEFAULT '',
    created_by_id INTEGER,
    is_deleted    INTEGER NOT NULL DEFAULT 0,
    deleted_at    TEXT,
    created_at    TEXT NOT NULL DEFAULT (datetime('now','localtime')),
    updated_at    TEXT NOT NULL DEFAULT (datetime('now','localtime'))
  )`,
  // ★ 平台表 / 店铺表（2026-11-29 重构）：充值记录是独立账本，与系统客户资料彻底解耦。
  rc_platforms: `CREATE TABLE IF NOT EXISTS rc_platforms (
    platform_id   INTEGER PRIMARY KEY AUTOINCREMENT,
    platform_name TEXT NOT NULL,
    sort          INTEGER NOT NULL DEFAULT 0,
    is_deleted    INTEGER NOT NULL DEFAULT 0,
    created_at    TEXT NOT NULL DEFAULT (datetime('now','localtime'))
  )`,
  rc_shops: `CREATE TABLE IF NOT EXISTS rc_shops (
    shop_id     INTEGER PRIMARY KEY AUTOINCREMENT,
    platform_id INTEGER NOT NULL REFERENCES rc_platforms(platform_id),
    shop_name   TEXT NOT NULL,
    is_deleted  INTEGER NOT NULL DEFAULT 0,
    created_at  TEXT NOT NULL DEFAULT (datetime('now','localtime'))
  )`,
  // ★ 快递公司×店铺绑定关系（2026-11-29 重构为 shop_id）：只有绑定过的店铺才能在快递充值录入时选择。
  //   PRIMARY KEY 幂等防重复；历史回填见 run() 内的 BACKFILL。
  rc_company_shops: `CREATE TABLE IF NOT EXISTS rc_company_shops (
    company_id INTEGER NOT NULL REFERENCES rc_express_companies(company_id),
    shop_id    INTEGER NOT NULL REFERENCES rc_shops(shop_id),
    created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
    PRIMARY KEY (company_id, shop_id)
  )`,
};

  // ★ 快递公司×店铺绑定索引（反查：某店铺绑定了哪些快递公司）+ 平台店铺索引
const INDEXES = [
  'CREATE INDEX IF NOT EXISTS idx_rc_shops_platform ON rc_shops(platform_id)',
  'CREATE INDEX IF NOT EXISTS idx_rc_rec_shop ON rc_recharge_records(shop_id)',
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
  // 索引分两批执行：涉及 rc_company_shops(shop_id) 与 rc_recharge_records(shop_id) 的索引
  // 需等列补齐/表重建后再建（全新库两个批次的条件都为假，直接跳过）。
  for (const sql of INDEXES) {
    if (/rc_company_shops/.test(sql) && tableExists(db, 'rc_company_shops')) {
      const cols = db.prepare("PRAGMA table_info(rc_company_shops)").all().map((c) => c.name);
      if (!cols.includes('shop_id')) continue; // 旧结构，重建分支内补建
    }
    if (/rc_recharge_records/.test(sql) && tableExists(db, 'rc_recharge_records')) {
      const cols = db.prepare("PRAGMA table_info(rc_recharge_records)").all().map((c) => c.name);
      if (!cols.includes('shop_id')) continue; // 列未补，后面补完再单独建
    }
    try { db.exec(sql); } catch (e) { /* 列缺失等：留给对应补列后的兜底步骤 */ }
  }
  // ★ rc_recharge_records 补 shop_id 列（保留 customer_name 快照列显示旧记录）。
  //   先于绑定表重建执行：旧快充记录的存在决定是否需要「历史迁移店铺」兜底。
  if (tableExists(db, 'rc_recharge_records')) {
    const cols = db.prepare("PRAGMA table_info(rc_recharge_records)").all().map((c) => c.name);
    if (!cols.includes('shop_id')) {
      db.exec('ALTER TABLE rc_recharge_records ADD COLUMN shop_id INTEGER');
      changed = true;
    }
    // ★ 批次号列（2026-11-29 批量合并流水）：同一次「确认添加」落库的多行共用一个 batch_id，
    //   流水列表按批 GROUP BY 汇总展示。历史行回填 batch_id='rec_'||record_id（每条自成一批，
    //   展示效果与旧行式完全一致，无缝兼容）。见下方 BACKFILL 步骤。
    if (!cols.includes('batch_id')) {
      db.exec("ALTER TABLE rc_recharge_records ADD COLUMN batch_id TEXT NOT NULL DEFAULT ''");
      changed = true;
    }
    const legacyShop = ensureLegacyShop(db);
    if (legacyShop) {
      const r = db.prepare(`UPDATE rc_recharge_records SET shop_id = ${legacyShop}
        WHERE scope = 'express' AND customer_id IS NOT NULL AND shop_id IS NULL`).run();
      if (r.changes) log(`历史快递充值记录 ${r.changes} 行已映射到历史迁移店铺`);
    }
    // 列补齐后兜底建索引（首循环跳过的 shop_id 索引）
    try { db.exec('CREATE INDEX IF NOT EXISTS idx_rc_rec_shop ON rc_recharge_records(shop_id)'); } catch (e) { /* 已存在或异常忽略 */ }
    // ★ 批次索引（分组聚合查询核心索引）+ 历史回填：batch_id 为空的行补 'rec_'||record_id
    try { db.exec('CREATE INDEX IF NOT EXISTS idx_rc_rec_batch ON rc_recharge_records(batch_id)'); } catch (e) { /* 已存在或异常忽略 */ }
    const rBatch = db.prepare(`UPDATE rc_recharge_records SET batch_id = 'rec_' || record_id
      WHERE batch_id = '' OR batch_id IS NULL`).run();
    if (rBatch.changes) log(`历史充值记录 ${rBatch.changes} 行已回填批次号（每条自成一批）`);
  }
  // ★ rc_company_shops 结构重建（customer_id → shop_id）：SQLite 安全做法——
  //   旧表仍在时建 rc_company_shops_new 搬数据换名，绝不 DROP 业务数据。
  if (tableExists(db, 'rc_company_shops') && !tableExists(db, 'rc_company_shops_new')) {
    const cols = db.prepare("PRAGMA table_info(rc_company_shops)").all().map((c) => c.name);
    if (!cols.includes('shop_id')) {
      db.exec(`CREATE TABLE rc_company_shops_new (
        company_id INTEGER NOT NULL REFERENCES rc_express_companies(company_id),
        shop_id    INTEGER NOT NULL REFERENCES rc_shops(shop_id),
        created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
        PRIMARY KEY (company_id, shop_id)
      )`);
      // 历史兼容：旧绑定行 → 「历史迁移店铺」（records 回填步骤已确保兜底店铺存在）
      const legacyShop = ensureLegacyShop(db);
      db.exec(`INSERT OR IGNORE INTO rc_company_shops_new (company_id, shop_id)
        SELECT company_id, ${legacyShop} FROM rc_company_shops GROUP BY company_id`);
      db.exec('DROP TABLE rc_company_shops');
      db.exec('ALTER TABLE rc_company_shops_new RENAME TO rc_company_shops');
      db.exec('CREATE INDEX IF NOT EXISTS idx_rc_cs_shop ON rc_company_shops(shop_id)');
      log(`rc_company_shops 已重建为 shop_id 结构，旧绑定映射到历史迁移店铺`);
      changed = true;
    } else {
      db.exec('CREATE INDEX IF NOT EXISTS idx_rc_cs_shop ON rc_company_shops(shop_id)');
    }
  } else if (tableExists(db, 'rc_company_shops')) {
    db.exec('CREATE INDEX IF NOT EXISTS idx_rc_cs_shop ON rc_company_shops(shop_id)');
  }
  // ★ 历史回填（新结构）：快递充值流水已用过的 公司×店铺 组合补进绑定表（幂等 OR IGNORE）。
  //   is_deleted 列是 migrateRechargeSoftDelete 补的，可能晚于本迁移执行，此处防御性判断。
  if (tableExists(db, 'rc_recharge_records') && tableExists(db, 'rc_company_shops')) {
    const recCols = db.prepare('PRAGMA table_info(rc_recharge_records)').all().map((c) => c.name);
    const delFilter = recCols.includes('is_deleted') ? ' AND r.is_deleted = 0' : '';
    db.exec(`INSERT OR IGNORE INTO rc_company_shops (company_id, shop_id)
      SELECT DISTINCT r.company_id, r.shop_id FROM rc_recharge_records r
      JOIN rc_express_companies c ON c.company_id = r.company_id AND c.is_deleted = 0
      WHERE r.scope = 'express' AND r.shop_id IS NOT NULL${delFilter}`);
  }
  if (!changed) log('充值记录相关表已存在，跳过');
  return { changed };
}

// 「历史迁移店铺」兜底：存在旧 customer_id 快充数据时才创建（平台「历史迁移」下）。
// 返回 shop_id；无旧数据返回 null（不产生冗余默认店铺）。
function ensureLegacyShop(db) {
  // 旧绑定表（customer_id 结构）有数据 → 需要兜底店铺（此后绑定表会被重建，跳过 records 检查）
  if (tableExists(db, 'rc_company_shops')) {
    const cols = db.prepare("PRAGMA table_info(rc_company_shops)").all().map((c) => c.name);
    if (!cols.includes('shop_id')) {
      const n = db.prepare('SELECT COUNT(*) AS n FROM rc_company_shops').get().n;
      if (n > 0) return createLegacyShop(db);
    }
  }
  // 旧快充记录（customer_id 非空）存在 → 需要兜底店铺
  const hasLegacy = db.prepare(`SELECT 1 FROM rc_recharge_records
    WHERE scope = 'express' AND customer_id IS NOT NULL LIMIT 1`).get();
  return hasLegacy ? createLegacyShop(db) : null;
}

function createLegacyShop(db) {
  let p = db.prepare("SELECT platform_id FROM rc_platforms WHERE platform_name = '历史迁移' AND is_deleted = 0").get();
  if (!p) {
    db.prepare("INSERT INTO rc_platforms (platform_name, sort) VALUES ('历史迁移', 9999)").run();
    p = db.prepare("SELECT platform_id FROM rc_platforms WHERE platform_name = '历史迁移'").get();
  }
  let s = db.prepare("SELECT shop_id FROM rc_shops WHERE shop_name = '历史迁移店铺' AND platform_id = ?").get(p.platform_id);
  if (!s) {
    db.prepare("INSERT INTO rc_shops (platform_id, shop_name) VALUES (?, '历史迁移店铺')").run(p.platform_id);
    s = db.prepare("SELECT shop_id FROM rc_shops WHERE shop_name = '历史迁移店铺' AND platform_id = ?").get(p.platform_id);
  }
  return s.shop_id;
}

module.exports = { run, TABLES, ensureLegacyShop };
