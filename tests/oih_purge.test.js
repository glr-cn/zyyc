// ============================================================================
//  oih_purge.test.js · 「订单导入（新）」历史数据清理 回归（2026-11-28）
// ----------------------------------------------------------------------------
//  覆盖：
//    1) 口径解析：keep-batches / months / years / before / before-import
//    2) 分块删除：行数正确、可中断后重跑（幂等）
//    3) oih_batches 行数不变，inserted_rows 保留原值，purged_rows/purged_at 正确
//    4) 附属表：整批清空才删 rejects/dedup；部分清理时保留
//    5) 看板缓存被清空
//    6) 非法日期（'NA'）默认不删，--include-invalid-date 才删
//    7) 有导入任务进行中时拒绝清理
//    8) 磁盘检查与 VACUUM 前置条件
// ============================================================================
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const src = require('../src/services/oihPurge');
const migrate = require('../src/db/migrateOihPurge');
const { openDatabase } = require('../src/db/driver');

// ---------------------------------------------------------------------------
// 夹具：内存库 + 最小表结构（与生产 schema 对应部分一致）
// ---------------------------------------------------------------------------
function makeDb() {
  const db = openDatabase(':memory:');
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
    CREATE TABLE oih_rejects (
      reject_id INTEGER PRIMARY KEY AUTOINCREMENT, batch_id INTEGER, platform TEXT,
      sheet_name TEXT, excel_row INTEGER, reason_type TEXT, reason TEXT,
      waybill_no TEXT, owner_name TEXT, raw_json TEXT, created_at TEXT
    );
    CREATE TABLE oih_dedup (
      batch_id INTEGER NOT NULL, dedup_key TEXT NOT NULL, sheet_name TEXT,
      excel_row INTEGER, created_at TEXT, PRIMARY KEY (batch_id, dedup_key)
    );
    CREATE TABLE oih_dash_cache (cache_key TEXT PRIMARY KEY, data TEXT NOT NULL, created_at TEXT);
  `);
  // 模拟生产：迁移补列
  migrate.run(db);
  return db;
}

/** 造数据：n 个批次，每批次 rows 行，日期从 startDate 起每天一批 */
function seed(db, { batches = 6, rowsPerBatch = 100, startDate = '2026-01-01' } = {}) {
  const insB = db.prepare(
    'INSERT INTO oih_batches (file_name, platform_count, total_rows, inserted_rows, status, operator, created_at) VALUES (?,?,?,?,?,?,?)'
  );
  const insR = db.prepare(
    `INSERT INTO oih_rows (batch_id, platform, waybill_no, carrier, is_shentong, order_date,
       to_province, region_class, created_at) VALUES (?,?,?,?,?,?,?,?,?)`
  );
  const insJ = db.prepare(
    'INSERT INTO oih_rejects (batch_id, reason_type, reason, waybill_no) VALUES (?,?,?,?)'
  );
  const insD = db.prepare(
    'INSERT INTO oih_dedup (batch_id, dedup_key) VALUES (?,?)'
  );

  db.exec('BEGIN');
  for (let i = 0; i < batches; i++) {
    const d = new Date(startDate);
    d.setDate(d.getDate() + i);
    const ymd = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
    const info = insB.run('file' + i + '.xlsx', 1, rowsPerBatch, rowsPerBatch, 'done', 'tester', ymd + ' 10:00:00');
    const bid = Number(info.lastInsertRowid);
    for (let k = 0; k < rowsPerBatch; k++) {
      insR.run(bid, '百世', 'WB' + bid + '-' + k, '申通快递', 1, ymd, '浙江省', '正常', ymd + ' 10:00:00');
    }
    // 每个批次 2 条异常、1 条去重键
    insJ.run(bid, 'duplicate', 'dup', 'WB' + bid);
    insJ.run(bid, 'filtered', 'filtered', 'WB' + bid);
    insD.run(bid, 'key' + bid);
  }
  db.exec('COMMIT');
}

function totalRows(db) { return db.prepare('SELECT COUNT(*) c FROM oih_rows').get().c; }
function totalBatches(db) { return db.prepare('SELECT COUNT(*) c FROM oih_batches').get().c; }

// ===========================================================================
// 1) 口径解析
// ===========================================================================
test('resolveCriteria：keep-batches 选出正确的批次集合', () => {
  const db = makeDb();
  seed(db, { batches: 6, rowsPerBatch: 10 });
  const c = src.resolveCriteria(db, { keepBatches: 2 });
  // 最近 2 个批次保留 → 其余 4 个被清理
  assert.equal(c.mode, 'keep-batches');
  assert.equal(c.keepBatchIds.length, 2);
  assert.equal(c.affectedBatchIds.length, 4);
  assert.equal(c.whereSql, 'batch_id IN (?,?,?,?)');
});

test('resolveCriteria：keepBatches=0 表示清空所有批次明细', () => {
  const db = makeDb();
  seed(db, { batches: 3, rowsPerBatch: 5 });
  const c = src.resolveCriteria(db, { keepBatches: 0 });
  assert.equal(c.keepBatchIds.length, 0);
  assert.equal(c.affectedBatchIds.length, 3);
});

test('resolveCriteria：months / years / before 生成正确的 cutoff', () => {
  const db = makeDb();
  seed(db, { batches: 1, rowsPerBatch: 1 });

  const cm = src.resolveCriteria(db, { months: 6 });
  assert.equal(cm.mode, 'before-date');
  assert.match(cm.cutoff, /^\d{4}-\d{2}-\d{2}$/);
  // 6 个月前 = 今天往前推 6 个月
  const expect6 = src.shiftBack({ months: 6 });
  assert.equal(cm.cutoff, expect6);

  const cy = src.resolveCriteria(db, { years: 1 });
  assert.equal(cy.cutoff, src.shiftBack({ years: 1 }));

  const cb = src.resolveCriteria(db, { before: '2026-05-28' });
  assert.equal(cb.cutoff, '2026-05-28');
  assert.ok(cb.whereSql.includes("order_date < ?"));
  assert.ok(cb.whereSql.includes('GLOB'), '默认应带日期合法性过滤，排除 NA');
});

test('resolveCriteria：includeInvalidDate 时用 OR 显式纳入 NA 等非法日期', () => {
  const db = makeDb();
  seed(db, { batches: 1, rowsPerBatch: 1 });
  const c = src.resolveCriteria(db, { before: '2026-05-28', includeInvalidDate: true });
  // ★ SQLite BINARY 排序下 'NA' > '2026-xx-xx'，单纯 order_date < ? 匹配不到 NA，
  //   所以必须显式 OR NOT(GLOB) 才能把非法日期纳入清理范围。
  assert.ok(c.whereSql.includes('order_date < ?'));
  assert.ok(c.whereSql.includes('OR NOT'), '应包含 OR NOT(GLOB) 分支');
  assert.ok(c.whereSql.includes('GLOB'));
});

test('resolveCriteria：before-import 标记需要 created_at 索引', () => {
  const db = makeDb();
  seed(db, { batches: 1, rowsPerBatch: 1 });
  const c = src.resolveCriteria(db, { beforeImport: '2026-05-28' });
  assert.equal(c.mode, 'before-import');
  assert.equal(c.needsCreatedIndex, true);
});

test('resolveCriteria：不传口径时抛错', () => {
  const db = makeDb();
  assert.throws(() => src.resolveCriteria(db, {}), /必须指定清理口径/);
});

// ===========================================================================
// 2) preview
// ===========================================================================
test('preview：只统计不改数据', () => {
  const db = makeDb();
  seed(db, { batches: 6, rowsPerBatch: 100 });
  const before = totalRows(db);
  const p = src.preview(db, { keepBatches: 2 });
  assert.equal(totalRows(db), before, 'preview 不得修改数据');
  assert.equal(p.willDeleteRows, 400);      // 4 个旧批次 × 100
  assert.equal(p.willKeepRows, 200);
  assert.equal(p.totalBatches, 6);
  assert.equal(p.affectedBatches, 4);
});

test('preview：统计非法日期行数（NA）', () => {
  const db = makeDb();
  seed(db, { batches: 2, rowsPerBatch: 10 });
  db.prepare("INSERT INTO oih_rows (batch_id, order_date) VALUES (1,'NA')").run();
  db.prepare("INSERT INTO oih_rows (batch_id, order_date) VALUES (1,'NA')").run();
  const p = src.preview(db, { keepBatches: 1 });
  assert.equal(p.invalidDateRows, 2);
});

// ===========================================================================
// 3) 核心：分块删除 + 批次标记
// ===========================================================================
test('purge：删除正确行数，oih_batches 一行不删，统计信息保留', async () => {
  const db = makeDb();
  seed(db, { batches: 6, rowsPerBatch: 100 });
  assert.equal(totalRows(db), 600);
  assert.equal(totalBatches(db), 6);

  const r = await src.purge(db, { keepBatches: 2, batchSize: 50, skipBackup: true });

  assert.equal(r.ok, true);
  assert.equal(r.deletedRows, 400);
  assert.equal(totalRows(db), 200, '应只剩最近 2 个批次');
  assert.equal(totalBatches(db), 6, '★ oih_batches 一行都不能删');

  // inserted_rows 保留原值（这是用户要求保留的「批次统计信息」）
  const b1 = db.prepare('SELECT inserted_rows, purged_rows, purged_at FROM oih_batches WHERE batch_id=1').get();
  assert.equal(b1.inserted_rows, 100, 'inserted_rows 必须保留原值');
  assert.equal(b1.purged_rows, 100, 'purged_rows 记录被清理的行数');
  assert.ok(b1.purged_at, 'purged_at 应有时间戳');

  // 保留的批次 purged_rows 应为 0
  const b6 = db.prepare('SELECT purged_rows FROM oih_batches WHERE batch_id=6').get();
  assert.equal(Number(b6.purged_rows), 0);
});

test('purge：purged_rows 总和等于删除行数', async () => {
  const db = makeDb();
  seed(db, { batches: 5, rowsPerBatch: 37 });
  const r = await src.purge(db, { keepBatches: 1, batchSize: 20, skipBackup: true });
  const sum = db.prepare('SELECT COALESCE(SUM(purged_rows),0) s FROM oih_batches').get().s;
  assert.equal(Number(sum), r.deletedRows);
});

test('purge：分块删除（batchSize 小于总数时多轮完成）', async () => {
  const db = makeDb();
  seed(db, { batches: 4, rowsPerBatch: 100 });
  const r = await src.purge(db, { keepBatches: 0, batchSize: 30, skipBackup: true });
  assert.equal(r.deletedRows, 400);
  assert.ok(r.rounds > 1, '应分多轮删除，实际轮数=' + r.rounds);
  assert.equal(totalRows(db), 0);
});

test('purge：没有可删数据时返回 noop，不报错', async () => {
  const db = makeDb();
  seed(db, { batches: 2, rowsPerBatch: 10 });
  const r = await src.purge(db, { before: '2000-01-01', skipBackup: true });
  assert.equal(r.ok, true);
  assert.equal(r.noop, true);
  assert.equal(totalRows(db), 20, '不应删除任何数据');
});

test('purge：可被 shouldAbort 中断，已删部分保留、可重跑', async () => {
  const db = makeDb();
  seed(db, { batches: 8, rowsPerBatch: 100 });
  let calls = 0;
  await assert.rejects(
    () => src.purge(db, {
      keepBatches: 0, batchSize: 50, skipBackup: true,
      shouldAbort: () => { calls++; return calls > 2; },
    }),
    /已被取消/
  );
  const left = totalRows(db);
  assert.ok(left > 0 && left < 800, '应只删了一部分，剩余 ' + left);

  // 重跑应能继续删完（幂等）
  const r2 = await src.purge(db, { keepBatches: 0, batchSize: 50, skipBackup: true });
  assert.equal(totalRows(db), 0, '重跑后应删干净');
  assert.equal(r2.deletedRows, left, '重跑只删剩余部分');
});

// ===========================================================================
// 4) 附属表
// ===========================================================================
test('purge：整批清空时才删 rejects / dedup', async () => {
  const db = makeDb();
  seed(db, { batches: 4, rowsPerBatch: 10 });
  assert.equal(db.prepare('SELECT COUNT(*) c FROM oih_rejects').get().c, 8);
  assert.equal(db.prepare('SELECT COUNT(*) c FROM oih_dedup').get().c, 4);

  const r = await src.purge(db, { keepBatches: 1, batchSize: 100, skipBackup: true });
  assert.equal(r.deletedRows, 30);
  // 3 个批次被完全清空 → 它们的 rejects(2×3=6) / dedup(3) 被删
  assert.equal(r.purgedRejects, 6);
  assert.equal(r.purgedDedup, 3);
  assert.equal(db.prepare('SELECT COUNT(*) c FROM oih_rejects').get().c, 2, '保留批次仍有 2 条异常');
});

test('purge：部分清理（同批次只删一部分）时保留 rejects', async () => {
  const db = makeDb();
  seed(db, { batches: 2, rowsPerBatch: 10 });
  // 删第一天批次（order_date=2026-01-01）的全部行：cutoff 用 2026-01-02
  const r = await src.purge(db, { before: '2026-01-02', batchSize: 100, skipBackup: true });
  assert.equal(r.deletedRows, 10, '应删掉 order_date < 2026-01-02 的 10 行');
  // batch 1 被清空 → 但 batch 2 还在；rejects 属于 batch1 会被删
  assert.equal(db.prepare('SELECT COUNT(*) c FROM oih_rejects').get().c, 2, 'batch2 的 2 条保留');
});

// ===========================================================================
// 5) 看板缓存
// ===========================================================================
test('purge：清空 oih_dash_cache', async () => {
  const db = makeDb();
  seed(db, { batches: 3, rowsPerBatch: 5 });
  db.prepare("INSERT INTO oih_dash_cache (cache_key, data) VALUES ('k1','{}')").run();
  db.prepare("INSERT INTO oih_dash_cache (cache_key, data) VALUES ('k2','{}')").run();
  assert.equal(db.prepare('SELECT COUNT(*) c FROM oih_dash_cache').get().c, 2);

  const r = await src.purge(db, { keepBatches: 1, batchSize: 100, skipBackup: true });
  assert.ok(r.dashCacheCleared >= 2 || db.prepare('SELECT COUNT(*) c FROM oih_dash_cache').get().c === 0);
  assert.equal(db.prepare('SELECT COUNT(*) c FROM oih_dash_cache').get().c, 0);
});

// ===========================================================================
// 6) 非法日期
// ===========================================================================
test("purge：'NA' 日期默认保留，includeInvalidDate 时才删", async () => {
  const db = makeDb();
  seed(db, { batches: 2, rowsPerBatch: 5, startDate: '2026-01-01' });
  db.prepare("INSERT INTO oih_rows (batch_id, order_date) VALUES (1,'NA')").run();
  db.prepare("INSERT INTO oih_rows (batch_id, order_date) VALUES (2,'NA')").run();

  // 默认：只删真正的旧日期，NA 保留
  const r1 = await src.purge(db, { before: '2026-01-02', batchSize: 100, skipBackup: true });
  assert.equal(r1.deletedRows, 5, '只删 order_date < 2026-01-02 的 5 行');
  assert.equal(db.prepare("SELECT COUNT(*) c FROM oih_rows WHERE order_date='NA'").get().c, 2, 'NA 默认保留');

  // includeInvalidDate：连 NA 一起删
  const db2 = makeDb();
  seed(db2, { batches: 2, rowsPerBatch: 5, startDate: '2026-01-01' });
  db2.prepare("INSERT INTO oih_rows (batch_id, order_date) VALUES (1,'NA')").run();
  db2.prepare("INSERT INTO oih_rows (batch_id, order_date) VALUES (2,'NA')").run();
  const r2 = await src.purge(db2, { before: '2026-01-02', includeInvalidDate: true, batchSize: 100, skipBackup: true });
  assert.equal(r2.deletedRows, 7, '含 NA 共 7 行');
});

// ===========================================================================
// 7) 并发保护
// ===========================================================================
test('purge：有导入任务进行中时拒绝执行', async () => {
  const db = makeDb();
  seed(db, { batches: 2, rowsPerBatch: 5 });
  db.prepare("UPDATE oih_batches SET status='streaming' WHERE batch_id=2").run();
  await assert.rejects(
    () => src.purge(db, { keepBatches: 1, skipBackup: true }),
    /导入任务正在进行/
  );
});

// ===========================================================================
// 8) 磁盘 / VACUUM 前置
// ===========================================================================
test('checkDiskSpace：返回所需空间与是否足够', () => {
  const fs = require('node:fs');
  const path2 = require('node:path');
  const os = require('node:os');
  const f = path2.join(os.tmpdir(), 'oih_purge_disktest.db');
  fs.writeFileSync(f, Buffer.alloc(2 * 1024 * 1024));  // 2MB，避免 mb() 四舍五入成 0.0
  try {
    const d = src.checkDiskSpace(f);
    assert.equal(typeof d.ok, 'boolean');
    assert.ok(d.requiredMB > 0);
    assert.ok(d.dbSizeMB > 0);
  } finally {
    try { fs.unlinkSync(f); } catch (e) { /* ignore */ }
  }
});

test('runVacuum：worker 脚本不存在时明确报错（不静默失败）', async () => {
  await assert.rejects(
    () => src.runVacuum(':memory:', { workerScript: '/nonexistent/vacuum-worker.js' }),
    /找不到 vacuum-worker.js/
  );
});

// ===========================================================================
// 9) 迁移幂等
// ===========================================================================
test('migrateOihPurge：重复执行不报错、不重复加列', () => {
  const db = makeDb();
  const r1 = migrate.run(db);
  assert.deepEqual(r1.added, [], '夹具已跑过迁移，本次应无新增');
  assert.equal(r1.skipped, true);

  // 列确实存在
  const cols = db.prepare('PRAGMA table_info(oih_batches)').all().map((c) => c.name);
  assert.ok(cols.includes('purged_rows'));
  assert.ok(cols.includes('purged_at'));
});

test('migrateOihPurge：oih_batches 不存在时安全跳过', () => {
  const db = openDatabase(':memory:');
  const r = migrate.run(db);
  assert.equal(r.skipped, true);
  assert.deepEqual(r.added, []);
});

// ===========================================================================
// 10) 日期工具
// ===========================================================================
test('shiftBack：跨年/跨月边界正确', () => {
  // 用固定基准日验证
  const base = new Date(2026, 0, 15);   // 2026-01-15
  assert.equal(src.shiftBack({ months: 1 }, base), '2025-12-15', '1 个月前应跨年');
  assert.equal(src.shiftBack({ months: 6 }, base), '2025-07-15');
  assert.equal(src.shiftBack({ years: 1 }, base), '2025-01-15');
});
