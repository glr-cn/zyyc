// 看板发货组客户主表归属回归：仓库为空的共享单号/快运物流客户不得漏进任何仓库看板。
// 根因：src/routes/dashboard.js buildShippingList 原 SQL 写了 `c.warehouse = '' OR ...`，
//       使无仓客户同时出现在龙湖仓/佳新仓/速远仓/开元仓四个 Tab 的发货组列表中。
// 口径：客户主表必须真实归属于当前仓（逗号边界精确匹配），多仓客户按其维护的仓分别出现。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

// ---------- 共享 :memory: 库 + patch driver（与 dashboard_day_coverage.test.js 同法） ----------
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
  const h = router.stack.find((l) => l.route && l.route.path === '/summary' && l.route.methods.get);
  if (!h) throw new Error('GET /dashboard/summary 路由不存在');
  return h.route.stack[0].handle;
}

function reset() {
  sharedDb.exec('DROP TABLE IF EXISTS work_hours;');
  sharedDb.exec('DROP TABLE IF EXISTS customers;');
  sharedDb.exec(`
    CREATE TABLE customers (
      customer_id INTEGER PRIMARY KEY AUTOINCREMENT,
      customer_type TEXT NOT NULL DEFAULT '仓储客户',
      company_name TEXT, short_name TEXT, warehouse TEXT NOT NULL DEFAULT '',
      coop_status TEXT, sort_order INTEGER DEFAULT 0, is_deleted INTEGER DEFAULT 0,
      owner_user_id INTEGER
    );
  `);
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

const addCust = () => sharedDb.prepare(
  `INSERT INTO customers (customer_type, company_name, short_name, warehouse, coop_status, sort_order)
   VALUES (?,?,?,?,?,?)`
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

const Q = { periodType: 'day', startDate: '2026-11-20', endDate: '2026-11-20' };

test('看板发货组：仓库为空的共享单号客户不出现在任何仓库看板', () => {
  reset();
  const add = addCust();
  // 仓库为空的共享单号/快运物流客户（正是"共享单号中未维护仓库"的场景）
  add.run('共享单号', '共享单号甲公司', '共享甲', '', '合作中', 1);
  add.run('共享单号', '共享单号乙公司', '共享乙', '', '合作中', 2);
  add.run('快运物流', '顺丰速运', '顺丰', '', '合作中', 3);
  // 正常仓储客户：单仓 + 多仓
  add.run('仓储客户', '龙湖专属货主', '龙湖货主', '龙湖仓', '合作中', 4);
  add.run('仓储客户', '跨仓货主', '跨仓货主', '龙湖仓,佳新仓', '合作中', 5);
  add.run('仓储客户', '佳新专属货主', '佳新货主', '佳新仓', '合作中', 6);

  const h = freshHandler();
  for (const wh of ['龙湖仓', '佳新仓', '速远仓', '开元仓']) {
    const { body } = call(h, { ...Q, warehouse: wh });
    const names = body.shippingList.map((o) => o.customer_name);
    assert.ok(!names.includes('共享甲'), `${wh} 不应出现共享单号客户「共享甲」`);
    assert.ok(!names.includes('共享乙'), `${wh} 不应出现共享单号客户「共享乙」`);
    assert.ok(!names.includes('顺丰'), `${wh} 不应出现仓库为空的快运物流客户「顺丰」`);
    assert.ok(!names.some((n) => String(n).includes('共享')), `${wh} 不应出现任何共享单号客户`);
  }
});

test('看板发货组：多仓客户按其维护的仓分别出现，单仓客户只在本仓出现', () => {
  reset();
  const add = addCust();
  add.run('仓储客户', '跨仓货主', '跨仓货主', '龙湖仓,佳新仓', '合作中', 1);
  add.run('仓储客户', '佳新专属货主', '佳新货主', '佳新仓', '合作中', 2);

  const h = freshHandler();
  const lh = call(h, { ...Q, warehouse: '龙湖仓' }).body.shippingList.map((o) => o.customer_name);
  const jx = call(h, { ...Q, warehouse: '佳新仓' }).body.shippingList.map((o) => o.customer_name);
  const sy = call(h, { ...Q, warehouse: '速远仓' }).body.shippingList.map((o) => o.customer_name);

  assert.ok(lh.includes('跨仓货主'), '龙湖仓应包含跨仓客户');
  assert.ok(jx.includes('跨仓货主'), '佳新仓应包含跨仓客户');
  assert.ok(jx.includes('佳新货主'), '佳新仓应包含本仓专属客户');
  assert.ok(!lh.includes('佳新货主'), '龙湖仓不应出现佳新仓专属客户');
  assert.equal(sy.length, 0, '速远仓无归属客户 → 发货组为空');
});
