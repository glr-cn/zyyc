// ============================================================================
// migrateCrabCards.js · 海洋演义蟹卡模块（2026-11-25）
// ----------------------------------------------------------------------------
// 新增顶级直达主菜单：ocean_crab
// ★ 2026-11-28 修复「定时炸弹」：原实现硬编码 menu_id=12，但线上该菜单
//   实际是 menu_id=712（由 seed.js 自动分配）。INSERT OR IGNORE 因 menu_code/path
//   唯一约束被吞掉后，menu_id=12 从未创建 → 后续给 role_menus 插 (role, 12) 时
//   触发外键失败，整个 runMigrations() 从这里静默中断，后面的迁移全不执行。
//   现改为动态查询真实 menu_id，且所有菜单/授权步骤都容错，绝不阻断迁移链。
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
  ship_date       TEXT NOT NULL DEFAULT '',        -- 发货日期（回传模板用；老数据兜底取 created_at）
  customer_no     TEXT NOT NULL DEFAULT '',        -- 客户单号（回传模板用；老数据为空）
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
    // 补列（幂等）：格子顺序 / 发货日期 / 客户单号（老库升级）
    const orderCols = [
      { name: 'grid_order',  ddl: "ALTER TABLE crab_card_orders ADD COLUMN grid_order TEXT NOT NULL DEFAULT ''" },
      { name: 'ship_date',   ddl: "ALTER TABLE crab_card_orders ADD COLUMN ship_date TEXT NOT NULL DEFAULT ''" },
      { name: 'customer_no', ddl: "ALTER TABLE crab_card_orders ADD COLUMN customer_no TEXT NOT NULL DEFAULT ''" },
    ];
    for (const col of orderCols) {
      if (!columnExists(db, 'crab_card_orders', col.name)) {
        db.exec(col.ddl);
        log(`crab_card_orders 补列 ${col.name}`);
        changed = true;
      }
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

  // --------------------------------------------------------------------------
  // 2. 菜单注册（顶级直达主菜单）
  //    ★ 全部包在 try/catch 里：菜单已经由 seed.js 建好、或表结构在任何环境
  //      下不完整，都只告警跳过，**绝不 throw** —— 这是迁移链不中断的关键。
  // --------------------------------------------------------------------------
  if (isApplied(db)) {
    log('菜单已注册过，跳过');
  } else {
    try {
      if (tableExists(db, 'menus')) {
        // ★ 动态查真实 menu_id：先按 path（用户明确要求），再按 menu_code 兜底
        let menuRow = db.prepare("SELECT menu_id FROM menus WHERE path='ocean_crab' LIMIT 1").get();
        if (!menuRow) {
          menuRow = db.prepare("SELECT menu_id FROM menus WHERE menu_code='ocean_crab' LIMIT 1").get();
        }

        if (!menuRow) {
          // 库里还没有该菜单 → 插入（menu_id 自增，绝不再硬编码 12）
          // path/menu_code 都有 UNIQUE 约束，INSERT OR IGNORE 幂等
          const menuIns = db.prepare(
            `INSERT OR IGNORE INTO menus (menu_code, parent_id, menu_name, path, icon, group_name, sort, is_built)
             VALUES (?,?,?,?,?,?,?,?)`
          );
          menuIns.run('ocean_crab', null, '海洋演义蟹卡', 'ocean_crab', '🦀', null, 13, 1);
          menuRow = db.prepare("SELECT menu_id FROM menus WHERE path='ocean_crab' LIMIT 1").get();
          if (!menuRow) {
            menuRow = db.prepare("SELECT menu_id FROM menus WHERE menu_code='ocean_crab' LIMIT 1").get();
          }
          log('menu: ocean_crab 已新建');
        } else {
          log('menu: ocean_crab 已存在，复用 menu_id=' + menuRow.menu_id);
        }

        // 3. 给超级管理员自动授权
        //    ★ 只有确认 menus 里存在该 menu_id 且 role_menus/roles 表齐全时才插入，
        //      从根源上杜绝 FOREIGN KEY constraint failed。
        if (menuRow && tableExists(db, 'role_menus') && tableExists(db, 'roles')) {
          const superRole = db.prepare(
            "SELECT role_id FROM roles WHERE role_code='super_admin' OR role_name='超级管理员' LIMIT 1"
          ).get();
          if (superRole) {
            // 再查一次保证 menu_id 确实存在（双重保险：即使上面的 INSERT 被吞也不误插）
            const valid = db.prepare('SELECT 1 FROM menus WHERE menu_id=?').get(menuRow.menu_id);
            if (valid) {
              const rmIns = db.prepare('INSERT OR IGNORE INTO role_menus (role_id, menu_id) VALUES (?,?)');
              const r1 = rmIns.run(superRole.role_id, menuRow.menu_id);
              log(`role_menus: ocean_crab=${r1.changes} (role_id=${superRole.role_id}, menu_id=${menuRow.menu_id})`);
            } else {
              log('role_menus: menu_id 校验未通过，跳过授权（不阻断迁移）');
            }
          } else {
            log('role_menus: 未找到超级管理员角色，跳过授权（不阻断迁移）');
          }
        }
      } else {
        log('menus 表不存在，跳过菜单注册（不阻断迁移）');
      }
      markApplied(db);
    } catch (e) {
      // ★ 关键：菜单/授权失败只告警，绝不 throw 到 runMigrations()
      console.warn('[crab-cards] 菜单注册/授权跳过（不影响本模块表结构与整体迁移链）：', e.message);
      log('菜单步骤异常，已跳过：' + e.message);
    }
  }

  if (!changed) log('所有表已存在，无变更');
  return { changed };
}

module.exports = { run };
