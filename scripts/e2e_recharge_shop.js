// 一次性验证脚本：平台店铺独立化（独立账本 rc_platforms/rc_shops + shop_id 绑定 + 整批回滚 + 月报拆分）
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
  const del = async (url) => { const r = await fetch(base + url, { method: 'DELETE', headers: H }); const j = await r.json().catch(() => null); return { status: r.status, json: j }; };

  testDb.prepare(`INSERT INTO roles (role_id,role_code,role_name,data_scope,is_readonly,is_system,sort)
    VALUES (1,'super_admin','超级管理员','all',0,1,0)`).run();
  testDb.prepare(`INSERT INTO users (user_id,username,password_hash,display_name,role_id)
    VALUES (1,'admin','x','管理员',1)`).run();

  const png1x1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

  // ⓪ 平台与店铺独立维护（与 customers 零关联）
  const pPdd = await post('/api/recharge/platforms', { platform_name: '拼多多' });
  await post('/api/recharge/platforms', { platform_name: '菜鸟' });
  const dup = await fetch(base + '/api/recharge/platforms', { method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json' }, H), body: JSON.stringify({ platform_name: '拼多多' }) });
  assert.equal(dup.status, 400, '平台重名 400');
  const sA = await post('/api/recharge/shops', { platform_id: pPdd.platform_id, shop_name: '临沂富丰粮油' });
  const sB = await post('/api/recharge/shops', { platform_id: pPdd.platform_id, shop_name: '分店二号' });
  const shopsAll = await get('/api/recharge/shops');
  assert.equal(shopsAll.data.length, 2, '全量店铺 2 家');
  assert.equal(shopsAll.data[0].display_name, '拼多多-临沂富丰粮油', 'display_name = 平台-店铺名');
  const shopsPdd = await get('/api/recharge/shops?platform_id=' + pPdd.platform_id);
  assert.equal(shopsPdd.data.length, 2, '按平台过滤店铺');
  // 客户充值模块仍用 customers（业务域完全隔离）
  await post('/api/customers', { company_name: '客户甲', customer_type: '快运物流' });
  assert.equal((await get('/api/recharge/shops')).data.length, 2, 'customers 建档不影响店铺表');
  console.log('✔ 平台/店铺独立维护：平台重名拦截、平台过滤、display_name=平台-店铺名，与 customers 零关联');

  // ① 快递公司绑定店铺（shop_ids）
  const comp = await post('/api/recharge/companies', { company_name: '顺丰', current_price: 3 });
  await put('/api/recharge/companies/' + comp.company_id, { current_price: 3, shop_ids: [sA.shop_id] });
  const compList = await get('/api/recharge/companies');
  assert.deepEqual(compList.data[0].shop_ids, [sA.shop_id], 'listCompanies 附 shop_ids');
  assert.equal(compList.data[0].shop_count, 1, 'shop_count=1');
  const boundShops = await get('/api/recharge/companies/' + comp.company_id + '/shops');
  assert.equal(boundShops.data.length, 1);
  assert.equal(boundShops.data[0].display_name, '拼多多-临沂富丰粮油', '绑定明细 display_name');
  console.log('✔ 绑定店铺：company.shop_ids/shop_count、/companies/:id/shops 明细正常');

  // multipart 批量请求体 helpers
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

  // ② 绑定校验：未绑定的合法店铺录入必须被拒
  const mpUnbound = multipart({ rows: JSON.stringify([
    { company_id: comp.company_id, shop_id: sB.shop_id, waybill_count: 10, recharge_time: '2026-11-05 10:00' },
  ]) });
  const rUnbound = await raw('/api/recharge/records/batch', mpUnbound);
  assert.equal(rUnbound.status, 400, '未绑定店铺录入 → 400');
  assert.ok(/未绑定到快递公司/.test((rUnbound.json && (rUnbound.json.error || rUnbound.json.message)) || ''), '错误信息提示先去绑定');
  // 不存在的店铺同样被拒
  const mpGhost = multipart({ rows: JSON.stringify([
    { company_id: comp.company_id, shop_id: 99999, waybill_count: 10, recharge_time: '2026-11-05 10:00' },
  ]) });
  assert.equal((await raw('/api/recharge/records/batch', mpGhost)).status, 400, '不存在的店铺 → 400');
  console.log('✔ 绑定校验：未绑定/不存在店铺录入均被拒（400）');

  // ③ 批量录入：A 100单 + B 50单（先绑定 B），单价默认 3 → 金额 300+150=450，共用一张截图
  await put('/api/recharge/companies/' + comp.company_id, { current_price: 3, shop_ids: [sA.shop_id, sB.shop_id] });
  let mp = multipart({ rows: JSON.stringify([
    { company_id: comp.company_id, shop_id: sA.shop_id, waybill_count: 100, recharge_time: '2026-11-05 10:00' },
    { company_id: comp.company_id, shop_id: sB.shop_id, waybill_count: 50, recharge_time: '2026-11-05 10:00' },
  ]) }, png1x1);
  const rb = await raw('/api/recharge/records/batch', mp);
  assert.equal(rb.status, 201, '批量录入 201，实际 ' + rb.status + ' ' + JSON.stringify(rb.json));
  assert.equal(rb.json.total_count, 150, '批量 total_count=150');
  assert.equal(rb.json.total_amount, 450, '批量 total_amount=450');
  const list0 = await get('/api/recharge/records?scope=express&page=1&pageSize=100');
  assert.equal(list0.data[0].customer_name, '拼多多-分店二号', '快照列 = 平台-店铺名');
  console.log('✔ 批量录入成功：2 行 150 单 ¥450，快照列落「平台-店铺名」，共用一张截图');

  // ③b 整批回滚：第二行店铺失效 → 400 且全部不落库
  mp = multipart({ rows: JSON.stringify([
    { company_id: comp.company_id, shop_id: sA.shop_id, waybill_count: 10, recharge_time: '2026-11-06 10:00' },
    { company_id: comp.company_id, shop_id: 99999, waybill_count: 20, recharge_time: '2026-11-06 10:00' },
  ]) });
  const rbad = await raw('/api/recharge/records/batch', mp);
  assert.equal(rbad.status, 400, '坏行 → 400');
  const list1 = await get('/api/recharge/records?scope=express&page=1&pageSize=100');
  // ★ 2026-11-29 批次合并流水：GET /records 改按批次聚合，total = 批次数（非明细行数）。
  //   批量 2 行共用 1 个 batch_id = 1 个汇总批次；回滚后仍 1 批（没有入一半）。
  assert.equal(list1.total, 1, '整批回滚：坏行后批次总数仍为 1（没有入一半）');
  console.log('✔ 整批回滚：店铺失效 → 400，先前行也全部未落库');

  // ④ 店铺筛选（按 shop_id / none）
  const fA = await get('/api/recharge/records?scope=express&shop_id=' + sA.shop_id);
  assert.equal(fA.total, 1);
  assert.equal(fA.data[0].customer_name, '拼多多-临沂富丰粮油', '快照=拼多多-临沂富丰粮油');
  const fNone = await get('/api/recharge/records?scope=express&shop_id=none');
  assert.equal(fNone.total, 0, 'shop_id=none → 0 条');
  // ★ m06303 严格模式：API 新建无 shop_id 必须被拒（杜绝绕过前端创建"未指定"记录）
  const rNoShopResp = await fetch(base + '/api/recharge/records', {
    method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json' }, H),
    body: JSON.stringify({ scope: 'express', company_id: comp.company_id, waybill_count: 7, recharge_time: '2026-10-20 09:00' }),
  });
  const rNoShop = { status: rNoShopResp.status, json: await rNoShopResp.json() };
  assert.equal(rNoShop.status, 400, '新建不传 shop_id → 400（严格模式）');
  assert.ok(/店铺/.test((rNoShop.json && rNoShop.json.error) || ''), '错误提示含"店铺"');
  // 历史老数据（shop_id=NULL）仍可查询：直接 SQL 插入模拟存量，验证 shop_id=none 筛选兼容
  testDb.prepare(`INSERT INTO rc_recharge_records (scope,company_id,carrier,company_name,amount,unit_price,waybill_count,recharge_time)
    VALUES ('express',?,?,?,?,?,?,?)`).run(comp.company_id, 'E2E快递', 'E2E快递', 7, 1, 7, '2026-10-20 09:00');
  const legacy = await get('/api/recharge/records?scope=express&shop_id=none');
  assert.ok(legacy.total >= 1, '历史未指定记录（shop_id=NULL）仍可查询');
  assert.ok(!legacy.data[0].customer_name, 'customer_name 应为空（前端按"未指定"显示）');
  console.log('✔ 店铺筛选：按店铺 / 未指定(none) 过滤均正确；无店铺记录快照为空');

  // ⑤ 月报 shops（公司×店铺拆分，未指定归「（未指定）」）
  const mo = await get('/api/recharge/stock/monthly?month=2026-11');
  assert.equal(mo.shops.length, 2, '月报 shops 2 行');
  const sa = mo.shops.find((s) => s.shop_name === '拼多多-临沂富丰粮油');
  assert.ok(sa, '店铺行按「平台-店铺名」分组');
  assert.equal(sa.month_recharge, 100);
  assert.equal(sa.month_amount, 300, '店铺A 本月 100 单 ¥300');
  const moOct = await get('/api/recharge/stock/monthly?month=2026-10');
  assert.equal(moOct.shops.length, 1);
  assert.equal(moOct.shops[0].shop_name, '（未指定）');
  assert.equal(moOct.shops[0].month_recharge, 7, '10 月未指定 7 单');
  console.log('✔ 月报公司×店铺拆分：拼多多-临沂富丰粮油 ¥300 / 未指定归（未指定）行');

  // ⑤b 月报导出：3 个 Sheet，含「公司店铺成本拆分」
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

  // ⑥ 客户充值库存隔离：express 走 shop_id 不串账
  const cus = (await get('/api/customers')).data;
  await post('/api/recharge/links', { customer_id: cus[0].customer_id, carrier: '中通', current_price: 2 });
  const links = (await get('/api/recharge/links')).data;
  await post('/api/recharge/records', { scope: 'customer', link_id: links[0].link_id, waybill_count: 30, recharge_time: '2026-11-07 11:00' });
  const stock = await get('/api/recharge/stock');
  assert.equal(stock.data.length, 1);
  assert.equal(stock.data[0].total_recharge, 30, '客户侧库存只剩客户充值的 30');
  assert.equal(stock.data[0].remaining, 30);
  console.log('✔ 库存隔离：快递批量走 shop_id，不影响客户充值库存聚合');

  // ⑦ 删除保护：有流水的店铺禁删；有店铺的平台禁删
  const delShop = await del('/api/recharge/shops/' + sA.shop_id);
  assert.equal(delShop.status, 400, '有充值记录的店铺禁删 400');
  const delPlat = await del('/api/recharge/platforms/' + pPdd.platform_id);
  assert.equal(delPlat.status, 400, '有店铺的平台禁删 400');
  console.log('✔ 删除保护：店铺有流水/平台有店铺均拦截（400）');

  server.close(() => { console.log('\n✅ 平台店铺独立化 E2E 全部通过'); process.exit(0); });
}

main().catch((e) => { console.error('❌', e.message); process.exit(1); });
