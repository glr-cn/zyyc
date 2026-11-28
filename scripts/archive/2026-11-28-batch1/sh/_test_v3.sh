#!/bin/bash
set -e
API=http://127.0.0.1:3002
COK=/tmp/_c.txt
rm -f $COK

echo "=== gen test files ==="
cd /opt/light-erp-green && cp -f /tmp/_gen_v3.js ./_gen_v3.js && node ./_gen_v3.js && rm ./_gen_v3.js

echo ""
echo "=== 清理残留测试数据 ==="
cd /opt/light-erp-green && ERP_DB_PATH=/var/lib/light-erp/erp.db node << 'NODEJS' 2>/dev/null
const db = require('./src/db');
const rows = db.prepare("SELECT transfer_id FROM transfer_notes WHERE out_no LIKE 'OUT_TEST%' OR in_no LIKE 'IN_TEST%'").all();
const del = db.prepare('DELETE FROM transfer_notes WHERE transfer_id=?');
rows.forEach(r => del.run(r.transfer_id));
const t = db.prepare('SELECT COUNT(*) c FROM transfer_notes').get();
console.log('cleaned', rows.length, '; total:', t.c);
NODEJS

echo ""
echo "=== 登录 admin ==="
curl -sS -c $COK -X POST $API/api/auth/login \
  -H "Content-Type: application/json" \
  -d '{"username":"admin","password":"admin123"}' -o /tmp/_login.json
TOKEN=$(grep -o '"token":"[^"]*"' /tmp/_login.json | cut -d'"' -f4)
echo "token: ${TOKEN:0:30}..."

echo ""
echo "=== 第一次导入 ==="
curl -sS -b $COK -H "X-ERP-Token: $TOKEN" \
  -F "file=@/tmp/_tn_test_v3.xlsx" \
  $API/api/transfer-notes/import
echo ""

echo ""
echo "=== DB 状态 ==="
cd /opt/light-erp-green && ERP_DB_PATH=/var/lib/light-erp/erp.db node << 'NODEJS' 2>/dev/null
const db = require('./src/db');
const rows = db.prepare("SELECT transfer_id, out_no, in_no, pieces, status FROM transfer_notes WHERE out_no LIKE 'OUT_TEST%' ORDER BY transfer_id").all();
rows.forEach(r => console.log(JSON.stringify(r)));
console.log('count:', rows.length);
NODEJS

echo ""
echo "=== 第二次导入 ==="
curl -sS -b $COK -H "X-ERP-Token: $TOKEN" \
  -F "file=@/tmp/_tn_test_v3_b.xlsx" \
  $API/api/transfer-notes/import
echo ""

echo ""
echo "=== DB 最终 ==="
cd /opt/light-erp-green && ERP_DB_PATH=/var/lib/light-erp/erp.db node << 'NODEJS' 2>/dev/null
const db = require('./src/db');
const rows = db.prepare("SELECT transfer_id, out_no, in_no, pieces, status FROM transfer_notes WHERE out_no LIKE 'OUT_TEST%' ORDER BY transfer_id").all();
rows.forEach(r => console.log(JSON.stringify(r)));
console.log('count:', rows.length);
const t = db.prepare('SELECT COUNT(*) c FROM transfer_notes').get();
console.log('total:', t.c);
NODEJS
