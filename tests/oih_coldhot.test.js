// ============================================================================
//  oih_coldhot.test.js · 冷热分离回归（2026-11-29）
// ----------------------------------------------------------------------------
//  覆盖：
//    1) splitColdHot 冷热边界判定（完全冷 / 混合 / 完全热 / 无日期）
//    2) ★ 冷路径 stats-cold：DROP 掉 oih_rows 后仍能正常返回（证明绝不查原表）
//    3) 混合路径：统计表冷段 + oih_rows 热段（最近 3 天）内存合并
//    4) worker 平台清单快照写入 oih_stats_platforms（冷路径 excluded 准确）
//    5) 路由静态断言：冷分支不回退实时聚合、cache key v8、_source 标记
// ============================================================================
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');

const { openDatabase } = require('../src/db/driver');
const migrate = require('../src/db/migrateOihStats');
const stats = require('../src/services/oihStats');
const regionNormalize = require('../src/services/regionNormalize');
const expressMap = require('../src/services/expressMap');

const NOW = new Date(2026, 10, 29, 12, 0, 0);   // 2026-11-29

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
  migrate.run(db);
  return db;
}

// 统计表 ready 所需的 meta
function markReady(db) {
  db.exec("INSERT OR REPLACE INTO oih_stats_meta (key,value) VALUES ('status','ready')");
  db.exec("INSERT OR REPLACE INTO oih_stats_meta (key,value) VALUES ('last_build_at','2026-11-28 18:52:49')");
}

// 简化版 parseFilters：只处理 start/end（日期字段由调用方指定）
function makeCtx(q, opts = {}) {
  const dateField = opts.dateField || 'stat_date';
  return {
    rawQuery: q,
    parseFilters: (qq) => {
      const w = [], a = [];
      if (qq.start) { w.push(dateField + '>=?'); a.push(qq.start); }
      if (qq.end) { w.push(dateField + '<=?'); a.push(qq.end); }
      return { where: w, args: a };
    },
    resolveProvince: (x) => regionNormalize.resolveProvince(x),
    expressMapGetItems: (d) => expressMap.getItems(d),
  };
}

// ===========================================================================
// 1) 冷热边界判定
// ===========================================================================
test('splitColdHot：完全冷 / 混合 / 完全热 / 无日期', () => {
  const b = stats.coldHotBoundary(NOW);
  assert.equal(b.today, '2026-11-29');
  assert.equal(b.coldCutoff, '2026-11-26', '今天-3 天及更早为冷');
  assert.equal(b.hotStart, '2026-11-27', '最近 3 天（27/28/29）为热');

  // 完全冷（上界 <= 冷截止）
  let r = stats.splitColdHot({ start: '2026-11-01', end: '2026-11-26' }, NOW);
  assert.equal(r.mode, 'cold');
  assert.deepEqual(r.cold, { start: '2026-11-01', end: '2026-11-26' });
  assert.equal(r.hot, null);

  // 混合（跨冷热）
  r = stats.splitColdHot({ start: '2026-11-01', end: '2026-11-29' }, NOW);
  assert.equal(r.mode, 'mixed');
  assert.deepEqual(r.cold, { start: '2026-11-01', end: '2026-11-26' });
  assert.deepEqual(r.hot, { start: '2026-11-27', end: '2026-11-29' });

  // 完全热（下界 >= 热起点）
  r = stats.splitColdHot({ start: '2026-11-27', end: '2026-11-29' }, NOW);
  assert.equal(r.mode, 'hot');
  assert.equal(r.cold, null);
  assert.deepEqual(r.hot, { start: '2026-11-27', end: '2026-11-29' });

  // 无日期 → 冷（统计表快照即完整历史）
  r = stats.splitColdHot({}, NOW);
  assert.equal(r.mode, 'cold');
  assert.equal(r.cold.end, b.coldCutoff);
  assert.equal(r.hot, null);
});

// ===========================================================================
// 2) ★ 冷路径绝不查 oih_rows（DROP 表验证）
// ===========================================================================
test('冷路径 dashboardFromStats(coldOnly)：DROP oih_rows 后仍正常返回', () => {
  const db = mkdb();
  db.exec(`
    INSERT INTO oih_stats_province (stat_date,platform,carrier,province,owner_name,cnt) VALUES
      ('2026-11-20','百世','申通快递','浙江省','张三',5),
      ('2026-11-25','百世','申通快递','新疆维吾尔自治区','李四',3);
    INSERT INTO oih_stats_platforms (platform,has_region,reason) VALUES
      ('百世',1,''),('聚水潭',0,'');
    INSERT INTO express_region_rules (carrier,region_class,province) VALUES
      ('申通快递','大偏远','新疆维吾尔自治区');
  `);
  markReady(db);
  // ★ 关键：删掉明细大表。冷路径若查询 oih_rows 必然抛错。
  db.exec('DROP TABLE oih_rows');

  const qctx = makeCtx({ start: '2026-11-01', end: '2026-11-26' }, { dateField: 'stat_date' });
  qctx.coldOnly = true;
  const r = stats.dashboardFromStats(db, qctx);
  assert.equal(r.total, 8);
  assert.equal(r.by_class['大偏远'], 3);
  assert.equal(r.by_class['正常'], 5);
  assert.equal(r._source, 'stats-cold');
  // 平台清单来自快照，聚水潭无地址 → excluded
  assert.ok(r.platform_stats.counted.includes('百世'));
  assert.ok(r.platform_stats.excluded.some((x) => x.platform === '聚水潭' && x.reason === '无收件省市区数据'));
});

// ===========================================================================
// 3) 混合：统计表冷段 + oih_rows 热段内存合并
// ===========================================================================
test('混合路径：冷段 5 单 + 热段 3 单 = 8 单，省份计数正确合并', () => {
  const db = mkdb();
  db.exec(`
    INSERT INTO oih_stats_province (stat_date,platform,carrier,province,owner_name,cnt) VALUES
      ('2026-11-25','百世','申通快递','浙江省','张三',5);
    INSERT INTO oih_stats_platforms (platform,has_region,reason) VALUES ('百世',1,'');
  `);
  markReady(db);
  // 热段（最近 3 天）原表明细：2 浙江 + 1 新疆（无省份行不计省计数）
  db.exec(`
    INSERT INTO oih_rows (platform,waybill_no,owner_name,carrier,is_shentong,order_date,to_province,region_class) VALUES
      ('百世','H1','王五','申通快递',1,'2026-11-27','浙江省','正常'),
      ('百世','H2','赵六','申通快递',1,'2026-11-28','浙江省','正常'),
      ('百世','H3','钱七','申通快递',1,'2026-11-29','新疆维吾尔自治区','大偏远');
    INSERT INTO express_region_rules (carrier,region_class,province) VALUES
      ('申通快递','大偏远','新疆维吾尔自治区');
  `);

  const qctx = makeCtx({ start: '2026-11-01', end: '2026-11-29' }, { dateField: 'stat_date' });
  qctx.coldOnly = false;
  qctx.hotParseFilters = (qq) => makeCtx(qq, { dateField: 'order_date' }).parseFilters(qq);
  // hotParseFilters 会传原始 query（含 start/end），需要覆盖成热段日期
  qctx.hotParseFilters = (qq) => {
    const w = [], a = [];
    w.push('order_date>=?'); a.push('2026-11-27');
    w.push('order_date<=?'); a.push('2026-11-29');
    return { where: w, args: a };
  };
  const r = stats.dashboardFromStats(db, qctx);
  assert.equal(r.total, 8, '冷段 5 + 热段 3 = 8');
  assert.equal(r.by_class['正常'], 7, '浙江 5+2 = 7');
  assert.equal(r.by_class['大偏远'], 1, '新疆 1');
  assert.equal(r._source, 'stats+hot');
  assert.equal(r.period_text, '11月25日-11月29日', '周期应跨冷热段');
});

// ===========================================================================
// 4) worker 平台清单快照
// ===========================================================================
test('worker：写入 oih_stats_platforms 快照（冷路径平台清单来源）', () => {
  const w = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'stats-rebuild-worker.js'), 'utf8');
  assert.match(w, /DELETE FROM oih_stats_platforms/, '重建时先清空快照');
  assert.match(w, /INSERT INTO oih_stats_platforms \(platform,has_region,reason\)/, '写入平台清单');
  assert.match(w, /SELECT DISTINCT platform FROM oih_rows/, '从明细取全量平台');
  assert.match(w, /platformWithRegion/, '按有地址行标记 has_region');
});

// ===========================================================================
// 5) 路由静态断言
// ===========================================================================
test('路由：冷数据分支强制只查统计表，绝不回退实时聚合', () => {
  const rc = fs.readFileSync(path.join(__dirname, '..', 'src', 'routes', 'order-import-hub.js'), 'utf8');
  assert.match(rc, /v:\s*8,/, 'cache key 版本应升到 v8（冷热分离）');
  assert.match(rc, /splitColdHot\(req\.query\)/, '应按查询日期判定冷热');
  assert.match(rc, /split\.mode === 'cold'/, '应有冷数据分支');
  assert.match(rc, /coldOnly:\s*true/, '冷分支应传 coldOnly=true（平台清单不查 oih_rows）');
  assert.match(rc, /_source:\s*'warming'/, '统计表未就绪时应返回 warming 空结果');
  assert.match(rc, /冷数据聚合表查询失败，请稍后重试（未扫描明细原表）/, '冷分支失败不应回退实时');
  assert.match(rc, /hotParseFilters:/, '混合分支应传热段查询函数');
  assert.match(rc, /dashboardFromRawRows\(db, hotQuery\)/, '完全热分支直接查原表最近 3 天');
});

test('前端：骨架屏只在请求期间显示，无 setTimeout 强制等待', () => {
  const fe = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'order-import-hub.js'), 'utf8');
  // 从「正在汇总地区分析」骨架屏位置往后截取：紧接着 API.get('/dashboard')，数据到达即 render
  const pos = fe.indexOf('正在汇总地区分析');
  assert.ok(pos > 0, '骨架屏存在');
  const seg = fe.slice(pos, pos + 900);
  assert.match(seg, /API\.get\(API_BASE \+ '\/dashboard\?'/, '紧接着发起 dashboard 请求');
  assert.match(seg, /\.then\(\(data\) => \{/, '数据到达即进入 then');
  assert.doesNotMatch(seg, /setTimeout/, '骨架屏到数据渲染之间绝不能有 setTimeout 强制等待');
});
