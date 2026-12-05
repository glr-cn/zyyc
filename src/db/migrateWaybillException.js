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
// 2026-12-01：异常处理工作台 v2 —— 显式动作驱动状态机 + SLA + 留痕
const V2_FINGERPRINT_NAME = 'waybill_exception_module_20261201_v2';
// 2026-12-01：v3 —— 删除权限（创建人列），超管可删全部，其他人只能删自己创建的
const V3_FINGERPRINT_NAME = 'waybill_exception_module_20261201_v3_delete';
// 2026-12-02：v4 —— 派送状态列（客服导入「物流在途」原始表格）
const V4_FINGERPRINT_NAME = 'waybill_exception_module_20261202_v4_delivery_status';
// 2026-12-05：v5 —— 二次复核状态列（跟踪路由：拦截入库 / 换单补发）
const V5_FINGERPRINT_NAME = 'waybill_exception_module_20261205_v5_secondary_review';

const MAIN_SQL = `
CREATE TABLE IF NOT EXISTS waybill_exception (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  waybill_no       TEXT NOT NULL UNIQUE,             -- 快递单号（业务唯一键）
  ship_time        TEXT NOT NULL DEFAULT '',         -- 发货时间（客服导入）
  customer         TEXT NOT NULL DEFAULT '',         -- 客户
  warehouse        TEXT NOT NULL DEFAULT '',         -- 仓库
  carrier          TEXT NOT NULL DEFAULT '',         -- 快递公司
  delivery_status  TEXT NOT NULL DEFAULT '',         -- 派送状态（客服导入原始表格）
  inbound_no       TEXT NOT NULL DEFAULT '',         -- ASN 入库单号（仓库录入）
  status           TEXT NOT NULL DEFAULT '仓内拦截', -- 当前状态（calcStatus 计算 + 人工覆盖）
  sign_time        TEXT NOT NULL DEFAULT '',         -- 客户正常签收时间（客服跟进）
  sign_status      TEXT NOT NULL DEFAULT '',         -- 客户签收状态
  return_reg_no    TEXT NOT NULL DEFAULT '',         -- 退件登记号（冗余展示）
  return_sign_status TEXT NOT NULL DEFAULT '',       -- 退件签收状态
  return_sign_time TEXT NOT NULL DEFAULT '',         -- 退件签收时间
  exception_type   TEXT NOT NULL DEFAULT '',         -- 异常类型：未揽收/未中转（客服填）
  exception_reason TEXT NOT NULL DEFAULT '',         -- 异常原因：仓内拦截/仓外拦截/虚假路由（仓库填）
  registered_at    TEXT NOT NULL DEFAULT '',         -- 登记时间（客服录入时刻）
  sla_start_at     TEXT NOT NULL DEFAULT '',         -- SLA 起算时刻（仓库定原因时刻）
  sla_days         INTEGER NOT NULL DEFAULT 0,       -- 本次 SLA 天数：3/7
  finished_at      TEXT NOT NULL DEFAULT '',         -- 完结时刻（填关联单号时刻）
  reship_no        TEXT NOT NULL DEFAULT '',         -- 补发单号（虚假路由闭环）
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
function markAppliedV2(db) {
  ensureFingerprint(db);
  db.prepare("INSERT OR IGNORE INTO _erp_migrations (name, applied_at) VALUES (?, datetime('now','localtime'))")
    .run(V2_FINGERPRINT_NAME);
}
function isV2Applied(db) {
  ensureFingerprint(db);
  return !!db.prepare('SELECT 1 FROM _erp_migrations WHERE name=?').get(V2_FINGERPRINT_NAME);
}
function isV3Applied(db) {
  ensureFingerprint(db);
  return !!db.prepare('SELECT 1 FROM _erp_migrations WHERE name=?').get(V3_FINGERPRINT_NAME);
}
function markAppliedV3(db) {
  ensureFingerprint(db);
  db.prepare("INSERT OR IGNORE INTO _erp_migrations (name, applied_at) VALUES (?, datetime('now','localtime'))")
    .run(V3_FINGERPRINT_NAME);
}
function isV4Applied(db) {
  ensureFingerprint(db);
  return !!db.prepare('SELECT 1 FROM _erp_migrations WHERE name=?').get(V4_FINGERPRINT_NAME);
}
function markAppliedV4(db) {
  ensureFingerprint(db);
  db.prepare("INSERT OR IGNORE INTO _erp_migrations (name, applied_at) VALUES (?, datetime('now','localtime'))")
    .run(V4_FINGERPRINT_NAME);
}
function isV5Applied(db) {
  ensureFingerprint(db);
  return !!db.prepare('SELECT 1 FROM _erp_migrations WHERE name=?').get(V5_FINGERPRINT_NAME);
}
function markAppliedV5(db) {
  ensureFingerprint(db);
  db.prepare("INSERT OR IGNORE INTO _erp_migrations (name, applied_at) VALUES (?, datetime('now','localtime'))")
    .run(V5_FINGERPRINT_NAME);
}

// v2 新增字段（全部幂等 ALTER TABLE，不重建表、不丢数据）
const V2_COLUMNS = [
  "exception_type   TEXT NOT NULL DEFAULT ''",
  "exception_reason TEXT NOT NULL DEFAULT ''",
  "registered_at    TEXT NOT NULL DEFAULT ''",
  "sla_start_at     TEXT NOT NULL DEFAULT ''",
  "sla_days         INTEGER NOT NULL DEFAULT 0",
  "finished_at      TEXT NOT NULL DEFAULT ''",
  "reship_no        TEXT NOT NULL DEFAULT ''",
];

function runV2Migration(db, log) {
  if (isV2Applied(db)) { log('v2 迁移已应用过，跳过'); return; }
  try {
    for (const def of V2_COLUMNS) {
      const col = def.split(/\s+/)[0];
      if (!columnExists(db, 'waybill_exception', col)) {
        db.exec(`ALTER TABLE waybill_exception ADD COLUMN ${def}`);
        log('v2 新列已追加：' + col);
      }
    }
    // 旧数据状态映射（动作驱动状态机；历史行只迁移一次）
    const rows = db.prepare('SELECT id, status, return_sign_status, inbound_no, pending_wh, created_at, updated_at FROM waybill_exception').all();
    const map = db.prepare('UPDATE waybill_exception SET status=?, exception_reason=?, registered_at=?, sla_start_at=?, sla_days=?, finished_at=? WHERE id=?');
    let mapped = 0;
    for (const r of rows) {
      const old = String(r.status || '').trim();
      const retSign = String(r.return_sign_status || '').trim();
      let status = '', reason = '', slaDays = 0, finished = '', slaStart = '';
      if (old === '退件签收' || retSign.includes('签收')) {
        status = '退件入库'; finished = r.updated_at || '';
      } else if (old === '已入库' && String(r.inbound_no || '').trim()) {
        status = '已入库'; finished = r.updated_at || '';
      } else if (old === '客户正常签收' || old === '拦截失败') {
        status = old; finished = r.updated_at || ''; // 历史归档，保留原值只读
      } else if (old === '出仓拦截中') {
        status = '仓外拦截处理中'; reason = '仓外拦截'; slaDays = 7; slaStart = r.updated_at || '';
      } else if (old === '仓内拦截' && !String(r.inbound_no || '').trim()) {
        status = '仓内拦截处理中'; reason = '仓内拦截'; slaDays = 3; slaStart = r.updated_at || '';
      } else {
        status = '待仓库核实';
      }
      const registered = r.created_at || '';
      map.run(status, reason, registered, slaStart, slaDays, finished, r.id);
      mapped++;
    }
    log('v2 旧数据映射完成：' + mapped + ' 行');
    // 新索引
    try {
      db.exec('CREATE INDEX IF NOT EXISTS idx_we_finished ON waybill_exception(finished_at)');
      db.exec('CREATE INDEX IF NOT EXISTS idx_we_sla_start ON waybill_exception(sla_start_at)');
    } catch (e) { log('v2 索引跳过：' + e.message); }
    markAppliedV2(db);
  } catch (e) {
    console.warn('[waybill-exception] v2 迁移异常（已容错跳过）：', e.message);
    log('v2 迁移异常，已跳过：' + e.message);
  }
}

/**
 * v3 迁移：给主表加创建人列，用于「超管可删全部、其他人只能删自己创建的」权限校验。
 * 幂等 ALTER + 旧数据按 operator 姓名回填 users.user_id（找不到则不填，保持 0）。
 * 全程容错，失败不阻断迁移链。
 */
function runV3Migration(db, log) {
  if (isV3Applied(db)) { log('v3 迁移已应用过，跳过'); return; }
  try {
    const defs = [
      'created_by_id INTEGER NOT NULL DEFAULT 0',       // 创建人 user_id（删除权限判定）
      "created_by    TEXT NOT NULL DEFAULT ''",        // 创建人显示名（展示/审计）
    ];
    for (const def of defs) {
      const col = def.split(/\s+/)[0];
      if (!columnExists(db, 'waybill_exception', col)) {
        db.exec(`ALTER TABLE waybill_exception ADD COLUMN ${def}`);
        log('v3 新列已追加：' + col);
      }
    }
    // 旧数据回填：按最后操作人姓名关联 users 表的 user_id（历史数据近似归属）
    if (tableExists(db, 'users')) {
      const cols = db.prepare('PRAGMA table_info(users)').all().map(c => c.name);
      const idCol = cols.includes('user_id') ? 'user_id' : (cols.includes('id') ? 'id' : null);
      if (idCol) {
        const nameCol = cols.includes('display_name') ? 'display_name' : (cols.includes('username') ? 'username' : null);
        if (nameCol) {
          const r = db.prepare(
            `UPDATE waybill_exception SET created_by_id=(SELECT ${idCol} FROM users WHERE ${nameCol}=waybill_exception.operator LIMIT 1),
             created_by=operator
             WHERE created_by_id=0 AND operator<>''`
          ).run();
          log('v3 旧数据创建人回填：' + r.changes + ' 行');
        }
      }
    }
    try { db.exec('CREATE INDEX IF NOT EXISTS idx_we_created_by ON waybill_exception(created_by_id)'); }
    catch (e) { log('v3 索引跳过：' + e.message); }
    markAppliedV3(db);
  } catch (e) {
    console.warn('[waybill-exception] v3 迁移异常（已容错跳过）：', e.message);
    log('v3 迁移异常，已跳过：' + e.message);
  }
}

/**
 * v4 迁移：给主表加派送状态列（客服导入「物流在途」原始表格）。
 * 幂等 ALTER + 指纹标记；全程容错，失败不阻断迁移链。
 */
function runV4Migration(db, log) {
  if (isV4Applied(db)) { log('v4 迁移已应用过，跳过'); return; }
  try {
    if (!columnExists(db, 'waybill_exception', 'delivery_status')) {
      db.exec("ALTER TABLE waybill_exception ADD COLUMN delivery_status TEXT NOT NULL DEFAULT ''");
      log('v4 新列已追加：delivery_status');
    }
    markAppliedV4(db);
  } catch (e) {
    console.warn('[waybill-exception] v4 迁移异常（已容错跳过）：', e.message);
    log('v4 迁移异常，已跳过：' + e.message);
  }
}

/**
 * v5 迁移：给主表加二次复核状态列（跟踪路由卡专用）。
 * 幂等 ALTER + 指纹标记；全程容错，失败不阻断迁移链。
 */
function runV5Migration(db, log) {
  if (isV5Applied(db)) { log('v5 迁移已应用过，跳过'); return; }
  try {
    if (!columnExists(db, 'waybill_exception', 'secondary_review_status')) {
      db.exec("ALTER TABLE waybill_exception ADD COLUMN secondary_review_status TEXT NOT NULL DEFAULT ''");
      log('v5 新列已追加：secondary_review_status');
    }
    markAppliedV5(db);
  } catch (e) {
    console.warn('[waybill-exception] v5 迁移异常（已容错跳过）：', e.message);
    log('v5 迁移异常，已跳过：' + e.message);
  }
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

  // 3. v2 字段 + 旧数据映射（在菜单步骤之后，独立于旧指纹；失败不阻断迁移链）
  runV2Migration(db, log);

  // 4. v3 创建人列（删除权限判定），独立于 v2 指纹；失败不阻断迁移链
  runV3Migration(db, log);

  // 5. v4 派送状态列（客服导入「物流在途」原始表格），失败不阻断迁移链
  runV4Migration(db, log);

  // 6. v5 二次复核状态列（跟踪路由），失败不阻断迁移链
  runV5Migration(db, log);

  if (!changed) log('所有表已存在，无变更');
  return { changed };
}

module.exports = { run };
