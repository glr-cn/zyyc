// 反迁移：删除独立归档记录菜单，归档回归主页面内嵌
// fingerprint: remove_stocktake_archive_menu_20261126

import { openDatabase } from '../utils/db.js';
import { fileURLToPath } from 'url';
import path from 'path';
import fs from 'fs';

const __filename = fileURLToPath(import.meta.url);
const root = path.resolve(path.dirname(__filename), '..', '..');

export function run(opts = {}) {
  const dbPath = opts.dbPath || path.join(root, 'data', 'erp.db');
  const db = openDatabase(dbPath);
  const c = db.transaction(() => {
    // 1) 删掉 menus 里 menu_code='stocktake_archive'（menu_id=715）
    const r1 = db.prepare("DELETE FROM menus WHERE menu_code='stocktake_archive'").run();
    if (opts.verbose) console.log(`[db-migrate] DELETE menus stocktake_archive：${r1.changes} 行`);

    // 2) 删掉 role_menus 里所有 menu_id=715 的绑定
    const r2 = db.prepare('DELETE FROM role_menus WHERE menu_id=715').run();
    if (opts.verbose) console.log(`[db-migrate] DELETE role_menus menu_id=715：${r2.changes} 行`);

    // 3) 清理 _erp_migrations 里旧迁移记录（幂等）
    db.prepare("DELETE FROM _erp_migrations WHERE fp='stocktake_archive_menu_20261126'").run();
  });
  c();
  db.close();
}

export { run as migrateRemoveStocktakeArchiveMenu };
export default run;
