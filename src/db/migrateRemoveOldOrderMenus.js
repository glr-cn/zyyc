// ============================================================================
// 移除旧订单菜单：订单导入(order_import,702) + 订单查询/数据看板(order_dashboard,703)
// （2026-11-22）
// ----------------------------------------------------------------------------
// 背景：单据模块下「订单导入(旧)」与「订单查询(原数据看板)」已无用（共用
//       orders-module.js），保留「订单导入(新)」oih_import(704)。
//       本迁移只删除 menus / role_menus 中的这两条菜单配置行，不动任何业务数据
//       （orders / oih_rows / customers 等一律不碰），后端路由与页面文件保留，
//       仅从 UI 移除入口，可随时回滚。
// 幂等：_erp_migrations fingerprint。
// ============================================================================

const FINGERPRINT_NAME = 'remove_old_order_menus_20261122';

// 目标菜单：menu_code 为准（比 menu_id 更稳），同时兼容存量 menu_id 702/703
const REMOVE_MENU_CODES = ['order_import', 'order_dashboard'];

function tableExists(db, name) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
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
  const log = (...args) => { if (verbose) console.log('[remove-old-order-menus]', ...args); };
  if (isApplied(db)) { log('已迁移过，跳过'); return { skipped: true, reason: 'fingerprint' }; }

  if (!tableExists(db, 'menus')) { markApplied(db); return { skipped: true, reason: 'no_menus' }; }

  const ph = REMOVE_MENU_CODES.map(() => '?').join(',');
  const targets = db.prepare(`SELECT menu_id, menu_code, menu_name FROM menus WHERE menu_code IN (${ph}) OR menu_id IN (702,703)`)
    .all(...REMOVE_MENU_CODES);
  if (!targets.length) { markApplied(db); return { skipped: true, reason: 'menus_missing' }; }
  const ids = targets.map((r) => r.menu_id);
  const idPh = ids.map(() => '?').join(',');
  log('待删菜单:', targets.map((r) => `${r.menu_code}(id=${r.menu_id},${r.menu_name})`).join(', '));

  // 前置防御：确认 oih_import（订单导入新）仍在，绝不能误删保留项
  const keep = db.prepare("SELECT menu_id FROM menus WHERE menu_code='oih_import' OR menu_id=704").get();
  if (!keep) throw new Error('保留项 oih_import 不存在，中止删除以防误删');

  db.exec('BEGIN');
  try {
    let rmChanges = 0;
    if (tableExists(db, 'role_menus')) {
      try { rmChanges = db.prepare(`DELETE FROM role_menus WHERE menu_id IN (${idPh})`).run(...ids).changes; }
      catch (e) { log('删 role_menus 异常，忽略继续:', e.message); }
    }
    const info = db.prepare(`DELETE FROM menus WHERE menu_id IN (${idPh})`).run(...ids);
    log('DELETE menus 影响行数:', info.changes, 'role_menus 关联:', rmChanges);

    // 验证：目标菜单全部消失，保留项仍在
    const left = db.prepare(`SELECT COUNT(*) c FROM menus WHERE menu_id IN (${idPh})`).get(...ids).c;
    if (left !== 0) throw new Error('目标菜单仍残留 ' + left + ' 条');
    const keepLeft = db.prepare("SELECT COUNT(*) c FROM menus WHERE menu_code='oih_import' OR menu_id=704").get().c;
    if (!keepLeft) throw new Error('保留项 oih_import 意外丢失，回滚');

    markApplied(db);
    db.exec('COMMIT');
    log('迁移完成');
    return { skipped: false, removed: info.changes, rmChanges, ids };
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch (e) {}
    log('ROLLBACK 原因:', err.message);
    throw err;
  }
}

module.exports = { run, isApplied };
