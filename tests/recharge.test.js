'use strict';
// 充值记录测试：迁移幂等（绝不 DROP）+ 快照规则 + 单价历史 + 库存统计 + 菜单/前端注册
const test = require('node:test');
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { openDatabase } = require('../src/db/driver');

const ROOT = path.resolve(__dirname, '..');
const MIGRATE_SRC = fs.readFileSync(path.join(ROOT, 'src/db/migrateRecharge.js'), 'utf8');

function freshDb() {
  const d = openDatabase(':memory:');
  d.exec(`CREATE TABLE customers (customer_id INTEGER PRIMARY KEY, company_name TEXT NOT NULL,
    short_name TEXT, customer_code TEXT, customer_type TEXT, is_deleted INTEGER DEFAULT 0);`);
  d.exec(`INSERT INTO customers (customer_id, company_name, short_name, customer_type) VALUES
    (1,'测试客户甲','甲','快运物流'), (2,'测试客户乙','乙','快运物流');`);
  return d;
}

test('迁移：六表幂等建表，重复执行无副作用，绝不 DROP', () => {
  const d = freshDb();
  const migrate = require('../src/db/migrateRecharge');
  assert.equal(migrate.run(d).changed, true);
  assert.equal(migrate.run(d).changed, false);
  for (const t of ['rc_express_companies', 'rc_express_price_history', 'rc_customer_carriers',
    'rc_customer_price_history', 'rc_recharge_records', 'rc_label_issues']) {
    const cols = d.prepare('PRAGMA table_info(' + t + ')').all().map((c) => c.name);
    assert.ok(cols.length > 0, '表缺列 ' + t);
  }
  const codeOnly = MIGRATE_SRC.replace(/\/\/[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '');
  // ★ DROP TABLE 白名单：唯一允许的是 rc_company_shops 结构重建（customer_id→shop_id），
  //   该路径是"建新表→搬数据→删旧空壳→改名"，业务数据全部搬走，不违反数据安全铁律。
  //   除此之外不得出现任何 DROP TABLE。
  const drops = codeOnly.match(/DROP\s+TABLE[^\n;]*/gi) || [];
  for (const dLine of drops) assert.ok(/rc_company_shops_new|rc_company_shops/i.test(dLine),
    '出现白名单外的 DROP TABLE: ' + dLine);
  assert.ok(drops.every((x) => /rc_company_shops/i.test(x)), 'DROP 仅限绑定表结构重建');
  d.close();
});

test('快照规则：录单号→金额反算（amount=count×price），单价变更不回溯历史', () => {
  const d = freshDb();
  require('../src/db/migrateRecharge').run(d);
  const svc = require('../src/services/recharge');
  // 建档：快递公司单价 1.00
  d.prepare('INSERT INTO rc_express_companies (company_name,current_price) VALUES (?,?)').run('中通', 1);
  const companyId = d.prepare('SELECT company_id FROM rc_express_companies').get().company_id;
  // ★ m06303 严格模式：express 新建必须带已绑定店铺
  d.prepare('INSERT INTO rc_platforms (platform_name,sort) VALUES (?,?)').run('测试平台', 0);
  const platformId = d.prepare('SELECT platform_id FROM rc_platforms').get().platform_id;
  d.prepare('INSERT INTO rc_shops (platform_id,shop_name) VALUES (?,?)').run(platformId, '测试店铺');
  const shopId = d.prepare('SELECT shop_id FROM rc_shops').get().shop_id;
  d.prepare('INSERT INTO rc_company_shops (company_id,shop_id) VALUES (?,?)').run(companyId, shopId);
  const amount = 5.9, price = 1;
  d.prepare(`INSERT INTO rc_recharge_records (scope,company_id,carrier,company_name,amount,unit_price,waybill_count,recharge_time)
    VALUES ('express',?,?,?,?,?,?,?)`).run(companyId, '中通', '中通', amount, price, Math.floor(amount / price), '2026-11-28 09:00');
  const before = d.prepare('SELECT waybill_count FROM rc_recharge_records').get().waybill_count;
  assert.equal(before, 5, 'floor(5.9/1)=5');
  // 单价变更为 2.00（写历史）— 历史记录不应变化
  d.prepare('UPDATE rc_express_companies SET current_price=2 WHERE company_id=?').run(companyId);
  d.prepare('INSERT INTO rc_express_price_history (company_id,old_price,new_price,operator) VALUES (?,?,?,?)')
    .run(companyId, 1, 2, 'admin');
  const after = d.prepare('SELECT waybill_count,unit_price FROM rc_recharge_records').get();
  assert.equal(after.waybill_count, 5, '单价变更后历史折算不变');
  assert.equal(after.unit_price, 1, '单价快照不变');
  // ★ 口径反转：录单号→金额反算。录 3 个单号 × 单价 2 = 金额 6.00
  const user = { user_id: 1, display_name: 'admin' };
  const r = svc.createRecord(d, { scope: 'express', company_id: companyId, shop_id: shopId, waybill_count: 3,
    recharge_time: '2026-11-28 10:00' }, null, user);
  assert.equal(r.waybill_count, 3, '单号数 3');
  assert.equal(r.amount, 6, '金额反算 = 3 × 2 = 6（后端按单价反算，不信任前端金额）');
  const newest = d.prepare('SELECT waybill_count,amount,unit_price FROM rc_recharge_records ORDER BY record_id DESC LIMIT 1').get();
  assert.equal(newest.waybill_count, 3);
  assert.equal(newest.amount, 6);
  assert.equal(newest.unit_price, 2, '单价快照 = 变更后的当前价');
  const hist = d.prepare('SELECT COUNT(*) c FROM rc_express_price_history').get().c;
  assert.equal(hist, 1, '变更历史已记录');
  d.close();
});

test('库存统计：累计充值 - 累计领用（实时聚合，不存冗余）', () => {
  const d = freshDb();
  require('../src/db/migrateRecharge').run(d);
  d.prepare('INSERT INTO rc_customer_carriers (customer_id,customer_name,carrier,current_price) VALUES (?,?,?,?)')
    .run(1, '测试客户甲', '申通', 1);
  const lid = d.prepare('SELECT link_id FROM rc_customer_carriers').get().link_id;
  d.prepare(`INSERT INTO rc_recharge_records (scope,customer_id,link_id,carrier,customer_name,amount,unit_price,waybill_count,recharge_time)
    VALUES ('customer',?,?,?,?,?,?,?,?)`).run(1, lid, '申通', '测试客户甲', 100, 1, 100, '2026-11-28 09:00');
  d.prepare(`INSERT INTO rc_label_issues (customer_id,link_id,customer_name,carrier,quantity,issue_time)
    VALUES (?,?,?,?,?,?)`).run(1, lid, '测试客户甲', '申通', 30, '2026-11-28 10:00');
  const row = d.prepare(`SELECT
    COALESCE((SELECT SUM(waybill_count) FROM rc_recharge_records WHERE link_id=?),0) recharged,
    COALESCE((SELECT SUM(quantity) FROM rc_label_issues WHERE link_id=?),0) issued`).get(lid, lid);
  assert.equal(row.recharged - row.issued, 70, '剩余库存 = 100 - 30 = 70');
  d.close();
});

test('静态断言：菜单种子、路由挂载、前端注册、口径反转（录单号）齐全', () => {
  const seed = fs.readFileSync(path.join(ROOT, 'src/db/menu_seed.sql'), 'utf8');
  assert.match(seed, /'recharge_records'/, '菜单种子含 recharge_records path');
  const server = fs.readFileSync(path.join(ROOT, 'src/server.js'), 'utf8');
  assert.match(server, /app\.use\('\/api\/recharge'/, 'server 挂载 /api/recharge');
  const dbIndex = fs.readFileSync(path.join(ROOT, 'src/db/index.js'), 'utf8');
  assert.match(dbIndex, /migrateRecharge/, 'runMigrations 注册 migrateRecharge');
  const tabs = fs.readFileSync(path.join(ROOT, 'public/js/tabs.js'), 'utf8');
  assert.match(tabs, /recharge_records:/, 'PAGE_META 已注册');
  const loader = fs.readFileSync(path.join(ROOT, 'public/js/_page_loader.js'), 'utf8');
  assert.match(loader, /recharge_records:\s*'js\/recharge-records\.js'/, '懒加载 MAP 已注册');
  const page = fs.readFileSync(path.join(ROOT, 'public/js/recharge-records.js'), 'utf8');
  assert.match(page, /ERP_PAGES\[PAGE\]\s*=\s*mount/, '页面脚本已注册 mount');
  // ★ 口径反转：前端无 OCR 残留、单号主输入、单价只读解锁
  assert.ok(!/recognizeAmount|rc-ocr|f_ocr/.test(page), '前端无 OCR 代码残留');
  assert.match(page, /f_count/, '前端含充值单号主输入');
  assert.match(page, /waybill_count/, '前端提交 waybill_count');
  const svcSrc = fs.readFileSync(path.join(ROOT, 'src/services/recharge.js'), 'utf8');
  assert.match(svcSrc, /parsePositive\(body\.waybill_count/, '后端 createRecord 录单号');
  assert.match(svcSrc, /round2\(count \* price\)/, '金额 = count × price 反算');
});

test('事故根治：迁移在 listen 前同步执行，充值迁移已入快照清单', () => {
  const server = fs.readFileSync(path.join(ROOT, 'src/server.js'), 'utf8');
  // db.runMigrations(); 必须出现在 app.listen(PORT...) 之前（不能藏在 listen 回调的 setImmediate 里）
  // 用带分号/参数的调用签名定位真实代码，避开注释里的同名说明文字
  const migAt = server.indexOf('db.runMigrations();');
  const listenAt = server.indexOf('app.listen(PORT');
  assert.ok(migAt >= 0 && listenAt >= 0, 'server 同时含同步迁移与 listen');
  assert.ok(migAt < listenAt, 'db.runMigrations(); 必须在 app.listen(PORT) 之前同步执行');
  // 快照清单必须包含充值两张表的迁移（否则迁移前不留回滚点）
  const snap = fs.readFileSync(path.join(ROOT, 'src/db/preMigrateSnapshot.js'), 'utf8');
  assert.match(snap, /'migrateRecharge\.js'/, '快照清单含 migrateRecharge.js');
  assert.match(snap, /'migrateRechargeSoftDelete\.js'/, '快照清单含 migrateRechargeSoftDelete.js');
});

test('路由源码：导出路径在 /:id 前，图片校验、BLOB 读取齐全', () => {
  const route = fs.readFileSync(path.join(ROOT, 'src/routes/recharge.js'), 'utf8');
  assert.ok(route.indexOf("router.get('/records/export'") < route.indexOf("router.put('/records/:id'"),
    '导出路径必须在 /records/:id 前');
  assert.ok(route.indexOf("router.get('/issues/export'") < route.indexOf("router.put('/issues/:id'"),
    '领用导出路径必须在 /issues/:id 前');
  // 业务计算已抽离到 services/recharge.js，路由只保留接线
  const svcSrc = fs.readFileSync(path.join(ROOT, 'src/services/recharge.js'), 'utf8');
  assert.match(svcSrc, /validImage/, '图片魔数校验在 service 层');
  assert.match(svcSrc, /image_blob/, 'BLOB 写入在 service 层');
  assert.match(route, /image_blob/, 'BLOB 存储存在（导出/审计字段）');
  assert.match(route, /GET \/image\/:id|router\.get\('\/image\/:id'/, '图片读取接口存在');
  assert.match(route, /readonlyGate/, '只读门禁存在');
  assert.match(route, /recycleService/, '软删除接入回收站');
  assert.match(svcSrc, /超过剩余库存/, '超额领用拦截在 service 层');
});

test('软删除迁移：老库补列幂等，默认 0 不影响历史数据', () => {
  const d = freshDb();
  require('../src/db/migrateRecharge').run(d);
  // 模拟老库：删掉两张表的软删列（migrateRecharge 新 DDL 会带，这里回滚到旧形态）
  d.exec('ALTER TABLE rc_recharge_records DROP COLUMN is_deleted');
  d.exec('ALTER TABLE rc_recharge_records DROP COLUMN deleted_at');
  d.exec('ALTER TABLE rc_label_issues DROP COLUMN is_deleted');
  d.exec('ALTER TABLE rc_label_issues DROP COLUMN deleted_at');
  const mig = require('../src/db/migrateRechargeSoftDelete');
  const r1 = mig.run(d);
  assert.equal(r1.added.length, 4, '补齐 4 个软删列');
  const r2 = mig.run(d);
  assert.equal(r2.added.length, 0, '重复执行无副作用');
  for (const t of ['rc_recharge_records', 'rc_label_issues']) {
    const cols = d.prepare('PRAGMA table_info(' + t + ')').all().map((c) => c.name);
    assert.ok(cols.includes('is_deleted') && cols.includes('deleted_at'), t + ' 含软删列');
  }
  d.close();
});

test('批次聚合凭证图：只选真正有 BLOB 的行，跳过「有 mime 无图」的坏行（裂图回归）', () => {
  const d = freshDb();
  require('../src/db/migrateRecharge').run(d);
  const svc = require('../src/services/recharge');
  const user = { user_id: 1, display_name: 'admin' };
  const c = svc.createCompany(d, { company_name: '中通', current_price: 1, shop_ids: [] }, 'admin');
  const plat = svc.createPlatform(d, { platform_name: '菜鸟' });
  const s1 = svc.createShop(d, { platform_id: plat, shop_name: '店A' });
  const s2 = svc.createShop(d, { platform_id: plat, shop_name: '店B' });
  svc.replaceCompanyShops(d, c, [s1, s2]);
  const batch = 'batch_img_test';
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c636000020000050001a5f64540000000049454e44ae426082', 'hex');
  // 行1：有 mime 但无 BLOB（坏数据），行2：真有图
  const r1 = svc.createRecord(d, { scope: 'express', company_id: c, shop_id: s1,
    waybill_count: 10, recharge_time: '2026-11-30 09:00' }, null, user, batch);
  d.prepare("UPDATE rc_recharge_records SET image_mime='image/png', image_name='bad.png' WHERE record_id=?").run(r1.record_id);
  const r2 = svc.createRecord(d, { scope: 'express', company_id: c, shop_id: s2,
    waybill_count: 5, recharge_time: '2026-11-30 09:00' },
    { buffer: png, originalname: 'ok.png' }, user, batch);
  const row = svc.queryRecordsGrouped(d, { scope: 'express' }).data[0];
  assert.equal(row.image_record_id, r2.record_id, '凭证图 ID 必须指向真正有图的那行，而非坏行');
  const img = svc.readImage(d, row.image_record_id);
  assert.equal(Buffer.from(img.image_blob).slice(0, 8).toString('hex'), '89504e470d0a1a0a', '读出真 PNG 魔数');
  assert.ok(!row.records.some((x) => 'image_blob' in x), 'records[] 明细不泄漏 BLOB');
  d.close();
});

test('领用人迁移：rc_label_issues.issued_by 幂等补列，历史默认空串', () => {
  const d = freshDb();
  require('../src/db/migrateRecharge').run(d);
  // 模拟老库：删掉 issued_by 列（新版 schema 已含，这里回滚到旧形态）
  d.exec('ALTER TABLE rc_label_issues DROP COLUMN issued_by');
  const mig = require('../src/db/migrateRechargeIssuedBy');
  const r1 = mig.run(d);
  assert.deepEqual(r1.added, ['rc_label_issues.issued_by'], '补齐 issued_by 列');
  const r2 = mig.run(d);
  assert.equal(r2.added.length, 0, '重复执行无副作用');
  const colInfo = d.prepare('PRAGMA table_info(rc_label_issues)').all().find((c) => c.name === 'issued_by');
  assert.ok(colInfo, 'issued_by 列存在');
  assert.equal(colInfo.dflt_value, "''", '历史数据默认空串');
  d.close();
});

test('领用人必填：createIssue/updateIssue 缺 issued_by 抛错', () => {
  const d = freshDb();
  require('../src/db/migrateRecharge').run(d);
  const svc = require('../src/services/recharge');
  const user = { user_id: 1, display_name: 'admin' };
  d.prepare('INSERT INTO rc_customer_carriers (customer_id,customer_name,carrier,current_price) VALUES (?,?,?,?)')
    .run(1, '测试客户甲', '申通', 1);
  const lid = d.prepare('SELECT link_id FROM rc_customer_carriers').get().link_id;
  svc.createRecord(d, { scope: 'customer', link_id: lid, waybill_count: 10, recharge_time: '2026-11-28 09:00' }, null, user);
  // 缺 issued_by 必须被拦截
  assert.throws(() => svc.createIssue(d, { link_id: lid, quantity: 1, issue_time: '2026-11-28 10:00' }, user), /领用人必填/);
  // 带 issued_by 正常落库并可查
  const r = svc.createIssue(d, { link_id: lid, quantity: 2, issued_by: '赵六', issue_time: '2026-11-28 10:01' }, user);
  const row = d.prepare('SELECT issued_by FROM rc_label_issues WHERE issue_id=?').get(r.issue_id);
  assert.equal(row.issued_by, '赵六', 'issued_by 正确落库');
  // 编辑也必填
  assert.throws(() => svc.updateIssue(d, r.issue_id, { quantity: 2, issue_time: '2026-11-28 10:01' }), /领用人必填/);
  d.close();
});

test('事务串行化：BEGIN IMMEDIATE 包裹领用写入，重复 N 次零残留', () => {
  const d = freshDb();
  require('../src/db/migrateRecharge').run(d);
  const svc = require('../src/services/recharge');
  // 断言两个写入函数确实经过 withImmediateTx（源码锁定，防未来回归）
  const src = require('fs').readFileSync(require('path').join(ROOT, 'src/services/recharge.js'), 'utf8');
  assert.match(src, /BEGIN IMMEDIATE/, '存在 BEGIN IMMEDIATE 写事务');
  assert.ok(/function createIssue[\s\S]*?withImmediateTx[\s\S]*?INSERT INTO/.test(src), 'createIssue 在写事务内校验+插入');
  assert.ok(/function updateIssue[\s\S]*?withImmediateTx[\s\S]*?UPDATE/.test(src), 'updateIssue 在写事务内校验+更新');
  // 行为：连续领用直到耗尽，第 N+1 次必被拦截且无残留
  d.prepare('INSERT INTO rc_customer_carriers (customer_id,customer_name,carrier,current_price) VALUES (?,?,?,?)')
    .run(1, '测试客户甲', '申通', 1);
  const lid = d.prepare('SELECT link_id FROM rc_customer_carriers').get().link_id;
  const user = { user_id: 1, display_name: 'admin' };
  svc.createRecord(d, { scope: 'customer', link_id: lid, waybill_count: 1, recharge_time: '2026-11-28 09:00' }, null, user);
  svc.createIssue(d, { link_id: lid, quantity: 1, issued_by: '张三', issue_time: '2026-11-28 10:00' }, user);
  assert.equal(svc.getRemaining(d, lid), 0);
  assert.throws(() => svc.createIssue(d, { link_id: lid, quantity: 1, issued_by: '张三', issue_time: '2026-11-28 10:01' }, user), /超过剩余库存/);
  assert.equal(d.prepare('SELECT COUNT(*) c FROM rc_label_issues').get().c, 1, '被拦截的领用未落库（无半条残留）');
  d.close();
});

test('按月对账：CASE WHEN 单次扫描算期初/本月/期末，左闭右开跨月不重不漏', () => {
  const d = freshDb();
  require('../src/db/migrateRecharge').run(d);
  const svc = require('../src/services/recharge');
  d.prepare('INSERT INTO rc_customer_carriers (customer_id,customer_name,carrier,current_price) VALUES (?,?,?,?)')
    .run(1, '测试客户甲', '申通', 1);
  const lid = d.prepare('SELECT link_id FROM rc_customer_carriers').get().link_id;
  const rec = (amount, count, time) => d.prepare(`INSERT INTO rc_recharge_records
    (scope,customer_id,link_id,carrier,customer_name,amount,unit_price,waybill_count,recharge_time)
    VALUES ('customer',?,?,?,?,?,?,?,?)`).run(1, lid, '申通', '测试客户甲', amount, 1, count, time);
  const iss = (qty, time) => d.prepare(`INSERT INTO rc_label_issues
    (customer_id,link_id,customer_name,carrier,quantity,issue_time) VALUES (?,?,?,?,?,?)`)
    .run(1, lid, '测试客户甲', '申通', qty, time);
  // 10 月（期初之前）
  rec(100, 100, '2026-10-15 09:00');
  iss(30, '2026-10-20 10:00');
  // 10 月负数记录（验证期初聚合能正确处理负数，口径天然一致）
  rec(-10, -10, '2026-10-25 11:00');
  // 11 月（本月）
  rec(50, 50, '2026-11-05 09:00');
  iss(20, '2026-11-10 10:00');
  // 12 月 1 日 00:00 恰好是下月边界，必须排除
  rec(10, 10, '2026-12-01 00:00');

  const r = svc.monthlyStockRows(d, { month: '2026-11' });
  assert.equal(r.start, '2026-11-01 00:00');
  assert.equal(r.next, '2026-12-01 00:00');
  assert.equal(r.rows.length, 1);
  const row = r.rows[0];
  assert.equal(row.opening, 60, '期初 = 10月充值100 - 退款10 - 领用30 = 60');
  assert.equal(row.month_recharge, 50, '本月充值单号 = 50（含退款负数，12月边界排除）');
  assert.equal(row.month_issue, 20, '本月领用 = 20');
  assert.equal(row.closing, 90, '期末 = 60 + 50 - 20 = 90');
  assert.equal(row.month_amount, 50, '本月充值金额 = 50');

  // 自定义时间段与按月份口径一致
  const r2 = svc.monthlyStockRows(d, { dateFrom: '2026-11-01', dateTo: '2026-11-30' });
  assert.deepEqual(r2.rows, r.rows, '自定义区间结果与按月一致');
  // 非法月份被拦截
  assert.throws(() => svc.monthRange({ month: '2026-13' }), /月份格式/);
  assert.throws(() => svc.monthRange({}), /请选择月份或时间段/);
  // 软删本月充值后，本月充值归零、期末下降 50
  const novId = d.prepare("SELECT record_id FROM rc_recharge_records WHERE recharge_time='2026-11-05 09:00'").get().record_id;
  svc.markRecordDeleted(d, novId);
  const r3 = svc.monthlyStockRows(d, { month: '2026-11' });
  assert.equal(r3.rows[0].month_recharge, 0, '软删本月充值后本月充值归零');
  assert.equal(r3.rows[0].closing, 40, '软删后期末 = 60 + 0 - 20 = 40');
  d.close();
});

test('按月对账：快递公司维度流水（无领用，只看充值金额）', () => {
  const d = freshDb();
  require('../src/db/migrateRecharge').run(d);
  const svc = require('../src/services/recharge');
  d.prepare('INSERT INTO rc_express_companies (company_name,current_price) VALUES (?,?)').run('中通', 1);
  const cid = d.prepare('SELECT company_id FROM rc_express_companies').get().company_id;
  const rec = (amount, count, time) => d.prepare(`INSERT INTO rc_recharge_records
    (scope,company_id,carrier,company_name,amount,unit_price,waybill_count,recharge_time)
    VALUES ('express',?,?,?,?,?,?,?)`).run(cid, '中通', '中通', amount, 1, count, time);
  rec(200, 200, '2026-10-15 09:00');
  rec(80, 40, '2026-11-05 09:00');
  rec(5, 5, '2026-12-01 00:00');
  const r = svc.monthlyExpressRows(d, { month: '2026-11' });
  assert.equal(r.rows.length, 1);
  assert.equal(r.rows[0].opening, 200);
  assert.equal(r.rows[0].month_recharge, 40);
  assert.equal(r.rows[0].month_amount, 80);
  assert.equal(r.rows[0].closing, 240);
  d.close();
});

test('按月对账：两个复合索引 + 路由端点齐全', () => {
  const schema = fs.readFileSync(path.join(ROOT, 'src/db/schema.sql'), 'utf8');
  const migrate = fs.readFileSync(path.join(ROOT, 'src/db/migrateRecharge.js'), 'utf8');
  for (const idx of ['idx_rc_rec_link_time', 'idx_rc_issue_link_time']) {
    assert.ok(schema.includes('CREATE INDEX IF NOT EXISTS ' + idx), 'schema.sql 含索引 ' + idx);
    assert.ok(migrate.includes('CREATE INDEX IF NOT EXISTS ' + idx), 'migrateRecharge.js 含索引 ' + idx);
  }
  const route = fs.readFileSync(path.join(ROOT, 'src/routes/recharge.js'), 'utf8');
  assert.ok(route.indexOf("router.get('/stock/monthly'") > 0, '月报查询端点存在');
  assert.ok(route.indexOf("router.get('/stock/monthly/export'") > 0, '月报导出端点存在');
  const page = fs.readFileSync(path.join(ROOT, 'public/js/recharge-records.js'), 'utf8');
  assert.ok(page.includes('stock/monthly/export'), '前端导出调用存在');
});

test('超额领用拦截 + 软删记录不计入库存（service 层）', () => {
  const d = freshDb();
  require('../src/db/migrateRecharge').run(d);
  const svc = require('../src/services/recharge');
  d.prepare('INSERT INTO rc_customer_carriers (customer_id,customer_name,carrier,current_price) VALUES (?,?,?,?)')
    .run(1, '测试客户甲', '申通', 1);
  const lid = d.prepare('SELECT link_id FROM rc_customer_carriers').get().link_id;
  const user = { user_id: 1, display_name: 'admin' };
  // 充值 100 个单号（单价 1 → 金额反算 100）
  svc.createRecord(d, { scope: 'customer', link_id: lid, waybill_count: 100, recharge_time: '2026-11-28 09:00' }, null, user);
  const body = { link_id: lid, quantity: 101, issued_by: '李四', issue_time: '2026-11-28 10:00' };
  assert.throws(() => svc.createIssue(d, body, user), /超过剩余库存/, '超额领用被拦截');
  const ok = svc.createIssue(d, { ...body, quantity: 40 }, user);
  assert.equal(ok.remaining_after, 60, '正常领用后剩余 60');
  // 软删充值记录后，库存应变为 -40（充值不再计入）
  svc.markRecordDeleted(d, 1);
  assert.equal(svc.getRemaining(d, lid), -40, '软删充值后剩余 = 0 - 40');
  const stock = svc.stockRows(d, {});
  assert.equal(stock[0].total_recharge, 0, '库存统计排除软删充值');
  assert.equal(stock[0].total_issued, 40, '库存统计保留有效领用');
  d.close();
});

test('充值账号：迁移建表 + CRUD（全局卡片）', () => {
  const d = freshDb();
  require('../src/db/migrateRechargeAccounts').run(d);
  require('../src/db/migrateRechargeAccounts').run(d); // 幂等
  const svc = require('../src/services/recharge');
  assert.ok(d.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='rc_recharge_accounts'").get(), '表已创建');
  const a = svc.createAccount(d, { account_name: '支付宝', account_no: 'pay@erp.com', bank_name: '支付宝', remark: '客户打款', sort: 1 }, { user_id: 1 });
  assert.equal(a.account_no, 'pay@erp.com');
  assert.equal(svc.listAccounts(d).length, 1);
  svc.updateAccount(d, a.account_id, { account_name: '支付宝2', account_no: 'new@erp.com' });
  assert.equal(svc.getAccount(d, a.account_id).account_name, '支付宝2');
  assert.throws(() => svc.createAccount(d, { account_name: '', account_no: 'x' }, {}), /账号名称必填/);
  svc.deleteAccount(d, a.account_id);
  assert.equal(svc.listAccounts(d).length, 0);
  d.close();
});

test('客户维度批量领用：单事务多条，超额/缺领用人整批回滚', () => {
  const d = freshDb();
  require('../src/db/migrateRecharge').run(d);
  const svc = require('../src/services/recharge');
  d.prepare('INSERT INTO rc_customer_carriers (customer_id,customer_name,carrier,current_price) VALUES (?,?,?,?)')
    .run(1, '测试客户甲', '申通', 1);
  d.prepare('INSERT INTO rc_customer_carriers (customer_id,customer_name,carrier,current_price) VALUES (?,?,?,?)')
    .run(1, '测试客户甲', '中通', 1);
  const lids = d.prepare('SELECT link_id FROM rc_customer_carriers ORDER BY link_id').all().map((x) => x.link_id);
  const user = { user_id: 1, display_name: 'admin' };
  svc.createRecord(d, { scope: 'customer', link_id: lids[0], waybill_count: 100, recharge_time: '2026-11-28 09:00' }, null, user);
  svc.createRecord(d, { scope: 'customer', link_id: lids[1], waybill_count: 50, recharge_time: '2026-11-28 09:00' }, null, user);
  // 正常批量：2 条一次保存
  const ok = svc.createIssuesBatch(d, { rows: [
    { link_id: lids[0], quantity: 10 }, { link_id: lids[1], quantity: 20 },
  ], issued_by: '张三', issue_time: '2026-11-28 10:00' }, user);
  assert.equal(ok.rows.length, 2, '批量生成 2 条领用');
  assert.equal(ok.total_quantity, 30, '合计 30 个');
  assert.equal(svc.getRemaining(d, lids[0]), 90, '申通剩余 90');
  // 超额：申通领 91 条（单条都小，但合计超）→ 整批回滚
  assert.throws(() => svc.createIssuesBatch(d, { rows: [
    { link_id: lids[0], quantity: 91 }, { link_id: lids[1], quantity: 1 },
  ], issued_by: '张三', issue_time: '2026-11-28 10:01' }, user), /超过剩余库存/);
  assert.equal(d.prepare('SELECT COUNT(*) c FROM rc_label_issues').get().c, 2, '整批回滚：无半条残留');
  // 缺领用人：整批拒绝
  assert.throws(() => svc.createIssuesBatch(d, { rows: [
    { link_id: lids[0], quantity: 1 },
  ], issue_time: '2026-11-28 10:02' }, user), /领用人必填/);
  // 客户维度查询（customer_q 模糊）
  const hist = svc.queryIssues(d, { customer_q: '客户甲' });
  assert.equal(hist.total, 2, '按客户名查到该客户全部领用');
  d.close();
});

test('平台店铺独立化：CRUD + 快递充值按 shop_id 绑定校验（与 customers 彻底解耦）', () => {
  const d = freshDb();
  require('../src/db/migrateRecharge').run(d);
  const svc = require('../src/services/recharge');
  const user = { user_id: 1, display_name: 'admin' };
  // 平台/店铺 CRUD
  const p = { platform_id: svc.createPlatform(d, { platform_name: '拼多多' }) };
  const p2 = { platform_id: svc.createPlatform(d, { platform_name: '菜鸟' }) };
  assert.throws(() => svc.createPlatform(d, { platform_name: '拼多多' }), /已存在/, '平台重名拦截');
  const s1 = { shop_id: svc.createShop(d, { platform_id: p.platform_id, shop_name: '临沂富丰粮油' }) };
  const s2 = { shop_id: svc.createShop(d, { platform_id: p.platform_id, shop_name: '分店二号' }) };
  assert.throws(() => svc.createShop(d, { platform_id: p.platform_id, shop_name: '临沂富丰粮油' }), /已存在/, '同平台店铺重名拦截');
  assert.throws(() => svc.createShop(d, { platform_id: 999, shop_name: '孤儿店' }), /平台不存在/, '平台必须先存在');
  const shops = svc.listShops(d, {});
  assert.equal(shops.data.length, 2);
  assert.equal(shops.data[0].display_name, '拼多多-临沂富丰粮油', 'display_name = 平台-店铺名');
  // 快递公司绑定店铺（shop_ids）：createCompany 返回 id
  const companyId = svc.createCompany(d, { company_name: '中通', current_price: 1, shop_ids: [s1.shop_id, s2.shop_id] }, 'admin');
  const c = { company_id: companyId, shop_ids: svc.listCompanies(d, {}).data.find((x) => x.company_id === companyId).shop_ids };
  assert.deepEqual(c.shop_ids, [s1.shop_id, s2.shop_id]);
  assert.throws(() => svc.updateCompany(d, companyId, { current_price: 1, shop_ids: [999] }, 'admin'), /店铺.*不存在|不存在或已删除/, '绑定不存在的店铺被拦截');
  // 录入走 shop_id：绑定校验 + 快照列落 平台-店铺名
  assert.throws(() => svc.createRecord(d, { scope: 'express', company_id: c.company_id, shop_id: 999,
    waybill_count: 10, recharge_time: '2026-11-28 09:00' }, null, user), /不存在/, '未绑定/不存在的店铺被拦截');
  const rec = svc.createRecord(d, { scope: 'express', company_id: c.company_id, shop_id: s1.shop_id,
    waybill_count: 10, recharge_time: '2026-11-28 09:00' }, null, user);
  const recRow = d.prepare('SELECT customer_name,shop_id FROM rc_recharge_records WHERE record_id=?').get(rec.record_id);
  assert.equal(recRow.customer_name, '拼多多-临沂富丰粮油', 'customer_name 快照列 = 平台-店铺名');
  assert.equal(recRow.shop_id, s1.shop_id);
  // 未绑定的合法店铺也不能录入
  const s3 = { shop_id: svc.createShop(d, { platform_id: p2.platform_id, shop_name: '未绑定店' }) };
  assert.throws(() => svc.createRecord(d, { scope: 'express', company_id: c.company_id, shop_id: s3.shop_id,
    waybill_count: 10, recharge_time: '2026-11-28 09:10' }, null, user), /未绑定/, '合法但未绑定的店铺被拦截');
  // 流水按 shop_id 筛选（含 none）
  assert.equal(svc.queryRecords(d, { scope: 'express', shop_id: String(s1.shop_id) }).total, 1);
  // 月报店铺拆分：按平台-店铺名分组
  const mo = svc.monthlyShopRows(d, { month: '2026-11' });
  assert.equal(mo.rows.length, 1);
  assert.equal(mo.rows[0].shop_name, '拼多多-临沂富丰粮油');
  assert.equal(mo.rows[0].month_amount, 10);
  // 删除保护：有充值记录的店铺禁删；有店铺的平台禁删
  assert.throws(() => svc.deleteShop(d, s1.shop_id), /已有.*充值记录|不能删除/, '有流水的店铺禁删');
  assert.throws(() => svc.deletePlatform(d, p.platform_id), /店铺/, '有店铺的平台禁删');
  // 绑定全量替换：updateCompany shop_ids=[s3] 后 s1 不再绑定
  svc.updateCompany(d, c.company_id, { current_price: 1, shop_ids: [s3.shop_id] }, 'admin');
  assert.throws(() => svc.createRecord(d, { scope: 'express', company_id: c.company_id, shop_id: s1.shop_id,
    waybill_count: 1, recharge_time: '2026-11-28 09:20' }, null, user), /未绑定/, '解绑后录入被拦截');
  d.close();
});

test('parseTime 后端终极兜底（m05748）：斜杠 YYYY/MM/DD HH:mm 与 T 分隔自动归一化', () => {
  const d = freshDb();
  require('../src/db/migrateRecharge').run(d);
  const svc = require('../src/services/recharge');
  const user = { user_id: 1, display_name: 'admin' };
  const companyId = svc.createCompany(d, { company_name: '斜杠兼容', current_price: 1,
    shop_ids: [] }, 'admin');
  // ★ m06303 严格模式：手动建店铺并绑定
  d.prepare('INSERT INTO rc_platforms (platform_name,sort) VALUES (?,?)').run('斜杠平台', 0);
  const platformId = d.prepare('SELECT platform_id FROM rc_platforms').get().platform_id;
  d.prepare('INSERT INTO rc_shops (platform_id,shop_name) VALUES (?,?)').run(platformId, '斜杠店铺');
  const shopId = d.prepare('SELECT shop_id FROM rc_shops').get().shop_id;
  d.prepare('INSERT INTO rc_company_shops (company_id,shop_id) VALUES (?,?)').run(companyId, shopId);
  // 斜杠 + T 双脏值都能被 parseTime 归一化
  const rec = svc.createRecord(d, { scope: 'express', company_id: companyId, shop_id: shopId, waybill_count: 10,
    recharge_time: '2026/11/28T09:00' }, null, user);
  const row = d.prepare('SELECT recharge_time FROM rc_recharge_records WHERE record_id=?').get(rec.record_id);
  assert.equal(row.recharge_time, '2026-11-28 09:00', '斜杠+T 落库归一为 YYYY-MM-DD HH:mm');
  // 纯斜杠空格
  const rec2 = svc.createRecord(d, { scope: 'express', company_id: companyId, shop_id: shopId, waybill_count: 5,
    recharge_time: '2026/11/28 10:30' }, null, user);
  const row2 = d.prepare('SELECT recharge_time FROM rc_recharge_records WHERE record_id=?').get(rec2.record_id);
  assert.equal(row2.recharge_time, '2026-11-28 10:30');
  // 垃圾值仍被拦截
  assert.throws(() => svc.createRecord(d, { scope: 'express', company_id: companyId, shop_id: shopId, waybill_count: 1,
    recharge_time: '不是时间' }, null, user), /时间格式应为/, '非法字符串仍拒绝');
  assert.throws(() => svc.createRecord(d, { scope: 'express', company_id: companyId, shop_id: shopId, waybill_count: 1,
    recharge_time: '2026-13-40 25:70' }, null, user), /时间格式应为/, '超范围日期/时分仍拒绝');
  d.close();
});

test('客户充值仅共享单号：pool=1 入口已停用 + warehouse/customer_type 过滤', () => {
  const d = freshDb();
  require('../src/db/migrateRecharge').run(d);
  const svc = require('../src/services/recharge');
  const user = { user_id: 1, display_name: 'admin' };
  d.exec(`ALTER TABLE customers ADD COLUMN warehouse TEXT DEFAULT ''`);
  d.exec(`ALTER TABLE customers ADD COLUMN ecommerce_platform TEXT DEFAULT ''`);
  d.prepare(`UPDATE customers SET warehouse='龙湖仓,佳新仓' WHERE customer_id=1`).run();
  d.prepare(`UPDATE customers SET customer_type='共享单号' WHERE customer_id=2`).run();
  // ① pool=1 入口彻底拒绝，不创建虚拟行、不落充值记录
  assert.throws(() => svc.createRecord(d, { scope: 'customer', pool: '1', customer_id: 1,
    waybill_count: 100, unit_price: '0.5', recharge_time: '2026-11-28 09:00' }, null, user), /已停用/, 'pool=1 被拒绝');
  assert.equal(d.prepare(`SELECT COUNT(*) c FROM rc_customer_carriers WHERE carrier='共享额度'`).get().c, 0,
    'pool=1 不再懒创建「共享额度」虚拟行');
  assert.equal(d.prepare(`SELECT COUNT(*) c FROM rc_recharge_records`).get().c, 0, 'pool=1 不落充值记录');
  // ② 共享单号正常录入（link_id）不受影响
  svc.createLink(d, { customer_id: 2, carrier: '中通', current_price: 2 }, 'admin');
  const link = d.prepare(`SELECT link_id FROM rc_customer_carriers WHERE customer_id=2 AND carrier='中通'`).get();
  const r = svc.createRecord(d, { scope: 'customer', link_id: link.link_id,
    waybill_count: 10, recharge_time: '2026-11-28 09:30' }, null, user);
  assert.equal(r.amount, 20, '共享单号金额 = 10 × 2');
  // ③ 客户列表过滤：warehouse 边界匹配 + customer_type
  const lh = svc.listCustomers(d, { warehouse: '龙湖仓' });
  assert.equal(lh.data.length, 1);
  assert.equal(lh.data[0].customer_id, 1, '龙湖仓只命中测试客户甲');
  const jx = svc.listCustomers(d, { warehouse: '佳新仓' });
  assert.equal(jx.data.length, 1, '佳新仓命中甲（多仓逗号拼接边界匹配）');
  const shared = svc.listCustomers(d, { customer_type: '共享单号' });
  assert.equal(shared.data.length, 1);
  assert.equal(shared.data[0].customer_id, 2, 'customer_type=共享单号 只命中乙');
  assert.equal(svc.listCustomers(d, { warehouse: '速远仓' }).data.length, 0, '速远仓无客户');
  assert.equal(svc.listCustomers(d, { q: '甲' }).data.length, 1, '关键字搜索仍可用');
  // ④ 日历有数据标注：按 scope 取日期集合
  const cov = svc.recordCoverage(d, { scope: 'customer' });
  assert.deepEqual(cov.days, ['2026-11-28'], '客户侧覆盖日期只取有充值记录的日期');
  assert.deepEqual(svc.recordCoverage(d, { scope: 'express' }).days, [], '快递侧无记录返回空');
  assert.deepEqual(svc.recordCoverage(d, { scope: 'customer', dateFrom: '2026-11-29' }).days, [], '按日期范围过滤');
  // ⑤ 客户名称模糊搜索（充值记录 + 库存统计）
  assert.equal(svc.queryRecords(d, { scope: 'customer', customer_q: '乙' }).total, 1, '充值记录 customer_q 模糊命中');
  assert.equal(svc.queryRecordsGrouped(d, { scope: 'customer', customer_q: '不存在' }).total, 0, 'customer_q 不命中返回 0');
  const stock = svc.stockRows(d, { customer_q: '乙' });
  assert.equal(stock.length, 1, '库存统计 customer_q 模糊命中');
  d.close();
});

test('客户快递配置按客户分组（grouped）：合并/多价/排除历史共享额度/快递筛选 + updateLink 改快递名', () => {
  const d = freshDb();
  require('../src/db/migrateRecharge').run(d);
  const svc = require('../src/services/recharge');
  const user = { user_id: 1, display_name: 'admin' };
  // 客户1 配两个快递不同价（多价）；客户2 配一个快递
  svc.createLink(d, { customer_id: 1, carrier: '中通', current_price: 2 }, 'admin');
  svc.createLink(d, { customer_id: 1, carrier: '申通', current_price: 3 }, 'admin');
  svc.createLink(d, { customer_id: 2, carrier: '中通', current_price: 2 }, 'admin');
  // 手工插入历史遗留的「共享额度」虚拟行，验证聚合排除仍生效
  d.prepare(`INSERT INTO rc_customer_carriers (customer_id,customer_name,carrier,current_price,remark)
    VALUES (1,'测试客户甲','共享额度',0.5,'系统自动生成（常规仓共享额度池）')`).run();
  // ① 分组合并：客户1 一行 carriers='中通,申通'、多价 null、排除共享额度
  const g = svc.listLinks(d, { grouped: '1', page: 1, pageSize: 20 });
  assert.equal(g.total, 2, '两个客户两组（pool 虚拟行被排除）');
  const g1 = g.data.find((x) => x.customer_id === 1);
  assert.equal(g1.link_count, 2, '客户1 两行明细（不含共享额度）');
  assert.ok(g1.carriers.includes('中通') && g1.carriers.includes('申通'), 'carriers 逗号拼接');
  assert.equal(g1.unit_price, null, '2≠3 → 多价 null');
  const g2 = g.data.find((x) => x.customer_id === 2);
  assert.equal(g2.unit_price, 2, '单快递一致显值');
  assert.equal(g2.links.length, 1);
  assert.equal(g2.links[0].price_history_count, 1, '批内明细带变更次数（createLink 建档留 1 条初始历史）');
  svc.updateLink(d, g2.links[0].link_id, { carrier: '中通', current_price: 2.5, remark: '' }, 'admin');
  const g2b = svc.listLinks(d, { grouped: '1' }).data.find((x) => x.customer_id === 2);
  assert.equal(g2b.links[0].price_history_count, 2, '调价后变更次数=2');
  // ② 快递筛选：carrier=中通 → 客户1+客户2 都命中；carrier=申通 → 仅客户1
  assert.equal(svc.listLinks(d, { grouped: '1', carrier: '中通' }).total, 2);
  assert.equal(svc.listLinks(d, { grouped: '1', carrier: '申通' }).total, 1);
  // ③ 客户名模糊筛选
  assert.equal(svc.listLinks(d, { grouped: '1', q: '不存在的客户' }).total, 0);
  // ④ 分页：pageSize 最小钳制 5（2 客户一页装下），total=2；page=2 → 空页
  const pg = svc.listLinks(d, { grouped: '1', page: 1, pageSize: 5 });
  assert.equal(pg.data.length, 2);
  assert.equal(pg.total, 2);
  assert.equal(svc.listLinks(d, { grouped: '1', page: 2, pageSize: 5 }).data.length, 0);
  // ⑤ updateLink 改快递名：改名成功 + 同客户唯一冲突 + 价格历史/关联不断链
  const lk = d.prepare(`SELECT * FROM rc_customer_carriers WHERE customer_id=1 AND carrier='中通'`).get();
  const ret = svc.updateLink(d, lk.link_id, { carrier: '圆通', current_price: 2, remark: lk.remark }, 'admin');
  assert.equal(ret.carrier_changed, true, '返回 carrier_changed');
  const renamed = d.prepare(`SELECT carrier FROM rc_customer_carriers WHERE link_id=?`).get(lk.link_id);
  assert.equal(renamed.carrier, '圆通');
  // 自身传同名 carrier（非空但 === 旧值）→ 不触发改名分支，正常保存
  svc.updateLink(d, lk.link_id, { carrier: '圆通', current_price: 2, remark: '' }, 'admin');
  assert.throws(() => svc.updateLink(d, lk.link_id, { carrier: '申通', current_price: 2, remark: '' }, 'admin'),
    /已存在/, '同客户下改成已有快递名 → 唯一性冲突');
  // 改名不影响充值记录关联（按 link_id）；改名本身不新增价格历史（档案初始 1 条不变）
  assert.equal(d.prepare(`SELECT COUNT(*) c FROM rc_customer_price_history WHERE link_id=?`).get(lk.link_id).c, 1,
    '只改名不动价格历史（初始建档 1 条）');
  const cnt = svc.createRecord(d, { scope: 'customer', link_id: lk.link_id, waybill_count: 10,
    recharge_time: '2026-11-28 10:00' }, null, user);
  const cntRow = d.prepare(`SELECT link_id,carrier FROM rc_recharge_records WHERE record_id=?`).get(cnt.record_id);
  assert.equal(cntRow.link_id, lk.link_id, '改名后充值仍落同一 link_id');
  assert.equal(cntRow.carrier, '圆通', '流水快照 carrier 落新名');
  // grouped 结果同步更新（改名后聚合 carriers 变化）
  const gAfter = svc.listLinks(d, { grouped: '1' }).data.find((x) => x.customer_id === 1);
  assert.ok(gAfter.carriers.includes('圆通'), '聚合 carriers 含新名');
  d.close();
});

// ★ m06004 回归：native node:sqlite 严格绑定 undefined 会抛 "Provided value cannot be bound to SQLite parameter N"。
//   客户充值(scope=customer)走 resolveScopeRefs 的 customer 分支，此前漏返回 shop_id → INSERT 第4个参数 undefined → 线上崩溃。
//   wasm 回退驱动把 undefined 当 null 所以测试一直绿——必须用 native 驱动才能捕获。
test('客户充值批量插入参数零 undefined（native node:sqlite 严格绑定，m06004）', (t) => {
  let DatabaseSync;
  try { DatabaseSync = require('node:sqlite').DatabaseSync; }
  catch (_) { t.skip('native node:sqlite 不可用'); return; }
  const svc = require('../src/services/recharge');
  const d = new DatabaseSync(':memory:');
  d.exec(`CREATE TABLE customers(customer_id INTEGER PRIMARY KEY, company_name TEXT, is_deleted INTEGER DEFAULT 0);
    CREATE TABLE rc_customer_carriers(link_id INTEGER PRIMARY KEY, customer_id INTEGER, customer_name TEXT, carrier TEXT,
      current_price REAL, remark TEXT, is_deleted INTEGER DEFAULT 0, created_at TEXT, updated_at TEXT);
    CREATE TABLE rc_customer_price_history(history_id INTEGER PRIMARY KEY, link_id INTEGER, old_price REAL, new_price REAL,
      effective_at TEXT, operator TEXT);
    CREATE TABLE rc_recharge_records(record_id INTEGER PRIMARY KEY, scope TEXT, company_id INTEGER, customer_id INTEGER,
      shop_id INTEGER, link_id INTEGER, carrier TEXT, company_name TEXT, customer_name TEXT, amount REAL, unit_price REAL,
      waybill_count INTEGER, recharge_time TEXT, image_blob BLOB, image_mime TEXT, image_name TEXT, remark TEXT,
      batch_id TEXT, created_by TEXT, created_by_id INTEGER, is_deleted INTEGER DEFAULT 0, deleted_at TEXT,
      created_at TEXT, updated_at TEXT);
    INSERT INTO customers(customer_id,company_name) VALUES(1,'测试客户');
    INSERT INTO rc_customer_carriers(link_id,customer_id,customer_name,carrier,current_price) VALUES(10,1,'测试客户','中通',5);`);
  const user = { user_id: 1, username: 'admin' };
  // 客户共享单号：scope=customer、link_id=10、无 shop_id —— 线上翻车形态
  const r = svc.createRecord(d, { scope: 'customer', link_id: 10, waybill_count: 3,
    recharge_time: '2026-11-30 00:15' }, null, user, 'batch_test');
  const row = d.prepare(`SELECT scope,customer_id,shop_id,link_id,carrier,customer_name,amount,unit_price,waybill_count
    FROM rc_recharge_records WHERE record_id=?`).get(r.record_id);
  assert.equal(row.shop_id, null, 'shop_id 必须是 null 而非 undefined（INSERT 第4参数）');
  assert.equal(row.customer_id, 1, 'link_id 查出的 customer_id 快照正确填入');
  assert.equal(row.link_id, 10);
  assert.equal(row.carrier, '中通', 'link_id 查出的 carrier 快照正确填入');
  assert.equal(row.customer_name, '测试客户', '客户名快照正确填入');
  assert.equal(row.amount, 15, '金额 = 单号 × 单价');
  d.close();
});
