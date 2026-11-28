// ============================================================================
// 订单导入(新)·集成查询 回归（2026-11-24）
//   1) 集成查询不再默认「仅申通」——无筛选时返回全部快递公司；
//   2) 快递公司筛选项(carrierOptions)= 数据里真实存在的 carrier 值，
//      「是什么代码就还是什么代码」——不臆造映射表里数据不存在的值，也不隐藏真实存在的编码；
//   3) 选中某项按该值精确匹配，绝不把未命中编码归类/合并到标准名。
// ============================================================================
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const express = require('express');
const crypto = require('node:crypto');

const root = path.join(__dirname, '..');
const db = require('../src/db/driver').openDatabase(':memory:');
const dbEntry = require.resolve('../src/db');
assert.ok(!require.cache[dbEntry], '本测试须独立进程运行');
require.cache[dbEntry] = { id: dbEntry, filename: dbEntry, loaded: true, exports: db };
process.env.ERP_JWT_SECRET = crypto.randomBytes(48).toString('hex');
process.env.NODE_ENV = 'test';

let server, base;

function setup() {
  for (const t of ['oih_rows', 'oih_batches', 'oih_dash_cache', 'oih_rejects', 'oih_dedup',
    'express_region_rules', 'app_settings']) db.exec(`DROP TABLE IF EXISTS ${t}`);
  db.exec(`
    CREATE TABLE oih_batches (
      batch_id INTEGER PRIMARY KEY AUTOINCREMENT, file_name TEXT,
      platform_count INTEGER NOT NULL DEFAULT 0, total_rows INTEGER NOT NULL DEFAULT 0,
      inserted_rows INTEGER NOT NULL DEFAULT 0, skipped_rows INTEGER NOT NULL DEFAULT 0,
      failed_rows INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'processing',
      message TEXT, operator TEXT, created_at TEXT, finished_at TEXT
    );
    CREATE TABLE oih_rows (
      row_id INTEGER PRIMARY KEY AUTOINCREMENT, batch_id INTEGER NOT NULL,
      platform TEXT, sheet_name TEXT, waybill_no TEXT, owner_name TEXT, shop_name TEXT,
      express_company TEXT, carrier TEXT, is_shentong INTEGER NOT NULL DEFAULT 0,
      order_date TEXT, to_province TEXT, to_city TEXT, to_district TEXT,
      region_class TEXT NOT NULL DEFAULT '其他', quantity REAL NOT NULL DEFAULT 1,
      receiver_name TEXT, receiver_address TEXT, raw_json TEXT, created_at TEXT
    );
    CREATE TABLE oih_dash_cache (cache_key TEXT PRIMARY KEY, data TEXT NOT NULL, created_at TEXT);
    CREATE TABLE oih_rejects (id INTEGER PRIMARY KEY AUTOINCREMENT, batch_id INTEGER, platform TEXT,
      sheet_name TEXT, excel_row INTEGER, reason_type TEXT, reason TEXT, waybill_no TEXT,
      owner_name TEXT, raw_json TEXT);
    CREATE TABLE oih_dedup (id INTEGER PRIMARY KEY AUTOINCREMENT, batch_id INTEGER, dedup_key TEXT,
      sheet_name TEXT, excel_row INTEGER);
    CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT);
    CREATE TABLE express_region_rules (
      id INTEGER PRIMARY KEY AUTOINCREMENT, carrier TEXT NOT NULL,
      region_class TEXT NOT NULL, province TEXT NOT NULL,
      city TEXT NOT NULL DEFAULT '', district TEXT NOT NULL DEFAULT '', created_at TEXT
    );
  `);
}

test('集成查询：carrier原样不归类 + 无默认申通限制 + 精确匹配', async () => {
  setup();

  // 替换鉴权（在加载 router 前）
  const authPath = require.resolve('../src/middleware/auth');
  const rbacPath = require.resolve('../src/middleware/rbac');
  const origAuth = require(authPath);
  const origRbac = require(rbacPath);
  require.cache[authPath].exports = { ...origAuth, auth: (req, res, next) => { req.user = { user_id: 1, username: 'tester' }; next(); } };
  require.cache[rbacPath].exports = { ...origRbac, menuGate: () => (req, res, next) => next(), roleGate: () => (req, res, next) => next() };
  const routerPath = require.resolve('../src/routes/order-import-hub');
  delete require.cache[routerPath];
  const router = require('../src/routes/order-import-hub');

  const expressMap = require('../src/services/expressMap');
  expressMap.resetDefaults(db); // STO→申通快递, ZTO→中通快递, ...
  // 加一条自定义映射：JTSD→极兔速递
  expressMap.addItem(db, { code: 'JTSD', name: '极兔速递-测试' });

  // 造数据：申通1条、中通1条、极兔编码1条、垃圾编码1条
  const ins = (carrier, waybill) => db.prepare(
    'INSERT INTO oih_rows(batch_id,platform,carrier,is_shentong,waybill_no,region_class) VALUES(1,?,?,?,?,\'正常\')'
  ).run('测试', carrier, carrier === '申通快递' ? 1 : 0, waybill);
  ins('申通快递', '100000001');
  ins('中通快递', '100000002');
  ins('JTSD', '100000003');       // 历史未映射编码
  ins('0124', '100000004');       // 垃圾编码

  const app = express();
  app.use(express.json());
  app.use('/api/order-import-hub', router);
  server = await new Promise((resolve, reject) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
    s.once('error', reject);
  });
  base = `http://127.0.0.1:${server.address().port}/api/order-import-hub`;

  // 1) meta：carrierOptions = 数据里真实存在的 4 个值（含原始编码，且不臆造映射表里没数据的名称）
  const mr = await fetch(base + '/meta');
  assert.equal(mr.status, 200);
  const meta = await mr.json();
  assert.deepEqual(meta.carrierOptions, ['0124', 'JTSD', '中通快递', '申通快递'],
    '选项应恰好是数据里真实存在的 carrier 值，按代码原样，不归类不臆造');
  assert.ok(!meta.carrierOptions.includes('极兔速递-测试'), '不应臆造映射表里数据不存在的值');

  // 2) 无筛选查询：返回全部 4 条（不再默认仅申通）
  const all = await (await fetch(base + '/query')).json();
  assert.equal(all.total, 4, '无筛选应返回全部快递公司，而非仅申通');

  // 3) 选中「中通快递」：精确命中标准名数据 1 条
  const zto = await (await fetch(base + '/query?carrier=' + encodeURIComponent('中通快递'))).json();
  assert.equal(zto.total, 1, '选中通快递应精确查到 1 条');

  // 4) 选中「JTSD」：精确匹配该编码本身，不合并、不归类到极兔速递-测试
  const jt = await (await fetch(base + '/query?carrier=JTSD')).json();
  assert.equal(jt.total, 1, '选中 JTSD 应精确查到该编码的 1 条');
  assert.equal(jt.rows[0].waybill_no, '100000003');
  // 选中映射标准名时，不应错误带出编码 JTSD 的数据
  const std = await (await fetch(base + '/query?carrier=' + encodeURIComponent('极兔速递-测试'))).json();
  assert.equal(std.total, 0, '选中映射标准名不应把未命中编码归类过来');

  server.close();
  require.cache[authPath].exports = origAuth;
  require.cache[rbacPath].exports = origRbac;
  delete require.cache[routerPath];
  delete process.env.ERP_JWT_SECRET;
  delete process.env.NODE_ENV;
  delete require.cache[dbEntry];
  db.close();
});
