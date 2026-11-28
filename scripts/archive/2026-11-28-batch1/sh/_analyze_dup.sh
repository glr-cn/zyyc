#!/bin/bash
set -e
cd /opt/light-erp-green
export ERP_DB_PATH=/var/lib/light-erp/erp.db
echo "ERP_DB_PATH=$ERP_DB_PATH"
ls -la $ERP_DB_PATH

echo ""
echo "=== transfer_notes 总数 ==="
node -e "
const db = require('./src/db');
const t = db.prepare('SELECT COUNT(*) c FROM transfer_notes').get();
console.log('total:', t.c);
const s = db.prepare('SELECT status, COUNT(*) c FROM transfer_notes GROUP BY status').all();
console.log('by status:', JSON.stringify(s));
" 2>/dev/null

echo ""
echo "=== out_no 重复（全状态） ==="
ERP_DB_PATH=$ERP_DB_PATH node -e "
const db = require('./src/db');
const rows = db.prepare(\`SELECT out_no, COUNT(*) c, GROUP_CONCAT(transfer_id) ids, GROUP_CONCAT(status) st FROM transfer_notes WHERE out_no != '' GROUP BY out_no HAVING c > 1 ORDER BY c DESC LIMIT 20\`).all();
rows.forEach(r => console.log('  out_no='+r.out_no+' cnt='+r.c+' ids='+r.ids+' st='+r.st));
if(!rows.length) console.log('  (none)');
" 2>/dev/null

echo ""
echo "=== in_no 重复（全状态） ==="
ERP_DB_PATH=$ERP_DB_PATH node -e "
const db = require('./src/db');
const rows = db.prepare(\`SELECT in_no, COUNT(*) c, GROUP_CONCAT(transfer_id) ids, GROUP_CONCAT(status) st FROM transfer_notes WHERE in_no != '' GROUP BY in_no HAVING c > 1 ORDER BY c DESC LIMIT 20\`).all();
rows.forEach(r => console.log('  in_no='+r.in_no+' cnt='+r.c+' ids='+r.ids+' st='+r.st));
if(!rows.length) console.log('  (none)');
" 2>/dev/null

echo ""
echo "=== out_no + in_no 组合 重复（全状态） ==="
ERP_DB_PATH=$ERP_DB_PATH node -e "
const db = require('./src/db');
const rows = db.prepare(\`SELECT out_no, in_no, COUNT(*) c, GROUP_CONCAT(transfer_id) ids, GROUP_CONCAT(status) st FROM transfer_notes WHERE out_no != '' AND in_no != '' GROUP BY out_no, in_no HAVING c > 1 ORDER BY c DESC LIMIT 20\`).all();
rows.forEach(r => console.log('  '+r.out_no+' -> '+r.in_no+' cnt='+r.c+' ids='+r.ids+' st='+r.st));
if(!rows.length) console.log('  (none)');
" 2>/dev/null

echo ""
echo "=== 已归档 内重复（out_no+in_no 组合） ==="
ERP_DB_PATH=$ERP_DB_PATH node -e "
const db = require('./src/db');
const rows = db.prepare(\`SELECT out_no, in_no, COUNT(*) c, GROUP_CONCAT(transfer_id) ids FROM transfer_notes WHERE status='archived' AND out_no != '' AND in_no != '' GROUP BY out_no, in_no HAVING c > 1 ORDER BY c DESC LIMIT 20\`).all();
rows.forEach(r => console.log('  '+r.out_no+' -> '+r.in_no+' cnt='+r.c+' ids='+r.ids));
if(!rows.length) console.log('  (none)');
" 2>/dev/null

echo ""
echo "=== 混合 pending + archived 同一单号 ==="
ERP_DB_PATH=$ERP_DB_PATH node -e "
const db = require('./src/db');
const rows = db.prepare(\`SELECT out_no, in_no, GROUP_CONCAT(DISTINCT status) sts, COUNT(*) c, GROUP_CONCAT(transfer_id) ids FROM transfer_notes WHERE out_no != '' AND in_no != '' GROUP BY out_no, in_no HAVING sts LIKE '%archived%' AND sts LIKE '%pending%' ORDER BY c DESC LIMIT 20\`).all();
rows.forEach(r => console.log('  '+r.out_no+' -> '+r.in_no+' sts='+r.sts+' cnt='+r.c+' ids='+r.ids));
if(!rows.length) console.log('  (none)');
" 2>/dev/null
