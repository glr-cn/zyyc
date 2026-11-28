const Database = require('better-sqlite3');
const path = require('path');
const db = new Database(path.resolve(__dirname, 'data', 'erp.db'), { readonly: true });

// 主系统里的 oih_rows
const oihCount = db.prepare('SELECT COUNT(*) AS c FROM oih_rows').get().c;
console.log('主系统 oih_rows 行数:', oihCount);

// oih_rows 结构
const oihCols = db.prepare('PRAGMA table_info(oih_rows)').all();
console.log('\noih_rows 列:');
for (const c of oihCols) console.log('  ', c.name, c.type);

// oih_rows 样例
const oihSample = db.prepare('SELECT * FROM oih_rows LIMIT 2').all();
console.log('\noih_rows 样例:');
for (const r of oihSample) console.log(JSON.stringify(r, null, 2));

// orders 里快递信息从哪来
// waybill_type 列？看看值分布
const wtDist = db.prepare('SELECT waybill_type, COUNT(*) AS c FROM orders GROUP BY waybill_type ORDER BY c DESC LIMIT 20').all();
console.log('\nwaybill_type 分布:');
for (const r of wtDist) console.log('  ', r.waybill_type, r.c);

// wms_platform 分布
const wmsDist = db.prepare('SELECT wms_platform, COUNT(*) AS c FROM orders GROUP BY wms_platform ORDER BY c DESC').all();
console.log('\nwms_platform 分布:');
for (const r of wmsDist) console.log('  ', r.wms_platform, r.c);

// 有没有 shops 表里关联快递？
const shopsCols = db.prepare('PRAGMA table_info(shops)').all();
console.log('\nshops 列:');
for (const c of shopsCols) console.log('  ', c.name, c.type);
const shopsSample = db.prepare('SELECT * FROM shops LIMIT 3').all();
console.log('\nshops 样例:');
for (const r of shopsSample) console.log(JSON.stringify(r, null, 2));

db.close();
