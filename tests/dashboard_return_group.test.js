// 看板「退货组」回归（2026-11-25）：
//   经营看板新增第 5 组「退货组」（work_type='退货'），结构与库内组一致。
//   口径：独立统计（不混入库内），不计入公摊（三池只取 库内/收货/后勤，不含退货）。
//   前端：.db-sections 含退货组区块，load() 渲染 returnList，导出含「退货组」sheet。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');

// ---------- 共享 :memory: 库 + patch driver（与 dashboard_shared_no_exclusion.test.js 同法） ----------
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

const addWh = () => sharedDb.prepare(
  `INSERT INTO work_hours (warehouse, work_type, unit, date, workload, project, main_hours, other_hours, shared_hours, status)
   VALUES (?,?,?,?,?,?,?,?,?,?)`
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

const Q = { periodType: 'day', startDate: '2026-11-25', endDate: '2026-11-25' };

test('看板退货组：只统计 work_type=退货，本期/上期/环比正确', () => {
  reset();
  // 本期（2026-11-25）：退货 2 行（同项目合并）
  const add = addWh();
  add.run('开元仓', '退货', '包裹', '2026-11-25', 12, '退货整理', 2, 0.5, 0, 'archived');
  add.run('开元仓', '退货', '包裹', '2026-11-25', 8,  '退货整理', 1, 0.5, 0, 'archived');
  // 上期（2026-11-24）：退货 1 行
  add.run('开元仓', '退货', '包裹', '2026-11-24', 10, '退货整理', 3, 0, 0, 'archived');
  // 干扰数据：同日库内行（绝不能混进退货组）
  add.run('开元仓', '库内', '行', '2026-11-25', 99, '盘点', 5, 0, 0, 'archived');

  const h = freshHandler();
  const { body } = call(h, { ...Q, warehouse: '开元仓' });
  assert.ok(Array.isArray(body.returnList), 'summary 返回 returnList');
  assert.equal(body.returnList.length, 1, '只有一个项目（退货整理）');
  const o = body.returnList[0];
  assert.equal(o.project, '退货整理');
  assert.equal(o.cur_qty, 20, '本期数量 = 12+8（本期库存行 workload 求和）');
  assert.equal(o.prev_qty, 10, '上期数量');
  assert.equal(o.cur_main_hours, 3, '本期主工时 = 2+1');
  assert.equal(o.prev_main_hours, 3, '上期主工时');
  // 库内数据不混入
  assert.equal(body.internalList.length, 1, '库内组仍只有盘点一行');
  assert.equal(body.internalList[0].project, '盘点');
  // 退货不计入公摊（m07922 起 fetchSharedPool 参数化，buildShippingList 只调 库内/收货/后勤 三池，不含退货）——
  // 直接锁源码事实：公摊池调用里没有 workType:'退货'
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'routes', 'dashboard.js'), 'utf8');
  const buildFn = src.slice(src.indexOf('function buildShippingList'), src.indexOf('function buildReceivingList'));
  assert.ok(/function fetchSharedPool/.test(src), '公摊池查询已参数化为 fetchSharedPool');
  assert.ok(!/workType:\s*'退货'/.test(buildFn), '公摊分摊不调用退货池（退货不计入公摊）');
});

test('看板退货组：退货仓 Tab 仅显示退货组（v124）', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'dashboard.js'), 'utf8');
  // ★ 2026-11-25 v124：退货仓作为第5仓库加入，看板退货仓 Tab 仅显示退货组
  assert.ok(src.includes("sectionHTML('return', '退货组')"), '退货组区块存在（退货仓用）');
  assert.ok(/sectionsHTMLFor\(warehouse\)/.test(src), '按仓动态分组');
  assert.ok(/safeRender\('return', renderReturn, r\.returnList\)/.test(src), 'load() 渲染 returnList');
  // 导出已改走后端 exceljs（前端不再有 aoaRet），由下方 service 断言覆盖
  assert.ok(/data-exp="detail"/.test(src), '前端导出下拉含详情入口');
  // 后端 returnList 按仓统计
  const be = fs.readFileSync(path.join(__dirname, '..', 'src', 'routes', 'dashboard.js'), 'utf8');
  // ★ 2026-11-30 导出升级：导出走后端 exceljs，退货组 sheet 由 service 生成，前端不再有 aoaRet
  const svc = fs.readFileSync(path.join(__dirname, '..', 'src', 'services', 'dashboardExport.js'), 'utf8');
  assert.ok(svc.includes("name: '退货组'"), '导出 service 含退货组 sheet');
  assert.ok(be.includes('isReturnWarehouse'), '后端导出按退货仓标记只输出退货组');
});
