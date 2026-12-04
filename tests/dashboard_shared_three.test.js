// 三组公摊工时（库内/收货/后勤）分摊到发货客户 + 单均成本口径锁定
// ★ 理论计算口径（2026-12-04）：单均成本 =(发货工时+其他)×费率17÷单量，公摊三列只展示不进成本。
//   库内/后勤：单量>100 才参与，按单量占比分摊（仅展示）；
//   收货（2026-12-04 变更）：按该货主在收货组的实际总工时(main+other+shared)直接填入，不按单量平摊。
//   三组各自独立挂到三个 shared_* 字段。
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
  sharedDb.prepare("INSERT INTO customers(customer_id,company_name,warehouse) VALUES(2,'货主B','龙湖仓')").run();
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

const dateQ = { warehouse:'龙湖仓', periodType:'day', startDate:'2026-11-20', endDate:'2026-11-20' };

test('三组分摊：单量>100参与，三组各自独立挂字段，cur_shared_hours=三者合计', () => {
  setup();
  // 货主A ship=300(参与)，货主B ship=100(不参与，>100严格)
  add('龙湖仓','发货',1,'货主A','2026-11-20',10,300,5);
  add('龙湖仓','发货',2,'货主B','2026-11-20',5,100,2);
  // 公摊池：库内 main20+other5+shared5=30；后勤 main6。
  // 收货口径改为按货主实际工时：货主A 收货 main15+other2=17；货主B 收货 main5。
  add('龙湖仓','库内',null,'','2026-11-20',20,0,5,5);
  add('龙湖仓','收货',1,'货主A','2026-11-20',15,0,2);
  add('龙湖仓','收货',2,'货主B','2026-11-20',5,0);
  add('龙湖仓','后勤',null,'','2026-11-20',6,0);
  const out = call(freshHandler(), dateQ);
  const a = out.body.shippingList.find((o)=>o.customer_name==='货主A');
  const b = out.body.shippingList.find((o)=>o.customer_name==='货主B');
  // A 独享库内/后勤公摊（唯一 >100 的客户）；收货取本货主实际工时17
  assert.equal(a.cur_shared_internal, 30, '公摊库内=30（含shared_hours字段）');
  assert.equal(a.cur_shared_receiving, 17, '公摊收货=该货主收货实际总工时15+2');
  assert.equal(a.cur_shared_logistics, 6, '公摊后勤=6');
  assert.equal(a.cur_shared_hours, 53, 'cur_shared_hours=三者合计53（仅展示）');
  assert.equal(a.cur_total_hours, 10+5, '总工时=发货+其他，不含公摊列');
  assert.equal(a.cur_cost, Math.round((10+5)*17*1000)/1000, '成本=发货自身总工时×17');
  assert.equal(a.cur_unit_cost, Math.round(((10+5)*17/300)*1000)/1000, '单均成本不含公摊，只看发货自身');
  // B 不参与库内/后勤分摊（ship=100 不 >100）；收货仍取本货主实际5，但不计成本
  assert.equal(b.cur_shared_internal, 0);
  assert.equal(b.cur_shared_receiving, 5, 'B 公摊收货=该货主收货实际5');
  assert.equal(b.cur_shared_logistics, 0);
  assert.equal(b.cur_unit_cost, Math.round((7*17/100)*1000)/1000, 'B 单均成本只看发货自身，不含公摊');
});

test('三组分摊：两个合格客户按单量占比(2:1)分摊', () => {
  setup();
  add('龙湖仓','发货',1,'货主A','2026-11-20',10,400);
  add('龙湖仓','发货',2,'货主B','2026-11-20',10,200);
  add('龙湖仓','库内',null,'','2026-11-20',30,0);   // 池30
  add('龙湖仓','收货',1,'货主A','2026-11-20',9,0);  // A 收货实际9
  add('龙湖仓','收货',2,'货主B','2026-11-20',6,0);  // B 收货实际6
  add('龙湖仓','后勤',null,'','2026-11-20',6,0);    // 池6
  const out = call(freshHandler(), dateQ);
  const a = out.body.shippingList.find((o)=>o.customer_name==='货主A');
  const b = out.body.shippingList.find((o)=>o.customer_name==='货主B');
  // 库内/后勤占比 400:200 = 2:1；收货取各货主实际工时，不按单量
  assert.equal(a.cur_shared_internal, 20, 'A 库内=30×2/3');
  assert.equal(b.cur_shared_internal, 10, 'B 库内=30×1/3');
  assert.equal(a.cur_shared_receiving, 9, 'A 收货=本货主实际9');
  assert.equal(b.cur_shared_receiving, 6, 'B 收货=本货主实际6');
  assert.equal(a.cur_shared_logistics, 4, 'A 后勤=6×2/3');
  // 无 NaN/Infinity
  for (const o of [a, b]) {
    assert.ok(Number.isFinite(o.cur_unit_cost), '单均成本是有限数');
    assert.ok(Number.isFinite(o.cur_shared_hours), '公摊是有限数');
  }
});

test('三组分摊：单量=0 与无公摊池时无 NaN/Infinity', () => {
  setup();
  add('龙湖仓','发货',1,'货主A','2026-11-20',100,0); // 单量0
  const out = call(freshHandler(), dateQ);
  const a = out.body.shippingList.find((o)=>o.customer_name==='货主A');
  assert.equal(a.cur_unit_cost, 0, '单量0 → 单均成本0');
  assert.equal(a.cur_shared_hours, 0, '无公摊池 → 公摊0');
  assert.ok(Number.isFinite(a.cur_unit_cost) && Number.isFinite(a.cur_cost));
});
