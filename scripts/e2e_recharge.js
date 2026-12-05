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

  // 1. 创建快递公司（★ m06303 严格模式：express 充值必须绑定店铺）
  const c1 = await post('/api/recharge/companies', { company_name: 'E2E快递', current_price: 1 });
  assert.ok(c1.company_id);
  const e2ePlat = await post('/api/recharge/platforms', { platform_name: 'E2E主平台', sort: 1 });
  const e2eShop = await post('/api/recharge/shops', { platform_id: e2ePlat.platform_id, shop_name: 'E2E主店铺' });
  await put('/api/recharge/companies/' + c1.company_id, { company_name: 'E2E快递', current_price: 1, shop_ids: [e2eShop.shop_id] });
  const expressRow = { company_id: c1.company_id, shop_id: e2eShop.shop_id };
  // 1b. 批量录入空行过滤（2026-11-29 财务反馈：单号空/0 跳过，全空 400）
  //   /records/batch 挂 upload.single('image')，只收 multipart —— 与前端 FormData 同构发送
  const postForm = async (url, fd) => {
    const r = await fetch(base + url, { method: 'POST', headers: { 'X-ERP-Token': token }, body: fd });
    const j = await r.json().catch(() => ({})); return { ok: r.ok, status: r.status, j };
  };
  const mkBatchFd = (rows, scope, rootTime) => {
    const fd = new FormData(); fd.append('rows', JSON.stringify(rows));
    if (scope) fd.append('scope', scope);
    // ★ m05871 回归：线上客户共享批量卡的 payload 形态 —— 时间在 FormData 根节点、行内无时间
    if (rootTime) fd.append('recharge_time', rootTime);
    return fd;
  };
  const bRootTime = await postForm('/api/recharge/records/batch', mkBatchFd(
    [{ ...expressRow, waybill_count: 3 }],
    'express', '2026-11-28 08:30'));
  assert.ok(bRootTime.ok, '根节点 recharge_time 应并入每行（客户共享批量形态）：' + JSON.stringify(bRootTime.j));
  const b1 = await postForm('/api/recharge/records/batch', mkBatchFd([
    { ...expressRow, waybill_count: 0, recharge_time: '2026-11-28 09:00' },
    { ...expressRow, waybill_count: 7, recharge_time: '2026-11-28 09:00' },
    { ...expressRow, waybill_count: '', recharge_time: '2026-11-28 09:00' },
  ]));
  assert.ok(b1.ok, '部分空行批量应成功：' + JSON.stringify(b1.j));
  assert.equal(b1.j.records.length, 1, '0/空单号行被过滤，只落 1 行');
  assert.equal(b1.j.records[0].waybill_count, 7);
  const bAllEmpty = await postForm('/api/recharge/records/batch', mkBatchFd([{ ...expressRow, waybill_count: 0, recharge_time: '2026-11-28 09:00' }]));
  assert.ok(!bAllEmpty.ok && bAllEmpty.status === 400, '全空行应 400');
  assert.match(bAllEmpty.j.error || bAllEmpty.j.message || '', /至少填写一行有效/, '全空行 400 文案');
  // 2. 创建充值记录（录单号 5 个 × 单价 1 → 金额反算 5.00）
  const r1 = await post('/api/recharge/records', { scope: 'express', ...expressRow, waybill_count: 5, recharge_time: '2026-11-28 09:00', remark: 'e2e' });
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
  const r2 = await post('/api/recharge/records', { scope: 'express', ...expressRow, waybill_count: 3, recharge_time: '2026-11-28 10:00' });
  assert.equal(r2.waybill_count, 3);
  assert.equal(r2.amount, 6, '金额 = 3 × 2 反算');
  // 5. 充值账号 CRUD
  const acct = await post('/api/recharge/accounts', { account_name: '支付宝', account_no: 'pay@erp.com', bank_name: '支付宝' });
  assert.equal(acct.account_no, 'pay@erp.com');
  assert.ok((await get('/api/recharge/accounts')).find((a) => a.account_id === acct.account_id), '账号列表包含新建');
  await put('/api/recharge/accounts/' + acct.account_id, { account_name: '支付宝2', account_no: 'new@erp.com' });
  await del('/api/recharge/accounts/' + acct.account_id);
  console.log('✅ 充值账号 CRUD 通过');
  // 6. 客户+快递配置
  const l1 = await post('/api/recharge/links', { customer_id: 1, carrier: 'E2E申通', current_price: 1 });
  // 6. 客户充值（录单号 100 × 1 = 100）+ 领用
  await post('/api/recharge/records', { scope: 'customer', link_id: l1.link_id, waybill_count: 100, recharge_time: '2026-11-28 09:00' });
  await post('/api/recharge/issues', { link_id: l1.link_id, quantity: 30, issued_by: 'E2E领用人', issue_time: '2026-11-28 10:00' });
  // 6a. 领用人必填校验 + 明细回读（GET /issues?link_id 支持弹窗按时间筛选）
  const noIssuer = await fetch(base + '/api/recharge/issues', {
    method: 'POST', headers: H,
    body: JSON.stringify({ link_id: l1.link_id, quantity: 1, issue_time: '2026-11-28 10:05' }),
  });
  assert.equal(noIssuer.status, 400, '缺 issued_by → 400');
  assert.match((await noIssuer.json()).error || '', /领用人必填/);
  const issDetail = await get('/api/recharge/issues?link_id=' + l1.link_id);
  assert.ok(issDetail.data.some((x) => x.issued_by === 'E2E领用人'), '领用人落库并可回读');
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
  assert.equal(mnExp.month_amount, 21, '快递公司本月充值金额 = 5 + 6 + 7 + 3（含批量过滤落库行 + 根节点时间并入行 m05871）');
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
  fd.append('shop_id', String(e2eShop.shop_id));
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
  const over = await postExpectFail('/api/recharge/issues', { link_id: l1.link_id, quantity: 71, issued_by: 'E2E领用人', issue_time: '2026-11-28 12:00' });
  assert.match(over.error || over.message || '', /超过剩余库存/, '拦截文案');
  // 10. 软删除 + 回收站（删除领用记录后库存回升）
  await del('/api/recharge/issues/' + (await get('/api/recharge/issues?link_id=' + l1.link_id)).data[0].issue_id);
  const stock2 = await get('/api/recharge/stock');
  const s2 = stock2.data.find((x) => x.link_id === l1.link_id);
  assert.equal(s2.total_issued, 0, '软删领用后累计领用归零');
  assert.equal(s2.remaining, 100, '软删领用后剩余回到 100');
  const rb = await get('/api/recycle-bin/list');
  assert.ok((rb.list || []).some((x) => x.module === '充值记录'), '回收站含充值记录软删条目');

  // 11. ★ 批次合并流水（2026-11-29 批量合并）：多店铺批量 → 列表 1 行汇总 + 整批删除 + 回收站恢复
  const c2 = await post('/api/recharge/companies', { company_name: 'E2E快递B', current_price: 2 });
  // 绑定两个店铺（平台/店铺建档 + 关联：replaceCompanyShops 走 PUT /companies/:id 全量更新）
  const p1 = await post('/api/recharge/platforms', { platform_name: 'E2E平台' });
  const sh1 = await post('/api/recharge/shops', { platform_id: p1.platform_id, shop_name: '店铺甲' });
  const sh2 = await post('/api/recharge/shops', { platform_id: p1.platform_id, shop_name: '店铺乙' });
  await put('/api/recharge/companies/' + c2.company_id, { company_name: 'E2E快递B', current_price: 2, shop_ids: [sh1.shop_id, sh2.shop_id] });
  const b2 = await postForm('/api/recharge/records/batch', mkBatchFd([
    { company_id: c2.company_id, shop_id: sh1.shop_id, waybill_count: 10, unit_price: '', recharge_time: '2026-11-28 14:00' },
    { company_id: c2.company_id, shop_id: sh2.shop_id, waybill_count: 20, unit_price: '3', recharge_time: '2026-11-28 14:00' },
  ]));
  assert.ok(b2.ok, '双店铺批量应成功：' + JSON.stringify(b2.j));
  assert.equal(b2.j.records.length, 2, '两行都落库');
  const grp = await get('/api/recharge/records?scope=express&page=1&pageSize=20');
  const batchRow = grp.data.find((x) => x.batch_id === b2.j.records[0].batch_id);
  assert.ok(batchRow, '列表按 batch_id 汇总出一行');
  assert.equal(batchRow.record_count, 2, '汇总行 record_count=2');
  assert.equal(batchRow.waybill_count, 30, '汇总单号 = 10+20（只算命中明细）');
  assert.equal(batchRow.amount, 20 + 60, '汇总金额 = 10×2 + 20×3 = 80（单价快照：行1取当前价2，行2手填3）');
  assert.equal(batchRow.unit_price, null, '批内单价不一致（2 vs 3）→ unit_price=null，前端显示「多价」');
  assert.equal(batchRow.shop_count, 2, '店铺数=2（多店铺标记）');
  assert.ok(Array.isArray(batchRow.records) && batchRow.records.length === 2, '汇总行携带 records[] 明细（弹窗免二次请求）');
  // 批内明细：单店批仍显示单价（历史 rec_ 批次自成一批，单行）
  const soloRow = grp.data.find((x) => x.batch_id && x.record_count === 1 && x.unit_price != null);
  assert.ok(soloRow, '历史/单行批次单价正常显示（非多价）');
  assert.match(soloRow.batch_id, /^rec_/, '单条录入兜底批次号以 rec_ 开头（历史行由迁移回填 rec_||record_id）');
  // 批次号精确筛选（前端明细弹窗数据源）
  const byBatch = await get('/api/recharge/records?scope=express&batch_id=' + encodeURIComponent(batchRow.batch_id));
  assert.equal(byBatch.total, 1, '按 batch_id 精确筛选返回 1 个汇总行');
  assert.equal(byBatch.data[0].records.length, 2, '明细弹窗拿到批内 2 行');
  // 整批删除 → 列表/库存变化 → 回收站逐条恢复
  //   （/stock 是客户+快递维度，快递充值库存走 monthlyExpressRows 口径 —— 用流水列表核对）
  const dbatch = await del('/api/recharge/records/batch/' + encodeURIComponent(batchRow.batch_id));
  assert.equal(dbatch.count, 2, '整批删除删除 2 行');
  const grpAfter = await get('/api/recharge/records?scope=express&page=1&pageSize=20');
  assert.ok(!grpAfter.data.some((x) => x.batch_id === batchRow.batch_id), '整批删除后汇总行消失');
  // 回收站恢复整批 2 行（ recycle-bin 恢复接口按条目逐条恢复）
  const rb2 = await get('/api/recycle-bin/list');
  const batchItems = (rb2.list || []).filter((x) => x.module === '充值记录' && batchRow.records.some((r0) => r0.record_id === Number(x.recordId)));
  assert.equal(batchItems.length, 2, '回收站含整批删除的 2 条');
  for (const it of batchItems) await post('/api/recycle-bin/' + it.id + '/restore', {});
  const grpRestored = await get('/api/recharge/records?scope=express&page=1&pageSize=20');
  const restoredRow = grpRestored.data.find((x) => x.batch_id === batchRow.batch_id);
  assert.ok(restoredRow, '回收站恢复后汇总行回归');
  assert.equal(restoredRow.waybill_count, 30, '恢复后汇总单号回正（30）');
  assert.equal(restoredRow.amount, 80, '恢复后汇总金额回正（80）');
  // 月报口径核对整批删除/恢复对库存的影响（快递公司维度月度充值单号）
  const mnAfter = await get('/api/recharge/stock/monthly?month=2026-11');
  const expB = mnAfter.express.find((x) => x.company_name === 'E2E快递B');
  assert.ok(expB && expB.month_recharge === 30, '恢复后快递B本月充值单号 30（月报口径）');
  // 导出仍为明细展开 + 新增批次列（拍板④）
  const er2 = await fetch(base + '/api/recharge/records/export?scope=express', { headers: H });
  assert.equal(er2.status, 200);
  assert.ok(er2.headers.get('content-type').includes('spreadsheetml'), '导出仍可用（明细展开模式）');

  // 12. ★ 共享单号批量录入（m05461）：scope=customer 批量 → 1 行汇总（多价）+ 后端空行过滤
  const l2 = await post('/api/recharge/links', { customer_id: 1, carrier: 'E2E中通', current_price: 0.5 });
  const l3 = await post('/api/recharge/links', { customer_id: 1, carrier: 'E2E韵达', current_price: 0.8 });
  const sb = await postForm('/api/recharge/records/batch', mkBatchFd([
    { link_id: l2.link_id, waybill_count: 100, recharge_time: '2026-11-28 09:00' },
    { link_id: l3.link_id, waybill_count: 50, recharge_time: '2026-11-28 09:00' },
    { link_id: l3.link_id, waybill_count: 0, recharge_time: '2026-11-28 09:00' }, // 空行应被后端过滤
  ], 'customer'));
  assert.ok(sb.ok, '共享单号批量 scope=customer 成功');
  assert.equal(sb.j.records.length, 2, '0 行被后端过滤，落 2 行');
  assert.equal(sb.j.total_count, 150, '总单号 = 100 + 50');
  assert.equal(sb.j.total_amount, 90, '总金额 = 100×0.5 + 50×0.8 = 90');
  const grpC = await get('/api/recharge/records?scope=customer');
  const sharedRow = grpC.data.find((x) => x.batch_id === sb.j.records[0].batch_id);
  assert.ok(sharedRow, '客户流水按 batch_id 汇总出一行');
  assert.equal(sharedRow.record_count, 2);
  assert.equal(sharedRow.waybill_count, 150);
  assert.equal(sharedRow.amount, 90);
  assert.equal(sharedRow.unit_price, null, '0.5 vs 0.8 → 多价');
  assert.equal(sharedRow.shop_count, 2, '快递数=2（carrier 去重）');
  const byBatchC = await get('/api/recharge/records?scope=customer&batch_id=' + encodeURIComponent(sharedRow.batch_id));
  assert.equal(byBatchC.total, 1, 'batch_id 精确筛选返回 1 个汇总行');

  console.log('✅ E2E 全部通过：建档/录入/单价变更快照/新单价折算/客户充值/领用/库存/按月对账(客户+快递/快递流水/导出)/导出/图片BLOB/超额拦截/软删回收站/批次合并流水(汇总/多价/整批删/恢复)/共享单号批量');
  server.close(() => process.exit(0));
}
main().catch((e) => { console.error(e); process.exit(1); });
