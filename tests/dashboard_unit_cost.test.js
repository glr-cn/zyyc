// 锁定「单均成本(元)」正确数值（理论口径：只看发货组自身工时 + 费率17 + 除零保护）
// 场景取自用户截图：货主A 主519 + 其他39 + 库内公摊43.57(仅参考)，单量19972
//   单均成本 = (519+39) × 17 ÷ 19972 = 0.475  ← 2026-12-04 口径变更：公摊不进成本
// 本测试回归保护「纯减法清理填写次数/平均成本」不得误伤单均成本。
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

test('单均成本：理论口径不含公摊43.57，=(519+39)*17/19972=0.475', () => {
  setup();
  add('龙湖仓','发货',1,'货主A','2026-11-20',519,19972,39);
  add('龙湖仓','库内',null,'','2026-11-20',43.57,0); // 库内公摊来源（仅参考）
  const out = call(freshHandler(), {
    warehouse:'龙湖仓', periodType:'day', startDate:'2026-11-20', endDate:'2026-11-20',
  });
  const a = out.body.shippingList.find((o)=>o.customer_name==='货主A');
  assert.ok(a, '货主A 在发货组');
  assert.equal(a.cur_shared_internal, 43.57, '公摊工时 43.57 仅展示在该列');
  assert.equal(a.cur_total_hours, 519 + 39, '总工时 = 主+其他，不含公摊');
  assert.equal(a.cur_cost, Math.round((519+39)*17*1000)/1000, '总成本 = 发货自身总工时 × 费率17');
  const expected = Math.round(((519+39)*17/19972)*1000)/1000;
  assert.equal(a.cur_unit_cost, expected, '★ 单均成本 = 发货自身总成本 ÷ 单量');
  assert.equal(a.cur_unit_cost, 0.475, '数值锁定 0.475');
});

test('单均成本：总单量=0 时除零保护，返回0（非Infinity/NaN）', () => {
  setup();
  add('龙湖仓','发货',1,'货主A','2026-11-20',100,0); // 单量=0
  const out = call(freshHandler(), {
    warehouse:'龙湖仓', periodType:'day', startDate:'2026-11-20', endDate:'2026-11-20',
  });
  const a = out.body.shippingList.find((o)=>o.customer_name==='货主A');
  assert.equal(a.cur_ship_qty, 0);
  assert.equal(a.cur_unit_cost, 0, '单量=0 → 单均成本=0，非 Infinity/NaN');
  assert.ok(Number.isFinite(a.cur_unit_cost), '必须是有限数');
});

test('单均成本：费率不漏——无公摊时 =(主+其他)×17÷单量', () => {
  setup();
  add('龙湖仓','发货',1,'货主A','2026-11-20',10,100,5); // 主10+其他5，单量100
  const out = call(freshHandler(), {
    warehouse:'龙湖仓', periodType:'day', startDate:'2026-11-20', endDate:'2026-11-20',
  });
  const a = out.body.shippingList.find((o)=>o.customer_name==='货主A');
  assert.equal(a.cur_unit_cost, Math.round((15*17/100)*1000)/1000, '单均成本=(10+5)*17/100=2.55，费率未漏');
});
