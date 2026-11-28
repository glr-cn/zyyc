// 看板日期选择器数据完整度接口回归：GET /api/dashboard/day-coverage
// 口径：仓库内归档工时按 (date, work_type) 分组；
//   days[d].full = 1 当且仅当 发货/收货/库内/后勤 四类全有归档记录；
//   有部分 → full=0（前端淡绿）；四类全齐 → full=1（前端深绿）。
// 路由挂 dashboard（仅 auth），无 workhours 的按仓菜单门禁——看板用户可查。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

// ---------- 共享 :memory: 库 + patch driver（与 workhours_gap.test.js 同法） ----------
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
  const h = router.stack.find((l) => l.route && l.route.path === '/day-coverage' && l.route.methods.get);
  if (!h) throw new Error('GET /dashboard/day-coverage 路由不存在');
  return h.route.stack[0].handle;
}

function reset() {
  sharedDb.exec('DROP TABLE IF EXISTS work_hours;');
  sharedDb.exec(`
    CREATE TABLE work_hours (
      work_id INTEGER PRIMARY KEY AUTOINCREMENT,
      warehouse TEXT NOT NULL, work_type TEXT NOT NULL,
      customer_id INTEGER, customer_name TEXT, unit TEXT, date TEXT NOT NULL,
      ship_orders REAL, cartons REAL, tons REAL, cubic REAL, pallets REAL, workload REAL,
      project TEXT, main_hours REAL NOT NULL DEFAULT 0,
      other_hours REAL NOT NULL DEFAULT 0, shared_hours REAL NOT NULL DEFAULT 0,
      total_hours REAL NOT NULL DEFAULT 0, efficiency REAL, unit_cost REAL, doc_cost REAL,
      remark TEXT, status TEXT NOT NULL DEFAULT 'pending',
      submitter TEXT, submit_time TEXT, owner_user_id INTEGER,
      created_at TEXT DEFAULT (datetime('now','localtime'))
    );
  `);
}

const ins = () => sharedDb.prepare(
  `INSERT INTO work_hours (warehouse, work_type, customer_id, customer_name, unit, date, main_hours, status, submitter, submit_time)
   VALUES (?,?,?,?,?,?,?,'archived','admin','2026-11-23 18:00:00')`
);

function call(handler, query) {
  let body = null;
  const res = {
    statusCode: 200,
    status(c) { this.statusCode = c; return this; },
    json(o) { body = o; return this; },
  };
  handler({ query, user: { user_id: 1, username: 'admin', role_code: 'super_admin', data_scope: 'all' } }, res);
  return { body, statusCode: res.statusCode };
}

test('day-coverage：四类全齐 full=1，缺一类 full=0，无数据日不出现在 days', () => {
  reset();
  const add = ins();
  // 11-20：发货+收货 → partial
  add.run('龙湖仓', '发货', 1, '货主A', '单', '2026-11-20', 8);
  add.run('龙湖仓', '收货', 1, '货主A', '箱', '2026-11-20', 5);
  // 11-21：四类全齐 → full
  add.run('龙湖仓', '发货', 1, '货主A', '单', '2026-11-21', 8);
  add.run('龙湖仓', '收货', 1, '货主A', '箱', '2026-11-21', 5);
  add.run('龙湖仓', '库内', null, null, '箱', '2026-11-21', 3);
  add.run('龙湖仓', '后勤', null, null, '小时', '2026-11-21', 6);
  // 佳新仓也有记录（不应混入龙湖仓结果）
  add.run('佳新仓', '发货', 2, '货主B', '单', '2026-11-21', 9);

  const { body, statusCode } = call(freshHandler(), {
    warehouse: '龙湖仓', startDate: '2026-11-18', endDate: '2026-11-23',
  });
  assert.equal(statusCode, 200);
  assert.equal(Object.keys(body.days).length, 2, '无数据日（11-18/22/23）不出现');
  assert.equal(body.days['2026-11-20'].full, 0, '两类 → 淡绿口径 full=0');
  assert.equal(body.days['2026-11-20'].count, 2);
  assert.equal(body.days['2026-11-21'].full, 1, '四类全齐 → 深绿口径 full=1');
  assert.equal(body.days['2026-11-21'].count, 4);
});

test('day-coverage：pending 不计入，只看归档数据', () => {
  reset();
  const add = ins();
  sharedDb.prepare(
    `INSERT INTO work_hours (warehouse, work_type, customer_id, customer_name, unit, date, main_hours, status, submitter)
     VALUES (?,?,?,?,?,?,?,'pending','admin')`
  ).run('龙湖仓', '发货', 1, '货主A', '单', '2026-11-20', 8);
  add.run('龙湖仓', '发货', 1, '货主A', '单', '2026-11-21', 8);

  const { body } = call(freshHandler(), {
    warehouse: '龙湖仓', startDate: '2026-11-20', endDate: '2026-11-21',
  });
  assert.equal(body.days['2026-11-20'], undefined, '未归档日不计入');
  assert.equal(body.days['2026-11-21'].count, 1);
});

test('day-coverage：参数校验（缺参/格式/跨度/倒置）', () => {
  const h = freshHandler();
  assert.equal(call(h, { warehouse: '龙湖仓', startDate: '', endDate: '2026-11-01' }).statusCode, 400, '缺参 400');
  assert.equal(call(h, { warehouse: '龙湖仓', startDate: '2026-1-1', endDate: '2026-11-01' }).statusCode, 400, '格式 400');
  assert.equal(call(h, { warehouse: '龙湖仓', startDate: '2026-11-10', endDate: '2026-11-01' }).statusCode, 400, '起止倒置 400');
  assert.equal(call(h, { warehouse: '龙湖仓', startDate: '2025-01-01', endDate: '2026-11-01' }).statusCode, 400, '跨度超 180 天 400');
});
