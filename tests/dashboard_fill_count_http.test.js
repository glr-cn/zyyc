// 实证：/api/dashboard/summary 的 fill_count / avg_cost 随周期(day/week/month)动态重算
// ★ m07594 口径纠正：平均成本(元/次) = 各条记录「单条单均成本」的平均值，
//   单条单均成本 = 该条(主+其他+公摊工时)×费率 ÷ 该条单量；单量=0 的记录不计入。
// 用内存库 + patch driver，直接调真实 handler
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

const driver = require('../src/db/driver');
const sharedDb = driver.openDatabase(':memory:');
sharedDb.close = () => {};
driver.openDatabase = () => sharedDb;

function freshHandler() {
  Object.keys(require.cache).forEach((k) => {
    if (k.indexOf(path.join('light-erp', 'src')) >= 0
      && !k.includes(path.sep + 'db' + path.sep + 'driver')) {
      delete require.cache[k];
    }
  });
  const router = require('../src/routes/dashboard');
  const h = router.stack.find((l) => l.route && l.route.path === '/summary' && l.route.methods.get);
  if (!h) throw new Error('GET /dashboard/summary 路由不存在');
  return h.route.stack[0].handle;
}

function setup() {
  sharedDb.exec('DROP TABLE IF EXISTS work_hours;');
  sharedDb.exec(`CREATE TABLE work_hours (
    work_id INTEGER PRIMARY KEY AUTOINCREMENT,
    warehouse TEXT NOT NULL, work_type TEXT NOT NULL,
    customer_id INTEGER, customer_name TEXT, unit TEXT, date TEXT NOT NULL,
    ship_orders REAL, cartons REAL, tons REAL, cubic REAL, pallets REAL, workload REAL,
    project TEXT, main_hours REAL NOT NULL DEFAULT 0, other_hours REAL NOT NULL DEFAULT 0,
    shared_hours REAL NOT NULL DEFAULT 0, total_hours REAL NOT NULL DEFAULT 0,
    efficiency REAL, unit_cost REAL, doc_cost REAL, remark TEXT,
    status TEXT NOT NULL DEFAULT 'pending', submitter TEXT, submit_time TEXT,
    owner_user_id INTEGER, created_at TEXT DEFAULT (datetime('now','localtime'))
  );`);
  // 客户表（看板以客户表为主左连接）
  sharedDb.exec('DROP TABLE IF EXISTS customers;');
  sharedDb.exec(`CREATE TABLE customers (
    customer_id INTEGER PRIMARY KEY, company_name TEXT, short_name TEXT, customer_code TEXT,
    customer_type TEXT, warehouse TEXT, sort_order INTEGER DEFAULT 0, is_deleted INTEGER DEFAULT 0,
    owner_user_id INTEGER
  );`);
  sharedDb.prepare("INSERT INTO customers(customer_id,company_name,warehouse) VALUES(1,'货主A','龙湖仓')").run();
}

function add(warehouse, workType, cid, cname, date, mainH, ship, otherH = 0, sharedH = 0) {
  sharedDb.prepare(`INSERT INTO work_hours(warehouse,work_type,customer_id,customer_name,date,main_hours,other_hours,shared_hours,ship_orders,status,submitter)
    VALUES(?,?,?,?,?,?,?,?,?,'archived','admin')`).run(warehouse, workType, cid, cname, date, mainH, otherH, sharedH, ship);
}

function call(handler, query) {
  let body = null;
  const res = { statusCode: 200, status(c){this.statusCode=c;return this;}, json(o){body=o;return this;} };
  handler({ query, user: { user_id:1, username:'admin', role_code:'super_admin', data_scope:'all' } }, res);
  return { body, statusCode: res.statusCode };
}

const RATE = 17;

test('summary：avg_cost = Σ(单条单均成本)/有效次数（非总成本÷次数），随周期重算', () => {
  setup();
  // 货主A 11-20 录 2 条：(8h/100单) 与 (4h/50单) → 单条单均成本 = 8*17/100=1.36 与 4*17/50=1.36
  // 11-27 录 1 条：(6h/60单) → 6*17/60=1.7
  add('龙湖仓','发货',1,'货主A','2026-11-20',8,100);
  add('龙湖仓','发货',1,'货主A','2026-11-20',4,50);
  add('龙湖仓','发货',1,'货主A','2026-11-27',6,60);
  const base = { warehouse:'龙湖仓', endDate:'2026-11-27' };
  const h = freshHandler();

  // 按日：11-20 单天 → 2 条，单均成本各 1.36 → avg=1.36
  const day = call(h, { ...base, periodType:'day', startDate:'2026-11-20', endDate:'2026-11-20' });
  const aDay = day.body.shippingList.find((o)=>o.customer_name==='货主A');
  assert.equal(aDay.cur_fill_count, 2, '按日 11-20 应 2 条');
  assert.equal(aDay.cur_valid_cnt, 2, '2 条单量均>0');
  assert.equal(aDay.cur_avg_cost, 1.36, 'avg = (1.36+1.36)/2 = 1.36');

  // 按月：整个 11 月 → 3 条 → avg = (1.36+1.36+1.7)/3 ≈ 1.473
  const month = call(h, { ...base, periodType:'month', startDate:'2026-11-20' });
  const aMonth = month.body.shippingList.find((o)=>o.customer_name==='货主A');
  assert.equal(aMonth.cur_fill_count, 3, '按月 3 条');
  assert.equal(aMonth.cur_avg_cost, 1.473, 'avg = (1.36+1.36+1.7)/3');
});

test('summary：单量=0 的填写不计入平均，且与成本金额数量级一致', () => {
  setup();
  // 货主A 两条：一条 800单/2h（单均成本=2*17/800=0.0425），一条 0单/100h（不计入）
  // 若错误用「总成本÷次数」：(2+100)*17/2=867（几千级）——本测试确保不会出现
  add('龙湖仓','发货',1,'货主A','2026-11-20',2,800);
  add('龙湖仓','发货',1,'货主A','2026-11-20',100,0);
  const out = call(freshHandler(), {
    warehouse:'龙湖仓', periodType:'day', startDate:'2026-11-20', endDate:'2026-11-20',
  });
  const a = out.body.shippingList.find((o)=>o.customer_name==='货主A');
  assert.equal(a.cur_fill_count, 2, '填写次数=2（含单量=0那条）');
  assert.equal(a.cur_valid_cnt, 1, '有效次数=1（单量=0 不计入）');
  assert.equal(a.cur_avg_cost, 0.043, 'avg=单条单均成本 2*17/800=0.0425→0.043，与单均成本同数量级');
  assert.ok(a.cur_avg_cost < 10, '平均成本应与单均成本同数量级（不是几千）');
});

test('summary：某客户当期无记录（fill_count=0）→ avg_cost 为 null 不报错', () => {
  setup();
  add('龙湖仓','发货',1,'货主A','2026-11-20',8,100);
  sharedDb.prepare("INSERT INTO customers(customer_id,company_name,warehouse) VALUES(2,'货主B','龙湖仓')").run();
  const out = call(freshHandler(), {
    warehouse:'龙湖仓', periodType:'day', startDate:'2026-11-20', endDate:'2026-11-20',
  });
  const b = out.body.shippingList.find((o)=>o.customer_name==='货主B');
  assert.ok(b, '货主B 无记录仍在名单（左连接）');
  assert.equal(b.cur_fill_count, 0, '无记录 → 0 次');
  assert.equal(b.cur_avg_cost, null, '除零 → null（前端显示 —）');
});
