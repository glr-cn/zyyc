const mysqlite = require('better-sqlite3');
const cp = require('child_process');

// 通过 SSH 在服务器上 node 执行查询
const script = `
const db = require('/opt/light-erp-blue/node_modules/better-sqlite3');
const d = new db('/var/lib/light-erp/erp.db', { readonly: true });
console.log('=== menus ===');
d.prepare("SELECT menu_id, menu_code, parent_id, sort, group_name FROM menus WHERE menu_code IN ('stocktake','sima_jd','ocean_crab','docs') ORDER BY menu_id").all().forEach(r => console.log(r));
console.log('=== fingerprint ===');
try { d.prepare("SELECT * FROM _erp_migrations WHERE fingerprint='move_to_docs_20261126'").all().forEach(r => console.log(r)); } catch(e) { console.log('no fingerprint table', e.message); }
console.log('=== role_menus for 10,11,12 ===');
d.prepare("SELECT role_id, menu_id FROM role_menus WHERE menu_id IN (10,11,12)").all().forEach(r => console.log(r));
d.close();
`;

cp.execFileSync('ssh', ['root@120.53.25.43', `mkdir -p /tmp/check && cat > /tmp/check/query.js << 'SCRIPT'\n${script}\nSCRIPT\necho DONE`], { stdio: 'inherit' });
