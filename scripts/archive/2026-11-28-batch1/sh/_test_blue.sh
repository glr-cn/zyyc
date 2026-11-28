#!/bin/bash
set -e
API=http://127.0.0.1:3001   # ← blue slot，nginx 真实 upstream
COK=/tmp/_blue_test.txt
rm -f $COK

echo "=== 验证 blue slot (3001) 有新代码 ==="
curl -sS $API/api/health | grep -o 'uptime[^,]*'; echo

echo ""
echo "=== gen test files ==="
cd /opt/light-erp-green && cp -f /tmp/_gen_v3.js ./_gen_v3.js 2>/dev/null || cat > ./_gen_v3.js << 'NODEJS'
const xlsx = require('xlsx');
const rows = [
  ['日期', '出库货主', '出库单号', '入库货主', '入库单号', '件数'],
  ['2026-11-26', '货主A', 'OUT_TEST_A', '货主B', 'IN_TEST_A', '100'],      // 1 create
  ['2026-11-26', '货主C', 'OUT_TEST_A', '货主D', 'IN_TEST_B', '200'],      // 2 skip_out_no_dup
  ['2026-11-26', '货主E', 'OUT_TEST_B', '货主F', 'IN_TEST_A', '300'],      // 3 skip_in_no_dup
  ['2026-11-26', '货主A', 'OUT_TEST_A', '货主B', 'IN_TEST_A', '100'],      // 4 skip_batch_combo_dup
  ['2026-11-26', '货主G', 'OUT_TEST_C', '货主H', 'IN_TEST_C', '500'],      // 5 create
  ['2026-11-26', '货主I', 'OUT_TEST_C', '货主J', 'IN_TEST_D', '600'],      // 6 skip_batch_out_dup
  ['2026-11-26', '货主K', 'OUT_TEST_E', '货主L', 'IN_TEST_E', '1000'],     // 7 create
  ['2026-11-26', '货主M', 'OUT_TEST_F', '货主N', 'IN_TEST_F', '2000'],     // 8 create
];
const wb = xlsx.utils.book_new();
xlsx.utils.book_append_sheet(wb, xlsx.utils.aoa_to_sheet(rows), 'Sheet1');
xlsx.writeFile(wb, '/tmp/_tn_test_v3.xlsx');

const rows2 = [
  ['日期', '出库货主', '出库单号', '入库货主', '入库单号', '件数'],
  ['2026-11-26', '货主K', 'OUT_TEST_E', '货主L', 'IN_TEST_E', '1500'],     // pieces_update
  ['2026-11-26', '货主M', 'OUT_TEST_F', '货主N', 'IN_TEST_F', '2000'],     // skip_exact
  ['2026-11-26', '货主A', 'OUT_TEST_A', '货主X', 'IN_TEST_X', '50'],       // skip_out_no_dup
  ['2026-11-26', '货主Y', 'OUT_TEST_Y', '货主B', 'IN_TEST_A', '80'],       // skip_in_no_dup
];
const wb2 = xlsx.utils.book_new();
xlsx.utils.book_append_sheet(wb2, xlsx.utils.aoa_to_sheet(rows2), 'Sheet1');
xlsx.writeFile(wb2, '/tmp/_tn_test_v3_b.xlsx');
console.log('written both');
NODEJS
node ./_gen_v3.js; rm -f ./_gen_v3.js

echo ""
echo "=== 登录 admin ==="
curl -sS -c $COK -X POST $API/api/auth/login \
  -H "Content-Type: application/json" \
  -d '{"username":"admin","password":"admin123"}' -o /tmp/_login.json
TOKEN=$(grep -o '"token":"[^"]*"' /tmp/_login.json | cut -d'"' -f4)
echo "token ok"

echo ""
echo "=== 第一次导入 (blue slot 3001) ==="
curl -sS -b $COK -H "X-ERP-Token: $TOKEN" \
  -F "file=@/tmp/_tn_test_v3.xlsx" \
  $API/api/transfer-notes/import
echo ""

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
const rows = db.prepare("SELECT transfer_id, out_no, in_no, pieces FROM transfer_notes WHERE out_no LIKE 'OUT_TEST%' ORDER BY transfer_id").all();
rows.forEach(r => console.log(JSON.stringify(r)));
console.log('count:', rows.length);
NODEJS

echo ""
echo "=== 清理 ==="
cd /opt/light-erp-green && ERP_DB_PATH=/var/lib/light-erp/erp.db node << 'NODEJS' 2>/dev/null
const db = require('./src/db');
const rows = db.prepare("SELECT transfer_id FROM transfer_notes WHERE out_no LIKE 'OUT_TEST%' OR in_no LIKE 'IN_TEST%'").all();
const del = db.prepare('DELETE FROM transfer_notes WHERE transfer_id=?');
rows.forEach(r => del.run(r.transfer_id));
const t = db.prepare('SELECT COUNT(*) c FROM transfer_notes').get();
console.log('cleaned', rows.length, '; total:', t.c);
NODEJS
rm -f /tmp/_tn_test_v3.xlsx /tmp/_tn_test_v3_b.xlsx /tmp/_blue_test.txt /tmp/_login.json
