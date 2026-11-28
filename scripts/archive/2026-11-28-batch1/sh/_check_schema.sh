#!/bin/bash
cd /opt/light-erp-blue
node -e "
const db = require('./node_modules/better-sqlite3');
const d = new db('/var/lib/light-erp/erp.db', { readonly: true });
console.log('=== _erp_migrations schema ===');
d.prepare('PRAGMA table_info(_erp_migrations)').all().forEach(r => console.log(r));
console.log('=== count rows ===');
console.log(d.prepare('SELECT COUNT(*) c FROM _erp_migrations').get());
console.log('=== sample rows ===');
d.prepare('SELECT * FROM _erp_migrations LIMIT 3').all().forEach(r => console.log(r));
d.close();
"
