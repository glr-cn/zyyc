// migrateAddStocktakeWdt.js · 2026-11-26（2026-11-28 重写为 CommonJS）
//
// 给「盘点单管理」分组加第二条子菜单「盘点单（旺店通WMS）」
// 复用 stocktake.js 的完整逻辑（前端 page path 独立、后端路由共用 /stocktakes）
// fingerprint: stocktake_wdt_menu_20261126
//
// ★ 2026-11-28 修复「第四个定时炸弹」：
//   原文件是 ESM（import/export），却被 src/db/index.js 用 require() 调用，
//   且 import 了一个根本不存在的 '../utils/db.js'（仓库里没有 src/utils/db.js），
//   导致 `require('./migrateAddStocktakeWdt')` 直接 ERR_MODULE_NOT_FOUND，
//   runMigrations() 在此静默中断，后续迁移（含 migrateOihPurge）全不执行。
//
//   现重写为与本目录其他迁移一致的 CommonJS 风格：
//     · module.exports = { run }，签名 run(db, { verbose })
//     · 使用传入的 db 句柄（不自己开新连接、不关别人的连接）
//     · 有 fingerprint 幂等机制
//     · 菜单 ID 动态分配（不硬编码），权限校验防外键失败
//     · 任何异常只告警、绝不 throw 到 runMigrations()
// ============================================================

const FINGERPRINT_NAME = 'stocktake_wdt_menu_20261126';

function tableExists(db, name) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
}

function isApplied(db) {
  if (!tableExists(db, '_erp_migrations')) return false;
  try {
    return !!db.prepare('SELECT 1 FROM _erp_migrations WHERE name=?').get(FINGERPRINT_NAME);
  } catch (e) {
    try {
      return !!db.prepare('SELECT 1 FROM _erp_migrations WHERE fingerprint=?').get(FINGERPRINT_NAME);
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

function run(db, opts = {}) {
  const log = (...a) => { if (opts.verbose) console.log('[db-migrate]', ...a); };

  if (isApplied(db)) { log(FINGERPRINT_NAME + ' 已应用，跳过'); return; }
  if (!tableExists(db, 'menus')) { log('menus 表不存在，跳过'); return; }

  const MENU_CODE = 'stocktake_wdt';
  const MENU_NAME = '盘点单（旺店通WMS）';
  const GROUP = '盘点单管理';
  const SORT = 62;  // 在 stocktake(60) 和 stocktake_archive(65) 之间

  try {
    // 1) 单据父菜单：按 menu_code 动态查（不硬编码 7）
    const docs = db.prepare("SELECT menu_id FROM menus WHERE menu_code='docs' LIMIT 1").get()
      || db.prepare('SELECT menu_id FROM menus WHERE menu_id=7 LIMIT 1').get();
    const docsId = docs ? Number(docs.menu_id) : null;

    // 2) 找到当前最大 menu_id，避免冲突
    const max = db.prepare('SELECT COALESCE(MAX(menu_id), 0) m FROM menus').get().m;
    const NEW_MENU_ID = Math.max(800, Number(max) + 10);

    const existing = db.prepare('SELECT menu_id FROM menus WHERE menu_code=?').get(MENU_CODE);
    let actualId;
    if (existing) {
      actualId = Number(existing.menu_id);
      const r = db.prepare('UPDATE menus SET menu_name=?, group_name=?, sort=? WHERE menu_code=?')
        .run(MENU_NAME, GROUP, SORT, MENU_CODE);
      log(`stocktake_wdt 菜单已存在，修正 menu_name=${MENU_NAME} / sort=${SORT}（${r.changes} 行）`);
    } else {
      // ★ path 必须唯一且等于 menu_code：原 ESM 版写死 path='stocktake'，
      //   与已有菜单 710(path=stocktake) 触发 UNIQUE 冲突；且前端 _page_loader.js
      //   是按 stocktake_wdt 这个 page key 加载脚本的，path 本就该是 stocktake_wdt。
      db.prepare(`
        INSERT INTO menus (menu_id, menu_code, parent_id, menu_name, path, icon, group_name, sort, is_built)
        VALUES (?, ?, ?, ?, ?, '📋', ?, ?, 1)
      `).run(NEW_MENU_ID, MENU_CODE, docsId, MENU_NAME, MENU_CODE, GROUP, SORT);
      actualId = NEW_MENU_ID;
      log(`新增 stocktake_wdt 菜单 (menu_id=${actualId}, path=${MENU_CODE}, sort=${SORT})`);
    }

    // 3) 给所有已有 stocktake / stocktake_archive 权限的角色补 stocktake_wdt 权限
    if (tableExists(db, 'role_menus') && tableExists(db, 'roles')) {
      const validMenu = db.prepare('SELECT 1 FROM menus WHERE menu_id=?').get(actualId);
      if (validMenu) {
        const roles = db.prepare(`
          SELECT DISTINCT rm.role_id FROM role_menus rm
          JOIN menus m ON m.menu_id = rm.menu_id
          WHERE m.menu_code IN ('stocktake', 'stocktake_archive')
        `).all();
        db.exec('BEGIN');
        try {
          const ins = db.prepare('INSERT OR IGNORE INTO role_menus (role_id, menu_id) VALUES (?, ?)');
          let added = 0;
          for (const r of roles) added += (Number(ins.run(r.role_id, actualId).changes) || 0);
          db.exec('COMMIT');
          log(`已给 ${roles.length} 个角色补 stocktake_wdt 权限（新增 ${added} 条）`);
        } catch (e) {
          try { db.exec('ROLLBACK'); } catch (e2) { /* ignore */ }
          throw e;
        }
      }
    }

    markApplied(db);
  } catch (e) {
    // ★ 任何异常只告警，绝不 throw 到 runMigrations()
    console.warn('[db-migrate] stocktake_wdt 迁移异常，已跳过（不影响整体迁移链）：', e.message);
    log('异常已跳过：' + e.message);
  }
}

module.exports = { run };
