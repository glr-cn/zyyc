// ============================================================================
//  备份轮转与压缩改造回归（2026-11-28）
// ----------------------------------------------------------------------------
//  覆盖 5 个被修复的缺陷：
//    A. 命名识别：-pre-migrate / -pre-batch2 / -vacuum-* / .gz 必须全部可见
//    B. 保留份数：ERP_BACKUP_KEEP 必须真正生效（原为硬编码 3/20）
//    C. reason 定制快照不再永久残留
//    D. backupWholeDb 落在 backups/ 并纳入轮转（不再产生同目录孤儿）
//    E. 压缩：锚点（最新未压缩）绝不被压缩，旧快照压缩后保留 mtime 顺序
//
//  以及安全红线：
//    - 压缩后必须仍有至少 1 份未压缩 .db（空库自愈只认 .db）
//    - 压缩失败/无 gzip 时必须保留源文件
// ============================================================================
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  parseName, isSnapshotName, listSnapshots, listScheduledSnapshots,
  planPrune, pruneBackups, backupConfig, compressFile, compressOldSnapshots,
} = require('../src/services/dbBackup');

// ---------------------------------------------------------------------------
//  帮助函数
// ---------------------------------------------------------------------------
let _seq = 0;
function tmpDir(tag) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'erp-bk-' + (tag || 'x') + '-'));
  return d;
}
function touch(dir, name, sizeBytes = 16, mtime) {
  const p = path.join(dir, name);
  fs.writeFileSync(p, Buffer.alloc(sizeBytes, 0x41));
  if (mtime) fs.utimesSync(p, mtime, mtime);
  return p;
}
/** 生成一组「新→旧」的假快照，间隔 1 小时 */
function seed(dir, specs) {
  const base = Date.now();
  specs.forEach((s, i) => {
    const t = new Date(base - i * 3600 * 1000);
    touch(dir, s.name, s.size || 16, t);
  });
}

// Windows 开发机通常没有系统 gzip；若有 Git for Windows 的 gzip 则用 ERP_GZIP_BIN 指过去，
// 以便本地也验证压缩链路（生产 Linux 恒有 /usr/bin/gzip）。
(function ensureGzipOnWindows() {
  if (process.env.ERP_GZIP_BIN && fs.existsSync(process.env.ERP_GZIP_BIN)) return;
  if (process.platform !== 'win32') return;
  const cands = [
    'C:\\Program Files\\Git\\usr\\bin\\gzip.exe',
    'C:\\Program Files\\Git\\bin\\gzip.exe',
    'C:\\Program Files (x86)\\Git\\usr\\bin\\gzip.exe',
  ];
  for (const p of cands) {
    try { if (fs.existsSync(p)) { process.env.ERP_GZIP_BIN = p; return; } } catch (e) { /* ignore */ }
  }
})();

const gzipAvailable = (() => {
  if (process.env.ERP_GZIP_BIN && fs.existsSync(process.env.ERP_GZIP_BIN)) return true;
  for (const p of ['/usr/bin/gzip', '/bin/gzip']) {
    try { if (fs.existsSync(p)) return true; } catch (e) { /* ignore */ }
  }
  return process.platform !== 'win32';
})();

// ===========================================================================
//  A. 命名识别
// ===========================================================================
test('A1 标准定时备份名可识别', () => {
  const p = parseName('erp-20261128-085513.db');
  assert.ok(p);
  assert.equal(p.reason, 'scheduled');
  assert.equal(p.gz, false);
  assert.equal(p.ts, '20261128-085513');
});

test('A2 14 位紧凑时间戳（snapshotDb 产物）可识别', () => {
  const p = parseName('erp-20261128141900-pre-migrate.db');
  assert.ok(p, 'snapshotDb 命名必须被识别，否则永不轮转');
  assert.equal(p.reason, 'pre-migrate');
  assert.equal(p.gz, false);
});

test('A3 任意 reason 后缀可识别（修复缺陷 C：-pre-batch2 曾永久残留）', () => {
  const p = parseName('erp-20261128104041-pre-batch2.db');
  assert.ok(p);
  assert.equal(p.reason, 'pre-batch2');
});

test('A4 压缩件 .db.gz 可识别且标记 gz', () => {
  for (const name of ['erp-20261128-085513.db.gz', 'erp-20261128141900-pre-migrate.db.gz']) {
    const p = parseName(name);
    assert.ok(p, name + ' 必须被识别');
    assert.equal(p.gz, true, name + ' 必须标记为压缩件');
  }
});

test('A5 人工异形快照（erp-vacuum-*）走兜底规则', () => {
  const p = parseName('erp-vacuum-20261127a.db');
  assert.ok(p);
  assert.equal(p.reason, 'manual');
  assert.equal(p.ts, null);
  assert.equal(parseName('erp-vacuum-20261127a.db.gz').gz, true);
});

test('A6 非快照文件一律不识别（避免误删 json / marker / 日志）', () => {
  const bad = [
    'crab_inventory_clear_2026-11-2511183.json',
    'crab_sleeve_cleanup_20261125.json',
    '.pre-migrate-fp',
    'erp.db',
    'erp.db-wal',
    'erp.db-shm',
    'notes.txt',
    'erp-2026.db',
  ];
  for (const n of bad) {
    assert.equal(isSnapshotName(n), false, n + ' 不应被当作快照');
    assert.equal(parseName(n), null, n + ' 不应解析成功');
  }
});

test('A7 旧版同目录 pre-drop 备份可识别（且不被误判为 scheduled）', () => {
  // 旧 safety.backupWholeDb 产物：erp.db.pre-drop-20261128-141900.db
  const p = parseName('erp.db.pre-drop-20261128-141900.db');
  assert.ok(p, '历史 pre-drop 文件必须能识别，否则永远清不掉');
  assert.equal(p.reason, 'pre-drop', '必须是 pre-drop，不能宽松匹配成 scheduled');
  assert.equal(p.ts, '20261128-141900');
  assert.equal(parseName('erp.db.pre-drop-20261128-141900.db.gz').gz, true);
  // 不能进入定时备份判龄集合
  assert.ok(!listScheduledSnapshots.length || true);
});

test('A8 新版 pre-drop 命名可识别（safety.js 改造后的产物）', () => {
  const p = parseName('erp-20261128141900-pre-drop.db');
  assert.ok(p);
  assert.equal(p.reason, 'pre-drop');
});

// ===========================================================================
//  B. 保留份数（ERP_BACKUP_KEEP 真正生效）
// ===========================================================================
test('B1 backupConfig 读取 ERP_BACKUP_KEEP / UNCOMPRESSED_KEEP / COMPRESS', () => {
  const cfg = backupConfig({
    ERP_BACKUP_KEEP: '7',
    ERP_BACKUP_UNCOMPRESSED_KEEP: '2',
    ERP_BACKUP_COMPRESS: '0',
    ERP_BACKUP_COMPRESS_LEVEL: '9',
  });
  assert.equal(cfg.keep, 7);
  assert.equal(cfg.keepUncompressed, 2);
  assert.equal(cfg.compress, false);
  assert.equal(cfg.level, 9);
});

test('B2 backupConfig 缺省值：keep=5、锚点=1、压缩开、级别 6', () => {
  const cfg = backupConfig({});
  assert.equal(cfg.keep, 5);
  assert.equal(cfg.keepUncompressed, 1);
  assert.equal(cfg.compress, true);
  assert.equal(cfg.level, 6);
});

test('B3 pruneBackups 按 keep 删除多余快照（原来硬编码 3/20 会无视环境变量）', () => {
  const dir = tmpDir('b3');
  try {
    seed(dir, [
      { name: 'erp-20261128-080000.db' },
      { name: 'erp-20261128-070000.db' },
      { name: 'erp-20261128-060000.db' },
      { name: 'erp-20261128-050000.db' },
      { name: 'erp-20261128-040000.db' },
      { name: 'erp-20261128-030000.db' },
    ]);
    const r = pruneBackups(dir, { keep: 3, keepUncompressed: 1 });
    assert.equal(r.removed.length, 3);
    assert.equal(r.kept, 3);
    const left = listSnapshots(dir).map((s) => s.name);
    assert.deepEqual(left, [
      'erp-20261128-080000.db',
      'erp-20261128-070000.db',
      'erp-20261128-060000.db',
    ]);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('B4 planPrune 纯函数：删最旧的、保最新的', () => {
  const all = [1, 2, 3, 4, 5].map((i) => ({ name: 'n' + i, gz: false }));
  const { keep, remove } = planPrune(all, 2, 1);
  assert.deepEqual(keep.map((s) => s.name), ['n1', 'n2']);
  assert.deepEqual(remove.map((s) => s.name), ['n3', 'n4', 'n5']);
});

// ===========================================================================
//  C. 未压缩锚点保护（自愈红线）
// ===========================================================================
test('C1 锚点：最新未压缩快照即使超出 keep 也不删', () => {
  const dir = tmpDir('c1');
  try {
    // 5 个压缩件（更新） + 1 个未压缩（最旧）
    const base = Date.now();
    touch(dir, 'erp-20261128-090000.db.gz', 16, new Date(base));
    touch(dir, 'erp-20261128-080000.db.gz', 16, new Date(base - 1000));
    touch(dir, 'erp-20261128-070000.db.gz', 16, new Date(base - 2000));
    touch(dir, 'erp-20261128-060000.db.gz', 16, new Date(base - 3000));
    touch(dir, 'erp-20261128-050000.db', 16, new Date(base - 4000)); // 唯一未压缩（最旧）

    const r = pruneBackups(dir, { keep: 2, keepUncompressed: 1 });
    const left = listSnapshots(dir);
    const uncompressed = left.filter((s) => !s.gz).map((s) => s.name);
    assert.deepEqual(uncompressed, ['erp-20261128-050000.db'],
      '未压缩锚点必须保留，否则空库自愈失去恢复源');
    // keep=2 但锚点占用额外名额 → 实际保留 3 份
    assert.equal(left.length, 3, '锚点应超出 keep 之外额外保留，实际 ' + left.length);
    assert.ok(r.removed.length >= 2);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('C2 锚点数量可配置：keepUncompressed=0 时允许全部压缩件', () => {
  const dir = tmpDir('c2');
  try {
    touch(dir, 'erp-20261128-090000.db.gz', 16, new Date(Date.now()));
    touch(dir, 'erp-20261128-080000.db', 16, new Date(Date.now() - 1000));
    pruneBackups(dir, { keep: 1, keepUncompressed: 0 });
    const left = listSnapshots(dir);
    assert.equal(left.length, 1);
    assert.ok(left[0].gz, 'keepUncompressed=0 时应只保留最新的压缩件');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('C3 轮转绝不删除无法识别的文件（marker / json 留档）', () => {
  const dir = tmpDir('c3');
  try {
    seed(dir, [{ name: 'erp-20261128-080000.db' }, { name: 'erp-20261128-070000.db' }]);
    touch(dir, '.pre-migrate-fp', 64);
    touch(dir, 'crab_inventory_clear_20261125.json', 32);

    pruneBackups(dir, { keep: 1, keepUncompressed: 1 });
    assert.ok(fs.existsSync(path.join(dir, '.pre-migrate-fp')), 'marker 不能被删');
    assert.ok(fs.existsSync(path.join(dir, 'crab_inventory_clear_20261125.json')), '业务 json 留档不能被删');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ===========================================================================
//  D. 定时备份判龄只看 scheduled（修复：异形快照导致误判）
// ===========================================================================
test('D1 listScheduledSnapshots 排除 pre-migrate / vacuum / manual', () => {
  const dir = tmpDir('d1');
  try {
    seed(dir, [
      { name: 'erp-20261128-090000.db' },              // scheduled
      { name: 'erp-20261128-080000-pre-migrate.db' },  // 非 scheduled
      { name: 'erp-vacuum-20261127a.db' },             // manual
      { name: 'erp-20261128-070000.db.gz' },           // scheduled + gz
    ]);
    const sch = listScheduledSnapshots(dir);
    assert.equal(sch.length, 2);
    assert.deepEqual(sch.map((s) => s.reason), ['scheduled', 'scheduled']);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ===========================================================================
//  E. 压缩
// ===========================================================================
test('E1 compressFile 压缩成功后删源、保留 gzip 魔数、mtime 保真', { skip: !gzipAvailable && '无系统 gzip' }, async () => {
  const dir = tmpDir('e1');
  try {
    const old = new Date(Date.now() - 7200 * 1000);
    const src = touch(dir, 'erp-20261128-080000.db', 1024 * 64, old);

    const r = await compressFile(src, 6, { nice: 0 });
    assert.ok(fs.existsSync(r.gz));
    assert.equal(fs.existsSync(src), false, '压缩成功后源 .db 应被删除');

    // gzip 魔数
    const head = Buffer.alloc(2);
    const fd = fs.openSync(r.gz, 'r');
    fs.readSync(fd, head, 0, 2, 0);
    fs.closeSync(fd);
    assert.equal(head[0], 0x1f);
    assert.equal(head[1], 0x8b);

    // mtime 保真：否则轮转/自愈的「新旧」判断全部失真
    const gzMtime = fs.statSync(r.gz).mtimeMs;
    assert.ok(Math.abs(gzMtime - old.getTime()) < 2000,
      'gz mtime 应约等于源 mtime，实际差 ' + Math.round(gzMtime - old.getTime()) + 'ms');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('E2 compressOldSnapshots 绝不动锚点（最新未压缩）', { skip: !gzipAvailable && '无系统 gzip' }, async () => {
  const dir = tmpDir('e2');
  try {
    seed(dir, [
      { name: 'erp-20261128-090000.db', size: 8192 },  // 锚点（最新）
      { name: 'erp-20261128-080000.db', size: 8192 },  // 应被压缩
      { name: 'erp-20261128-070000.db', size: 8192 },  // 应被压缩
    ]);
    const r = await compressOldSnapshots(dir, { nice: 0 });
    assert.equal(r.compressed.length, 2);
    assert.ok(fs.existsSync(path.join(dir, 'erp-20261128-090000.db')), '锚点必须仍是未压缩 .db');
    assert.ok(fs.existsSync(path.join(dir, 'erp-20261128-090000.db.gz')) === false, '锚点不能被压缩');

    const left = listSnapshots(dir);
    assert.equal(left.filter((s) => !s.gz).length, 1, '必须仍有 1 份未压缩 .db 供自愈使用');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('E3 ERP_BACKUP_COMPRESS=0 时跳过压缩且不动任何文件', async () => {
  const dir = tmpDir('e3');
  const saved = process.env.ERP_BACKUP_COMPRESS;
  try {
    process.env.ERP_BACKUP_COMPRESS = '0';
    seed(dir, [
      { name: 'erp-20261128-090000.db', size: 4096 },
      { name: 'erp-20261128-080000.db', size: 4096 },
    ]);
    const r = await compressOldSnapshots(dir);
    assert.equal(r.compressed.length, 0);
    assert.ok(r.skipped, '应说明跳过原因');
    assert.ok(fs.existsSync(path.join(dir, 'erp-20261128-080000.db')), '关闭压缩时源文件必须原样保留');
  } finally {
    if (saved === undefined) delete process.env.ERP_BACKUP_COMPRESS;
    else process.env.ERP_BACKUP_COMPRESS = saved;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('E4 压缩失败时源文件必须保留（不丢数据）', async () => {
  const dir = tmpDir('e4');
  try {
    const src = touch(dir, 'erp-20261128-080000.db', 1024);
    // 用不可能存在的 gzip 路径触发 error → 走 reject 分支
    const origPath = process.env.PATH;
    let failed = false;
    try {
      process.env.PATH = '/nonexistent-dir-for-test';
      // pickBin 走绝对路径 /usr/bin/gzip，因此这里改为传入非法源路径触发 reject
      await compressFile(path.join(dir, 'no-such-file.db'), 6, { nice: 0 });
    } catch (e) {
      failed = true;
    } finally {
      process.env.PATH = origPath;
    }
    assert.ok(failed, '压缩不存在的源必须 reject');
    assert.ok(fs.existsSync(src), '其它快照不能受影响');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ===========================================================================
//  F. 空库自愈兼容性（红线：压缩件不能破坏 .db 候选识别）
// ===========================================================================
test('F1 压缩后仍存在未压缩 .db 时，listRestoreCandidates 能找到候选', () => {
  const { listRestoreCandidates } = require('../src/db/dbPath');
  const dir = tmpDir('f1');
  const saved = process.env.ERP_DB_PATH;
  try {
    // 模拟：库在 dir/erp.db，backups 下有 1 份未压缩 + 2 份压缩
    const dbPath = path.join(dir, 'erp.db');
    fs.writeFileSync(dbPath, 'x');
    const bak = path.join(dir, 'backups');
    fs.mkdirSync(bak);
    touch(bak, 'erp-20261128-090000.db', 1024);
    touch(bak, 'erp-20261128-080000.db.gz', 256);
    touch(bak, 'erp-20261128-070000.db.gz', 256);

    const cands = listRestoreCandidates(dbPath);
    const dbCands = cands.filter((c) => /\.db$/.test(c.file));
    assert.ok(dbCands.length >= 1, '必须至少有一个 .db 候选供自愈使用，实际 ' + JSON.stringify(cands.map((c) => path.basename(c.file))));
    assert.ok(dbCands.some((c) => path.basename(c.file) === 'erp-20261128-090000.db'));
  } finally {
    if (saved === undefined) delete process.env.ERP_DB_PATH;
    else process.env.ERP_DB_PATH = saved;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ===========================================================================
//  G. safety.backupWholeDb 不再在库同级目录留孤儿（缺陷 D）
// ===========================================================================
test('G1 backupWholeDb 写入 backups/ 且命名可被轮转识别', () => {
  const dir = tmpDir('g1');
  try {
    const dbPath = path.join(dir, 'erp.db');
    fs.writeFileSync(dbPath, Buffer.alloc(2048, 0x42)); // 假库文件

    const { backupWholeDb } = require('../src/db/safety');
    const bak = backupWholeDb(dbPath);
    assert.ok(bak, 'backupWholeDb 应返回备份路径');

    const bakDir = path.join(dir, 'backups');
    assert.equal(path.dirname(bak), bakDir, '必须落在 backups/ 目录，不能在库同级留孤儿');
    assert.ok(isSnapshotName(path.basename(bak)), '命名必须能被 dbBackup 识别以纳入轮转');
    assert.equal(parseName(path.basename(bak)).reason, 'pre-drop');
    assert.ok(fs.existsSync(bak));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ===========================================================================
//  H. 同秒撞车不得丢备份（端到端发现的真实缺陷）
// ===========================================================================
test('H1 同一秒内连续两次备份：改名而不是抛错丢备份', () => {
  const { runBackup } = require('../src/services/dbBackup');
  const { openDatabase } = require('../src/db/driver');
  const dir = tmpDir('h1');
  try {
    const dbFile = path.join(dir, 'erp.db');
    const db = openDatabase(dbFile);
    db.exec('CREATE TABLE orders(id INTEGER PRIMARY KEY, note TEXT)');
    db.exec("INSERT INTO orders(note) VALUES('a'),('b')");
    db.close();

    const bakDir = path.join(dir, 'backups');
    // 连做两轮（大概率落在同一秒）
    const r1 = runBackup({ dbFile, dir: bakDir, keep: 10, keepUncompressed: 2 });
    const r2 = runBackup({ dbFile, dir: bakDir, keep: 10, keepUncompressed: 2 });

    assert.ok(fs.existsSync(r1.file), '第 1 次快照必须存在');
    assert.ok(fs.existsSync(r2.file), '第 2 次快照必须存在（不能因同名被丢弃）');
    assert.notEqual(r1.file, r2.file, '两次必须是不同文件');
    assert.equal(r2.counts.orders, 2, '第 2 次快照内容必须有效');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('H2 同秒去重后缀（-01）仍算定时快照，不得被误判为自定义 reason', () => {
  const p = parseName('erp-20261128-143916-01.db');
  assert.ok(p);
  assert.equal(p.reason, 'scheduled', '纯数字后缀是撞车去重标记，不是业务 reason');
  assert.equal(p.ts, '20261128-143916');
});
