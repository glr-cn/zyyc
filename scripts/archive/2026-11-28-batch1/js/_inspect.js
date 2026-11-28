const Database = require('better-sqlite3');
const path = require('path');
const dbPath = path.resolve(__dirname, 'data', 'erp.db');
console.log('DB path:', dbPath);
const db = new Database(dbPath, { readonly: true });

const tables = db.prepare(
  "SELECT name FROM sqlite_master WHERE type='table' AND (name LIKE '%order%' OR name LIKE '%ship%' OR name LIKE '%logistics%')"
).all();
console.log('订单相关表:', tables.map(t => t.name));

const cols = db.prepare('PRAGMA table_info(orders)').all();
console.log('\norders 表结构:');
for (const c of cols) console.log('  ', c.name, c.type);

const count = db.prepare('SELECT COUNT(*) AS c FROM orders').get();
console.log('\norders 总行数:', count.c);

// 取快递/地区相关数据样本
const sample = db.prepare(`
  SELECT waybill_no, owner_name, shop_name, express_company, order_date,
         to_province, to_city, to_district, receiver_address, receiver_name
  FROM orders LIMIT 5
`).all();
console.log('\n样例数据:');
console.table(sample.map(r => ({
  waybill: r.waybill_no, owner: r.owner_name, express: r.express_company,
  province: r.to_province, city: r.to_city, district: r.to_district, date: r.order_date,
})));

db.close();
