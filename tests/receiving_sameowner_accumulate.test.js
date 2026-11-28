// 收货工时：同货主同日多条导入/提交后「数据汇总」应累加（2026-11-23）
// 回归点：导入路径曾把同货主同日第二条标为 skip_batch_dup 丢弃 → 看板少累加。
//   修复后收货按【整行内容】判重：同日不同批次都保留并累加；完全相同的行仍幂等跳过。
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const express = require('express');
const jwt = require('jsonwebtoken');
const XLSX = require('xlsx');
const { openDatabase } = require('../src/db/driver');

const root = path.join(__dirname, '..');
const db = openDatabase(':memory:');
const dbEntry = require.resolve('../src/db');
assert.ok(!require.cache[dbEntry]);
require.cache[dbEntry] = { id: dbEntry, filename: dbEntry, loaded: true, exports: db };
const secret = crypto.randomBytes(48).toString('hex');
const TOKEN = jwt.sign({ user_id: 1, username: '超管', role_id: 1 }, secret, { expiresIn: '10m' });
let server, base;

before(async () => {
  db.exec(fs.readFileSync(path.join(root, 'src/db/schema.sql'), 'utf8'));
  db.exec(`INSERT INTO menus(menu_code,menu_name,path) VALUES ('wh_lh','龙湖仓','wh_lh');
    INSERT INTO roles(role_id,role_code,role_name,data_scope,is_readonly) VALUES (1,'super_admin','超管','all',0);
    INSERT INTO users(user_id,username,password_hash,display_name,role_id) VALUES (1,'admin','x','测试超管',1);
    INSERT INTO role_menus VALUES (1,1);
    INSERT INTO customers(company_name,short_name,warehouse,coop_status,default_unit)
      VALUES ('测试货主','测试货主','龙湖仓','合作中','箱')`);
  const saved = process.env.ERP_JWT_SECRET;
  process.env.ERP_JWT_SECRET = secret;
  const app = express();
  try {
    app.use('/api/workhours', require('../src/routes/workhours'));
    app.use('/api/dashboard', require('../src/routes/dashboard'));
  }
  finally {
    if (saved === undefined) delete process.env.ERP_JWT_SECRET; else process.env.ERP_JWT_SECRET = saved;
  }
  server = await new Promise((resolve, reject) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s)); s.once('error', reject);
  });
  base = `http://127.0.0.1:${server.address().port}/api`;
});
after(async () => {
  if (server) await new Promise(r => server.close(r));
  db.close(); delete require.cache[dbEntry];
});
beforeEach(() => db.exec('DELETE FROM audit_logs; DELETE FROM work_hours;'));

function receivingFile(rows) {
  const wb = XLSX.utils.book_new();
  const hdr = ['日期', '客户名称', '单位', '箱数', '吨数', '方数', '托盘数', '主工时', '其他工时', '备注'];
  const ws = XLSX.utils.aoa_to_sheet([hdr, ...rows]);
  XLSX.utils.book_append_sheet(wb, ws, '收货工时');
  return XLSX.write(wb, { bookType: 'xlsx', type: 'buffer' });
}
async function importFile(buf) {
  const url = base + '/workhours/import';
  const urlPreview = url + '/preview';
  const params = new URLSearchParams({ warehouse: '龙湖仓', work_type: '收货' });
  const f1 = new FormData(); f1.append('file', new Blob([buf]), '收货.xlsx');
  const p = await fetch(`${urlPreview}?${params}`, { method: 'POST', headers: { 'X-ERP-Token': TOKEN }, body: f1 });
  const pv = await p.json();
  const f2 = new FormData(); f2.append('file', new Blob([buf]), '收货.xlsx');
  const r = await fetch(`${url}?${params}`, { method: 'POST', headers: { 'X-ERP-Token': TOKEN }, body: f2 });
  return { pv, result: await r.json(), status: r.status };
}

test('收货：同货主同日两条不同数量都导入，幂等重导不翻倍，数据汇总累加', async () => {
  const buf = receivingFile([
    ['2026-11-20', '测试货主', '箱', 10, '', '', '', 2, 0, '第一批'],
    ['2026-11-20', '测试货主', '箱', 20, '', '', '', 3, 0, '第二批'],
  ]);
  const { pv, result, status } = await importFile(buf);
  assert.equal(status, 200, JSON.stringify(result));
  assert.deepEqual(pv.data.map(r => r.action), ['create', 'create'], '同货主同日不同批次都应新增');
  assert.equal(result.created, 2);
  const stored = db.prepare("SELECT cartons, main_hours FROM work_hours WHERE work_type='收货'").all();
  assert.equal(stored.length, 2);
  assert.equal(stored.reduce((s, r) => s + (Number(r.cartons) || 0), 0), 30);

  // 幂等：重复导入同一文件 → 两条都 skip_exact，不新增、不翻倍
  const again = await importFile(buf);
  assert.equal(again.result.created, 0);
  assert.equal(again.result.skip_exact, 2);
  const after = db.prepare("SELECT cartons FROM work_hours WHERE work_type='收货'").all();
  assert.equal(after.length, 2, '重复导入不应新增行');
  assert.equal(after.reduce((s, r) => s + (Number(r.cartons) || 0), 0), 30, '重复导入不应翻倍');

  // 端到端：数据汇总（/api/dashboard/summary）收货组应把同货主两条累加
  const dash = await fetch(`${base}/dashboard/summary?${new URLSearchParams({
    warehouse: '龙湖仓', startDate: '2026-11-20', endDate: '2026-11-20', periodType: 'day',
  })}`, { headers: { 'X-ERP-Token': TOKEN } });
  const d = await dash.json();
  assert.equal(dash.status, 200, JSON.stringify(d));
  const sumCurCartons = (d.receivingList || []).reduce((s, r) => s + (Number(r.cur_cartons) || 0), 0);
  const sumCurMain = (d.receivingList || []).reduce((s, r) => s + (Number(r.cur_main_hours) || 0), 0);
  assert.equal(sumCurCartons, 30, '数据汇总：本期箱数应累加为 30');
  assert.equal(sumCurMain, 5, '数据汇总：本期收货工时 2+3 应累加为 5');
});

test('收货：文件内完全相同的两条只导一条（整行内容去重仍生效）', async () => {
  const row = ['2026-11-20', '测试货主', '箱', 10, '', '', '', 2, 0, '同内容'];
  const buf = receivingFile([row, row]);
  const { pv } = await importFile(buf);
  assert.deepEqual(pv.data.map(r => r.action), ['create', 'skip_batch_dup']);
});
