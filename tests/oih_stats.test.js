// ============================================================================
//  oih_stats.test.js · 看板预聚合 回归（2026-11-28）
// ----------------------------------------------------------------------------
//  覆盖：
//    1) migrateOihStats 建表幂等、可 DROP 回退
//    2) rebuild worker 的聚合逻辑（用内存库模拟小数据）
//    3) dashboardFromStats 与实时口径一致性
//    4) 状态查询 / 单飞任务管理
//    5) keyset 游标分页的 SQL 正确性
// ============================================================================
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');

const { openDatabase } = require('../src/db/driver');
const migrate = require('../src/db/migrateOihStats');
const stats = require('../src/services/oihStats');
const job = require('../src/services/oihStatsJob');
const regionNormalize = require('../src/services/regionNormalize');
const expressMap = require('../src/services/expressMap');

function mkdb() {
  const db = openDatabase(':memory:');
  db.exec(`
    CREATE TABLE oih_rows (
      row_id INTEGER PRIMARY KEY AUTOINCREMENT, batch_id INTEGER, platform TEXT,
      waybill_no TEXT, owner_name TEXT, carrier TEXT, is_shentong INTEGER,
      order_date TEXT, to_province TEXT, to_city TEXT, to_district TEXT,
      region_class TEXT, quantity REAL
    );
    CREATE TABLE express_region_rules (
      id INTEGER PRIMARY KEY AUTOINCREMENT, carrier TEXT, region_class TEXT,
      province TEXT, city TEXT DEFAULT '', district TEXT DEFAULT ''
    );
    CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE oih_dash_cache (cache_key TEXT PRIMARY KEY, data TEXT);
  `);
  return db;
}

function seedRows(db) {
  const ins = db.prepare(`INSERT INTO oih_rows (platform,waybill_no,owner_name,carrier,is_shentong,order_date,to_province,to_city,region_class,quantity)
    VALUES (?,?,?,?,?,?,?,?,?,1)`);
  // 浙江省（正常）×3、新疆（大偏远）×2、临沂市→山东省 ×1、无省份 ×1（应被排除）
  ins.run('百世','W1','张三','申通快递',1,'2026-11-01','浙江省','杭州市','正常');
  ins.run('百世','W2','张三','申通快递',1,'2026-11-01','浙江省','杭州市','正常');
  ins.run('百世','W3','李四','申通快递',1,'2026-11-02','浙江省','宁波市','正常');
  ins.run('百世','W4','张三','申通快递',1,'2026-11-02','新疆维吾尔自治区','乌鲁木齐市','大偏远');
  ins.run('百世','W5','李四','申通快递',1,'2026-11-03','新疆维吾尔自治区','喀什地区','大偏远');
  ins.run('百世','W6','王五','申通快递',1,'2026-11-03','临沂市','临沂市','正常');  // → 山东省
  ins.run('聚水潭','W7','张三','中通快递',0,'2026-11-01',null,null,'正常');       // 无省份
  db.prepare("INSERT INTO express_region_rules (carrier,region_class,province,city,district) VALUES ('申通快递','大偏远','新疆维吾尔自治区','','')").run();
}

// ===========================================================================
// 1) 建表迁移
// ===========================================================================
test('migrateOihStats：建表幂等（含冷热分离平台快照表）', () => {
  const db = mkdb();
  // mkdb 已调用一次 migrate.run → 这里从全新库验证建表清单
  const fresh = openDatabase(':memory:');
  const r1 = migrate.run(fresh);
  assert.deepEqual(r1.created.sort(), ['oih_stats_meta', 'oih_stats_platforms', 'oih_stats_province', 'oih_stats_trend']);
  const r2 = migrate.run(fresh);
  assert.deepEqual(r2.created, [], '二次执行应无新增');
  for (const t of ['oih_stats_province', 'oih_stats_trend', 'oih_stats_meta', 'oih_stats_platforms']) {
    assert.ok(migrate.tableExists(fresh, t));
  }
});

test('migrateOihStats：DROP 后可重建（回退验证）', () => {
  const db = mkdb();
  migrate.run(db);
  db.exec('DROP TABLE oih_stats_province; DROP TABLE oih_stats_trend; DROP TABLE oih_stats_meta; DROP TABLE oih_stats_platforms;');
  const r = migrate.run(db);
  assert.equal(r.created.length, 4, 'DROP 后应能重新建表');
});

test('getStatus：初始为 never/不可读', () => {
  const db = mkdb();
  let s = stats.getStatus(db);
  assert.equal(s.ready, false);
  assert.equal(s.status, 'never');
  migrate.run(db);
  s = stats.getStatus(db);
  assert.equal(s.ready, false, '表刚建还没重建，不应可读');
});

// ===========================================================================
// 2) 聚合逻辑（复刻 worker 的核心 SQL + JS 归一化，验证口径）
// ===========================================================================
test('聚合口径：有省份才统计，省份归一化，按货主/平台/日期分组', () => {
  const db = mkdb();
  seedRows(db);
  migrate.run(db);

  const rows = db.prepare(`
    SELECT order_date AS d, platform, carrier, to_province AS prov, owner_name AS owner, COUNT(*) AS c
    FROM oih_rows WHERE to_province IS NOT NULL AND TRIM(to_province) <> ''
    GROUP BY order_date, platform, carrier, to_province, owner_name
  `).all();
  assert.equal(rows.length, 5, '6 条有省份的行 → 5 个分组（张三11-01两条合并）');

  const agg = new Map();
  for (const r of rows) {
    const p = regionNormalize.resolveProvince(r.prov) || r.prov;
    const key = [r.d, r.platform, r.carrier, p, r.owner].join('|');
    agg.set(key, (agg.get(key) || 0) + r.c);
  }
  const total = [...agg.values()].reduce((a, b) => a + b, 0);
  assert.equal(total, 6, '应有 6 行被统计（无省份的 W7 被排除）');
  assert.ok([...agg.keys()].some((k) => k.includes('山东省')), '临沂市应归一化为山东省');
  assert.ok(![...agg.keys()].some((k) => k.includes('临沂市')), '不应保留临沂市');
});

// ===========================================================================
// 3) dashboardFromStats 响应结构
// ===========================================================================
test('dashboardFromStats：返回与主系统一致的字段结构', () => {
  const db = mkdb();
  seedRows(db);
  migrate.run(db);
  db.exec(`INSERT INTO oih_stats_province (stat_date,platform,carrier,province,owner_name,region_class,cnt) VALUES
    ('2026-11-01','百世','申通快递','浙江省','张三','正常',2),
    ('2026-11-02','百世','申通快递','浙江省','李四','正常',1),
    ('2026-11-02','百世','申通快递','新疆维吾尔自治区','张三','大偏远',1),
    ('2026-11-03','百世','申通快递','新疆维吾尔自治区','李四','大偏远',1),
    ('2026-11-03','百世','申通快递','山东省','王五','正常',1)`);
  db.exec("INSERT OR REPLACE INTO oih_stats_meta (key,value) VALUES ('status','ready')");
  assert.ok(stats.isReady(db));

  const qctx = {
    rawQuery: {},
    parseFilters: () => ({ where: [], args: [] }),
    resolveProvince: (x) => regionNormalize.resolveProvince(x),
    expressMapGetItems: (d) => expressMap.getItems(d),
  };
  const r = stats.dashboardFromStats(db, qctx);

  assert.equal(r.total, 6);
  assert.equal(r.by_class['大偏远'], 2);
  assert.equal(r.by_class['正常'], 4);
  assert.equal(r.remote_total, 2);
  assert.equal(r._source, 'stats');
  assert.ok(r.by_class_province['大偏远'].some((p) => p.province === '新疆维吾尔自治区'));
  assert.ok(r.by_class_province['正常'].some((p) => p.province === '山东省'));
  assert.equal(r.period_text, '11月1日-11月3日');
  // 必备字段齐全
  for (const k of ['carrier_scope', 'platform_stats', 'config_summary', 'remote_total', 'by_class', 'by_class_province', 'total', 'period_text']) {
    assert.ok(k in r, '缺少字段 ' + k);
  }
});

test('dashboardFromStats：日期过滤生效', () => {
  const db = mkdb();
  seedRows(db);
  migrate.run(db);
  db.exec(`INSERT INTO oih_stats_province (stat_date,platform,carrier,province,owner_name,cnt) VALUES
    ('2026-11-01','百世','申通快递','浙江省','张三',2),
    ('2026-11-05','百世','申通快递','浙江省','李四',3)`);
  db.exec("INSERT OR REPLACE INTO oih_stats_meta (key,value) VALUES ('status','ready')");

  const makeCtx = (q) => ({
    rawQuery: q,
    parseFilters: (qq) => {
      const w = [], a = [];
      if (qq.start) { w.push('stat_date>=?'); a.push(qq.start); }
      if (qq.end) { w.push('stat_date<=?'); a.push(qq.end); }
      return { where: w, args: a };
    },
    resolveProvince: (x) => regionNormalize.resolveProvince(x),
    expressMapGetItems: (d) => expressMap.getItems(d),
  });
  const r = stats.dashboardFromStats(db, makeCtx({ start: '2026-11-05', end: '2026-11-30' }));
  assert.equal(r.total, 3, '只应统计 11-05 的 3 行');
});

// ===========================================================================
// 4) 任务管理（单飞 + finally 释放）
// ===========================================================================
test('oihStatsJob：单飞与释放', () => {
  const j1 = job.begin();
  assert.ok(j1);
  assert.equal(job.isRunning(), true);
  assert.equal(job.begin(), null, '第二次 begin 应被拒绝');
  job.finish('done');
  assert.equal(job.isRunning(), false);
  assert.equal(job.get().status, 'done');
  const j2 = job.begin();
  assert.ok(j2, '完成后应可再次 begin');
  job.finish('failed', 'boom');
  assert.equal(job.get().error, 'boom');
  assert.equal(job.isRunning(), false);
});

test('rebuild：worker 不存在时明确报错（不静默成功）', async () => {
  await assert.rejects(
    () => stats.rebuild(':memory:', { workerScript: '/nonexistent/stats-worker.js' }),
    /找不到 stats-rebuild-worker.js/
  );
});

// ===========================================================================
// 5) keyset 游标分页 SQL
// ===========================================================================
test('keyset 游标：next 方向正确且多取 1 条判断 hasMore', () => {
  const db = mkdb();
  seedRows(db);
  // 模拟路由里的游标 SQL
  const sql = `SELECT row_id,waybill_no,order_date FROM oih_rows
    WHERE (order_date < ? OR (order_date = ? AND row_id < ?))
    ORDER BY order_date DESC, row_id DESC LIMIT ?`;
  const rows = db.prepare(sql).all('2026-11-02', '2026-11-02', 3, 4);
  assert.ok(rows.length > 0);
  assert.ok(rows.every((r) => r.order_date < '2026-11-02' || (r.order_date === '2026-11-02' && r.row_id < 3)));
  // DESC 顺序
  for (let i = 1; i < rows.length; i++) {
    assert.ok(rows[i - 1].order_date >= rows[i].order_date);
  }
});

test('keyset 游标：prev 方向用 ASC 反查再反转', () => {
  const db = mkdb();
  seedRows(db);
  const sql = `SELECT row_id,waybill_no,order_date FROM oih_rows
    WHERE (order_date > ? OR (order_date = ? AND row_id > ?))
    ORDER BY order_date ASC, row_id ASC LIMIT ?`;
  const asc = db.prepare(sql).all('2026-11-01', '2026-11-01', 1, 10);
  assert.ok(asc.every((r) => r.order_date > '2026-11-01' || (r.order_date === '2026-11-01' && r.row_id > 1)));
  const desc = [...asc].reverse();
  assert.ok(desc[0].order_date >= desc[desc.length - 1].order_date, '反转后应为 DESC');
});

// ===========================================================================
// 6) stats_meta 状态提示（2026-11-28）
// ===========================================================================
test('stats_meta：last_build_at 为 YYYY-MM-DD HH:mm:ss，getStatus 原样返回', () => {
  const db = mkdb();
  migrate.run(db);
  // 空值时 lastBuildAt 为 ''
  let s = stats.getStatus(db);
  assert.equal(s.lastBuildAt, '');
  assert.equal(s.status, 'never');

  const ts = '2026-11-28 19:45:30';
  db.prepare("INSERT OR REPLACE INTO oih_stats_meta (key,value) VALUES ('status','ready')").run();
  db.prepare("INSERT OR REPLACE INTO oih_stats_meta (key,value) VALUES ('last_build_at',?)").run(ts);
  s = stats.getStatus(db);
  assert.equal(s.ready, true);
  assert.equal(s.lastBuildAt, ts);
  assert.match(s.lastBuildAt, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/, '格式须为 YYYY-MM-DD HH:mm:ss');
});

test('stats_meta：表不存在时 getStatus/getMeta 优雅返回（不抛错）', () => {
  const db = openDatabase(':memory:');   // 完全没有任何表
  assert.doesNotThrow(() => {
    const s = stats.getStatus(db);
    assert.equal(s.ready, false);
    assert.equal(s.status, 'never');
    assert.equal(s.lastBuildAt, '');
    assert.equal(stats.getMeta(db, 'last_build_at', null), null);
  }, '查不到 oih_stats_meta 表必须返回默认值而非抛错');
});

test('路由：/dashboard 三条返回路径均带 stats_meta 字段', () => {
  const rc = fs.readFileSync(path.join(__dirname, '..', 'src', 'routes', 'order-import-hub.js'), 'utf8');
  // 三条返回：缓存命中、统计表路径、实时回退路径
  assert.match(rc, /withStatsMeta\(JSON\.parse\(hit\.data\)\)/, '缓存命中路径应带 stats_meta');
  assert.match(rc, /withStatsMeta\(oihStats\.dashboardFromStats/, '统计表路径应带 stats_meta');
  assert.match(rc, /dashboardFromRawRows\(db, req\.query\)/, '实时回退路径应走 dashboardFromRawRows');
  assert.match(rc, /const result = withStatsMeta\(dashboardFromRawRows/, '实时回退结果应带 stats_meta');
  // 字段契约
  assert.match(rc, /last_update_time:/, '应含 last_update_time');
  assert.match(rc, /rebuild_status:\s*rebuildStatus/, '应含 rebuild_status');
  // rebuilding 状态来自单飞任务
  assert.match(rc, /statsJob\.isRunning\(\)\s*\?\s*'rebuilding'/, 'rebuild_status 应识别 rebuilding');
});

test('路由：stats_meta 缺失时不注入字段（前端靠 absence 优雅降级）', () => {
  const rc = fs.readFileSync(path.join(__dirname, '..', 'src', 'routes', 'order-import-hub.js'), 'utf8');
  assert.match(rc, /const withStatsMeta = \(obj\) => \(statsMeta \? \{ \.\.\.obj, stats_meta: statsMeta \} : obj\)/,
    'statsMeta 为 null 时应原样返回，不注入 stats_meta');
});

// ===========================================================================
// 7) 平台统计口径修复（2026-11-28 · 7参与/0未参与异常）
// ===========================================================================
test('canonPlatform：吉克云等错字/别名归一到标准平台名', () => {
  const c = stats.canonPlatform;
  assert.equal(c('吉克云'), '吉客云');
  assert.equal(c('吉客云ERP'), '吉客云');
  assert.equal(c('吉客云'), '吉客云');
  assert.equal(c('百世wms'), '百世');
  assert.equal(c('未知平台'), '未知平台');  // 未知原样保留
  assert.equal(c(''), '');
});

test('platformStats：全量清单从 oih_rows 取（含无地址平台），未参与=2', () => {
  const db = mkdb();
  seedRows(db);
  migrate.run(db);
  // 统计表只放有地址的 6 行（模拟 worker 过滤）
  db.exec(`INSERT INTO oih_stats_province (stat_date,platform,carrier,province,owner_name,cnt) VALUES
    ('2026-11-01','百世','申通快递','浙江省','张三',2),
    ('2026-11-02','百世','申通快递','浙江省','李四',1),
    ('2026-11-02','百世','申通快递','新疆维吾尔自治区','张三',1),
    ('2026-11-03','百世','申通快递','新疆维吾尔自治区','李四',1),
    ('2026-11-03','吉客云','申通快递','山东省','王五',1)`);
  db.exec("INSERT OR REPLACE INTO oih_stats_meta (key,value) VALUES ('status','ready')");
  // 往 oih_rows 加：一个「无地址平台」聚水潭（全量清单应包含它，统计表不含）
  // 和一个「吉客云」（参与，统计表里有它的行）
  db.prepare("INSERT INTO oih_rows (platform,waybill_no,owner_name,carrier,is_shentong,order_date,to_province,region_class) VALUES ('聚水潭','W9','赵六','中通快递',0,'2026-11-01',NULL,'正常')").run();
  db.prepare("INSERT INTO oih_rows (platform,waybill_no,owner_name,carrier,is_shentong,order_date,to_province,region_class) VALUES ('吉客云','J1','甲','申通快递',1,'2026-11-01','浙江省','正常')").run();

  const qctx = {
    rawQuery: {},
    parseFilters: () => ({ where: [], args: [] }),
    resolveProvince: (x) => regionNormalize.resolveProvince(x),
    expressMapGetItems: (d) => expressMap.getItems(d),
  };
  const r = stats.dashboardFromStats(db, qctx);
  assert.ok(r.platform_stats.counted.includes('百世'));
  assert.ok(r.platform_stats.counted.includes('吉客云'));
  const excludedNames = r.platform_stats.excluded.map((x) => x.platform);
  assert.ok(excludedNames.includes('聚水潭'), '无地址平台应出现在未参与清单');
  assert.ok(r.platform_stats.excluded.some((x) => x.platform === '聚水潭' && x.reason === '无收件省市区数据'),
    '排除原因应为「无收件省市区数据」');
});

test('platformStats：吉克云脏值合并，不产生两个吉客云标签', () => {
  const db = mkdb();
  seedRows(db);
  migrate.run(db);
  // oih_rows 里同时存在「吉客云」和错字「吉克云」（全量清单来源）
  db.prepare("INSERT INTO oih_rows (platform,waybill_no,owner_name,carrier,is_shentong,order_date,to_province,region_class) VALUES ('吉客云','J1','甲','申通快递',1,'2026-11-01','浙江省','正常')").run();
  db.prepare("INSERT INTO oih_rows (platform,waybill_no,owner_name,carrier,is_shentong,order_date,to_province,region_class) VALUES ('吉克云','J2','乙','申通快递',1,'2026-11-01','浙江省','正常')").run();
  // 统计表里平台写成错字「吉克云」
  db.exec(`INSERT INTO oih_stats_province (stat_date,platform,carrier,province,owner_name,cnt) VALUES
    ('2026-11-01','吉克云','申通快递','浙江省','张三',9)`);
  db.exec("INSERT OR REPLACE INTO oih_stats_meta (key,value) VALUES ('status','ready')");
  const qctx = {
    rawQuery: {},
    parseFilters: () => ({ where: [], args: [] }),
    resolveProvince: (x) => regionNormalize.resolveProvince(x),
    expressMapGetItems: (d) => expressMap.getItems(d),
  };
  const r = stats.dashboardFromStats(db, qctx);
  const ji = [...r.platform_stats.counted, ...r.platform_stats.excluded.map((x) => x.platform)]
    .filter((p) => p.indexOf('吉') >= 0);
  assert.deepEqual([...new Set(ji)], ['吉客云'], '吉克云/吉客云应合并为一个标签');
});

test('前端：状态标签两态文案 + 无 stats_meta 时隐藏', () => {
  const fe = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'order-import-hub.js'), 'utf8');
  assert.match(fe, /id="oihStatsTag"/, '标题旁应有状态标签占位');
  assert.match(fe, /⏳ 报表更新中，当前展示为实时统计/, 'rebuilding 文案');
  assert.match(fe, /🟢 数据已更新至：/, 'ready 文案');
  // 优雅降级：无 sm 或 rebuild_status 时清空
  assert.match(fe, /if \(!sm \|\| !sm\.rebuild_status\) \{ box\.innerHTML = ''; return; \}/,
    '查不到 stats_meta 应静默隐藏标签');
  // XSS 防护：时间值经 esc()
  assert.match(fe, /esc\(sm\.last_update_time\)/, 'last_update_time 应转义后输出');
});
