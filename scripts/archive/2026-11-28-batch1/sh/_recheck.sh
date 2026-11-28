#!/bin/bash
# 重新探查：out_no 单独重复？in_no 单独重复？out_no+in_no 组合重复？
set -e
cd /opt/light-erp-green
export ERP_DB_PATH=/var/lib/light-erp/erp.db

echo "=== 总数 ==="
node -e "const db=require('./src/db'); console.log('total:', db.prepare('SELECT COUNT(*) c FROM transfer_notes').get().c);" 2>/dev/null

echo ""
echo "=== out_no 单独 重复（忽略 in_no） ==="
node -e "
const db=require('./src/db');
const rows=db.prepare(\"SELECT out_no, COUNT(*) c, GROUP_CONCAT(in_no) ins FROM transfer_notes WHERE out_no!='' GROUP BY out_no HAVING c>1 ORDER BY c DESC\").all();
rows.forEach(r=>console.log('  out_no='+r.out_no+' cnt='+r.c+' ins=['+r.ins+']'));
console.log('groups:', rows.length);
" 2>/dev/null

echo ""
echo "=== in_no 单独 重复（忽略 out_no） ==="
node -e "
const db=require('./src/db');
const rows=db.prepare(\"SELECT in_no, COUNT(*) c, GROUP_CONCAT(out_no) outs FROM transfer_notes WHERE in_no!='' GROUP BY in_no HAVING c>1 ORDER BY c DESC\").all();
rows.forEach(r=>console.log('  in_no='+r.in_no+' cnt='+r.c+' outs=['+r.outs+']'));
console.log('groups:', rows.length);
" 2>/dev/null

echo ""
echo "=== out_no+in_no 组合 重复 ==="
node -e "
const db=require('./src/db');
const rows=db.prepare(\"SELECT out_no, in_no, COUNT(*) c FROM transfer_notes WHERE out_no!='' AND in_no!='' GROUP BY out_no, in_no HAVING c>1 ORDER BY c DESC\").all();
rows.forEach(r=>console.log('  '+r.out_no+' -> '+r.in_no+' cnt='+r.c));
console.log('groups:', rows.length);
" 2>/dev/null
