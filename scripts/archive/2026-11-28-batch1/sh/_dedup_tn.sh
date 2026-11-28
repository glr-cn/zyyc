#!/bin/bash
# 清理 transfer_notes 已归档重复数据（同一 out_no+in_no 只保留 transfer_id 最小的一条）
set -e
cd /opt/light-erp-green
export ERP_DB_PATH=/var/lib/light-erp/erp.db

echo "=== 清理前 ==="
ERP_DB_PATH=$ERP_DB_PATH node -e "
const db = require('./src/db');
const total = db.prepare('SELECT COUNT(*) c FROM transfer_notes').get().c;
console.log('total rows:', total);
// 找出所有有重复的 out_no+in_no 组合
const dups = db.prepare(\`SELECT out_no, in_no, COUNT(*) c, GROUP_CONCAT(transfer_id) ids
  FROM transfer_notes WHERE out_no != '' AND in_no != ''
  GROUP BY out_no, in_no HAVING c > 1\`).all();
console.log('duplicate groups:', dups.length);
dups.forEach(g => console.log('  '+g.out_no+' -> '+g.in_no+' cnt='+g.c+' ids='+g.ids));
" 2>/dev/null

echo ""
echo "=== 开始清理（事务） ==="
ERP_DB_PATH=$ERP_DB_PATH node -e "
const db = require('./src/db');
db.exec('BEGIN');
try {
  // 找出每个重复组里需要删除的行（保留 transfer_id 最小的一条，删其余）
  const dups = db.prepare(\`SELECT out_no, in_no FROM transfer_notes
    WHERE out_no != '' AND in_no != ''
    GROUP BY out_no, in_no HAVING COUNT(*) > 1\`).all();
  const deletedIds = [];
  const delStmt = db.prepare('DELETE FROM transfer_notes WHERE transfer_id=?');
  for (const g of dups) {
    // 取同组所有行按 transfer_id 升序
    const rows = db.prepare(\`SELECT transfer_id FROM transfer_notes WHERE out_no=? AND in_no=? ORDER BY transfer_id\`).all(g.out_no, g.in_no);
    // 跳过第一条（保留），删其余
    for (let i = 1; i < rows.length; i++) {
      delStmt.run(rows[i].transfer_id);
      deletedIds.push(rows[i].transfer_id);
    }
  }
  console.log('Deleted '+deletedIds.length+' rows (kept earliest per group)');
  if (deletedIds.length) console.log('Deleted IDs:', deletedIds.join(','));
  db.exec('COMMIT');
} catch (e) {
  db.exec('ROLLBACK');
  console.error('FAILED:', e.message);
  process.exit(1);
}
" 2>/dev/null

echo ""
echo "=== 清理后 ==="
ERP_DB_PATH=$ERP_DB_PATH node -e "
const db = require('./src/db');
const total = db.prepare('SELECT COUNT(*) c FROM transfer_notes').get().c;
console.log('total rows:', total);
const dups = db.prepare(\`SELECT out_no, in_no, COUNT(*) c FROM transfer_notes
  WHERE out_no != '' AND in_no != '' GROUP BY out_no, in_no HAVING c > 1\`).all();
console.log('duplicate groups remaining:', dups.length);
" 2>/dev/null
