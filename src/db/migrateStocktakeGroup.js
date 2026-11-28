// migrateStocktakeGroup.js · 2026-11-26
//
// 把 menu_code='stocktake' 的 group_name 从 '仓内' 改为 '盘点单管理'，
// 让它在单据飞面板里独立成一个分组（和"导入分析"同级），菜单项文本保留
// '盘点单（百世WMS）'；同时 desc 字段清空（已由分组名承担描述）。
// ============================================================

const FINGERPRINT_NAME = 'stocktake_group_20261126';

function tableExists(db, name) {
  const r = db.prepare(
    "SELECT name FROM sqlite_master WHERE type='table' AND name=?"
  ).get(name);
  return !!r;
}

function isApplied(db) {
  if (!tableExists(db, '_erp_migrations')) return false;
  try {
    const r = db.prepare(
      "SELECT name FROM _erp_migrations WHERE name=?"
    ).get(FINGERPRINT_NAME);
    return !!r;
  } catch (e) {
    try {
      const r = db.prepare(
        "SELECT fingerprint FROM _erp_migrations WHERE fingerprint=?"
      ).get(FINGERPRINT_NAME);
      return !!r;
    } catch (_) { return false; }
  }
}

function markApplied(db) {
  if (!tableExists(db, '_erp_migrations')) return;
  try {
    db.prepare('INSERT OR IGNORE INTO _erp_migrations (name, applied_at) VALUES (?, ?)')
      .run(FINGERPRINT_NAME, new Date().toISOString());
  } catch (e) {
    try {
      db.prepare('INSERT OR IGNORE INTO _erp_migrations (fingerprint, applied_at) VALUES (?, ?)')
        .run(FINGERPRINT_NAME, new Date().toISOString());
    } catch (_) {}
  }
}

function run(db, { verbose = false } = {}) {
  const log = (...args) => { if (verbose) console.log('[stocktake-group]', ...args); };

  if (!tableExists(db, 'menus')) {
    log('menus 表不存在，跳过');
    return { changed: false };
  }

  if (isApplied(db)) {
    log('已应用过，跳过');
    return { changed: false };
  }

  const targetGroup = '盘点单管理';
  const before = db.prepare(
    "SELECT menu_id, group_name, [desc] FROM menus WHERE menu_code='stocktake'"
  ).get();
  if (!before) { log('⚠️ stocktake 不存在'); markApplied(db); return { changed: false }; }

  const info = db.prepare(
    "UPDATE menus SET group_name=?, [desc]=NULL WHERE menu_code='stocktake'"
  ).run(targetGroup);

  log(`✅ stocktake: group_name '${before.group_name}' → '${targetGroup}', desc null → null (${info.changes} row)`);
  markApplied(db);
  return { changed: info.changes > 0 };
}

module.exports = { run };
