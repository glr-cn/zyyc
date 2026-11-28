// ============================================================================
// 盘点单后端加固回归（2026-11-24 代码审查后修复）
//   1) num() 必须兼容千分位逗号（"1,234" → 1234）——旧实现 Number() 得 NaN → 0，合计/差异全错
//   2) 删除归档：同事务级联删报告 + 解除打印批次关联（不留悬空 archive_id）
//   3) 归档时只认领 archive_id IS NULL 的批次（不抢别的归档已关联批次）
//   4) rows 数量上限 MAX_ROWS
//   5) nextBatchNo 取「前缀后数字最大值 +1」（序号破千不倒退）且在事务内生成（防并发撞号）
// ============================================================================
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const express = require('express');

const root = path.join(__dirname, '..');
const db = require('../src/db/driver').openDatabase(':memory:');
const mig = require('../src/db/migrateStocktakes');
mig.run(db, { verbose: false });
// 审计表：writeLog 会写 audit_logs（本测试打桩了 writeLog，但保留表更真实）
db.exec(`CREATE TABLE IF NOT EXISTS audit_logs (
  log_id INTEGER PRIMARY KEY AUTOINCREMENT, id INTEGER, operator TEXT, operated_at TEXT,
  table_name TEXT, record_id TEXT, action TEXT, before_summary TEXT, after_summary TEXT,
  user_id INTEGER, user_name TEXT, module TEXT, target_id TEXT, content TEXT, ip_address TEXT, created_at TEXT
)`);

process.env.ERP_JWT_SECRET = process.env.ERP_JWT_SECRET || 'a'.repeat(96);
process.env.NODE_ENV = 'test';

// ---- 打桩：db 模块对外暴露内存库 ----
const dbEntry = require.resolve('../src/db');
delete require.cache[dbEntry];
require.cache[dbEntry] = { id: dbEntry, filename: dbEntry, loaded: true, exports: db };

// ---- 打桩：鉴权/门禁/审计/口令 ----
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

// ---- 打桩：回收站服务（stocktakes.js 删除归档时调用 archiveRows）----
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

// ---------- 1. num() 千分位 ----------
test('num 千分位：库存/可用合计与差异必须正确（旧实现归 0）', async () => {
  clearAll();
  const r = await fetch(base, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ owner_name: '货主A', rows: [row('A1', '1,234', '1,000'), row('A2', '2,000', '2,000')] }),
  });
  assert.equal(r.status, 201);
  const { id } = await r.json();
  const list = await (await fetch(base)).json();
  const item = list.data.find((x) => x.archive_id === id);
  assert.equal(item.stocktotal, 3234, '库存合计应识别千分位（1234+2000）');
  assert.equal(item.avail_total, 3000, '可用合计应识别千分位（1000+2000）');
});

// ---------- 2. 删除归档：级联删报告 + 解除批次关联 ----------
test('删除归档：级联删报告并解除批次 archive_id（不留悬空引用）', async () => {
  clearAll();
  const cr = await (await fetch(base, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ owner_name: '货主B', batch_no: 'PD20261124999', rows: [row('B1', '5', '5')] }),
  })).json();
  const aid = cr.id;
  // 造一个关联批次 + 一份报告
  db.prepare(`INSERT INTO stocktake_print_batches (batch_no, owner_name, content_hash, rows_json, archive_id)
    VALUES (?,?,?,?,?)`).run('PD20261124999', '货主B', 'h1', JSON.stringify([row('B1', '5', '5')]), aid);
  db.prepare(`INSERT INTO stocktake_reports (archive_id, report_name, rows_json) VALUES (?,?,?)`)
    .run(aid, '货主B', JSON.stringify([row('B1', '5', '5')]));

  const del = await fetch(base + '/' + aid, {
    method: 'DELETE', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(del.status, 200);
  assert.equal(db.prepare('SELECT COUNT(*) c FROM stocktake_archives WHERE archive_id=?').get(aid).c, 0, '归档已删');
  assert.equal(db.prepare('SELECT COUNT(*) c FROM stocktake_reports WHERE archive_id=?').get(aid).c, 0, '报告级联删除');
  assert.equal(db.prepare('SELECT COUNT(*) c FROM stocktake_print_batches WHERE archive_id=?').get(aid).c, 0, '批次关联已解除');
  // 批次本身保留（打印流水不删）
  assert.equal(db.prepare('SELECT COUNT(*) c FROM stocktake_print_batches').get().c, 1, '批次记录保留');
});

test('删除归档：随机4位数字为前端防误触，后端不校验口令（无需 opPassword）', async () => {
  clearAll();
  const cr = await (await fetch(base, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ owner_name: '货主C', rows: [row('C1', '1', '1')] }),
  })).json();
  // 前端的随机4位验证不提交后端；后端仅做行级权限校验，故无需口令即可删除
  const del = await fetch(base + '/' + cr.id, {
    method: 'DELETE', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(del.status, 200);
  assert.equal(db.prepare('SELECT COUNT(*) c FROM stocktake_archives').get().c, 0, '归档已删除');
});

// ---------- 3. 归档只认领未关联批次 ----------
test('归档只认领 archive_id IS NULL 的批次（不抢别的归档批次）', async () => {
  clearAll();
  // 先建两个归档，批次 PD-OTHER 已归属第一个
  const a1 = await (await fetch(base, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ owner_name: '甲', rows: [row('X1', '1', '1')] }),
  })).json();
  db.prepare(`INSERT INTO stocktake_print_batches (batch_no, owner_name, content_hash, rows_json, archive_id)
    VALUES (?,?,?,?,?)`).run('PD20261124888', '甲', 'h888', '[]', a1.id);
  // 第二个归档复用同一个 batch_no（模拟异常输入）
  const a2 = await (await fetch(base, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ owner_name: '乙', batch_no: 'PD20261124888', rows: [row('X2', '1', '1')] }),
  })).json();
  const b = db.prepare('SELECT archive_id FROM stocktake_print_batches WHERE batch_no=?').get('PD20261124888');
  assert.equal(b.archive_id, a1.id, '原归档关联保持不变（未被抢走）');
  assert.equal(db.prepare('SELECT COUNT(*) c FROM stocktake_print_batches WHERE archive_id=?').get(a2.id).c, 0, '第二个归档未认领');
});

// ---------- 4. rows 上限 ----------
test('rows 超过 MAX_ROWS 返回 400（避免超大 JSON 落库）', async () => {
  clearAll();
  const many = Array.from({ length: 20001 }, (_, i) => row('M' + i, '1', '1'));
  const r = await fetch(base, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ owner_name: '超限', rows: many }),
  });
  assert.equal(r.status, 400);
  const j = await r.json();
  assert.ok(String(j.error).indexOf('上限') >= 0, '提示行数超限');
  assert.equal(db.prepare('SELECT COUNT(*) c FROM stocktake_archives').get().c, 0, '未落库');
});

// ---------- 5. 批次号：单调递增、破千不倒退 ----------
test('批次号：当天递增 + 序号破千后仍继续（不因字符串排序倒退）', async () => {
  clearAll();
  const today = new Date();
  const p = (n) => String(n).padStart(2, '0');
  const ymd = today.getFullYear() + p(today.getMonth() + 1) + p(today.getDate());
  const prefix = 'PD' + ymd;
  // 造 099 与 1000 两条：字符串排序下 '...099' > '...1000'，旧实现会取到 099 → 错误回到 100
  db.prepare(`INSERT INTO stocktake_print_batches (batch_no, owner_name, content_hash, rows_json) VALUES (?,?,?,?)`)
    .run(prefix + '099', 'o', 'h99', '[]');
  db.prepare(`INSERT INTO stocktake_print_batches (batch_no, owner_name, content_hash, rows_json) VALUES (?,?,?,?)`)
    .run(prefix + '1000', 'o', 'h1000', '[]');
  const r = await (await fetch(base + '/batches', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ owner_name: 'o', rows: [row('N1', '1', '1')] }),
  })).json();
  assert.equal(r.batch_no, prefix + '1001', '应取最大序号 1000 + 1');
});

test('批次列表 total_count 用 SQL 计算（不解析大 JSON），且不返回 rows', async () => {
  clearAll();
  const today = new Date();
  const p = (n) => String(n).padStart(2, '0');
  const ymd = today.getFullYear() + p(today.getMonth() + 1) + p(today.getDate());
  db.prepare(`INSERT INTO stocktake_print_batches (batch_no, owner_name, content_hash, rows_json) VALUES (?,?,?,?)`)
    .run('PD' + ymd + '001', 'o', 'hx', JSON.stringify([row('T1', '1', '1'), row('T2', '2', '2')]));
  const list = await (await fetch(base + '/batches')).json();
  assert.equal(list.data.length, 1);
  assert.equal(list.data[0].total_count, 2, '总行数正确');
  assert.equal(list.data[0].rows, undefined, '列表不返回大 rows 数组');
});

// ---------- 6. schema 一致性（防止「新库建表漏列」再次发生） ----------
test('新库建表 SQL 必须包含后续 ALTER 补的列（batch_no / submitted_batches）', () => {
  const fs = require('node:fs');
  const migSrc = fs.readFileSync(path.join(root, 'src/db/migrateStocktakes.js'), 'utf8');
  // 从 migrateStocktakes 的 TABLE_SQL 抽取建表片段做断言
  assert.ok(/CREATE TABLE IF NOT EXISTS stocktake_archives[\s\S]*?batch_no\s+TEXT/.test(migSrc),
    'archives 建表 SQL 必须含 batch_no（否则新库归档 500）');
  assert.ok(/CREATE TABLE IF NOT EXISTS stocktake_reports[\s\S]*?submitted_batches\s+TEXT/.test(migSrc),
    'reports 建表 SQL 必须含 submitted_batches');
  // 与 schema.sql 对齐
  const schema = fs.readFileSync(path.join(root, 'src/db/schema.sql'), 'utf8');
  assert.ok(/CREATE TABLE IF NOT EXISTS stocktake_archives[\s\S]*?batch_no\s+TEXT/.test(schema), 'schema.sql archives 含 batch_no');
  assert.ok(/CREATE TABLE IF NOT EXISTS stocktake_reports[\s\S]*?submitted_batches\s+TEXT/.test(schema), 'schema.sql reports 含 submitted_batches');
});

test('新建空库执行迁移后：归档/报告/批次三表列齐全（真实建表验证）', () => {
  const { openDatabase } = require('../src/db/driver');
  const fresh = openDatabase(':memory:');
  mig.run(fresh, { verbose: false });
  const cols = (t) => fresh.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name);
  const a = cols('stocktake_archives');
  for (const c of ['archive_id', 'owner_name', 'type_filter', 'rows_per_page', 'total_count', 'rows_json',
    'archive_name', 'batch_no', 'printed_at', 'created_by', 'created_by_id', 'created_at']) {
    assert.ok(a.includes(c), 'stocktake_archives 应有列 ' + c);
  }
  const r = cols('stocktake_reports');
  for (const c of ['report_id', 'archive_id', 'report_name', 'rows_json', 'submitted_batches', 'created_by', 'created_by_id', 'created_at']) {
    assert.ok(r.includes(c), 'stocktake_reports 应有列 ' + c);
  }
  const b = cols('stocktake_print_batches');
  for (const c of ['batch_id', 'batch_no', 'owner_name', 'content_hash', 'rows_json', 'rows_per_page',
    'archive_id', 'print_time', 'created_by', 'created_by_id', 'created_at']) {
    assert.ok(b.includes(c), 'stocktake_print_batches 应有列 ' + c);
  }
  // 归档表 remark 三列（2026-11-25）
  for (const c of ['remark', 'remark_by', 'remark_time']) assert.ok(a.includes(c), 'stocktake_archives 应有列 ' + c);
  fresh.close();
});

// ---------- 7. 多次打印全记录 + 行只归最后批次 ----------
test('打印批次不去重：同内容打印两次产生两条批次记录', async () => {
  clearAll();
  const body = { owner_name: 'o', content_hash: 'SAME', rows: [row('D1', '1', '1')] };
  const r1 = await (await fetch(base + '/batches', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  })).json();
  const r2 = await (await fetch(base + '/batches', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  })).json();
  assert.notEqual(r1.batch_id, r2.batch_id, '两次打印应是不同批次 ID（不再内容去重覆盖）');
  const list = await (await fetch(base + '/batches')).json();
  assert.equal(list.data.length, 2, '列表应有两条批次');
});

test('单批次录入：同一行只出现在最后打印它的批次（旧批次不再返回该行）', async () => {
  clearAll();
  // 归档 + 两个关联批次：批次1含 A,B；批次2含 B,C（B 重复）
  const cr = await (await fetch(base, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ owner_name: 'o', rows: [row('A', '1', '1'), row('B', '1', '1'), row('C', '1', '1')] }),
  })).json();
  const aid = cr.id;
  db.prepare(`INSERT INTO stocktake_print_batches (batch_no, owner_name, content_hash, rows_json, archive_id)
    VALUES (?,?,?,?,?)`).run('PD1', 'o', 'h1', JSON.stringify([row('A', '1', '1'), row('B', '1', '1')]), aid);
  db.prepare(`INSERT INTO stocktake_print_batches (batch_no, owner_name, content_hash, rows_json, archive_id)
    VALUES (?,?,?,?,?)`).run('PD2', 'o', 'h2', JSON.stringify([row('B', '1', '1'), row('C', '1', '1')]), aid);
  const b1 = db.prepare('SELECT batch_id FROM stocktake_print_batches WHERE batch_no=?').get('PD1').batch_id;
  const b2 = db.prepare('SELECT batch_id FROM stocktake_print_batches WHERE batch_no=?').get('PD2').batch_id;
  const r1 = await (await fetch(base + '/batches/' + b1)).json();
  const r2 = await (await fetch(base + '/batches/' + b2)).json();
  assert.deepEqual(r1.data.rows.map((r) => r.goods_code), ['A'], '批次1 只剩 A（B 归最后批次2）');
  assert.deepEqual(r2.data.rows.map((r) => r.goods_code), ['B', 'C'], '批次2 含 B,C');
});

// ---------- 8. 归档筛选 + 备注 ----------
test('归档筛选（客户名称 / 日期）+ 备注保存读取', async () => {
  clearAll();
  await fetch(base, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ owner_name: '客户甲', rows: [row('A', '1', '1')] }) });
  await fetch(base, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ owner_name: '客户乙', rows: [row('B', '1', '1')] }) });
  const jia = await (await fetch(base + '?owner_name=' + encodeURIComponent('客户甲'))).json();
  assert.equal(jia.data.length, 1, '客户名称筛选只返回客户甲');
  const today = new Date();
  const p = (n) => String(n).padStart(2, '0');
  const ds = today.getFullYear() + '-' + p(today.getMonth() + 1) + '-' + p(today.getDate());
  const byDate = await (await fetch(base + '?date=' + ds)).json();
  assert.equal(byDate.data.length, 2, '日期筛选返回当天两条');
  const aid = jia.data[0].archive_id;
  const put = await fetch(base + '/' + aid + '/remark', {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ remark: '测试备注' }),
  });
  assert.equal(put.status, 200);
  const detail = await (await fetch(base + '/' + aid)).json();
  assert.equal(detail.data.remark, '测试备注', '备注已保存并可读回');
});

// ---------- 9b. 数量校验（2026-11-28）：负数/小数被后端拒绝 ----------
test('★ 数量校验：实盘数量负数/小数被后端二次校验拒绝，非负整数通过', async () => {
  clearAll();
  currentUser = { user_id: 7, username: 'tester', display_name: '测试员', role_code: 'operator' };
  const cr = await (await fetch(base, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ owner_name: '数量校验', rows: [row('Q1', '10', '8')] }),
  })).json();
  const aid = cr.id;
  // 小数被拒
  const r1 = await fetch(base + '/' + aid + '/report', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ rows: [{ ...row('Q1', '10', '8'), actual_qty: '1.5' }], batch_key: 'all', report_name: 't' }),
  });
  assert.equal(r1.status, 400, '小数被拒');
  const j1 = await r1.json();
  assert.ok(String(j1.error).includes('非负整数'), '错误提示含非负整数');
  // 负数被拒
  const r2 = await fetch(base + '/' + aid + '/report', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ rows: [{ ...row('Q1', '10', '8'), actual_qty: '-3' }], batch_key: 'all', report_name: 't' }),
  });
  assert.equal(r2.status, 400, '负数被拒');
  // 合法非负整数通过
  const r3 = await fetch(base + '/' + aid + '/report', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ rows: [{ ...row('Q1', '10', '8'), actual_qty: '8' }], batch_key: 'all', report_name: 't' }),
  });
  assert.equal(r3.status, 201, '非负整数通过');
  // 手工补录行实盘为空被拒（必填）
  const r4 = await fetch(base + '/' + aid + '/report', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ rows: [{ is_manual: true, manual_id: 'm1', goods_code: 'NEW', goods_name: '盘盈',
      stock_qty: 0, avail_qty: 0, actual_qty: '' }], batch_key: 'all', report_name: 't' }),
  });
  assert.equal(r4.status, 400, '手工行实盘必填');
  const j4 = await r4.json();
  assert.ok(String(j4.error).includes('盘盈行'), '错误提示标注盘盈行');
});

// ---------- 8b. 盘盈行字段规则（2026-11-28） ----------
test('★ 盘盈行：条码/名称/代码至少一项 + 可用数量强制 0 + 库位用途默认盘盈', async () => {
  clearAll();
  currentUser = { user_id: 7, username: 'tester', display_name: '测试员', role_code: 'operator' };
  const cr = await (await fetch(base, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ owner_name: '盘盈规则', rows: [row('P1', '10', '8')] }),
  })).json();
  const aid = cr.id;

  // 三项全空 → 400
  const r1 = await fetch(base + '/' + aid + '/report', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ rows: [{ is_manual: true, manual_id: 'm0', goods_barcode: '', goods_name: '', goods_code: '',
      avail_qty: 0, actual_qty: 5, purpose: '盘盈' }], batch_key: 'all', report_name: 't' }),
  });
  assert.equal(r1.status, 400, '三项全空被拒');
  const j1 = await r1.json();
  assert.ok(String(j1.error).includes('请至少填写条码、名称、代码中的一项'), '提示明确');

  // 可用数量非 0 → 后端拦截
  const r0 = await fetch(base + '/' + aid + '/report', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ rows: [{ is_manual: true, manual_id: 'm0b', goods_barcode: 'BC', goods_name: '盘盈货', goods_code: '',
      avail_qty: 999, actual_qty: 5, purpose: '盘盈' }], batch_key: 'all', report_name: 't' }),
  });
  assert.equal(r0.status, 400, '可用数量非 0 被后端拦截');
  const j0 = await r0.json();
  assert.ok(String(j0.error).includes('可用数量必须为 0'), '错误提示明确');

  // 只填名称（其余留空）→ 通过；库位用途即使传别的值也固定写「盘盈」
  const r2 = await fetch(base + '/' + aid + '/report', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ rows: [{ is_manual: true, manual_id: 'm1', goods_barcode: '', goods_name: '盘盈货', goods_code: '',
      avail_qty: 0, actual_qty: 5, purpose: '随便填' }], batch_key: 'all', report_name: 't' }),
  });
  assert.equal(r2.status, 201, '只填名称可通过');
  const rep = await (await fetch(base + '/report/' + (await r2.json()).id)).json();
  const mRow = rep.data.rows.find((r) => r.is_manual);
  assert.ok(mRow, '报告含盘盈行');
  assert.equal(String(mRow.avail_qty), '0', '可用数量落库 0');
  assert.equal(mRow.purpose, '盘盈', '库位用途固定写「盘盈」（忽略传入的「随便填」）');
  assert.equal(mRow.goods_name, '盘盈货');

  // 三项全填 → 正常保存
  const r3 = await fetch(base + '/' + aid + '/report', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ rows: [{ is_manual: true, manual_id: 'm2', goods_barcode: 'B1', goods_name: '全填货', goods_code: 'C1',
      avail_qty: 0, actual_qty: 3, purpose: '盘盈' }], batch_key: 'all', report_name: 't' }),
  });
  assert.equal(r3.status, 201, '三项全填正常保存');
});

// ---------- 8c. 日期格式校验（2026-11-28） ----------
test('★ 日期：非法日期被后端拒绝，/ . 分隔自动规范化为 -', async () => {
  clearAll();
  currentUser = { user_id: 7, username: 'tester', display_name: '测试员', role_code: 'operator' };
  const cr = await (await fetch(base, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ owner_name: '日期校验', rows: [row('D1', '10', '8')] }),
  })).json();
  const aid = cr.id;
  const mk = (dateEdits) => ({ rows: [{ ...row('D1', '10', '8'), actual_qty: 8, date_edits: dateEdits }], batch_key: 'all', report_name: 't' });

  // 非法日期 2025-13-40 → 400
  const r1 = await fetch(base + '/' + aid + '/report', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(mk({ prod_date: '2025-13-40' })),
  });
  assert.equal(r1.status, 400, '非法日期被拒');
  const j1 = await r1.json();
  assert.ok(String(j1.error).includes('格式不合法'), '错误提示明确');

  // 2025/01/01 → 规范化为 2025-01-01 落库
  const r2 = await fetch(base + '/' + aid + '/report', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(mk({ prod_date: '2025/01/01' })),
  });
  assert.equal(r2.status, 201, '合法日期（/分隔）通过');
  const rep = await (await fetch(base + '/report/' + (await r2.json()).id)).json();
  assert.equal(rep.data.rows[0].date_edits.prod_date, '2025-01-01', '自动规范化为 - 分隔');
});

// ---------- 9. 录入人限制（2026-11-28） ----------
test('★ 录入人：首次录入者记为录入人，他人不可继续编辑（超管可绕过）', async () => {
  clearAll();
  currentUser = { user_id: 7, username: 'tester', display_name: '录入员甲', role_code: 'operator' };
  // 建归档
  const cr = await (await fetch(base, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ owner_name: '录入人测试', rows: [row('E1', '10', '8')] }),
  })).json();
  const aid = cr.id;
  const rows = [{ ...row('E1', '10', '8'), actual_qty: 8 }];

  // 未录入：任何人可录入，entry_by 为空、can_entry=true
  const st0 = await (await fetch(base + '/' + aid + '/entry-status')).json();
  assert.equal(st0.data.has_report, false, '未录入无报告');
  assert.equal(st0.data.can_entry, true, '未录入不限人');

  // 甲首次提交 → 录入人 = 甲
  const r1 = await fetch(base + '/' + aid + '/report', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ rows, batch_key: 'all', report_name: '录入人测试' }),
  });
  assert.equal(r1.status, 201, '甲可提交');
  const st1 = await (await fetch(base + '/' + aid + '/entry-status')).json();
  assert.equal(st1.data.entry_by, '录入员甲', '录入人=首次录入者甲');
  assert.equal(st1.data.can_entry, true, '甲本人可继续录入');

  // 换成乙 → 不可继续编辑（403）
  currentUser = { user_id: 8, username: 'other', display_name: '录入员乙', role_code: 'operator' };
  const st2 = await (await fetch(base + '/' + aid + '/entry-status')).json();
  assert.equal(st2.data.can_entry, false, '乙不可录入');
  const r2 = await fetch(base + '/' + aid + '/report', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ rows: [{ ...row('E1', '10', '8'), actual_qty: 7 }], batch_key: 'all', report_name: '录入人测试' }),
  });
  assert.equal(r2.status, 403, '乙提交被拒绝');
  const r2j = await r2.json();
  assert.ok(String(r2j.error).includes('录入员甲'), '错误信息含录入人名字');

  // 超管（非录入人）→ 可绕过
  currentUser = { user_id: 9, username: 'admin', display_name: '超管', role_code: 'super_admin' };
  const st3 = await (await fetch(base + '/' + aid + '/entry-status')).json();
  assert.equal(st3.data.can_entry, true, '超管可绕过');
  const r3 = await fetch(base + '/' + aid + '/report', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ rows: [{ ...row('E1', '10', '8'), actual_qty: 7 }], batch_key: 'all', report_name: '录入人测试' }),
  });
  assert.equal(r3.status, 201, '超管可提交');
  // 录入人仍是甲（UPDATE 不改 created_by）
  const st4 = await (await fetch(base + '/' + aid + '/entry-status')).json();
  assert.equal(st4.data.entry_by, '录入员甲', '录入人保持首次录入者');
  currentUser = { user_id: 7, username: 'tester', display_name: '测试员', role_code: 'operator' };
});
