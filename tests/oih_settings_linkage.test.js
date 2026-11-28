// ============================================================================
// 订单导入（新）联动系统设置 回归（2026-11-24）
//   1) 导入时优先用系统设置「物流映射」解析快递公司编码；
//   2) 未命中映射时回退内置规则（STO→申通等）保持兼容；
//   3) 保存偏远规则后 recalcOihRows 重算 oih_rows 已导入数据；
//   4) 地区分析只统计「已配置偏远规则」的快递公司（carrier_scope）；
//   5) dashboard 返回 platform_stats（统计/未统计平台）与 config_summary。
// ============================================================================
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const express = require('express');
const crypto = require('node:crypto');

const root = path.join(__dirname, '..');
const db = require('../src/db/driver').openDatabase(':memory:');
const dbEntry = require.resolve('../src/db');
assert.ok(!require.cache[dbEntry], '本测试须独立进程运行');
require.cache[dbEntry] = { id: dbEntry, filename: dbEntry, loaded: true, exports: db };

process.env.ERP_JWT_SECRET = crypto.randomBytes(48).toString('hex');
process.env.NODE_ENV = 'test';

const hub = require('../src/services/orderImportHub');
const expressRegion = require('../src/services/expressRegion');
const expressMap = require('../src/services/expressMap');
const regionNormalize = require('../src/services/regionNormalize');

function resetSchema() {
  for (const t of ['oih_rows', 'oih_batches', 'oih_dash_cache', 'oih_rejects', 'oih_dedup',
    'express_region_rules', 'app_settings', 'shentong_region_class']) {
    db.exec(`DROP TABLE IF EXISTS ${t}`);
  }
  db.exec(`
    CREATE TABLE oih_batches (
      batch_id INTEGER PRIMARY KEY AUTOINCREMENT, file_name TEXT,
      platform_count INTEGER NOT NULL DEFAULT 0, total_rows INTEGER NOT NULL DEFAULT 0,
      inserted_rows INTEGER NOT NULL DEFAULT 0, skipped_rows INTEGER NOT NULL DEFAULT 0,
      failed_rows INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'processing',
      message TEXT, operator TEXT, created_at TEXT, finished_at TEXT
    );
    CREATE TABLE oih_rows (
      row_id INTEGER PRIMARY KEY AUTOINCREMENT, batch_id INTEGER NOT NULL,
      platform TEXT, sheet_name TEXT, waybill_no TEXT, owner_name TEXT, shop_name TEXT,
      express_company TEXT, carrier TEXT, is_shentong INTEGER NOT NULL DEFAULT 0,
      order_date TEXT, to_province TEXT, to_city TEXT, to_district TEXT,
      region_class TEXT NOT NULL DEFAULT '其他', quantity REAL NOT NULL DEFAULT 1,
      receiver_name TEXT, receiver_address TEXT, raw_json TEXT, created_at TEXT
    );
    CREATE TABLE oih_dash_cache (cache_key TEXT PRIMARY KEY, data TEXT NOT NULL, created_at TEXT);
    CREATE TABLE oih_rejects (id INTEGER PRIMARY KEY AUTOINCREMENT, batch_id INTEGER, platform TEXT,
      sheet_name TEXT, excel_row INTEGER, reason_type TEXT, reason TEXT, waybill_no TEXT,
      owner_name TEXT, raw_json TEXT);
    CREATE TABLE oih_dedup (id INTEGER PRIMARY KEY AUTOINCREMENT, batch_id INTEGER, dedup_key TEXT,
      sheet_name TEXT, excel_row INTEGER);
    CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT);
    CREATE TABLE shentong_region_class (province TEXT, city TEXT, region_class TEXT);
  `);
  expressRegion.ensureTable(db);
}

// ---------- 1. normalizeCarrier 映射优先级 ----------
test('normalizeCarrier: 系统设置物流映射优先，未命中回退内置规则', () => {
  const resolve = (s) => (s === 'JTSD' ? '极兔速递' : s); // 模拟 mapResolve
  assert.equal(hub.normalizeCarrier('JTSD', '聚水潭', '123', resolve), '极兔速递', '命中映射用配置名');
  assert.equal(hub.normalizeCarrier('STO', '店管家', '123', resolve), '申通快递', '未命中映射回退内置 STO');
  assert.equal(hub.normalizeCarrier('极兔', '百世', '123', resolve), '极兔速递', '未命中映射回退内置名称');
  assert.equal(hub.normalizeCarrier('N', '百世', '123', resolve), '', '单字母 N 仍过滤');
  // 店管家 77 开头强制申通（最高优先级，不受映射影响）
  assert.equal(hub.normalizeCarrier('中通', '店管家', '77123456', resolve), '申通快递', '店管家77开头强制申通');
});

// ---------- 2. expressMap.createResolver 从 app_settings 读取 ----------
test('expressMap: createResolver 读取系统设置映射，编码→名称', () => {
  resetSchema();
  expressMap.resetDefaults(db); // STO/ZTO/YTO4/YTO5/SF/DBKD
  const resolve = expressMap.createResolver(db);
  assert.equal(resolve('sto'), '申通快递');
  assert.equal(resolve('ZTO'), '中通快递');
  assert.equal(resolve('DBKD'), '德邦快递');
  assert.equal(resolve('UNKNOWN'), 'UNKNOWN', '未知编码原样保留');
});

// ---------- 3. recalcOihRows 重算已导入数据 ----------
test('recalcOihRows: 保存偏远规则后重算 oih_rows 地区分类', () => {
  resetSchema();
  db.prepare(`INSERT INTO oih_rows(batch_id,platform,carrier,is_shentong,to_province,to_city,region_class)
    VALUES(1,'测试','申通快递',1,'新疆维吾尔自治区','乌鲁木齐市','正常')`).run();
  db.prepare(`INSERT INTO oih_rows(batch_id,platform,carrier,is_shentong,to_province,to_city,region_class)
    VALUES(1,'测试','申通快递',1,'广东省','深圳市','正常')`).run();
  const r = expressRegion.saveRules(db, '申通快递', {
    '大偏远': [{ province: '新疆维吾尔自治区', city: '', district: '' }], '小偏远': [], '正常': [],
  });
  assert.ok(r.oihRecalced >= 1, '应至少重算 1 条（新疆由正常→大偏远）');
  const xj = db.prepare("SELECT region_class FROM oih_rows WHERE to_province='新疆维吾尔自治区'").get();
  const gd = db.prepare("SELECT region_class FROM oih_rows WHERE to_province='广东省'").get();
  assert.equal(xj.region_class, '大偏远');
  assert.equal(gd.region_class, '正常');
});

// ---------- 3.5 regionNormalize.resolveProvince：地级市归省 ----------
test('resolveProvince: 临沂市→山东省，直辖市/简称/全称归一', () => {
  assert.equal(regionNormalize.resolveProvince('临沂市'), '山东省');
  assert.equal(regionNormalize.resolveProvince('青岛'), '山东省');
  assert.equal(regionNormalize.resolveProvince('北京'), '北京市');
  assert.equal(regionNormalize.resolveProvince('北京市'), '北京市');
  assert.equal(regionNormalize.resolveProvince('四川'), '四川省');
  assert.equal(regionNormalize.resolveProvince('四川省'), '四川省');
  assert.equal(regionNormalize.resolveProvince('重庆'), '重庆市');
  assert.equal(regionNormalize.resolveProvince('广西壮族自治区'), '广西壮族自治区');
});

// ---------- 4+5. dashboard 集成：carrier_scope / platform_stats / config_summary ----------
test('dashboard: carrier_scope 与 platform_stats / config_summary 契约', async () => {
  resetSchema();

  // 在加载 router 之前替换鉴权中间件为放行桩（router 在 require 时解构捕获 auth/menuGate）
  const authPath = require.resolve('../src/middleware/auth');
  const rbacPath = require.resolve('../src/middleware/rbac');
  const origAuth = require(authPath);
  const origRbac = require(rbacPath);
  require.cache[authPath].exports = { ...origAuth, auth: (req, res, next) => { req.user = { user_id: 1, username: 'tester' }; next(); } };
  require.cache[rbacPath].exports = { ...origRbac, menuGate: () => (req, res, next) => next(), roleGate: () => (req, res, next) => next() };
  // 清掉可能已缓存的 router
  const routerPath = require.resolve('../src/routes/order-import-hub');
  delete require.cache[routerPath];

  const router = require('../src/routes/order-import-hub');
  const app = express();
  app.use(express.json());
  app.use('/api/order-import-hub', router);
  const server = await new Promise((resolve, reject) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
    s.once('error', reject);
  });
  const base = `http://127.0.0.1:${server.address().port}/api/order-import-hub`;

  // 造数据（★ 2026-11-29 冷热分离：无日期查询走冷路径只信统计表；
  //   本测试要测实时聚合口径，给今天日期走热段 dashboardFromRawRows）
  const today = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const todayStr = today.getFullYear() + '-' + pad(today.getMonth() + 1) + '-' + pad(today.getDate());
  const ins = (platform, carrier, prov) => db.prepare(
    `INSERT INTO oih_rows(batch_id,platform,carrier,is_shentong,to_province,region_class,order_date)
     VALUES(1,?,?,?,?, '正常', ?)`
  ).run(platform, carrier, carrier === '申通快递' ? 1 : 0, prov, todayStr);
  ins('平台A', '申通快递', '广东省');        // 正常
  ins('平台A', '申通快递', '临沂市');        // 地级市 → 应归入山东省
  ins('平台A', '申通快递', '四川省');        // 配置为小偏远
  ins('平台B', '申通快递', '');             // 无省市区 → 不参与统计
  ins('平台C', '中通快递', '广东省');        // 未配置偏远规则 → 不参与统计

  expressRegion.saveRules(db, '申通快递', {
    '大偏远': [{ province: '新疆维吾尔自治区', city: '', district: '' }],
    '小偏远': [{ province: '四川省', city: '', district: '' }], '正常': [],
  });
  db.prepare('DELETE FROM oih_dash_cache').run();

  const res = await fetch(base + '/dashboard?start=' + todayStr + '&end=' + todayStr);
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.carrier_scope.filtered, true, '有配置时启用快递公司范围过滤');
  assert.deepEqual(data.carrier_scope.carriers, ['申通快递']);
  assert.ok(data.platform_stats.counted.includes('平台A'), '平台A 应参与统计');
  assert.ok(!data.platform_stats.counted.includes('平台C'), '平台C 快递公司未配置，不参与');
  const exB = data.platform_stats.excluded.find((x) => x.platform === '平台B');
  const exC = data.platform_stats.excluded.find((x) => x.platform === '平台C');
  assert.equal(exB && exB.reason, '无收件省市区数据');
  assert.equal(exC && exC.reason, '快递公司未配置偏远规则');
  assert.ok(Array.isArray(data.config_summary.regionCarriers));
  assert.equal(typeof data.config_summary.expressMapCount, 'number');

  // ★ 省份唯一显示：临沂市→山东省；四川省（小偏远）只出现一次且不再出现在正常
  const bp = data.by_class_province || {};
  const allProvs = ['大偏远', '小偏远', '正常'].flatMap((k) => (bp[k] || []).map((x) => x.province));
  assert.equal(new Set(allProvs).size, allProvs.length, '每个省份只能显示一次');
  assert.ok(!allProvs.includes('临沂市'), '不应出现地级市「临沂市」');
  assert.ok((bp['正常'] || []).some((x) => x.province === '山东省'), '临沂市应归入山东省');
  assert.ok((bp['小偏远'] || []).some((x) => x.province === '四川省'), '四川省应归入小偏远');
  assert.ok(!(bp['正常'] || []).some((x) => x.province === '四川省'), '四川省不应同时出现在正常');

  server.close();
  // 恢复
  require.cache[authPath].exports = origAuth;
  require.cache[rbacPath].exports = origRbac;
  delete require.cache[routerPath];
  delete process.env.ERP_JWT_SECRET;
  delete process.env.NODE_ENV;
  delete require.cache[dbEntry];
  db.close();
});
