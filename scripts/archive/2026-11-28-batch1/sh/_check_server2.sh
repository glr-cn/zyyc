#!/bin/bash
cd /opt/light-erp-blue
node -e "
const db = require('./node_modules/better-sqlite3');
const d = new db('/var/lib/light-erp/erp.db', { readonly: true });
console.log('=== _erp_migrations 表是否存在 ===');
try { d.prepare('SELECT name FROM sqlite_master WHERE type=\\'table\\' AND name=\\'_erp_migrations\\'').all().forEach(r => console.log(r)); } catch(e) { console.log(e.message); }
console.log('=== migrations 表 ===');
try { d.prepare(\"SELECT name FROM sqlite_master WHERE type='table' AND name LIKE '%mig%'\").all().forEach(r => console.log(r)); } catch(e) { console.log(e.message); }
console.log('=== simulate migrateMoveToDocs.run() ===');
try { 
  const m = require('./src/db/migrateMoveToDocs');
  const wd = new db('/var/lib/light-erp/erp.db');
  const r = m.run(wd, { verbose: true });
  console.log('result:', JSON.stringify(r));
  wd.close();
} catch(e) { console.log('run err:', e.message); }
d.close();
"
