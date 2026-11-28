// ============================================================================
// 第二批（并发事务）回归：/api/stocktakes/:id/report 的读-改-写事务包裹
//   ① 事务提交后报告内容正确（回归：不能因包裹事务而丢数据）
//   ② 并发两次提交不同批次 → 两批的实盘数都必须保留（旧实现后写覆盖前写）
//   ③ 中途校验失败 → 400，库内报告保持原样（不留半写状态）
//   ④ 权限拒绝（他人已录入）→ 403 回滚，且后续请求仍能正常开启事务（证明没锁死）
//   ⑤ 重复提交同一行 → 幂等更新，不产生重复行
// 注意：行指纹 = 8 个身份字段，提交时必须带完整身份字段才能匹配归档行，
//       因此用 submitOf() 从归档 rows 复制再覆盖 actual_qty。
// ============================================================================
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const express = require('express');

const root = path.join(__dirname, '..');
const db = require('../src/db/driver').openDatabase(':memory:');
const mig = require('../src/db/migrateStocktakes');
mig.run(db, { verbose: false });
db.exec(`CREATE TABLE IF NOT EXISTS audit_logs (
  log_id INTEGER PRIMARY KEY AUTOINCREMENT, id INTEGER, operator TEXT, operated_at TEXT,
  table_name TEXT, record_id TEXT, action TEXT, before_summary TEXT, after_summary TEXT,
  user_id INTEGER, user_name TEXT, module TEXT, target_id TEXT, content TEXT, ip_address TEXT, created_at TEXT
)`);

process.env.ERP_JWT_SECRET = process.env.ERP_JWT_SECRET || 'a'.repeat(96);
process.env.NODE_ENV = 'test';

const dbEntry = require.resolve('../src/db');
delete require.cache[dbEntry];
require.cache[dbEntry] = { id: dbEntry, filename: dbEntry, loaded: true, exports: db };

const authPath = require.resolve('../src/middleware/auth');
const rbacPath = require.resolve('../src/middleware/rbac');
const auditPath = require.resolve('../src/services/auditLog');
const passPath = require.resolve('../src/services/opPasscode');
require(authPath); require(rbacPath); require(auditPath); require(passPath);

let currentUser = { user_id: 7, username: 'tester', display_name: '测试员', role_code: 'operator' };
require.cache[authPath].exports = { auth: (req, res, next) => { req.user = { ...currentUser }; next(); } };
require.cache[rbacPath].exports = {
  menuGate: () => (req, res, next) => next(),
  roleGate: () => (req, res, next) => next(),
  readonlyGate: (req, res, next) => next(),
};
require.cache[auditPath].exports = { writeLog: () => {}, MODULE_BY_TABLE: {}, ACTION_ENUM: [] };
require.cache[passPath].exports = { checkOpPasscode: (v) => String(v) === 'BEST', OP_PASSCODE: 'BEST' };

const recyclePath = require.resolve('../src/services/recycleService');
require.cache[recyclePath] = { exports: { archiveRows: () => {} } };

const routerPath = require.resolve('../src/routes/stocktakes');
delete require.cache[routerPath];
const router = require('../src/routes/stocktakes');

const app = express();
app.use(express.json({ limit: '30mb' }));
app.use('/api/stocktakes', router);

let server, base;
test.before(async () => {
  server = await new Promise((resolve, reject) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
    s.once('error', reject);
  });
  base = `http://127.0.0.1:${server.address().port}/api/stocktakes`;
});
test.after(() => { try { server.close(); } catch (e) {} });

function clearAll() {
  db.exec('DELETE FROM stocktake_print_batches');
  db.exec('DELETE FROM stocktake_reports');
  db.exec('DELETE FROM stocktake_archives');
}
const row = (code, stock, avail) => ({
  location: 'JX-01', goods_code: code, goods_barcode: 'B' + code, goods_name: '货' + code,
  purpose: '拣选库位', stock_qty: stock, avail_qty: avail,
  prod_date: '2026-01-01', expire_date: '2027-01-01',
});
const post = (url, body) => fetch(base + url, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
});

async function makeArchive(codes) {
  const cr = await post('', { owner_name: '货主T', rows: codes.map((c) => row(c, '10', '10')) });
  assert.equal(cr.status, 201, '归档应创建成功');
  return (await cr.json()).id;
}
function reportRows(aid) {
  const r = db.prepare('SELECT rows_json FROM stocktake_reports WHERE archive_id=? ORDER BY report_id DESC LIMIT 1').get(aid);
  return r ? JSON.parse(r.rows_json) : null;
}
// 从归档行复制身份字段，只覆盖实盘数（行指纹必须完整才能匹配）
function submitOf(aid, code, qty) {
  const arc = db.prepare('SELECT rows_json FROM stocktake_archives WHERE archive_id=?').get(aid);
  const baseRow = JSON.parse(arc.rows_json).find((r) => r.goods_code === code);
  return { ...baseRow, actual_qty: qty };
}
function inTx() {
  // 事务是否残留：能成功开启并回滚说明没锁死
  try { db.exec('BEGIN IMMEDIATE'); db.exec('ROLLBACK'); return false; } catch (e) { return true; }
}

// ---------------- ① 基本提交 ----------------
test('事务包裹后：单次提交正常落库，实盘数写入', async () => {
  clearAll();
  const aid = await makeArchive(['C1', 'C2']);
  const r = await post(`/${aid}/report`, { batch_key: 'all', rows: [submitOf(aid, 'C1', 8)] });
  assert.equal(r.status, 201, await r.text());
  const rows = reportRows(aid);
  assert.ok(rows, '报告应已创建');
  const c1 = rows.find((x) => x.goods_code === 'C1');
  assert.equal(String(c1.actual_qty), '8', '实盘数应写入');
  assert.equal(inTx(), false, '事务已释放，不应残留');
});

// ---------------- ② 并发提交不丢数据 ----------------
test('并发两次提交不同行：两行实盘数都必须保留（旧实现后写覆盖前写）', async () => {
  clearAll();
  const aid = await makeArchive(['D1', 'D2']);
  const [r1, r2] = await Promise.all([
    post(`/${aid}/report`, { batch_key: 'all', rows: [submitOf(aid, 'D1', 11)] }),
    post(`/${aid}/report`, { batch_key: 'all', rows: [submitOf(aid, 'D2', 22)] }),
  ]);
  assert.equal(r1.status, 201, await r1.text());
  assert.equal(r2.status, 201, await r2.text());
  const rows = reportRows(aid);
  const d1 = rows.find((x) => x.goods_code === 'D1');
  const d2 = rows.find((x) => x.goods_code === 'D2');
  assert.equal(String(d1.actual_qty), '11', 'D1 实盘数不得被覆盖丢失');
  assert.equal(String(d2.actual_qty), '22', 'D2 实盘数不得被覆盖丢失');
  assert.equal(inTx(), false, '并发后事务不应残留');
});

// ---------------- ③ 校验失败 → 库不变 ----------------
test('中途校验失败（盘盈行缺身份字段）→ 400，报告保持原样且事务不残留', async () => {
  clearAll();
  const aid = await makeArchive(['E1']);
  const ok = await post(`/${aid}/report`, { batch_key: 'all', rows: [submitOf(aid, 'E1', 5)] });
  assert.equal(ok.status, 201);
  const before = JSON.stringify(reportRows(aid));

  const bad = await post(`/${aid}/report`, { batch_key: 'all', rows: [{ is_manual: true, actual_qty: 1 }] });
  assert.equal(bad.status, 400, await bad.text());
  assert.equal(JSON.stringify(reportRows(aid)), before, '库内报告必须保持原样（未半写）');
  assert.equal(inTx(), false, '校验失败后事务不应残留');
});

// ---------------- ④ 权限拒绝 → 回滚，后续仍可用 ----------------
test('他人已录入时被拒（403）→ 事务回滚，不锁库', async () => {
  clearAll();
  const aid = await makeArchive(['F1']);
  currentUser = { user_id: 7, username: 'tester', display_name: '测试员', role_code: 'operator' };
  const r1 = await post(`/${aid}/report`, { batch_key: 'all', rows: [submitOf(aid, 'F1', 3)] });
  assert.equal(r1.status, 201);

  currentUser = { user_id: 9, username: 'other', display_name: '别人', role_code: 'operator' };
  const r2 = await post(`/${aid}/report`, { batch_key: 'all', rows: [submitOf(aid, 'F1', 4)] });
  assert.equal(r2.status, 403, await r2.text());
  assert.equal(inTx(), false, '403 后事务不应残留（否则整个库被锁死）');

  currentUser = { user_id: 7, username: 'tester', display_name: '测试员', role_code: 'operator' };
  const r3 = await post(`/${aid}/report`, { batch_key: 'all', rows: [submitOf(aid, 'F1', 6)] });
  assert.equal(r3.status, 201, await r3.text());
  assert.equal(String(reportRows(aid).find((x) => x.goods_code === 'F1').actual_qty), '6');
});

// ---------------- ⑤ 重复提交幂等 ----------------
test('重复提交同一批次的同一行：实盘数按最后一次更新，不产生重复行', async () => {
  clearAll();
  const aid = await makeArchive(['G1']);
  await post(`/${aid}/report`, { batch_key: 'all', rows: [submitOf(aid, 'G1', 1)] });
  await post(`/${aid}/report`, { batch_key: 'all', rows: [submitOf(aid, 'G1', 2)] });
  const rows = reportRows(aid);
  const g1 = rows.filter((x) => x.goods_code === 'G1');
  assert.equal(g1.length, 1, '不应产生重复行');
  assert.equal(String(g1[0].actual_qty), '2', '应为最新值');
});
