// ============================================================================
// 移除「退货工时」独立二级菜单（2026-11-25）
// ----------------------------------------------------------------------------
// 背景：退货工时最初（v120）做成独立二级菜单 wh_return（menu_id 506，权限码 wh_return），
//       项目仅「退货整理」、单位「包裹」。
//       2026-11-25 用户口径变更：「退货工时是以仓库的维度进行（把他当做一个仓库），
//       取消每个仓库的退货组统计数量及看板」——即退货回归仓库维度：
//       ① 录入回归四仓工时页的顶部 Tabs（开元仓页 = 退货归属仓）；
//       ② 权限跟随开元仓 wh_ky，不再用独立菜单；
//       ③ 经营看板不再单列「退货组」区块。
// 本迁移只清理菜单配置（menus/role_menus 中的 wh_return 行），不动 work_hours 业务数据。
// 幂等：_erp_migrations fingerprint（remove_return_menu_20261125）。
// ============================================================================
const FINGERPRINT_NAME = 'remove_return_menu_20261125';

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
  const log = (...args) => { if (verbose) console.log('[remove-return-menu]', ...args); };
  if (isApplied(db)) { log('已迁移过，跳过'); return { skipped: true, reason: 'fingerprint' }; }
  if (!tableExists(db, 'menus')) { markApplied(db); return { skipped: true, reason: 'no_menus' }; }

  const target = db.prepare("SELECT menu_id, menu_code, menu_name FROM menus WHERE menu_code='wh_return' OR menu_id=506").all();
  if (!target.length) { markApplied(db); return { skipped: true, reason: 'menu_missing' }; }
  const ids = target.map((r) => r.menu_id);
  const idPh = ids.map(() => '?').join(',');
  log('待删菜单:', target.map((r) => `${r.menu_code}(id=${r.menu_id},${r.menu_name})`).join(', '));

  // 前置防御：开元仓工时菜单（wh_ky, 504）必须存在——退货工时权限已并入它
  const keep = db.prepare("SELECT menu_id FROM menus WHERE menu_code='wh_ky' OR menu_id=504").get();
  if (!keep) throw new Error('保留项 wh_ky(504) 不存在，中止删除以防误删');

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
    const keepLeft = db.prepare("SELECT COUNT(*) c FROM menus WHERE menu_code='wh_ky' OR menu_id=504").get().c;
    if (!keepLeft) throw new Error('保留项 wh_ky 意外丢失，回滚');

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
