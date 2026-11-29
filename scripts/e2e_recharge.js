// 临时 E2E 验证脚本（内存库 + supertest 风格 fetch）
// 运行：node light-erp/scripts/e2e_recharge.js
'use strict';
process.env.ERP_DB_PATH = ':memory:';
process.env.NODE_ENV = 'development';
process.env.PORT = '38118';
process.env.ERP_JWT_SECRET = 'e2e-recharge-secret-0123456789abcdef0123456789abcdef';

const path = require('path');
const ROOT = path.resolve(__dirname, '..');
// 注入内存库到 src/db（driver.openDatabase(':memory:')）
const driver = require(path.join(ROOT, 'src/db/driver'));
const testDb = driver.openDatabase(':memory:');
const dbPath = path.join(ROOT, 'src/db');
require.cache[require.resolve(path.join(dbPath, 'index'))] = {
  id: require.resolve(path.join(dbPath, 'index')),
  filename: path.join(dbPath, 'index'),
  loaded: true,
  exports: Object.assign(testDb, { DB_PATH: ':memory:', runMigrations: () => {} }),
};

const { openDatabase } = driver;
const assert = require('assert');

async function main() {
  // 手动建必要表：schema.sql + 迁移
  const schema = require('fs').readFileSync(path.join(dbPath, 'schema.sql'), 'utf8');
  testDb.exec(schema);
  require(path.join(dbPath, 'migrateRecharge')).run(testDb);

  const app = require(path.join(ROOT, 'src/server'));
  const server = app.listen(0);
  const port = server.address().port;
  const base = 'http://127.0.0.1:' + port;

  // 用 JWT 签名造一个 super_admin token
  const jwt = require(path.join(ROOT, 'node_modules/jsonwebtoken'));
  const token = jwt.sign({ user_id: 1, username: 'admin', display_name: '管理员', role: '超级管理员', role_id: 1 }, process.env.ERP_JWT_SECRET, { expiresIn: '1h' });
  const H = { 'Content-Type': 'application/json', 'X-ERP-Token': token };

  const get = async (url) => { const r = await fetch(base + url, { headers: H }); const j = await r.json(); if (!r.ok) throw new Error(JSON.stringify(j)); return j; };
  const post = async (url, body) => { const r = await fetch(base + url, { method: 'POST', headers: H, body: JSON.stringify(body) }); const j = await r.json(); if (!r.ok) throw new Error(JSON.stringify(j)); return j; };
  const put = async (url, body) => { const r = await fetch(base + url, { method: 'PUT', headers: H, body: JSON.stringify(body) }); const j = await r.json(); if (!r.ok) throw new Error(JSON.stringify(j)); return j; };
  const del = async (url) => { const r = await fetch(base + url, { method: 'DELETE', headers: H }); const j = await r.json(); if (!r.ok) throw new Error(JSON.stringify(j)); return j; };
  const postExpectFail = async (url, body) => { const r = await fetch(base + url, { method: 'POST', headers: H, body: JSON.stringify(body) }); const j = await r.json(); assert.ok(!r.ok, '超额领用应被拦截'); return j; };

  // 建档客户 + 角色（auth 中间件实时查角色，需 super_admin 行）
  testDb.prepare(`INSERT INTO customers (customer_id,company_name,customer_type) VALUES (1,'E2E客户','快运物流')`).run();
  testDb.prepare(`INSERT INTO roles (role_id,role_code,role_name,data_scope,is_readonly,is_system,sort)
    VALUES (1,'super_admin','超级管理员','all',0,1,0)`).run();

  // 1. 创建快递公司
  const c1 = await post('/api/recharge/companies', { company_name: 'E2E快递', current_price: 1 });
  assert.ok(c1.company_id);
  // 1b. 批量录入空行过滤（2026-11-29 财务反馈：单号空/0 跳过，全空 400）
  //   /records/batch 挂 upload.single('image')，只收 multipart —— 与前端 FormData 同构发送
  const postForm = async (url, fd) => {
    const r = await fetch(base + url, { method: 'POST', headers: { 'X-ERP-Token': token }, body: fd });
    const j = await r.json().catch(() => ({})); return { ok: r.ok, status: r.status, j };
  };
  const mkBatchFd = (rows) => { const fd = new FormData(); fd.append('rows', JSON.stringify(rows)); return fd; };
  const b1 = await postForm('/api/recharge/records/batch', mkBatchFd([
    { company_id: c1.company_id, waybill_count: 0, recharge_time: '2026-11-28 09:00' },
    { company_id: c1.company_id, waybill_count: 7, recharge_time: '2026-11-28 09:00' },
    { company_id: c1.company_id, waybill_count: '', recharge_time: '2026-11-28 09:00' },
  ]));
  assert.ok(b1.ok, '部分空行批量应成功：' + JSON.stringify(b1.j));
  assert.equal(b1.j.records.length, 1, '0/空单号行被过滤，只落 1 行');
  assert.equal(b1.j.records[0].waybill_count, 7);
  const bAllEmpty = await postForm('/api/recharge/records/batch', mkBatchFd([{ company_id: c1.company_id, waybill_count: 0, recharge_time: '2026-11-28 09:00' }]));
  assert.ok(!bAllEmpty.ok && bAllEmpty.status === 400, '全空行应 400');
  assert.match(bAllEmpty.j.error || bAllEmpty.j.message || '', /至少填写一行有效/, '全空行 400 文案');
  // 2. 创建充值记录（录单号 5 个 × 单价 1 → 金额反算 5.00）
  const r1 = await post('/api/recharge/records', { scope: 'express', company_id: c1.company_id, waybill_count: 5, recharge_time: '2026-11-28 09:00', remark: 'e2e' });
  assert.equal(r1.waybill_count, 5);
  assert.equal(r1.amount, 5, '金额 = 5 × 1 反算');
  // 3. 改单价（编辑公司）→ 历史不变
  await put('/api/recharge/companies/' + c1.company_id, { company_name: 'E2E快递', current_price: 2 });
  const recs = await get('/api/recharge/records?scope=express&page=1&pageSize=20');
  assert.equal(recs.data[0].unit_price, 1);
  assert.equal(recs.data[0].waybill_count, 5);
  assert.equal(recs.data[0].amount, 5);
  const hist = await get('/api/recharge/companies/' + c1.company_id + '/history');
  assert.equal(hist.data.length, 2); // 建档 + 变更
  // 4. 新记录按新单价：录 3 个 × 2 = 6.00
  const r2 = await post('/api/recharge/records', { scope: 'express', company_id: c1.company_id, waybill_count: 3, recharge_time: '2026-11-28 10:00' });
  assert.equal(r2.waybill_count, 3);
  assert.equal(r2.amount, 6, '金额 = 3 × 2 反算');
  // 5. 客户+快递配置
  const l1 = await post('/api/recharge/links', { customer_id: 1, carrier: 'E2E申通', current_price: 1 });
  // 6. 客户充值（录单号 100 × 1 = 100）+ 领用
  await post('/api/recharge/records', { scope: 'customer', link_id: l1.link_id, waybill_count: 100, recharge_time: '2026-11-28 09:00' });
  await post('/api/recharge/issues', { link_id: l1.link_id, quantity: 30, issue_time: '2026-11-28 10:00' });
  const stock = await get('/api/recharge/stock');
  const s = stock.data.find((x) => x.link_id === l1.link_id);
  assert.equal(s.total_recharge, 100);
  assert.equal(s.total_issued, 30);
  assert.equal(s.remaining, 70);
  // 6b. 按月对账报表：客户+快递 + 快递公司流水，边界左闭右开
  const mn = await get('/api/recharge/stock/monthly?month=2026-11');
  assert.equal(mn.start, '2026-11-01 00:00');
  assert.equal(mn.next, '2026-12-01 00:00');
  const mnRow = mn.customers.find((x) => x.carrier === 'E2E申通');
  assert.ok(mnRow, '月报含客户+快递行');
  assert.equal(mnRow.opening, 0, '期初为 0（充值/领用都在 11 月）');
  assert.equal(mnRow.month_recharge, 100, '本月充值单号 100');
  assert.equal(mnRow.month_issue, 30, '本月领用 30');
  assert.equal(mnRow.closing, 70, '期末 = 100 - 30 = 70');
  const mnExp = mn.express.find((x) => x.company_name === 'E2E快递');
  assert.equal(mnExp.month_amount, 18, '快递公司本月充值金额 = 5 + 6 + 7（反算金额，含批量过滤后落库的行）');
  // 6c. 月报导出 Excel（双 Sheet）
  const mnr = await fetch(base + '/api/recharge/stock/monthly/export?month=2026-11', { headers: H });
  assert.equal(mnr.status, 200);
  assert.ok(mnr.headers.get('content-type').includes('spreadsheetml'));
  // 7. 导出 Excel
  const er = await fetch(base + '/api/recharge/records/export?scope=express', { headers: H });
  assert.equal(er.status, 200);
  assert.ok(er.headers.get('content-type').includes('spreadsheetml'));
  // 8. 图片上传（BLOB）
  const fd = new FormData();
  fd.append('scope', 'express'); fd.append('company_id', String(c1.company_id));
  fd.append('waybill_count', '10'); fd.append('recharge_time', '2026-11-28 11:00');
  // 1x1 PNG
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c636000020000050001a5f64540000000049454e44ae426082', 'hex');
  fd.append('image', new Blob([png], { type: 'image/png' }), 'test.png');
  const ir = await fetch(base + '/api/recharge/records', { method: 'POST', headers: { 'X-ERP-Token': token }, body: fd });
  const ij = await ir.json();
  assert.ok(ir.ok, JSON.stringify(ij));
  const imgRes = await fetch(base + '/api/recharge/image/' + ij.record_id, { headers: H });
  assert.equal(imgRes.status, 200);
  assert.ok(imgRes.headers.get('content-type').startsWith('image/png'));
  // ★ 2026-11-29 裂图事故回归断言：响应体必须是真 PNG 二进制（magic 89504e470d0a1a0a），
  //   不能是 res.json() 序列化出的 {"0":137,...} JSON（Uint8Array 被 Express 当 object 的坑）
  const imgBytes = Buffer.from(await imgRes.arrayBuffer());
  assert.equal(imgBytes.slice(0, 8).toString('hex'), '89504e470d0a1a0a', '图片响应体必须是 PNG 魔数（非 JSON 序列化）');
  // 9. 超额领用拦截（剩余 70，领用 71 应 400）
  const over = await postExpectFail('/api/recharge/issues', { link_id: l1.link_id, quantity: 71, issue_time: '2026-11-28 12:00' });
  assert.match(over.error || over.message || '', /超过剩余库存/, '拦截文案');
  // 10. 软删除 + 回收站（删除领用记录后库存回升）
  await del('/api/recharge/issues/' + (await get('/api/recharge/issues?link_id=' + l1.link_id)).data[0].issue_id);
  const stock2 = await get('/api/recharge/stock');
  const s2 = stock2.data.find((x) => x.link_id === l1.link_id);
  assert.equal(s2.total_issued, 0, '软删领用后累计领用归零');
  assert.equal(s2.remaining, 100, '软删领用后剩余回到 100');
  const rb = await get('/api/recycle-bin/list');
  assert.ok((rb.list || []).some((x) => x.module === '充值记录'), '回收站含充值记录软删条目');

  console.log('✅ E2E 全部通过：建档/录入/单价变更快照/新单价折算/客户充值/领用/库存/按月对账(客户+快递/快递流水/导出)/导出/图片BLOB/超额拦截/软删回收站');
  server.close(() => process.exit(0));
}
main().catch((e) => { console.error(e); process.exit(1); });
