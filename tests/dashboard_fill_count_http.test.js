// 实证：/api/dashboard/summary 的 avg_cost 计算
// ★ m07709 口径（最终）：平均成本(元/次) = Σ(每条记录单均成本) ÷ 有效填写次数；
//   单条单均成本 = (该条主+其他+按单量比例分摊的公摊工时)×费率 ÷ 该条单量；单量=0 不计入。
//   公摊为「客户级」算出后按单量占比分摊回每条记录 —— 保证 fill_count=1 时 avg = 单均成本。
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

test('m07709 核心：fill_count=1 时 avg_cost 必须严格等于单均成本（含公摊）', () => {
  setup();
  // 货主A 唯一一条：主519 + 其他39，单量19972；再加一笔库内公摊 43.57h（客户单量>100 全部摊给它）
  add('龙湖仓','发货',1,'货主A','2026-11-20',519,19972,39);
  add('龙湖仓','库内',null,'','2026-11-20',43.57,0); // 库内公摊来源
  const out = call(freshHandler(), {
    warehouse:'龙湖仓', periodType:'day', startDate:'2026-11-20', endDate:'2026-11-20',
  });
  const a = out.body.shippingList.find((o)=>o.customer_name==='货主A');
  assert.equal(a.cur_fill_count, 1, '填写次数=1');
  // 单均成本 = (519+39+43.57)*17/19972 = 0.5121...  → round3 = 0.512
  const expected = Math.round(((519 + 39 + 43.57) * RATE / 19972) * 1000) / 1000;
  assert.equal(a.cur_unit_cost, expected, '单均成本含公摊');
  assert.equal(a.cur_avg_cost, expected, '★ fill_count=1 时平均成本必须 === 单均成本（0.512 而非 0.475）');
  assert.ok(Math.abs(a.cur_avg_cost - a.cur_unit_cost) < 1e-9, '两者严格相等');
});

test('m07709：多条记录时 avg = Σ单条单均成本/有效次数，公摊按单量占比分摊', () => {
  setup();
  // 货主A 两条：主8/100单、主4/50单；库内公摊 30h 按单量占比(100:50=2:1)分摊 → 20h/10h
  // 单条单均成本： (8+20)*17/100=4.76 与 (4+10)*17/50=4.76 → avg=4.76
  add('龙湖仓','发货',1,'货主A','2026-11-20',8,100);
  add('龙湖仓','发货',1,'货主A','2026-11-20',4,50);
  add('龙湖仓','库内',null,'','2026-11-20',30,0);
  const out = call(freshHandler(), {
    warehouse:'龙湖仓', periodType:'day', startDate:'2026-11-20', endDate:'2026-11-20',
  });
  const a = out.body.shippingList.find((o)=>o.customer_name==='货主A');
  assert.equal(a.cur_fill_count, 2);
  assert.equal(a.cur_valid_cnt, 2);
  assert.equal(a.cur_avg_cost, 4.76, 'avg = (4.76+4.76)/2 = 4.76（公摊按单量占比分摊）');
});

test('m07709：单量=0 的记录不计入平均；无记录客户 null', () => {
  setup();
  add('龙湖仓','发货',1,'货主A','2026-11-20',2,800);   // 主2h / 800单
  add('龙湖仓','发货',1,'货主A','2026-11-20',100,0); // 主100h / 0单（不计入）
  sharedDb.prepare("INSERT INTO customers(customer_id,company_name,warehouse) VALUES(2,'货主B','龙湖仓')").run();
  const out = call(freshHandler(), {
    warehouse:'龙湖仓', periodType:'day', startDate:'2026-11-20', endDate:'2026-11-20',
  });
  const a = out.body.shippingList.find((o)=>o.customer_name==='货主A');
  assert.equal(a.cur_fill_count, 2, '填写次数含单量=0那条');
  assert.equal(a.cur_valid_cnt, 1, '有效次数=1');
  assert.equal(a.cur_avg_cost, 0.043, 'avg = 2*17/800 = 0.0425 → 0.043');
  const b = out.body.shippingList.find((o)=>o.customer_name==='货主B');
  assert.equal(b.cur_fill_count, 0);
  assert.equal(b.cur_avg_cost, null, '无记录 → null');
});
