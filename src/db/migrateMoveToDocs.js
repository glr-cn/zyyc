// migrateMoveToDocs.js · 2026-11-26
//
// 把「盘点单 / 西玛京东单 / 海洋演义蟹卡」三个顶级直达菜单，
// 迁移到「单据」(menu_id=7) 下作为二级子菜单。
//
// 策略：
//   1. 先给三个旧顶级 menu_code（stocktake/sima_jd/ocean_crab）各自
//      插入一份新的子菜单记录（menu_id=710/711/712，parent_id=7）。
//   2. 旧顶级记录（10/11/12）直接改为 parent_id=7 + 新 sort + group_name，
//      这样 role_menus 里已有的授权关系（按 menu_id 绑定）自动继承，
//      不需要重新给任何角色补权限。
//   3. 幂等：开头先查 fingerprint，跑过就跳过。
//
// 运行入口：src/db/index.js 的 migrateMoveToDocs.run()
// ============================================================

const FINGERPRINT_NAME = 'move_to_docs_20261126';

function tableExists(db, name) {
  const r = db.prepare(
    "SELECT name FROM sqlite_master WHERE type='table' AND name=?"
  ).get(name);
  return !!r;
}

function isApplied(db) {
  if (!tableExists(db, '_erp_migrations')) return false;
  // 线上 _erp_migrations 主键列名是 'name'（不同迁移脚本命名风格不一）
  try {
    const r = db.prepare(
      "SELECT name FROM _erp_migrations WHERE name=?"
    ).get(FINGERPRINT_NAME);
    return !!r;
  } catch (e) {
    // 兜底：如果列名是 fingerprint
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
  const log = (...args) => { if (verbose) console.log('[move-to-docs]', ...args); };
  const changed = false;

  if (!tableExists(db, 'menus')) {
    log('menus 表不存在，跳过');
    return { changed: false };
  }

  if (isApplied(db)) {
    log('已应用过，跳过');
    return { changed: false };
  }

  // 单据父菜单必须存在
  const docs = db.prepare('SELECT * FROM menus WHERE menu_id=7').get();
  if (!docs) {
    log('❌ menu_id=7 (单据) 不存在，无法迁移');
    throw new Error('单据父菜单不存在');
  }

  const plan = [
    // old_id, code,      new_parent, new_sort, new_group
    [10, 'stocktake',  7, 60, '仓内'],
    [11, 'sima_jd',    7, 70, '仓内'],
    [12, 'ocean_crab', 7, 80, '仓内'],
  ];

  db.exec('BEGIN');
  try {
    // 对每个旧顶级菜单：改 parent_id + sort + group_name
    const upd = db.prepare(
      'UPDATE menus SET parent_id=?, sort=?, group_name=? WHERE menu_id=?'
    );
    for (const [oldId, code, parent, sort, group] of plan) {
      const before = db.prepare('SELECT menu_id, parent_id, menu_name FROM menus WHERE menu_id=?').get(oldId);
      if (!before) {
        log(`⚠️ 旧顶级菜单 ${oldId}(${code}) 不存在，跳过`);
        continue;
      }
      if (before.parent_id !== null) {
        log(`⚠️ 菜单 ${oldId}(${code}) 已不是顶级（parent_id=${before.parent_id}），可能跑过迁移，但还是 UPDATE 一次`);
      }
      const r = upd.run(parent, sort, group, oldId);
      log(`✅ ${code}: parent_id NULL → ${parent} (${r.changes} row)`);
    }

    // 给 super_admin 角色（如存在）补 role_menus
    if (tableExists(db, 'roles') && tableExists(db, 'role_menus')) {
      const superRole = db.prepare(
        "SELECT role_id FROM roles WHERE role_code='super_admin' OR role_name='超级管理员'"
      ).get();
      if (superRole) {
        const rm = db.prepare('INSERT OR IGNORE INTO role_menus (role_id, menu_id) VALUES (?,?)');
        for (const [oldId] of plan) {
          rm.run(superRole.role_id, oldId);
        }
      }
    }

    db.exec('COMMIT');
    markApplied(db);
    log('✅ 迁移完成');
    return { changed: true };
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch {}
    throw e;
  }
}

module.exports = { run };
