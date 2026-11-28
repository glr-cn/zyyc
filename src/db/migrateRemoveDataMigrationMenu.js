// ============================================================================
// 移除「数据迁移」菜单（2026-11-24）
// ----------------------------------------------------------------------------
// 背景：基础资料 → 数据迁移（data_migration, menu_id 407）本质是客户排序号
//       (customers.sort_order) 的一次性手动批量刷新工具。名单指纹 customers-sort-order-v1
//       早在 2026-11-17 已应用，排序数据已固化；日常排序改由客户管理页的分仓/全局排序完成。
//       功能前端页面、后端路由、迁移脚本均已移除，本迁移只清理菜单配置项。
//       只删 menus / role_menus 中该菜单行，不动任何业务数据（customers 等一律不碰）。
// 幂等：_erp_migrations fingerprint。
// ============================================================================
const FINGERPRINT_NAME = 'remove_data_migration_menu_20261124';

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
  const log = (...args) => { if (verbose) console.log('[remove-data-migration-menu]', ...args); };
  if (isApplied(db)) { log('已迁移过，跳过'); return { skipped: true, reason: 'fingerprint' }; }
  if (!tableExists(db, 'menus')) { markApplied(db); return { skipped: true, reason: 'no_menus' }; }

  const target = db.prepare("SELECT menu_id, menu_code, menu_name FROM menus WHERE menu_code='data_migration' OR menu_id=407").all();
  if (!target.length) { markApplied(db); return { skipped: true, reason: 'menu_missing' }; }
  const ids = target.map((r) => r.menu_id);
  const idPh = ids.map(() => '?').join(',');
  log('待删菜单:', target.map((r) => `${r.menu_code}(id=${r.menu_id},${r.menu_name})`).join(', '));

  // 前置防御：菜单排序（menu_sort）必须保留
  const keep = db.prepare("SELECT menu_id FROM menus WHERE menu_code='menu_sort' OR menu_id=408").get();
  if (!keep) throw new Error('保留项 menu_sort 不存在，中止删除以防误删');

  db.exec('BEGIN');
  try {
    let rmChanges = 0;
    if (tableExists(db, 'role_menus')) {
      try { rmChanges = db.prepare(`DELETE FROM role_menus WHERE menu_id IN (${idPh})`).run(...ids).changes; }
      catch (e) { log('删 role_menus 异常，忽略继续:', e.message); }
    }
    const info = db.prepare(`DELETE FROM menus WHERE menu_id IN (${idPh})`).run(...ids);
    log('DELETE menus 影响行数:', info.changes, 'role_menus 关联:', rmChanges);

    const left = db.prepare(`SELECT COUNT(*) c FROM menus WHERE menu_id IN (${idPh})`).get(...ids).c;
    if (left !== 0) throw new Error('目标菜单仍残留 ' + left + ' 条');
    const keepLeft = db.prepare("SELECT COUNT(*) c FROM menus WHERE menu_code='menu_sort' OR menu_id=408").get().c;
    if (!keepLeft) throw new Error('保留项 menu_sort 意外丢失，回滚');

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
