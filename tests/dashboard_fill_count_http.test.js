// 实证：/api/dashboard/summary 的 fill_count / avg_cost 随周期(day/week/month)动态重算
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

function add(warehouse, workType, cid, cname, date, hours, ship) {
  sharedDb.prepare(`INSERT INTO work_hours(warehouse,work_type,customer_id,customer_name,date,main_hours,ship_orders,status,submitter)
    VALUES(?,?,?,?,?,?,?,'archived','admin')`).run(warehouse, workType, cid, cname, date, hours, ship);
}

function call(handler, query) {
  let body = null;
  const res = { statusCode: 200, status(c){this.statusCode=c;return this;}, json(o){body=o;return this;} };
  handler({ query, user: { user_id:1, username:'admin', role_code:'super_admin', data_scope:'all' } }, res);
  return { body, statusCode: res.statusCode };
}

test('summary：fill_count/avg_cost 随 day/week/month 周期动态重算', () => {
  setup();
  // 货主A 在 11-20 录 2 条（各 8h），11-27 录 1 条（4h）——跨两周
  add('龙湖仓','发货',1,'货主A','2026-11-20',8,100);
  add('龙湖仓','发货',1,'货主A','2026-11-20',8,100);
  add('龙湖仓','发货',1,'货主A','2026-11-27',4,50);
  const base = { warehouse:'龙湖仓', startDate:'2026-11-20', endDate:'2026-11-27' };
  const h = freshHandler();

  // 按日：11-20 单天 → 2 条；总成本 = (8+8)*17=272；avg = 272/2=136
  const day = call(h, { ...base, periodType:'day', startDate:'2026-11-20', endDate:'2026-11-20' });
  const aDay = day.body.shippingList.find((o)=>o.customer_name==='货主A');
  assert.equal(aDay.cur_fill_count, 2, '按日 11-20 应 2 条');
  assert.equal(aDay.cur_avg_cost, 136, 'avg = 272/2 = 136');

  // 按周：11-20 所在周（周一11-17~周日11-23）→ 仍是 2 条
  const week = call(h, { ...base, periodType:'week', startDate:'2026-11-20' });
  const aWeek = week.body.shippingList.find((o)=>o.customer_name==='货主A');
  assert.equal(aWeek.cur_fill_count, 2, '按周(11-17~23) 2 条');

  // 按月：整个 11 月 → 3 条；总成本 = (8+8+4)*17=340；avg = 340/3 ≈ 113.333
  const month = call(h, { ...base, periodType:'month', startDate:'2026-11-20' });
  const aMonth = month.body.shippingList.find((o)=>o.customer_name==='货主A');
  assert.equal(aMonth.cur_fill_count, 3, '按月 3 条');
  assert.equal(aMonth.cur_avg_cost, 113.333, 'avg = 340/3');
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
