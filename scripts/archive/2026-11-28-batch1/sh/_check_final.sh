#!/bin/bash
cd /opt/light-erp-green
node -e "
const db = require('./node_modules/better-sqlite3');
const d = new db('/var/lib/light-erp/erp.db', { readonly: true });
console.log('=== fingerprint ===');
d.prepare(\"SELECT * FROM _erp_migrations WHERE name='move_to_docs_20261126'\").all().forEach(r => console.log(JSON.stringify(r)));
console.log('=== role_menus (10,11,12) ===');
d.prepare('SELECT role_id, menu_id FROM role_menus WHERE menu_id IN (10,11,12) ORDER BY role_id, menu_id').all().forEach(r => console.log(JSON.stringify(r)));
console.log('=== menus final ===');
d.prepare(\"SELECT menu_id, menu_code, parent_id, sort, group_name FROM menus WHERE menu_code IN ('stocktake','sima_jd','ocean_crab','docs') ORDER BY menu_id\").all().forEach(r => console.log(JSON.stringify(r)));
d.close();
"
