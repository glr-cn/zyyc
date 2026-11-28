#!/bin/bash
set -e
API=http://120.53.25.43
COK=/tmp/_tn_cookie.txt
rm -f $COK

echo "=== 登录 admin ==="
curl -sS -c $COK -X POST $API/api/auth/login \
  -H "Content-Type: application/json" \
  -d '{"username":"admin","password":"admin123"}' -o /tmp/_tn_login.json; echo
TOKEN=$(grep -o '"token":"[^"]*"' /tmp/_tn_login.json | cut -d'"' -f4)
echo "token len: ${#TOKEN}"

echo ""
echo "=== 第一次导入 ==="
curl -sS -b $COK -H "X-ERP-Token: $TOKEN" \
  -F "file=@/tmp/_tn_test_dup.xlsx" \
  $API/api/transfer-notes/import; echo

echo ""
echo "=== DB 状态 ==="
ERP_DB_PATH=/var/lib/light-erp/erp.db node -e "
const db = require('/opt/light-erp-green/src/db');
const rows = db.prepare(\"SELECT transfer_id, out_no, in_no, status FROM transfer_notes WHERE out_no LIKE '%TEST%' OR out_no LIKE '%SKIP%' ORDER BY transfer_id\").all();
rows.forEach(r => console.log(JSON.stringify(r)));
console.log('count:', rows.length);
" 2>/dev/null

echo ""
echo "=== 第二次导入（应 noop） ==="
curl -sS -b $COK -H "X-ERP-Token: $TOKEN" \
  -F "file=@/tmp/_tn_test_dup.xlsx" \
  $API/api/transfer-notes/import; echo

echo ""
echo "=== DB 最终计数 ==="
ERP_DB_PATH=/var/lib/light-erp/erp.db node -e "
const db = require('/opt/light-erp-green/src/db');
const t = db.prepare('SELECT COUNT(*) c FROM transfer_notes').get();
console.log('total:', t.c);
const rows = db.prepare(\"SELECT transfer_id FROM transfer_notes WHERE out_no LIKE '%TEST%' OR out_no LIKE '%SKIP%'\").all();
console.log('test rows:', rows.length);
" 2>/dev/null
