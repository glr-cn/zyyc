// remoteVault 保险库服务单元测试（本地 mock 线上接口，不发真实网络请求）
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const express = require('express');
const jwt = require('jsonwebtoken');
const { openDatabase } = require('../src/db/driver');
const vault = require('../src/services/remoteVault');

const ROOT = path.join(__dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-test-'));

// 造一个含业务数据的源库
const srcDb = path.join(tmp, 'source.db');
{
  const db = openDatabase(srcDb);
  db.exec(fs.readFileSync(path.join(ROOT, 'src', 'db', 'schema.sql'), 'utf8'));
  db.prepare("INSERT INTO customers(company_name,warehouse,coop_status) VALUES ('测试客户','龙湖仓','合作中')").run();
  db.prepare("INSERT INTO work_hours(warehouse,work_type,date,main_hours,status) VALUES ('龙湖仓','发货','2026-11-23',3,'archived')").run();
  db.close();
}
const srcBuf = fs.readFileSync(srcDb);

let server, base;
test('before: 启动 mock 线上服务', async () => {
  const app = express();
  app.post('/api/auth/login', (req, res) => res.json({ token: 'mock-token' }));
  app.get('/api/admin/db-export', (req, res) => {
    if (req.headers.authorization !== 'Bearer mock-token') return res.status(401).end();
    res.set('Content-Type', 'application/octet-stream');
    res.send(srcBuf);
  });
  server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  base = 'http://127.0.0.1:' + server.address().port;
});

test('pullAndArchive：拉取→压缩→校验→归档→latest→manifest', async () => {
  const outDir = path.join(tmp, 'vault');
  const r = await vault.pullAndArchive({ base, user: 'admin', pass: 'x', outDir, keep: 2 });
  assert.equal(r.ok, true);
  assert.equal(r.total > 0, true);
  assert.equal(r.integrity, true);
  assert.equal(r.archive.endsWith('.db.gz'), true);
  assert.ok(fs.existsSync(path.join(outDir, r.archive)));
  assert.ok(fs.existsSync(path.join(outDir, 'LATEST.db.gz')));
  assert.equal(r.latestMd5.length, 32);
  const manifest = JSON.parse(fs.readFileSync(path.join(outDir, 'manifest.json'), 'utf8'));
  assert.equal(manifest.archive, r.archive);
  assert.equal(manifest.archiveMd5, r.archiveMd5);
});

test('restoreArchive：解压校验后恢复到目标库，数据完整', async () => {
  const outDir = path.join(tmp, 'vault');
  const target = path.join(tmp, 'restored.db');
  const r = await vault.restoreArchive(path.join(outDir, 'LATEST.db.gz'), target);
  assert.equal(r.ok, true);
  assert.equal(r.total > 0, true);
  const db = openDatabase(target, { readOnly: true });
  const name = db.prepare('SELECT company_name FROM customers LIMIT 1').get().company_name;
  db.close();
  assert.equal(name, '测试客户');
});

test('restoreArchive：坏归档（截断）被拒，目标库不被覆盖', async () => {
  const bad = path.join(tmp, 'bad.gz');
  fs.writeFileSync(bad, Buffer.from('not a gzip'));
  const target = path.join(tmp, 'should-not-exist.db');
  await assert.rejects(() => vault.restoreArchive(bad, target));
  assert.equal(fs.existsSync(target), false);
});

test('inspectDb：0 行业务库 total=0（供拒绝空库归档判定）', () => {
  const empty = path.join(tmp, 'empty.db');
  const db = openDatabase(empty);
  db.exec(fs.readFileSync(path.join(ROOT, 'src', 'db', 'schema.sql'), 'utf8'));
  db.close();
  const info = vault.inspectDb(empty);
  assert.equal(info.total, 0);
  assert.equal(info.integrity, true);
});

test('after: 关闭 mock + 清理', async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) {}
});
