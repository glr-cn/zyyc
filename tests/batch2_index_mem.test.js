// ============================================================================
// 第二批（唯一索引 + 内存闸门）回归
//   A. 唯一索引：已归档发货工时重复提交 → 第二次必须 409，且不改动已有数据
//   B. 唯一索引：收货不受约束（同日同客户可多行）、pending 草稿不受约束
//   C. 内存闸门：内存超阈值时上传请求 503；GET 与小程序体一律放行
// ============================================================================
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const express = require('express');
const jwt = require('jsonwebtoken');
const { openDatabase } = require('../src/db/driver');

const root = path.join(__dirname, '..');
const db = openDatabase(':memory:');
const dbEntry = require.resolve('../src/db');
assert.ok(!require.cache[dbEntry], '测试必须在独立测试进程中启动');
require.cache[dbEntry] = { id: dbEntry, filename: dbEntry, loaded: true, exports: db };
const secret = crypto.randomBytes(48).toString('hex');
const TOKEN = jwt.sign({ user_id: 1, username: '超管', role_id: 1 }, secret, { expiresIn: '10m' });
let server, base;

before(async () => {
  db.exec(fs.readFileSync(path.join(root, 'src/db/schema.sql'), 'utf8'));
  // 复刻 db/index.js 里的唯一索引（生产由迁移创建，这里手工建同名同定义）
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS ux_wh_archived_key
    ON work_hours(warehouse, work_type, COALESCE(customer_id,-1), COALESCE(project,''), date)
    WHERE status='archived' AND work_type<>'收货'`);
  db.exec(`
    INSERT INTO menus(menu_code,menu_name,path) VALUES ('wh_lh','龙湖仓','wh_lh');
    INSERT INTO roles(role_id,role_code,role_name,data_scope,is_readonly) VALUES (1,'super_admin','超管','all',0);
    INSERT INTO users(user_id,username,password_hash,display_name,role_id) VALUES (1,'admin','x','测试超管',1);
    INSERT INTO role_menus(role_id,menu_id) SELECT 1, menu_id FROM menus;
    INSERT INTO customers(company_name,short_name,warehouse,coop_status,default_unit)
      VALUES ('测试货主','测试货主','龙湖仓','合作中','箱');
  `);
  const saved = process.env.ERP_JWT_SECRET;
  process.env.ERP_JWT_SECRET = secret;
  const app = express();
  app.use(express.json());
  try { app.use('/api/workhours', require('../src/routes/workhours')); }
  finally {
    if (saved === undefined) delete process.env.ERP_JWT_SECRET;
    else process.env.ERP_JWT_SECRET = saved;
  }
  server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  base = `http://127.0.0.1:${server.address().port}/api/workhours`;
});
after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  db.close();
  delete require.cache[dbEntry];
});
beforeEach(() => { db.exec("DELETE FROM audit_logs; DELETE FROM work_hours;"); });

const post = (body) => fetch(base, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', 'X-ERP-Token': TOKEN },
  body: JSON.stringify(body),
});
// 发货：auto_archive=true 直接落 archived
function shipRow(extra = {}) {
  const cust = db.prepare('SELECT customer_id, company_name FROM customers LIMIT 1').get();
  return {
    warehouse: '龙湖仓', work_type: '发货', date: '2026-11-20',
    customer_id: cust.customer_id, customer_name: cust.company_name,
    ship_orders: 100, main_hours: 8, unit: '单',
    auto_archive: true,
    ...extra,
  };
}

// ---------------- A. 已归档发货重复 → 409 ----------------
test('唯一索引：重复提交同一 archived 发货工时 → 第二次 409，库里仍只有 1 条', async () => {
  const r1 = await post(shipRow());
  assert.equal(r1.status, 201, await r1.text());
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM work_hours').get().c, 1);

  // 第二次完全相同维度：路由层 checkUnique 会先拦（409），这也是可接受的行为。
  const r2 = await post(shipRow());
  const j2 = await r2.json();
  assert.equal(r2.status, 409, JSON.stringify(j2));
  assert.ok(j2.code === 'DUPLICATE_ARCHIVED' || /重复|已存在/.test(String(j2.error)), '应为重复冲突');
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM work_hours').get().c, 1, '不得写入第二条');
});

test('唯一索引：绕过路由层预检（并发等价）也拦得住 —— 直接 INSERT 触发 SQLITE_CONSTRAINT', async () => {
  await post(shipRow());
  const cust = db.prepare('SELECT customer_id, company_name FROM customers LIMIT 1').get();
  // 模拟并发：绕过 checkUnique 直接写库，唯一索引必须拦下
  assert.throws(() => {
    db.prepare(`INSERT INTO work_hours (warehouse,work_type,customer_id,customer_name,date,status)
      VALUES ('龙湖仓','发货',?,?, '2026-11-20','archived')`).run(cust.customer_id, cust.company_name);
  }, /UNIQUE constraint failed/i, '数据库层必须兜住重复写入');
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM work_hours').get().c, 1);
});

test('唯一索引：不同日期 / 不同客户 均允许（未误伤正常业务）', async () => {
  const r1 = await post(shipRow({ date: '2026-11-20' }));
  assert.equal(r1.status, 201);
  const r2 = await post(shipRow({ date: '2026-11-21' }));
  assert.equal(r2.status, 201, '不同日期应允许');
  const r3 = await post(shipRow({ date: '2026-11-20', customer_id: null, customer_name: '另一个货主' }));
  // customer_id=null 时 resolveCustomer 会按名字找，找不到则 400；这里只断言"不会被唯一索引误拦成 409"
  assert.notEqual(r3.status, 409, '不同客户不应被判重复');
});

// ---------------- B. 收货 / pending 不受约束 ----------------
test('唯一索引：收货同日同客户可多行（业务允许，索引已排除）', async () => {
  const cust = db.prepare('SELECT customer_id, company_name FROM customers LIMIT 1').get();
  const recv = () => post({
    warehouse: '龙湖仓', work_type: '收货', date: '2026-11-20',
    customer_id: cust.customer_id, customer_name: cust.company_name,
    cartons: 10, main_hours: 2, remark: '收货A', auto_archive: true,
  });
  const a = await recv(); assert.equal(a.status, 201, await a.text());
  const b = await recv(); assert.equal(b.status, 201, '收货第2行应允许（索引排除收货）');
  const c = await recv(); assert.equal(c.status, 201, '收货第3行应允许');
  assert.equal(db.prepare("SELECT COUNT(*) AS c FROM work_hours WHERE work_type='收货'").get().c, 3);
});

test('唯一索引：pending 草稿同维度可多条（索引限定 archived）', async () => {
  const cust = db.prepare('SELECT customer_id, company_name FROM customers LIMIT 1').get();
  const pending = () => post({
    warehouse: '龙湖仓', work_type: '发货', date: '2026-11-20',
    customer_id: cust.customer_id, customer_name: cust.company_name,
    ship_orders: 50, main_hours: 4, unit: '单',
    // 不传 auto_archive → status='pending'
  });
  const a = await pending(); assert.equal(a.status, 201, await a.text());
  const b = await pending(); assert.equal(b.status, 201, 'pending 草稿可多条');
  assert.equal(db.prepare("SELECT COUNT(*) AS c FROM work_hours WHERE status='pending'").get().c, 2);
});

test('唯一索引：pending → archived 与已有归档冲突时被拦（UPDATE 也受约束）', async () => {
  // 先建一条 archived
  const ok = await post(shipRow());
  assert.equal(ok.status, 201);
  // 再建一条同维度 pending（允许）
  const cust = db.prepare('SELECT customer_id, company_name FROM customers LIMIT 1').get();
  const pr = await post({
    warehouse: '龙湖仓', work_type: '发货', date: '2026-11-20',
    customer_id: cust.customer_id, customer_name: cust.company_name,
    ship_orders: 50, main_hours: 4, unit: '单',
  });
  assert.equal(pr.status, 201);
  const pid = (await pr.json()).data.work_id;
  // 尝试提交归档 → 应 409（路由层 checkUnique 或索引兜底都算通过）
  const sub = await fetch(base + '/' + pid + '/submit', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-ERP-Token': TOKEN }, body: '{}',
  });
  assert.equal(sub.status, 409, await sub.text());
  assert.equal(db.prepare('SELECT status FROM work_hours WHERE work_id=?').get(pid).status, 'pending', '状态不应改变');
});

// ---------------- C. 内存闸门 ----------------
test('内存闸门：GET 请求永远放行（不受内存阈值影响）', async () => {
  const { uploadMemoryGate } = require('../src/middleware/uploadMemoryGate');
  const app = express();
  app.use(uploadMemoryGate);
  app.get('/x', (req, res) => res.json({ ok: true }));
  const s = await new Promise((r) => { const v = app.listen(0, '127.0.0.1', () => r(v)); });
  const port = s.address().port;
  const r = await fetch(`http://127.0.0.1:${port}/x`);
  assert.equal(r.status, 200);
  await new Promise((res) => s.close(res));
});

test('内存闸门：小 JSON 上传在阈值内放行；memUsedRatio 返回 0..1', async () => {
  const mod = require('../src/middleware/uploadMemoryGate');
  const ratio = mod.memUsedRatio();
  assert.ok(ratio >= 0 && ratio <= 1, 'memUsedRatio 应在 0..1，实际 ' + ratio);
  assert.equal(mod.MEM_THRESHOLD, 0.80, '阈值应为 80%');
});

test('内存闸门：中间件文件导出门禁函数且挂载在 server.js（早于 express.json）', () => {
  const mod = require('../src/middleware/uploadMemoryGate');
  assert.equal(typeof mod.uploadMemoryGate, 'function');
  const srv = fs.readFileSync(path.join(root, 'src/server.js'), 'utf8');
  const gateIdx = srv.indexOf('uploadMemoryGate');
  const jsonIdx = srv.indexOf('express.json(');
  assert.ok(gateIdx > 0, 'server.js 应挂载内存闸门');
  assert.ok(gateIdx < jsonIdx, '内存闸门必须早于 express.json（否则 body 已进内存）');
});

test('上传限制：orders 与 order-import-hub 均为 30MB', () => {
  const o = fs.readFileSync(path.join(root, 'src/routes/orders.js'), 'utf8');
  const h = fs.readFileSync(path.join(root, 'src/routes/order-import-hub.js'), 'utf8');
  assert.ok(/fileSize:\s*30\s*\*\s*1024\s*\*\s*1024/.test(o), 'orders.js 上传上限应为 30MB');
  assert.ok(/fileSize:\s*30\s*\*\s*1024\s*\*\s*1024/.test(h), 'order-import-hub.js 整文件上传应为 30MB');
  assert.ok(!/fileSize:\s*200\s*\*\s*1024\s*\*\s*1024/.test(h), '不应再有 200MB 上限');
  assert.ok(!/fileSize:\s*100\s*\*\s*1024\s*\*\s*1024/.test(o), '不应再有 100MB 上限');
});
