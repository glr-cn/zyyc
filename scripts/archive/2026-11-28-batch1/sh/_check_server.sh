#!/bin/bash
set -e
cd /opt/light-erp-blue
node -e "
const db = require('./node_modules/better-sqlite3');
const d = new db('/var/lib/light-erp/erp.db', { readonly: true });
console.log('=== menus (target) ===');
d.prepare(\"SELECT menu_id, menu_code, parent_id, sort, group_name FROM menus WHERE menu_code IN ('stocktake','sima_jd','ocean_crab','docs') ORDER BY menu_id\").all().forEach(r => console.log(JSON.stringify(r)));
console.log('=== fingerprint ===');
try { d.prepare(\"SELECT * FROM _erp_migrations WHERE fingerprint='move_to_docs_20261126'\").all().forEach(r => console.log(JSON.stringify(r))); } catch(e) { console.log('no _erp_migrations table:', e.message); }
console.log('=== db/index.js 有没有 migrateMoveToDocs ===');
try { console.log(require('fs').readFileSync('./src/db/index.js','utf8').includes('migrateMoveToDocs')); } catch(e) { console.log('cannot read index.js:', e.message); }
d.close();
"
