#!/bin/bash
cd /opt/light-erp-green && ERP_DB_PATH=/var/lib/light-erp/erp.db node << 'NODEJS' 2>/dev/null
const db = require('./src/db');
const rows = db.prepare("SELECT transfer_id FROM transfer_notes WHERE out_no LIKE 'OUT_TEST%' OR in_no LIKE 'IN_TEST%'").all();
const del = db.prepare('DELETE FROM transfer_notes WHERE transfer_id=?');
rows.forEach(r => del.run(r.transfer_id));
const t = db.prepare('SELECT COUNT(*) c FROM transfer_notes').get();
console.log('cleaned', rows.length, 'test rows; total:', t.c);
NODEJS
rm -f /tmp/_gen_v3.js /tmp/_tn_test_v3.xlsx /tmp/_tn_test_v3_b.xlsx /tmp/_c.txt /tmp/_login.json /tmp/_test_v3.sh
ls /tmp/_tn* 2>/dev/null || echo 'tmp cleaned'
