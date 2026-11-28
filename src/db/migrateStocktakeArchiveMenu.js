// migrateStocktakeArchiveMenu.js · 2026-11-26
//
// 给「盘点单管理」分组加一条独立子菜单「归档记录」。
// parent_id=7（单据）、group_name='盘点单管理'、sort=65（紧跟盘点单 60）。
//
// 策略：先 INSERT 715（menu_id=715, menu_code=stocktake_archive）；
//       如果菜单已存在（幂等），跳过插入但保证 parent_id/group_name/sort 正确。
//
// ★ 2026-11-28 修复两处同类定时炸弹：
//   1) 原第 80 行 SQL 用双引号把 'stocktake' 当字符串（m.menu_code="stocktake"），
//      SQLite 把它当标识符 → "no such column: stocktake" → runMigrations() 中断。
//      改为参数绑定 WHERE m.menu_code=?。
//   2) 补授权时用硬编码 NEW_MENU_ID=715，若菜单实际 ID 不同会触发外键失败。
//      改为动态查真实 menu_id。任何异常只告警、绝不 throw。
//
// 运行入口：src/db/index.js
// ============================================================

const FINGERPRINT_NAME = 'stocktake_archive_menu_20261126';
const NEW_MENU_ID = 715;

function tableExists(db, name) {
  const r = db.prepare(
    "SELECT name FROM sqlite_master WHERE type='table' AND name=?"
  ).get(name);
  return !!r;
}

function isApplied(db) {
  if (!tableExists(db, '_erp_migrations')) return false;
  try {
    const r = db.prepare("SELECT name FROM _erp_migrations WHERE name=?").get(FINGERPRINT_NAME);
    return !!r;
  } catch (e) {
    try {
      const r = db.prepare("SELECT fingerprint FROM _erp_migrations WHERE fingerprint=?").get(FINGERPRINT_NAME);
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
    } catch (_) { /* 不同库 schema 兼容 */ }
  }
}

function run(c, opts = {}) {
  if (isApplied(c)) {
    if (opts.verbose) console.log(`[db-migrate] ${FINGERPRINT_NAME} 已应用，跳过`);
    return;
  }
  // 确保 tables 存在（空库首次 run 的保护；schema.sql 已含但迁移脚本顺序不保证）
  if (!tableExists(c, 'menus')) {
    if (opts.verbose) console.log('[db-migrate] menus 表不存在，跳过（schema 初始化后会自动加）');
    return;
  }

  // 1) 如果菜单已存在（旧顶级/旧父级），修正为正确 parent_id/group_name/sort
  const existing = c.prepare('SELECT menu_id, parent_id FROM menus WHERE menu_code=?').get('stocktake_archive');
  if (existing) {
    c.prepare(
      // ★ 2026-11-27 修正：排序必须是 65（盘点单60 → 旺店通WMS 62 → 盘点结果录入65）。
      //   此前误写 sort=60，导致「盘点结果录入」与百世并列且按 menu_id 排到旺店通前面。
      "UPDATE menus SET parent_id=7, group_name='盘点单管理', sort=65 WHERE menu_code='stocktake_archive'"
    ).run();
    if (opts.verbose) console.log(`[db-migrate] stocktake_archive 菜单已存在，修正 parent_id=7 / group_name=盘点单管理 / sort=65`);
  } else {
    c.prepare(
      `INSERT OR IGNORE INTO menus (menu_id, menu_code, parent_id, menu_name, path, icon, group_name, sort, is_built)
       VALUES (?, ?, 7, ?, 'stocktake_archive', ?, '盘点单管理', 65, 1)`
    ).run(NEW_MENU_ID, 'stocktake_archive', '盘点结果录入', '📋');
    if (opts.verbose) console.log(`[db-migrate] 新增 stocktake_archive 菜单 (menu_id=${NEW_MENU_ID})`);
  }

  // 2) 给所有已有 stocktake 菜单权限的角色，自动补 stocktake_archive 权限（按 menu_id 绑定）
  //    ★ 全部容错：任何异常只告警，绝不阻断 runMigrations()
  try {
    if (tableExists(c, 'role_menus')) {
      // 动态查 stocktake_archive 的真实 menu_id（不再硬编码 715）
      const archiveMenu = c.prepare('SELECT menu_id FROM menus WHERE menu_code=? LIMIT 1').get('stocktake_archive');
      if (archiveMenu) {
        // ★ 用参数绑定而非双引号字面量（双引号在 SQLite 里是标识符，会报 no such column）
        const roles = c.prepare(
          'SELECT DISTINCT rm.role_id FROM role_menus rm JOIN menus m ON m.menu_id=rm.menu_id WHERE m.menu_code=?'
        ).all('stocktake');
        const insertRm = c.prepare(
          'INSERT OR IGNORE INTO role_menus (role_id, menu_id) VALUES (?, ?)'
        );
        const validMenu = c.prepare('SELECT 1 FROM menus WHERE menu_id=?').get(archiveMenu.menu_id);
        if (validMenu) {
          // ★ 用 exec(BEGIN/COMMIT) 而非 c.transaction()——src/db 包装对象没有 transaction 方法
          c.exec('BEGIN');
          try {
            for (const r of roles) insertRm.run(r.role_id, archiveMenu.menu_id);
            c.exec('COMMIT');
          } catch (e) {
            try { c.exec('ROLLBACK'); } catch (e2) { /* ignore */ }
            throw e;
          }
          if (opts.verbose) console.log(`[db-migrate] 已给 ${roles.length} 个角色补 stocktake_archive 权限 (menu_id=${archiveMenu.menu_id})`);
        }
      } else if (opts.verbose) {
        console.log('[db-migrate] stocktake_archive 菜单不存在，跳过补授权');
      }
    }
  } catch (e) {
    console.warn('[db-migrate] stocktake_archive 补授权跳过（不影响整体迁移链）：', e.message);
  }

  markApplied(c);
}

module.exports = { run };
