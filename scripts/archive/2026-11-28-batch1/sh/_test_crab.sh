#!/bin/bash
# 蟹卡订单导入重复检测 E2E
set -e
API=http://127.0.0.1:3001
COK=/tmp/_c.txt
rm -f $COK

cd /opt/light-erp-green && ERP_DB_PATH=/var/lib/light-erp/erp.db node << 'NODEJS' 2>/dev/null
const db = require('./src/db');
const r = db.prepare("DELETE FROM crab_card_orders WHERE so_no LIKE 'TEST_%'").run();
console.log('clean', r.changes);
NODEJS

echo "=== gen 5 行（A,B,C 全新，D=A 库内已无=同文件重复，E 新）==="
cd /opt/light-erp-green && cat > ./_gen.js << 'NODEJS'
const xlsx = require('xlsx');
const rows = [
  ['订单号', '物流公司', '运单号', '产品编码', '产品名称', '预期数量'],
  ['TEST_SO_A', '顺丰', 'SF001', 'PKG01', '蟹卡A', 5],
  ['TEST_SO_B', '顺丰', 'SF002', 'PKG02', '蟹卡B', 3],
  ['TEST_SO_C', '顺丰', 'SF003', 'PKG03', '蟹卡C', 8],
  ['TEST_SO_A', '顺丰', 'SF004', 'PKG04', '蟹卡DUP', 1], // 同文件 so_no 重复
  ['TEST_SO_E', '顺丰', 'SF005', 'PKG05', '蟹卡E', 2],
];
const wb = xlsx.utils.book_new();
xlsx.utils.book_append_sheet(wb, xlsx.utils.aoa_to_sheet(rows), 'Sheet1');
xlsx.writeFile(wb, '/tmp/_crab_v1.xlsx');
console.log('ok');
NODEJS
node ./_gen.js; rm -f ./_gen.js

echo "=== 登录 ==="
curl -sS -c $COK -X POST $API/api/auth/login -H "Content-Type: application/json" -d '{"username":"admin","password":"admin123"}' -o /tmp/_ln.json
TOKEN=$(grep -o '"token":"[^"]*"' /tmp/_ln.json | cut -d'"' -f4)

echo ""
echo "=== 第一次导入 ==="
curl -sS -b $COK -H "X-ERP-Token: $TOKEN" -F "file=@/tmp/_crab_v1.xlsx" $API/api/ocean-crab/orders/import; echo

echo "=== 第二次导入（同文件）==="
curl -sS -b $COK -H "X-ERP-Token: $TOKEN" -F "file=@/tmp/_crab_v1.xlsx" $API/api/ocean-crab/orders/import; echo

echo "=== DB 验证 ==="
cd /opt/light-erp-green && ERP_DB_PATH=/var/lib/light-erp/erp.db node << 'NODEJS' 2>/dev/null
const db = require('./src/db');
db.prepare("SELECT id, so_no, product_name FROM crab_card_orders WHERE so_no LIKE 'TEST_%' ORDER BY id").all().forEach(r=>console.log(JSON.stringify(r)));
const t = db.prepare('SELECT COUNT(*) c FROM crab_card_orders').get();
console.log('total:', t.c);
NODEJS

echo ""
echo "=== 清理 ==="
cd /opt/light-erp-green && ERP_DB_PATH=/var/lib/light-erp/erp.db node << 'NODEJS' 2>/dev/null
const db = require('./src/db');
const r = db.prepare("DELETE FROM crab_card_orders WHERE so_no LIKE 'TEST_%'").run();
console.log('del', r.changes);
NODEJS
rm -f /tmp/_crab_v1.xlsx /tmp/_c.txt /tmp/_ln.json /tmp/_crab.js
