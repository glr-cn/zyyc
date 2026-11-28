#!/bin/bash
# 完全对齐 workhours 的测试：5 条混合行 → 第二次导入覆盖 pieces
set -e
API=http://127.0.0.1:3001
COK=/tmp/_c.txt
rm -f $COK

echo "=== gen ==="
cd /opt/light-erp-green && cat > ./_gen.js << 'NODEJS'
const xlsx = require('xlsx');
// 第一次：create A, create B, create C(件数=100), 文件内 combo 重复(D), 全新 E
const rows = [
  ['日期', '出库货主', '出库单号', '入库货主', '入库单号', '件数'],
  ['2026-11-26', '货主A', 'OUT_A', '货主B', 'IN_A', ''],      // A create
  ['2026-11-26', '货主C', 'OUT_B', '货主D', 'IN_B', '50'],     // B create
  ['2026-11-26', '货主E', 'OUT_C', '货主F', 'IN_C', '100'],    // C create (pieces=100)
  ['2026-11-26', '货主A', 'OUT_A', '货主B', 'IN_A', ''],      // D skip_batch_dup (同 A 组合)
  ['2026-11-26', '货主G', 'OUT_D', '货主H', 'IN_D', '200'],    // E create
];
const wb = xlsx.utils.book_new();
xlsx.utils.book_append_sheet(wb, xlsx.utils.aoa_to_sheet(rows), 'Sheet1');
xlsx.writeFile(wb, '/tmp/_tn_v4.xlsx');

// 第二次：A pieces 变了 → overwrite；B 全一致 → skip_exact；C 全一致 → skip_exact；D 全新
const rows2 = [
  ['日期', '出库货主', '出库单号', '入库货主', '入库单号', '件数'],
  ['2026-11-26', '货主A', 'OUT_A', '货主B', 'IN_A', '300'],   // A overwrite (pieces 从 ''→300)
  ['2026-11-26', '货主C', 'OUT_B', '货主D', 'IN_B', '50'],    // B skip_exact
  ['2026-11-26', '货主E', 'OUT_C', '货主F', 'IN_C', '100'],   // C skip_exact
  ['2026-11-26', '货主X', 'OUT_E', '货主Y', 'IN_E', '88'],    // D create
];
const wb2 = xlsx.utils.book_new();
xlsx.utils.book_append_sheet(wb2, xlsx.utils.aoa_to_sheet(rows2), 'Sheet1');
xlsx.writeFile(wb2, '/tmp/_tn_v4_b.xlsx');
console.log('ok');
NODEJS
node ./_gen.js; rm -f ./_gen.js

echo "=== 清理残留 ==="
cd /opt/light-erp-green && ERP_DB_PATH=/var/lib/light-erp/erp.db node << 'NODEJS' 2>/dev/null
const db = require('./src/db');
const r = db.prepare("DELETE FROM transfer_notes WHERE out_no LIKE 'OUT_%' AND LENGTH(out_no) < 8").run();
console.log('cleaned', r.changes);
NODEJS

echo "=== 登录 ==="
curl -sS -c $COK -X POST $API/api/auth/login -H "Content-Type: application/json" -d '{"username":"admin","password":"admin123"}' -o /tmp/_ln.json
TOKEN=$(grep -o '"token":"[^"]*"' /tmp/_ln.json | cut -d'"' -f4)

echo ""
echo "=== 第一次导入 ==="
curl -sS -b $COK -H "X-ERP-Token: $TOKEN" -F "file=@/tmp/_tn_v4.xlsx" $API/api/transfer-notes/import; echo

echo "=== DB ==="
cd /opt/light-erp-green && ERP_DB_PATH=/var/lib/light-erp/erp.db node << 'NODEJS' 2>/dev/null
const db = require('./src/db');
db.prepare("SELECT transfer_id, out_no, in_no, pieces FROM transfer_notes WHERE out_no IN ('OUT_A','OUT_B','OUT_C','OUT_D') ORDER BY transfer_id").all().forEach(r=>console.log(JSON.stringify(r)));
NODEJS

echo ""
echo "=== 第二次导入 ==="
curl -sS -b $COK -H "X-ERP-Token: $TOKEN" -F "file=@/tmp/_tn_v4_b.xlsx" $API/api/transfer-notes/import; echo

echo "=== DB 最终（pieces 应从 '' → 300 覆盖） ==="
cd /opt/light-erp-green && ERP_DB_PATH=/var/lib/light-erp/erp.db node << 'NODEJS' 2>/dev/null
const db = require('./src/db');
db.prepare("SELECT transfer_id, out_no, in_no, pieces FROM transfer_notes WHERE out_no LIKE 'OUT_%' ORDER BY out_no").all().forEach(r=>console.log(JSON.stringify(r)));
const t = db.prepare('SELECT COUNT(*) c FROM transfer_notes').get();
console.log('total:', t.c);
NODEJS

echo ""
echo "=== 清理测试 ==="
cd /opt/light-erp-green && ERP_DB_PATH=/var/lib/light-erp/erp.db node << 'NODEJS' 2>/dev/null
const db = require('./src/db');
const r = db.prepare("DELETE FROM transfer_notes WHERE out_no LIKE 'OUT_%'").run();
const t = db.prepare('SELECT COUNT(*) c FROM transfer_notes').get();
console.log('del', r.changes, '; total:', t.c);
NODEJS
rm -f /tmp/_tn_v4.xlsx /tmp/_tn_v4_b.xlsx /tmp/_c.txt /tmp/_ln.json /tmp/_tn.js
