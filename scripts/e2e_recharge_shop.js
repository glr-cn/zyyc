// 一次性验证脚本：店铺维度改造三决议（①批量整批回滚 ②店铺筛选 ③月报店铺Sheet）
// 运行：node scripts/e2e_recharge_shop.js （内存库 + 真实 HTTP，与 e2e_recharge.js 同构）
'use strict';
process.env.ERP_DB_PATH = ':memory:';
process.env.NODE_ENV = 'development';
process.env.PORT = '38119';
process.env.ERP_JWT_SECRET = 'e2e-recharge-secret-0123456789abcdef0123456789abcdef';

const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const driver = require(path.join(ROOT, 'src/db/driver'));
const testDb = driver.openDatabase(':memory:');
const dbPath = path.join(ROOT, 'src/db');
require.cache[require.resolve(path.join(dbPath, 'index'))] = {
  id: require.resolve(path.join(dbPath, 'index')),
  filename: path.join(dbPath, 'index'),
  loaded: true,
  exports: Object.assign(testDb, { DB_PATH: ':memory:', runMigrations: () => {} }),
};
const assert = require('assert');

async function main() {
  const schema = require('fs').readFileSync(path.join(dbPath, 'schema.sql'), 'utf8');
  testDb.exec(schema);
  require(path.join(dbPath, 'migrateRecharge')).run(testDb);
  require(path.join(dbPath, 'migrateRechargeSoftDelete')).run(testDb);

  const app = require(path.join(ROOT, 'src/server'));
  const server = app.listen(0);
  const port = server.address().port;
  const base = 'http://127.0.0.1:' + port;

  const jwt = require(path.join(ROOT, 'node_modules/jsonwebtoken'));
  const token = jwt.sign({ user_id: 1, username: 'admin', display_name: '管理员', role: '超级管理员', role_id: 1 }, process.env.ERP_JWT_SECRET, { expiresIn: '1h' });
  const H = { 'X-ERP-Token': token };

  const get = async (url) => { const r = await fetch(base + url, { headers: H }); const j = await r.json(); if (!r.ok) throw new Error(url + ' → ' + JSON.stringify(j)); return j; };
  const post = async (url, body) => { const r = await fetch(base + url, { method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json' }, H), body: JSON.stringify(body) }); const j = await r.json(); if (!r.ok) throw new Error(url + ' → ' + JSON.stringify(j)); return j; };
  const put = async (url, body) => { const r = await fetch(base + url, { method: 'PUT', headers: Object.assign({ 'Content-Type': 'application/json' }, H), body: JSON.stringify(body) }); const j = await r.json(); if (!r.ok) throw new Error(url + ' → ' + JSON.stringify(j)); return j; };

  testDb.prepare(`INSERT INTO roles (role_id,role_code,role_name,data_scope,is_readonly,is_system,sort)
    VALUES (1,'super_admin','超级管理员','all',0,1,0)`).run();
  testDb.prepare(`INSERT INTO users (user_id,username,password_hash,display_name,role_id)
    VALUES (1,'admin','x','管理员',1)`).run();

  const png1x1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

  // 建快递公司 + 两个店铺（复用 customers 表）
  const comp = await post('/api/recharge/companies', { company_name: '顺丰', current_price: 3 });
  await post('/api/customers', { company_name: '店铺A', customer_type: '快运物流' });
  await post('/api/customers', { company_name: '店铺B', customer_type: '快运物流' });
  const cus = (await get('/api/customers')).data;
  const shopA = cus.find((c) => c.company_name === '店铺A');
  const shopB = cus.find((c) => c.company_name === '店铺B');

  // multipart 批量请求体 helpers（提前定义，绑定校验段要用）
  function multipart(fields, file) {
    const boundary = '----rc' + Math.random().toString(16).slice(2);
    const parts = [];
    for (const [k, v] of Object.entries(fields)) {
      parts.push(Buffer.from('--' + boundary + '\r\nContent-Disposition: form-data; name="' + k + '"\r\n\r\n' + v + '\r\n'));
    }
    if (file) {
      parts.push(Buffer.from('--' + boundary + '\r\nContent-Disposition: form-data; name="image"; filename="pay.png"\r\nContent-Type: image/png\r\n\r\n'));
      parts.push(file);
      parts.push(Buffer.from('\r\n--' + boundary + '--\r\n'));
    } else {
      parts.push(Buffer.from('--' + boundary + '--\r\n'));
    }
    return { body: Buffer.concat(parts), contentType: 'multipart/form-data; boundary=' + boundary };
  }
  const raw = async (url, mp) => {
    const r = await fetch(base + url, { method: 'POST', headers: Object.assign({ 'Content-Type': mp.contentType, 'Content-Length': mp.body.length }, H), body: mp.body });
    const j = await r.json().catch(() => null);
    return { status: r.status, json: j };
  };

  // ⓪ 绑定店铺：先绑定 A，未绑定的 B 录入必须被拒；/companies/:id/shops 返回绑定明细
  await put('/api/recharge/companies/' + comp.company_id, { current_price: 3, shop_ids: [shopA.customer_id] });
  const compList = await get('/api/recharge/companies');
  assert.deepEqual(compList.data[0].shop_ids, [shopA.customer_id], 'listCompanies 附 shop_ids');
  assert.equal(compList.data[0].shop_count, 1, 'shop_count=1');
  const boundShops = await get('/api/recharge/companies/' + comp.company_id + '/shops');
  assert.equal(boundShops.data.length, 1);
  assert.equal(boundShops.data[0].customer_id, shopA.customer_id, '绑定明细含店铺A');
  const mpUnbound = multipart({ rows: JSON.stringify([
    { company_id: comp.company_id, customer_id: shopB.customer_id, waybill_count: 10, recharge_time: '2026-11-05 10:00' },
  ]) });
  const rUnbound = await raw('/api/recharge/records/batch', mpUnbound);
  assert.equal(rUnbound.status, 400, '未绑定店铺录入 → 400');
  assert.ok(/未绑定到快递公司/.test((rUnbound.json && (rUnbound.json.error || rUnbound.json.message)) || ''), '错误信息提示先去绑定');
  console.log('✔ 绑定校验：未绑定店铺录入被拒（400 提示先绑定），绑定明细接口正常');

  // ① 批量录入：A 100单 + B 50单（先把 B 也绑定上），单价默认 3 → 金额 300+150=450
  await put('/api/recharge/companies/' + comp.company_id, { current_price: 3, shop_ids: [shopA.customer_id, shopB.customer_id] });
  let mp = multipart({ rows: JSON.stringify([
    { company_id: comp.company_id, customer_id: shopA.customer_id, waybill_count: 100, recharge_time: '2026-11-05 10:00' },
    { company_id: comp.company_id, customer_id: shopB.customer_id, waybill_count: 50, recharge_time: '2026-11-05 10:00' },
  ]) }, png1x1);
  const rb = await raw('/api/recharge/records/batch', mp);
  assert.equal(rb.status, 201, '批量录入 201，实际 ' + rb.status + ' ' + JSON.stringify(rb.json));
  assert.equal(rb.json.total_count, 150, '批量 total_count=150');
  assert.equal(rb.json.total_amount, 450, '批量 total_amount=450');
  console.log('✔ 批量录入成功：2 行 150 单 ¥450，共用一张截图');

  // ①b 整批回滚：第二行店铺失效 → 400 且全部不落库
  mp = multipart({ rows: JSON.stringify([
    { company_id: comp.company_id, customer_id: shopA.customer_id, waybill_count: 10, recharge_time: '2026-11-06 10:00' },
    { company_id: comp.company_id, customer_id: 99999, waybill_count: 20, recharge_time: '2026-11-06 10:00' },
  ]) });
  const rbad = await raw('/api/recharge/records/batch', mp);
  assert.equal(rbad.status, 400, '坏行 → 400');
  const list1 = await get('/api/recharge/records?scope=express&page=1&pageSize=100');
  assert.equal(list1.total, 2, '整批回滚：坏行后总数仍为 2（没有入一半）');
  console.log('✔ 整批回滚：店铺失效 → 400，先前行也全部未落库');

  // ② 店铺筛选
  const fA = await get('/api/recharge/records?scope=express&shop_id=' + shopA.customer_id);
  assert.equal(fA.total, 1);
  assert.equal(fA.data[0].customer_name, '店铺A', 'customer_name 快照=店铺A');
  const fNone = await get('/api/recharge/records?scope=express&shop_id=none');
  assert.equal(fNone.total, 0, 'shop_id=none → 0 条');
  console.log('✔ 店铺筛选：按店铺过滤 / 未指定(none) 过滤均正确');

  // 旧记录无店铺 → customer_name null（前端显示"未指定"）
  await post('/api/recharge/records', { scope: 'express', company_id: comp.company_id, waybill_count: 7, recharge_time: '2026-10-20 09:00' });
  const legacy = await get('/api/recharge/records?scope=express&shop_id=none');
  assert.equal(legacy.total, 1);
  assert.ok(!legacy.data[0].customer_name, 'customer_name 应为空（前端按"未指定"显示）');
  console.log('✔ 历史无店铺记录：customer_name 为 null，前端按"未指定"显示');

  // ③ 月报 shops（公司×店铺拆分，未指定归「（未指定）」）
  const mo = await get('/api/recharge/stock/monthly?month=2026-11');
  assert.equal(mo.shops.length, 2, '月报 shops 2 行');
  const sa = mo.shops.find((s) => s.shop_name === '店铺A');
  assert.equal(sa.month_recharge, 100);
  assert.equal(sa.month_amount, 300, '店铺A 本月 100 单 ¥300');
  const moOct = await get('/api/recharge/stock/monthly?month=2026-10');
  assert.equal(moOct.shops.length, 1);
  assert.equal(moOct.shops[0].shop_name, '（未指定）');
  assert.equal(moOct.shops[0].month_recharge, 7, '10 月未指定 7 单');
  console.log('✔ 月报公司×店铺拆分：店铺A ¥300 / 未指定归（未指定）行');

  // ③b 月报导出：3 个 Sheet，含「公司店铺成本拆分」
  const XLSX = require(path.join(ROOT, 'node_modules/xlsx'));
  const exp = await fetch(base + '/api/recharge/stock/monthly/export?month=2026-11', { headers: H });
  assert.ok(exp.ok);
  const buf = Buffer.from(await exp.arrayBuffer());
  const wb = XLSX.read(buf, { type: 'buffer' });
  assert.ok(wb.SheetNames.includes('公司店铺成本拆分') && wb.SheetNames.length === 3, '导出 3 个 Sheet');
  const sh3 = XLSX.utils.sheet_to_json(wb.Sheets['公司店铺成本拆分'], { header: 1 });
  assert.equal(sh3[0][1], '店铺', 'Sheet3 表头');
  assert.equal(sh3.length, 3, 'Sheet3 表头+2店铺行');
  console.log('✔ 月报导出：Sheet3「公司店铺成本拆分」（客户明细/快递流水/店铺拆分）');

  // ④ 客户充值库存隔离：express 绑 customer_id 不串账
  await post('/api/recharge/links', { customer_id: shopA.customer_id, carrier: '中通', current_price: 2 });
  const links = (await get('/api/recharge/links')).data;
  await post('/api/recharge/records', { scope: 'customer', link_id: links[0].link_id, waybill_count: 30, recharge_time: '2026-11-07 11:00' });
  const stock = await get('/api/recharge/stock');
  assert.equal(stock.data.length, 1);
  assert.equal(stock.data[0].total_recharge, 30, '客户侧库存只剩客户充值的 30');
  assert.equal(stock.data[0].remaining, 30);
  console.log('✔ 库存隔离：快递批量绑店铺不影响客户充值库存聚合');

  server.close(() => { console.log('\n✅ 店铺绑定关系改造 E2E 全部通过'); process.exit(0); });
}

main().catch((e) => { console.error('❌', e.message); process.exit(1); });
