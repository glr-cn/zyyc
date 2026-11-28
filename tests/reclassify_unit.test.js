// ============================================================================
//  reclassify_unit.test.js · 手动重新归类 单元测试（2026-11-28）
// ----------------------------------------------------------------------------
//  覆盖：
//    1) oihReclassifyJob 单例状态机（begin/isRunning/setProgress/finish）
//    2) 路由 POST /refresh-classification 静态守卫（口令/权限/日期/409/联动）
//    3) 前端按钮/警告文案/轮询静态断言
//    4) reclassify-worker.js 安全性静态断言（分批事务/只 UPDATE/超时）
//    5) worker 真实子进程：按日期范围重算三字段 + 输出进度 + RECLASSIFY_OK
// ============================================================================
'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { openDatabase } = require('../src/db/driver');

const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

// ---------------------------------------------------------------------------
// 夹具：最小 schema（与生产 oih_rows 对应部分一致）
// ---------------------------------------------------------------------------
function makeDb(file) {
  const db = openDatabase(file);
  db.exec(`
    CREATE TABLE oih_rows (
      row_id INTEGER PRIMARY KEY AUTOINCREMENT, batch_id INTEGER NOT NULL,
      platform TEXT, sheet_name TEXT, waybill_no TEXT, owner_name TEXT, shop_name TEXT,
      express_company TEXT, carrier TEXT, is_shentong INTEGER NOT NULL DEFAULT 0,
      order_date TEXT, to_province TEXT, to_city TEXT, to_district TEXT,
      region_class TEXT NOT NULL DEFAULT '其他', quantity REAL NOT NULL DEFAULT 1,
      receiver_name TEXT, receiver_address TEXT, raw_json TEXT, created_at TEXT
    );
    CREATE TABLE app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT);
    CREATE TABLE express_region_rules (
      id INTEGER PRIMARY KEY AUTOINCREMENT, carrier TEXT NOT NULL,
      region_class TEXT NOT NULL CHECK(region_class IN ('大偏远','小偏远','正常')),
      province TEXT NOT NULL, city TEXT NOT NULL DEFAULT '', district TEXT NOT NULL DEFAULT '',
      created_at TEXT, UNIQUE (carrier, region_class, province, city, district)
    );
  `);
  return db;
}

// ===========================================================================
// 1) 任务状态机
// ===========================================================================
test('oihReclassifyJob：完整状态机 + 进度封顶', () => {
  const job = require('../src/services/oihReclassifyJob');
  assert.equal(job.isRunning(), false, '初始不应 running');
  assert.equal(job.get(), null, '初始无任务');

  const j = job.begin({ start: '2026-01-01', end: '2026-01-31', total: 100 });
  assert.ok(j.id.startsWith('reclass-'), '任务 id 应以 reclass- 开头');
  assert.equal(j.status, 'running');
  assert.equal(job.isRunning(), true);
  assert.equal(job.begin({}), null, '运行中重复 begin 应被拒绝');

  job.setProgress(50, 100, 12, '已处理 50 / 100 单');
  const cur = job.get();
  assert.equal(cur.progress.processed, 50);
  assert.equal(cur.progress.total, 100);
  assert.equal(cur.progress.updated, 12);
  assert.equal(cur.progress.pct, 50);
  assert.equal(cur.message, '已处理 50 / 100 单');

  job.setProgress(300, 100, 12);
  assert.equal(job.get().progress.pct, 100, 'pct 必须封顶 100');

  job.finish('done', { result: { mode: 'sync', total: 100, updated: 12 } });
  assert.equal(job.isRunning(), false);
  assert.equal(job.get().status, 'done');
  assert.equal(job.get().result.updated, 12);
  assert.ok(job.get().finishedAt, '应记录 finishedAt');
  // 结束后可重新 begin（新任务 id 不同）
  const j2 = job.begin({ start: '2026-02-01', end: '2026-02-28', total: 5 });
  assert.ok(j2 && j2.id !== j.id, '结束后应能开启新任务');
  job.finish('failed', { error: new Error('reset') });
});

// ===========================================================================
// 2) 路由静态守卫
// ===========================================================================
test('POST /refresh-classification：口令/权限/日期/409/联动代码齐备', () => {
  const src = read('src/routes/order-import-hub.js');
  const i = src.indexOf("router.post('/refresh-classification'");
  assert.ok(i >= 0, '路由必须存在');
  const seg = src.slice(i, i + 3200);
  assert.match(seg, /superOnly/, '必须超管权限');
  assert.match(seg, /checkOpPasscode\(b\.opPassword\)/, '必须校验操作口令');
  assert.match(seg, /status\(403\)/, '口令错误必须 403');
  assert.match(seg, /status\(400\)/, '日期非法必须 400');
  assert.match(seg, /status\(409\)/, '并发必须 409');
  assert.match(seg, /RECLASS_SYNC_LIMIT/, '必须有同步阈值分支');
  assert.match(seg, /RECLASS_MAX_SPAN_DAYS/, '必须有跨度上限');
  assert.match(seg, /reclassJob\.isRunning\(\)/, '必须检查任务锁');
  assert.match(seg, /afterReclassifyDone\(true\)/, '完成后必须调联动 helper');
  assert.match(seg, /audit\.writeLog/, '必须写审计日志');
  // 联动 helper 本体：清缓存 + 重建统计表
  const helper = src.slice(src.indexOf('function afterReclassifyDone'), src.indexOf('function afterReclassifyDone') + 400);
  assert.match(helper, /invalidateMeta\(\)/, '联动 helper 必须清看板缓存');
  assert.match(helper, /triggerStatsRebuild\(\)/, '联动 helper 必须重建统计表');
});

test('GET /refresh-classification/count 与 /status 路由存在', () => {
  const src = read('src/routes/order-import-hub.js');
  assert.ok(src.includes("router.get('/refresh-classification/count'"), 'count 接口必须存在');
  assert.ok(src.includes("router.get('/refresh-classification/status'"), 'status 接口必须存在');
});

// ===========================================================================
// 3) 前端静态断言
// ===========================================================================
test('前端：刷新分类按钮 + 警告文案 + 进度轮询齐备', () => {
  const clean = (s) => s.replace(/\/\/[^\n]*/g, '');
  const js = clean(read('public/js/order-import-hub.js'));
  assert.match(js, /oihQReclass/, '必须有刷新分类按钮');
  assert.match(js, /isSuperAdmin\(\)/, '按钮仅超管显示');
  assert.match(js, /刷新期间请勿在/, '必须有刷新期间禁改规则的警告');
  assert.match(js, /新旧混合规则计算/, '警告文案必须完整');
  assert.match(js, /refresh-classification\/count/, '必须预估行数');
  assert.match(js, /refresh-classification\/status/, '必须轮询进度');
  assert.match(js, /setInterval\(poll, 1000\)/, '1 秒轮询');
  assert.match(js, /j\.status === 'failed'/, '必须处理 failed 状态');
  assert.match(js, /#f56c6c/, '失败必须红色醒目');
  assert.match(js, /已处理/, '进度文案必须有「已处理 x / y」');
});

// ===========================================================================
// 4) worker 静态安全性
// ===========================================================================
test('reclassify-worker.js：分批事务 / 只 UPDATE 三字段 / 超时保护齐备', () => {
  const src = read('scripts/reclassify-worker.js');
  assert.match(src, /BATCH = 10000/, '必须 1 万行一批');
  assert.match(src, /db\.exec\('BEGIN'\)/, '必须有事务');
  assert.match(src, /db\.exec\('COMMIT'\)/, '必须提交');
  assert.match(src, /db\.exec\('ROLLBACK'\)/, '必须回滚');
  assert.match(src, /UPDATE oih_rows SET carrier=\?, is_shentong=\?, region_class=\?/, '只更新三字段');
  assert.doesNotMatch(src, /DELETE FROM oih_rows/, '绝不能删除数据');
  assert.match(src, /busy_timeout = 10000/, '必须设置写锁等待');
  assert.match(src, /RECLASSIFY_OK/, '必须有成功标记');
  assert.match(src, /30 \* 60 \* 1000/, '必须有 30 分钟 watchdog');
});

// ===========================================================================
// 5) worker 子进程真实运行
// ===========================================================================
test('reclassify-worker.js：按日期范围重算三字段，输出进度与成功标记，范围外不动', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oih-reclass-'));
  const dbFile = path.join(dir, 'test.db');
  try {
    const db = makeDb(dbFile);
    const expressMap = require('../src/services/expressMap');
    expressMap.resetDefaults(db);   // STO → 申通快递

    // 范围内 2 行（需改）+ 范围外 1 行（不该动）
    db.prepare("INSERT INTO oih_rows (batch_id,express_company,carrier,is_shentong,order_date,to_province,region_class) VALUES (1,'STO','旧值',0,'2026-01-15','浙江省','其他')").run();
    db.prepare("INSERT INTO oih_rows (batch_id,express_company,carrier,is_shentong,order_date,to_province,region_class) VALUES (1,'STO','旧值2',0,'2026-01-16','浙江省','其他')").run();
    db.prepare("INSERT INTO oih_rows (batch_id,express_company,carrier,is_shentong,order_date,to_province,region_class) VALUES (1,'STO','范围外',0,'2026-02-15','浙江省','其他')").run();
    db.close();

    const r = spawnSync(process.execPath, [
      path.join(root, 'scripts', 'reclassify-worker.js'), dbFile, '2026-01-01', '2026-01-31',
    ], { encoding: 'utf8', cwd: path.join(root, 'scripts') });
    assert.equal(r.status, 0, 'worker 应正常退出，stderr=' + r.stderr);
    assert.match(r.stdout, /RECLASSIFY_OK/);
    const progressLines = r.stdout.split('\n').filter(Boolean).map((l) => {
      try { return JSON.parse(l); } catch (e) { return null; }
    }).filter(Boolean);
    assert.ok(progressLines.length >= 1, '至少输出一行进度 JSON');
    const last = progressLines[progressLines.length - 1];
    assert.equal(last.processed, 2, '只处理范围内 2 行');
    assert.equal(last.updated, 2, '2 行都应更新');

    const db2 = makeDbReadOnly(dbFile);
    const rows = db2.prepare("SELECT order_date,carrier,is_shentong,region_class FROM oih_rows ORDER BY order_date").all();
    const byDate = Object.fromEntries(rows.map((x) => [x.order_date, x]));
    assert.equal(byDate['2026-01-15'].carrier, '申通快递');
    assert.equal(byDate['2026-01-15'].is_shentong, 1);
    assert.equal(byDate['2026-01-15'].region_class, '正常');
    assert.equal(byDate['2026-01-16'].carrier, '申通快递');
    assert.equal(byDate['2026-02-15'].carrier, '范围外', '范围外数据绝不能改');
    db2.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeDbReadOnly(file) {
  return require('../src/db/driver').openDatabase(file, { readOnly: true });
}
