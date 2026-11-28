const Database = require('better-sqlite3');
const path = require('path');
const db = new Database(path.resolve(__dirname, 'data', 'erp.db'), { readonly: true });

// 完整查看 orders 表 + 看看 express_company 在哪
const cols = db.prepare('PRAGMA table_info(orders)').all();
console.log('orders 表所有列:');
for (const c of cols) console.log('  ', c.name, c.type);

// 看看表列表里有没有 waybills / shipments
const allTables = db.prepare(
  "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name"
).all();
console.log('\n所有表:');
for (const t of allTables) console.log('  ', t.name);

// 取几行完整数据看
const sample = db.prepare('SELECT * FROM orders LIMIT 3').all();
console.log('\norders 样例（完整）:');
for (const r of sample) console.log(JSON.stringify(r, null, 2));

db.close();
