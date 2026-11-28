// 给「盘点单管理」分组加第二条子菜单「盘点单（旺店通WMS）」
// 复用 stocktake.js 的完整逻辑（前端 page path 独立、后端路由共用 /stocktakes）
// fingerprint: stocktake_wdt_menu_20261126

import { openDatabase } from '../utils/db.js';
import { fileURLToPath } from 'url';
import path from 'path';

const __filename = fileURLToPath(import.meta.url);
const root = path.resolve(path.dirname(__filename), '..', '..');

export function run(opts = {}) {
  const dbPath = opts.dbPath || path.join(root, 'data', 'erp.db');
  const db = openDatabase(dbPath);
  const c = db.transaction(() => {
    // 1) 找到当前最大 menu_id，避免冲突
    const max = db.prepare('SELECT COALESCE(MAX(menu_id), 0) m FROM menus').get().m;
    const NEW_MENU_ID = Math.max(800, max + 10);
    const MENU_CODE = 'stocktake_wdt';
    const MENU_NAME = '盘点单（旺店通WMS）';
    const GROUP = '盘点单管理';
    const SORT = 62;  // 在 stocktake(60) 和 stocktake_archive(65) 之间

    const existing = db.prepare('SELECT menu_id FROM menus WHERE menu_code=?').get(MENU_CODE);
    if (existing) {
      const r = db.prepare(`UPDATE menus SET menu_name=?, parent_id=7, group_name=?, sort=? WHERE menu_code=?`).run(MENU_NAME, GROUP, SORT, MENU_CODE);
      if (opts.verbose) console.log(`[db-migrate] stocktake_wdt 菜单已存在，修正 menu_name=${MENU_NAME} / parent_id=7 / sort=${SORT}（${r.changes} 行）`);
    } else {
      db.prepare(`
        INSERT INTO menus (menu_id, menu_code, parent_id, menu_name, path, icon, group_name, sort, is_built)
        VALUES (?, ?, 7, ?, 'stocktake', '📋', ?, ?, 1)
      `).run(NEW_MENU_ID, MENU_CODE, MENU_NAME, GROUP, SORT);
      if (opts.verbose) console.log(`[db-migrate] 新增 stocktake_wdt 菜单 (menu_id=${NEW_MENU_ID}, path=stocktake, sort=${SORT})`);
    }

    // 2) 给所有已有 stocktake(710) 权限的角色，自动补 stocktake_wdt 权限（menu_id 取实际值）
    const actualId = db.prepare('SELECT menu_id FROM menus WHERE menu_code=?').get(MENU_CODE).menu_id;
    const roles = db.prepare(`
      SELECT DISTINCT rm.role_id FROM role_menus rm
      JOIN menus m ON m.menu_id = rm.menu_id
      WHERE m.menu_code IN ('stocktake', 'stocktake_archive')
    `).all();
    let added = 0;
    for (const r of roles) {
      const exist = db.prepare('SELECT 1 FROM role_menus WHERE role_id=? AND menu_id=?').get(r.role_id, actualId);
      if (!exist) {
        db.prepare('INSERT INTO role_menus (role_id, menu_id) VALUES (?, ?)').run(r.role_id, actualId);
        added++;
      }
    }
    if (opts.verbose) console.log(`[db-migrate] 已给 ${roles.length} 个角色补 stocktake_wdt 权限（新增 ${added} 条）`);
  });
  c();
  db.close();
}

export { run as migrateAddStocktakeWdt };
export default run;
