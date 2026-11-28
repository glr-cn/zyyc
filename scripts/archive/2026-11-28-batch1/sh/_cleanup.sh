#!/bin/bash
cd /opt/light-erp-green
export ERP_DB_PATH=/var/lib/light-erp/erp.db
node -e "
const db = require('./src/db');
const rows = db.prepare(\"SELECT transfer_id FROM transfer_notes WHERE out_no LIKE '%TEST%' OR out_no LIKE '%SKIP%'\").all();
const del = db.prepare('DELETE FROM transfer_notes WHERE transfer_id=?');
rows.forEach(r => del.run(r.transfer_id));
const t = db.prepare('SELECT COUNT(*) c FROM transfer_notes').get();
console.log('cleaned', rows.length, 'test rows; total now:', t.c);
" 2>/dev/null
