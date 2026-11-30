// 看板导出路由实证：GET /api/dashboard/export?type=summary|detail
// 用内存库 + patch driver，直接调真实 handler，读回 xlsx 校验。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const ExcelJS = require('exceljs');

const driver = require('../src/db/driver');
const sharedDb = driver.openDatabase(':memory:');
sharedDb.close = () => {};
driver.openDatabase = () => sharedDb;

function freshHandler() {
  Object.keys(require.cache).forEach((k) => {
    if (k.indexOf(path.join('light-erp', 'src')) >= 0
      && !k.includes(path.sep + 'db' + path.sep + 'driver')
      && !(k.endsWith(path.join('light-erp', 'src', 'db')) || k.endsWith(path.join('light-erp', 'src', 'db.js')))) {
      delete require.cache[k];
    }
  });
  const router = require(path.join(__dirname, '..', 'src', 'routes', 'dashboard'));
  const h = router.stack.find((l) => l.route && l.route.path === '/export' && l.route.methods.get);
  if (!h) throw new Error('GET /dashboard/export 路由不存在');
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
  sharedDb.prepare("INSERT INTO customers(customer_id,company_name,short_name,warehouse) VALUES(1,'货主A公司','货主A','龙湖仓')").run();
  const add = sharedDb.prepare(`INSERT INTO work_hours(warehouse,work_type,customer_id,customer_name,date,main_hours,ship_orders,status,submitter)
    VALUES('龙湖仓',?,?,?,?,?,?,'archived','admin')`);
  add.run('发货', 1, '货主A', '2026-11-26', 8, 100);
  add.run('发货', 1, '货主A', '2026-11-27', 10, 120);
  add.run('发货', 1, '货主A', '2026-11-28', 6, 80);
}

async function call(handler, query) {
  const headers = {};
  const res = {
    statusCode: 200,
    status(c) { this.statusCode = c; return this; },
    setHeader(k, v) { headers[k] = v; },
    send(buf) { this.body = buf; return this; },
    json(o) { this.jsonBody = o; return this; },
  };
  await handler({ query, user: { user_id: 1, username: 'admin', role_code: 'super_admin', data_scope: 'all' } }, res);
  return { res, headers };
}
async function load(buf) { const wb = new ExcelJS.Workbook(); await wb.xlsx.load(buf); return wb; }

test('GET /export?type=summary：真实 handler 返回 xlsx，sheet/表头/环比色正确', async () => {
  setup();
  const { res, headers } = await call(freshHandler(), {
    type: 'summary', warehouse: '龙湖仓', periodType: 'day',
    startDate: '2026-11-26', endDate: '2026-11-28',
  });
  assert.equal(res.statusCode, 200);
  assert.match(headers['Content-Type'], /spreadsheetml\.sheet/);
  assert.match(headers['Content-Disposition'], /filename\*=UTF-8/);
  const wb = await load(res.body);
  assert.deepEqual(wb.worksheets.map((s) => s.name), ['发货组', '收货组', '库内组', '后勤组']);
  const ship = wb.getWorksheet('发货组');
  assert.equal(ship.getCell('B3').value, '货主A');
  assert.equal(ship.getCell('C3').value, '300', '本期单量=100+120+80'); // num0 字符串
  // 环比列：本期(3天)300 vs 上期(3天)0 → prev=0 → null → 默认色（不着色）
  assert.equal(ship.getCell('E3').font?.color, undefined);
  assert.ok(ship.getRow(2).getCell(1).font.bold, '表头加粗');
});

test('GET /export?type=detail：3 天逐日拆分、日期升序、每天明细', async () => {
  setup();
  const { res } = await call(freshHandler(), {
    type: 'detail', warehouse: '龙湖仓', periodType: 'day',
    startDate: '2026-11-26', endDate: '2026-11-28',
  });
  assert.equal(res.statusCode, 200);
  const wb = await load(res.body);
  const ship = wb.getWorksheet('发货组');
  assert.equal(ship.getCell('A2').value, '日期');
  assert.equal(ship.getCell('B2').value, '序号');
  assert.equal(ship.getCell('C2').value, '客户名称');
  // 每天一行货主A，空行分隔
  assert.equal(ship.getCell('A3').value, '2026-11-26');
  assert.equal(ship.getCell('C3').value, '货主A');
  assert.equal(ship.getCell('D3').value, '100', '11-26 单量100');
  assert.equal(ship.getCell('A4').value, '', '空行分隔');
  assert.equal(ship.getCell('A5').value, '2026-11-27');
  assert.equal(ship.getCell('D5').value, '120', '11-27 单量120');
  assert.equal(ship.getCell('A6').value, '');
  assert.equal(ship.getCell('A7').value, '2026-11-28');
  assert.equal(ship.getCell('D7').value, '80', '11-28 单量80');
});
