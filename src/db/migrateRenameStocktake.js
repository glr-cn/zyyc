// migrateRenameStocktake.js · 2026-11-26
//
// 需求：盘点单菜单名改为「盘点单（百世WMS）」，飞面板加描述「盘点单管理」。
// 同时给 menus 表加 desc 列（供前端 tooltip / 小字描述）。
//
// 幂等：指纹 'rename_stocktake_20261126' 防重复。
// ============================================================

const FINGERPRINT_NAME = 'rename_stocktake_20261126';

function tableExists(db, name) {
  const r = db.prepare(
    "SELECT name FROM sqlite_master WHERE type='table' AND name=?"
  ).get(name);
  return !!r;
}

function columnExists(db, table, col) {
  try {
    const cols = db.prepare(`PRAGMA table_info(${table})`).all();
    return cols.some((c) => c.name === col);
  } catch (_) { return false; }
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
  const log = (...args) => { if (verbose) console.log('[rename-stocktake]', ...args); };

  if (!tableExists(db, 'menus')) {
    log('menus 表不存在，跳过');
    return { changed: false };
  }

  if (isApplied(db)) {
    log('已应用过，跳过');
    return { changed: false };
  }

  // 1. desc 列不存在就加
  let schemaChanged = false;
  if (!columnExists(db, 'menus', 'desc')) {
    db.exec('ALTER TABLE menus ADD COLUMN desc TEXT DEFAULT NULL');
    log('✅ menus.desc 列已添加');
    schemaChanged = true;
  }

  // 2. 改名 + 描述
  const targetName = '盘点单（百世WMS）';
  const targetDesc = '盘点单管理';
  const code = 'stocktake';

  const before = db.prepare(
    "SELECT menu_id, menu_name, desc FROM menus WHERE menu_code=?"
  ).get(code);
  if (!before) {
    log('⚠️ menu_code=stocktake 不存在，跳过');
    markApplied(db);
    return { changed: schemaChanged };
  }

  let rowChanged = false;
  const updates = {};
  if (before.menu_name !== targetName) { updates.menu_name = targetName; }
  if (before.desc !== targetDesc) { updates.desc = targetDesc; }

  if (Object.keys(updates).length) {
    const set = Object.keys(updates).map((k) => `${k}=?`).join(', ');
    const values = Object.values(updates);
    values.push(code);
    const info = db.prepare(
      `UPDATE menus SET ${set} WHERE menu_code=?`
    ).run(...values);
    log(`✅ ${code}: ${JSON.stringify(updates)} (${info.changes} row)`);
    rowChanged = info.changes > 0;
  } else {
    log(`${code}: 已是目标值，无需更新`);
  }

  markApplied(db);
  return { changed: schemaChanged || rowChanged };
}

module.exports = { run };
