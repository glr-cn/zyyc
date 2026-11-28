#!/bin/bash
set -e
API=http://127.0.0.1:3002
COK=/tmp/_tn_c2.txt
rm -f $COK

echo "=== 登录 admin ==="
curl -sS -c $COK -X POST $API/api/auth/login \
  -H "Content-Type: application/json" \
  -d '{"username":"admin","password":"admin123"}' -o /tmp/_tn_l2.json
cat /tmp/_tn_l2.json | head -c 200; echo
TOKEN=$(grep -o '"token":"[^"]*"' /tmp/_tn_l2.json | cut -d'"' -f4)
echo "token: ${TOKEN:0:30}..."

echo ""
echo "=== 第一次导入（create + batch_dup + 1 全新） ==="
curl -sS -b $COK -H "X-ERP-Token: $TOKEN" \
  -F "file=@/tmp/_tn_test_dup.xlsx" \
  $API/api/transfer-notes/import
echo

echo ""
echo "=== DB 状态（import post-restart） ==="
ERP_DB_PATH=/var/lib/light-erp/erp.db node -e "
const db = require('./src/db');
const rows = db.prepare(\"SELECT transfer_id, out_no, in_no, status FROM transfer_notes WHERE out_no LIKE '%TEST%' OR out_no LIKE '%SKIP%' ORDER BY transfer_id\").all();
rows.forEach(r => console.log(JSON.stringify(r)));
console.log('count:', rows.length);
" 2>/dev/null

echo ""
echo "=== 第二次导入同一份（应全 skip → noop） ==="
curl -sS -b $COK -H "X-ERP-Token: $TOKEN" \
  -F "file=@/tmp/_tn_test_dup.xlsx" \
  $API/api/transfer-notes/import
echo

echo ""
echo "=== DB 最终计数 ==="
ERP_DB_PATH=/var/lib/light-erp/erp.db node -e "
const db = require('./src/db');
const rows = db.prepare(\"SELECT transfer_id FROM transfer_notes WHERE out_no LIKE '%TEST%' OR out_no LIKE '%SKIP%'\").all();
console.log('test rows:', rows.length);
" 2>/dev/null
