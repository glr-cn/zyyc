// ============================================================================
//  优化 B：pre-migrate 快照指纹触发判定（src/db/preMigrateSnapshot.js）
// ----------------------------------------------------------------------------
//  纯函数单测，使用 os.tmpdir() 隔离 fixture，绝不 require src/db/index.js
//  （那会打开真实 DB，且其他测试切换 ERP_DB_PATH 会造成 readonly 冲突）。
//  覆盖：指纹一致跳过 / 迁移内容变更触发 / marker 缺失触发 /
//        ERP_FORCE_PRE_MIGRATE_SNAPSHOT=1 强制触发 / 快照成功后 marker 写入。
// ============================================================================
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');
const {
  MIGRATION_MODULES,
  MARKER_FILE,
  FORCE_ENV,
  markerPath,
  computeMigrationFingerprint,
  readMarker,
  writeMarker,
  shouldSnapshot,
} = require('../src/db/preMigrateSnapshot');

const createdDirs = [];

function fixture() {
  const migrationsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pms-mig-'));
  const backupsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pms-bak-'));
  createdDirs.push(migrationsDir, backupsDir);
  // 为显式清单里的每个迁移模块造一个假文件（内容与真实迁移无关，只测判定逻辑）
  for (const name of MIGRATION_MODULES) {
    fs.writeFileSync(path.join(migrationsDir, name), `// ${name} v1\nmodule.exports = { run() {} };\n`);
  }
  return { migrationsDir, backupsDir };
}

after(() => {
  for (const d of createdDirs) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch (e) { /* ignore */ }
  }
});

test('指纹一致（marker == 当前指纹）→ 不需要快照', () => {
  const { migrationsDir, backupsDir } = fixture();
  const fp = computeMigrationFingerprint(migrationsDir);
  writeMarker(backupsDir, fp);
  const r = shouldSnapshot(migrationsDir, backupsDir, {});
  assert.equal(r.needed, false);
  assert.equal(r.fingerprint, fp);
  assert.match(r.reason, /未变更/);
  assert.equal(r.forced, false);
});

test('迁移内容变更 → 需要快照（reason 标明代码集变更）', () => {
  const { migrationsDir, backupsDir } = fixture();
  const oldFp = computeMigrationFingerprint(migrationsDir);
  writeMarker(backupsDir, oldFp);

  fs.writeFileSync(path.join(migrationsDir, 'migrateAuditLogs.js'),
    '// v2: 修改了迁移逻辑\nmodule.exports = { run() {} };\n');

  const r = shouldSnapshot(migrationsDir, backupsDir, {});
  assert.equal(r.needed, true);
  assert.notEqual(r.fingerprint, oldFp);
  assert.match(r.reason, /变更/);
});

test('marker 缺失 → 需要快照（首次启动语义）', () => {
  const { migrationsDir, backupsDir } = fixture();
  assert.equal(readMarker(backupsDir), null);
  const r = shouldSnapshot(migrationsDir, backupsDir, {});
  assert.equal(r.needed, true);
  assert.match(r.reason, /无指纹标记/);
});

test(`${FORCE_ENV}=1 → 强制快照（即使指纹一致）`, () => {
  const { migrationsDir, backupsDir } = fixture();
  writeMarker(backupsDir, computeMigrationFingerprint(migrationsDir));
  const r = shouldSnapshot(migrationsDir, backupsDir, { [FORCE_ENV]: '1' });
  assert.equal(r.needed, true);
  assert.equal(r.forced, true);
  assert.match(r.reason, /强制/);
});

test('其他值（0 / 未设置）不强制', () => {
  const { migrationsDir, backupsDir } = fixture();
  writeMarker(backupsDir, computeMigrationFingerprint(migrationsDir));
  assert.equal(shouldSnapshot(migrationsDir, backupsDir, { [FORCE_ENV]: '0' }).needed, false);
  assert.equal(shouldSnapshot(migrationsDir, backupsDir, {}).needed, false);
});

test('快照成功后写入 marker：写入后应为最新指纹，后续判定跳过', () => {
  const { migrationsDir, backupsDir } = fixture();
  const d1 = shouldSnapshot(migrationsDir, backupsDir, {});
  assert.equal(d1.needed, true);
  assert.equal(fs.existsSync(markerPath(backupsDir)), false);

  // 模拟 index.js 中「snapshotDb 成功 → writeMarker」
  writeMarker(backupsDir, d1.fingerprint);

  assert.equal(fs.existsSync(path.join(backupsDir, MARKER_FILE)), true);
  assert.equal(readMarker(backupsDir), d1.fingerprint);
  const d2 = shouldSnapshot(migrationsDir, backupsDir, {});
  assert.equal(d2.needed, false);
  assert.equal(d2.fingerprint, d1.fingerprint);
});

test('writeMarker 自动创建 backups 目录', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pms-root-'));
  createdDirs.push(root);
  const nested = path.join(root, 'data', 'backups');
  writeMarker(nested, 'abc123');
  assert.equal(fs.readFileSync(path.join(nested, MARKER_FILE), 'utf8'), 'abc123');
});

test('指纹对模块顺序不敏感（内部排序后再哈希）', () => {
  const { migrationsDir } = fixture();
  const a = computeMigrationFingerprint(migrationsDir, MIGRATION_MODULES);
  const b = computeMigrationFingerprint(migrationsDir, [...MIGRATION_MODULES].reverse());
  assert.equal(a, b);
  assert.match(a, /^[0-9a-f]{64}$/);
});

test('指纹同时包含文件名与内容（改名 / 改内容均会变化）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pms-content-'));
  createdDirs.push(dir);
  fs.writeFileSync(path.join(dir, 'migrateA.js'), 'same content');
  fs.writeFileSync(path.join(dir, 'migrateB.js'), 'same content');

  const byName = computeMigrationFingerprint(dir, ['migrateA.js']);
  const renamed = computeMigrationFingerprint(dir, ['migrateB.js']);
  assert.notEqual(byName, renamed, '不同文件名应产生不同指纹');

  fs.writeFileSync(path.join(dir, 'migrateA.js'), 'changed content');
  const changed = computeMigrationFingerprint(dir, ['migrateA.js']);
  assert.notEqual(byName, changed, '内容变化应产生不同指纹');
});
