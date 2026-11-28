// ============================================================================
// migrateCrabCards.js · 海洋演义蟹卡模块（2026-11-25）
// ----------------------------------------------------------------------------
// 新增顶级直达主菜单：ocean_crab（menu_id=12）
// 新增表：
//   crab_card_inventory   蟹卡库存（卡号=溯源码唯一值）
//   crab_card_orders      从 Excel 导入的订单
//   crab_card_order_cards 订单-卡号分配关联
//   crab_card_archives    归档记录
// ============================================================================

const FINGERPRINT_NAME = 'crab_cards_module_20261125';

const INVENTORY_SQL = `
CREATE TABLE IF NOT EXISTS crab_card_inventory (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  card_no         TEXT NOT NULL UNIQUE,           -- 卡号（溯源码唯一值）
  product_code    TEXT NOT NULL DEFAULT '',        -- 货物代码
  product_name    TEXT NOT NULL DEFAULT '',        -- 货物名称
  status          TEXT NOT NULL DEFAULT 'available', -- available / assigned / archived
  assigned_to     INTEGER,                         -- 关联的 crab_card_order_cards.id（分配后回填）
  remark          TEXT,
  created_at      TEXT NOT NULL DEFAULT (datetime('now','localtime'))
)`;

const ORDERS_SQL = `
CREATE TABLE IF NOT EXISTS crab_card_orders (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  grid_order      TEXT NOT NULL DEFAULT '',        -- 格子顺序（SO01/SO02/SO03…，导入时按此排序）
  so_no           TEXT NOT NULL DEFAULT '',        -- SO单号
  carrier         TEXT NOT NULL DEFAULT '',        -- 承运商
  tracking_no     TEXT NOT NULL DEFAULT '',        -- 运单号
  product_code    TEXT NOT NULL DEFAULT '',        -- 货物代码
  product_name    TEXT NOT NULL DEFAULT '',        -- 货物名称
  expected_qty    INTEGER NOT NULL DEFAULT 0,      -- 预期出库数量
  assigned_qty    INTEGER NOT NULL DEFAULT 0,      -- 已分配卡号数量
  archived        INTEGER NOT NULL DEFAULT 0,      -- 0=未归档 1=已归档
  archive_id      INTEGER,                         -- 归档后关联 crab_card_archives.id
  created_at      TEXT NOT NULL DEFAULT (datetime('now','localtime'))
)`;

const ORDER_CARDS_SQL = `
CREATE TABLE IF NOT EXISTS crab_card_order_cards (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id        INTEGER NOT NULL,                -- 关联 crab_card_orders.id
  inventory_id    INTEGER NOT NULL,                -- 关联 crab_card_inventory.id
  card_no         TEXT NOT NULL,                   -- 冗余卡号（方便查询）
  sort_idx        INTEGER NOT NULL DEFAULT 0,      -- 导入顺序（分配时有序排号依据）
  archived        INTEGER NOT NULL DEFAULT 0,
  archive_id      INTEGER,
  created_at      TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  FOREIGN KEY (order_id) REFERENCES crab_card_orders(id),
  FOREIGN KEY (inventory_id) REFERENCES crab_card_inventory(id)
)`;

const ARCHIVES_SQL = `
CREATE TABLE IF NOT EXISTS crab_card_archives (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  archive_name    TEXT NOT NULL DEFAULT '',        -- 归档名称（导出文件名：蟹卡-WMS-YYYY-MM-DD HH:MM:DD 订单数量）
  operator        TEXT NOT NULL DEFAULT '',        -- 归档人
  operator_id     INTEGER,
  order_count     INTEGER NOT NULL DEFAULT 0,     -- 本次归档订单数
  card_count      INTEGER NOT NULL DEFAULT 0,      -- 本次归档卡数
  created_at      TEXT NOT NULL DEFAULT (datetime('now','localtime'))
)`;

function tableExists(db, name) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
}
function columnExists(db, table, column) {
  return !!db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === column);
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
  const log = (...args) => { if (verbose) console.log('[crab-cards]', ...args); };
  let changed = false;

  // 1. 建 4 张业务表
  if (!tableExists(db, 'crab_card_inventory')) {
    db.exec(INVENTORY_SQL);
    log('crab_card_inventory 表已创建');
    changed = true;
  } else {
    // 补列（幂等）
    const extraCols = [
      { name: 'remark', ddl: "ALTER TABLE crab_card_inventory ADD COLUMN remark TEXT" },
    ];
    for (const col of extraCols) {
      if (!columnExists(db, 'crab_card_inventory', col.name)) {
        db.exec(col.ddl);
        log(`crab_card_inventory 补列 ${col.name}`);
        changed = true;
      }
    }
  }

  if (!tableExists(db, 'crab_card_orders')) {
    db.exec(ORDERS_SQL);
    log('crab_card_orders 表已创建');
    changed = true;
  } else {
    // 补列（幂等）：格子顺序（老库升级）
    if (!columnExists(db, 'crab_card_orders', 'grid_order')) {
      db.exec("ALTER TABLE crab_card_orders ADD COLUMN grid_order TEXT NOT NULL DEFAULT ''");
      log('crab_card_orders 补列 grid_order');
      changed = true;
    }
  }
  if (!tableExists(db, 'crab_card_order_cards')) {
    db.exec(ORDER_CARDS_SQL);
    log('crab_card_order_cards 表已创建');
    changed = true;
  }
  if (!tableExists(db, 'crab_card_archives')) {
    db.exec(ARCHIVES_SQL);
    log('crab_card_archives 表已创建');
    changed = true;
  }

  // 2. 菜单注册（顶级直达主菜单，menu_id=12）
  if (tableExists(db, 'menus') && !isApplied(db)) {
    db.exec('BEGIN');
    try {
      const menuIns = db.prepare(
        `INSERT OR IGNORE INTO menus (menu_id, menu_code, parent_id, menu_name, path, icon, group_name, sort, is_built)
         VALUES (?,?,?,?,?,?,?,?,?)`
      );
      const m1 = menuIns.run(12, 'ocean_crab', null, '海洋演义蟹卡', 'ocean_crab',
        '🦀', null, 13, 1);
      log(`menu: ocean_crab=${m1.changes}`);

      // 3. 给超级管理员自动授权
      if (tableExists(db, 'role_menus') && tableExists(db, 'roles')) {
        const superRole = db.prepare(
          "SELECT role_id FROM roles WHERE role_code='super_admin' OR role_name='超级管理员'"
        ).get();
        if (superRole) {
          const rmIns = db.prepare('INSERT OR IGNORE INTO role_menus (role_id, menu_id) VALUES (?,?)');
          const r1 = rmIns.run(superRole.role_id, 12);
          log(`role_menus: ocean_crab=${r1.changes} (role_id=${superRole.role_id})`);
        }
      }

      db.exec('COMMIT');
      markApplied(db);
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch {}
      throw e;
    }
  } else if (isApplied(db)) {
    log('菜单已注册过，跳过');
  }

  if (!changed) log('所有表已存在，无变更');
  return { changed };
}

module.exports = { run };
