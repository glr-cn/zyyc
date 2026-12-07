// ============================================================================
// 库内工时调整回归（2026-11-23）
//   1. 项目「上架」「补货」并轨为「上架补货」——新下拉/模板用新值，
//      历史旧值仍校验放行（编辑/查看旧记录不破坏）。
//   2. 单位新增「行」，库内默认单位由「件」改为「行」。
// ============================================================================
const { test } = require('node:test');
const assert = require('node:assert/strict');
const svc = require('../src/services/workhours');
const { openDatabase } = require('../src/db/driver');

const db = openDatabase(':memory:');
db.close = () => {};
// 发货/收货校验需要 customers 表（resolveCustomer），建最小结构
db.exec(`CREATE TABLE customers (
  customer_id INTEGER PRIMARY KEY, company_name TEXT, short_name TEXT, owner_name TEXT,
  warehouse TEXT, coop_status TEXT DEFAULT '合作中', is_deleted INTEGER DEFAULT 0, default_unit TEXT DEFAULT '单'
);`);
db.prepare(`INSERT INTO customers(customer_id,company_name,owner_name,warehouse,coop_status) VALUES(1,'测试货主','测试货主','龙湖仓','合作中')`).run();

const baseKuNei = (over) => ({
  warehouse: '龙湖仓', work_type: '库内', date: '2026-11-23',
  project: '上架补货', unit: '行', main_hours: 2, workload: 10,
  ...over,
});

test('UNITS 含「行」且库内合法', () => {
  assert.ok(svc.UNITS.includes('行'), '标准单位应含「行」');
  assert.equal(svc.validateByType('库内', baseKuNei(), db), null, '项目上架补货+单位行应合法');
  assert.equal(svc.validateByType('库内', baseKuNei({ unit: '件' }), db), null, '旧单位件仍兼容');
  assert.equal(svc.validateByType('库内', baseKuNei({ unit: '单' }), db), null, '单位单仍合法');
  assert.equal(svc.validateByType('库内', baseKuNei({ unit: '箱' }), db), null, '单位箱仍合法');
});

test('项目并轨：上架补货合法，单独上架/补货历史放行，其他旧值拒绝', () => {
  assert.equal(svc.validateByType('库内', baseKuNei({ project: '上架补货' }), db), null, '新值合法');
  assert.equal(svc.validateByType('库内', baseKuNei({ project: '快递装车' }), db), null, '「快递装车」合法（2026-12-07 新增）');
  assert.equal(svc.validateByType('库内', baseKuNei({ project: '其他' }), db), null, '「其他」合法（2026-11-24 新增）');
  assert.equal(svc.validateByType('库内', baseKuNei({ project: '上架' }), db), null, '历史「上架」放行');
  assert.equal(svc.validateByType('库内', baseKuNei({ project: '补货' }), db), null, '历史「补货」放行');
  const bad = svc.validateByType('库内', baseKuNei({ project: '不存在项目' }), db);
  assert.match(bad, /项目非法/);
});

test('新下拉不再含单独「上架」「补货」，含「上架补货」；LEGACY 单列旧值', () => {
  const opts = svc.PROJECT_OPTIONS['库内'];
  assert.ok(opts.includes('上架补货'), '应含并轨值');
  assert.ok(opts.includes('快递装车'), '应含「快递装车」（2026-12-07 新增）');
  assert.ok(opts.includes('其他'), '应含「其他」（2026-11-24 新增）');
  assert.ok(!opts.includes('上架'), '不应再含单独「上架」');
  assert.ok(!opts.includes('补货'), '不应再含单独「补货」');
  assert.deepEqual(svc.LEGACY_PROJECT_OPTIONS['库内'].slice().sort(), ['上架', '补货']);
});

test('其他工时类型单位校验不受影响', () => {
  assert.equal(svc.validateByType('发货', {
    warehouse: '龙湖仓', work_type: '发货', date: '2026-11-23',
    customer_name: '测试货主', unit: '行', ship_orders: 3, main_hours: 1,
  }, db), null, '发货也可用「行」单位（通用白名单）');
});
