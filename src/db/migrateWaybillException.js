// ============================================================================
// migrateWaybillException.js · 面单异常模块（2026-11-30）
// ----------------------------------------------------------------------------
// 顶级直达菜单：waybill_exception（面单异常）
// 业务唯一键：快递单号 waybill_no（幂等 upsert，不重复建行）
// 新增表：
//   waybill_exception      实时合并主表（客服/仓库/退货三方数据合并）
//   waybill_return_reg     退件登记（关联出仓拦截单号，形成退件签收闭环）
//   waybill_exception_log  操作留痕（状态/入库单号/退件登记号/操作人/时间）
// 菜单注册全部容错，绝不阻断迁移链（参考 migrateCrabCards.js 教训）。
// ============================================================================

const FINGERPRINT_NAME = 'waybill_exception_module_20261130';

const MAIN_SQL = `
CREATE TABLE IF NOT EXISTS waybill_exception (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  waybill_no       TEXT NOT NULL UNIQUE,             -- 快递单号（业务唯一键）
  ship_time        TEXT NOT NULL DEFAULT '',         -- 发货时间（客服导入）
  customer         TEXT NOT NULL DEFAULT '',         -- 客户
  warehouse        TEXT NOT NULL DEFAULT '',         -- 仓库
  carrier          TEXT NOT NULL DEFAULT '',         -- 快递公司
  inbound_no       TEXT NOT NULL DEFAULT '',         -- ASN 入库单号（仓库录入）
  status           TEXT NOT NULL DEFAULT '仓内拦截', -- 当前状态（calcStatus 计算 + 人工覆盖）
  sign_time        TEXT NOT NULL DEFAULT '',         -- 客户正常签收时间（客服跟进）
  sign_status      TEXT NOT NULL DEFAULT '',         -- 客户签收状态
  return_reg_no    TEXT NOT NULL DEFAULT '',         -- 退件登记号（冗余展示）
  return_sign_status TEXT NOT NULL DEFAULT '',       -- 退件签收状态
  return_sign_time TEXT NOT NULL DEFAULT '',         -- 退件签收时间
  pending_wh       INTEGER NOT NULL DEFAULT 0,       -- 1=未匹配仓库登记，待仓库处理
  remark           TEXT NOT NULL DEFAULT '',         -- 备注
  operator         TEXT NOT NULL DEFAULT '',         -- 最后操作人
  operator_role    TEXT NOT NULL DEFAULT '',         -- 最后操作角色（客服/仓库/退货）
  created_at       TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  updated_at       TEXT NOT NULL DEFAULT (datetime('now','localtime'))
)`;

const RETURN_SQL = `
CREATE TABLE IF NOT EXISTS waybill_return_reg (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  reg_no           TEXT NOT NULL UNIQUE,             -- 退件登记号（生成，如 TJ-YYYYMMDD-XXXX）
  waybill_no       TEXT NOT NULL,                    -- 关联出仓拦截的快递单号
  sign_status      TEXT NOT NULL DEFAULT '待签收',   -- 退件签收状态
  sign_time        TEXT NOT NULL DEFAULT '',         -- 签收时间
  remark           TEXT NOT NULL DEFAULT '',
  operator         TEXT NOT NULL DEFAULT '',
  created_at       TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  updated_at       TEXT NOT NULL DEFAULT (datetime('now','localtime'))
)`;

const LOG_SQL = `
CREATE TABLE IF NOT EXISTS waybill_exception_log (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  waybill_no       TEXT NOT NULL,
  action           TEXT NOT NULL DEFAULT '',         -- import/warehouse_entry/status_change/return_register/batch_edit/manual_edit
  field            TEXT NOT NULL DEFAULT '',
  old_value        TEXT NOT NULL DEFAULT '',
  new_value        TEXT NOT NULL DEFAULT '',
  operator         TEXT NOT NULL DEFAULT '',
  operator_role    TEXT NOT NULL DEFAULT '',
  created_at       TEXT NOT NULL DEFAULT (datetime('now','localtime'))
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
  const log = (...args) => { if (verbose) console.log('[waybill-exception]', ...args); };
  let changed = false;

  // 1. 建 3 张业务表
  for (const [name, sql] of [['waybill_exception', MAIN_SQL], ['waybill_return_reg', RETURN_SQL], ['waybill_exception_log', LOG_SQL]]) {
    if (!tableExists(db, name)) {
      db.exec(sql);
      log(name + ' 表已创建');
      changed = true;
    }
  }
  // 索引（幂等）
  try {
    db.exec('CREATE INDEX IF NOT EXISTS idx_we_status ON waybill_exception(status)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_we_updated ON waybill_exception(updated_at)');
    db.exec('CREATE INDEX IF NOT EXISTS idx_wel_waybill ON waybill_exception_log(waybill_no)');
  } catch (e) { log('索引跳过：' + e.message); }

  // 2. 菜单注册 + 超管授权（全部容错）
  if (isApplied(db)) {
    log('菜单已注册过，跳过');
  } else {
    try {
      if (tableExists(db, 'menus')) {
        let menuRow = db.prepare("SELECT menu_id FROM menus WHERE path='waybill_exception' LIMIT 1").get();
        if (!menuRow) menuRow = db.prepare("SELECT menu_id FROM menus WHERE menu_code='waybill_exception' LIMIT 1").get();
        if (!menuRow) {
          const menuIns = db.prepare(
            `INSERT OR IGNORE INTO menus (menu_code, parent_id, menu_name, path, icon, group_name, sort, is_built)
             VALUES (?,?,?,?,?,?,?,?)`
          );
          menuIns.run('waybill_exception', null, '面单异常', 'waybill_exception', '📋', null, 14, 1);
          menuRow = db.prepare("SELECT menu_id FROM menus WHERE path='waybill_exception' LIMIT 1").get();
          if (!menuRow) menuRow = db.prepare("SELECT menu_id FROM menus WHERE menu_code='waybill_exception' LIMIT 1").get();
          log('menu: waybill_exception 已新建');
        } else {
          log('menu: waybill_exception 已存在，复用 menu_id=' + menuRow.menu_id);
        }
        if (menuRow && tableExists(db, 'role_menus') && tableExists(db, 'roles')) {
          const superRole = db.prepare(
            "SELECT role_id FROM roles WHERE role_code='super_admin' OR role_name='超级管理员' LIMIT 1"
          ).get();
          const adminRole = db.prepare("SELECT role_id FROM roles WHERE role_code='admin' LIMIT 1").get();
          for (const role of [superRole, adminRole]) {
            if (role) {
              const valid = db.prepare('SELECT 1 FROM menus WHERE menu_id=?').get(menuRow.menu_id);
              if (valid) {
                const r = db.prepare('INSERT OR IGNORE INTO role_menus (role_id, menu_id) VALUES (?,?)').run(role.role_id, menuRow.menu_id);
                log(`role_menus: waybill_exception role=${role.role_id} changes=${r.changes}`);
              }
            }
          }
        }
      } else {
        log('menus 表不存在，跳过菜单注册');
      }
      markApplied(db);
    } catch (e) {
      console.warn('[waybill-exception] 菜单注册/授权跳过：', e.message);
      log('菜单步骤异常，已跳过：' + e.message);
    }
  }

  if (!changed) log('所有表已存在，无变更');
  return { changed };
}

module.exports = { run };
