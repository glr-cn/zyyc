// 第一批（无风险校验）HTTP 级回归：
//   ① 调拨单 POST/PUT 拒绝非法日历（2026-02-30 / 2026-13-01），空串草稿仍放行
//   ② 日志中心查询非法日期 → 400
// 均走真实 Express + JWT + 菜单门禁，断言"直接打 API 也拦得住"。
'use strict';
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const express = require('express');
const jwt = require('jsonwebtoken');
const { openDatabase } = require('../src/db/driver');

const root = path.join(__dirname, '..');
const db = openDatabase(':memory:');
const dbEntry = require.resolve('../src/db');
assert.ok(!require.cache[dbEntry], '测试必须在独立测试进程中启动');
require.cache[dbEntry] = { id: dbEntry, filename: dbEntry, loaded: true, exports: db };
const secret = crypto.randomBytes(48).toString('hex');
const TOKEN = jwt.sign({ user_id: 1, username: '超管', role_id: 1 }, secret, { expiresIn: '10m' });
let server, base;

before(async () => {
  db.exec(fs.readFileSync(path.join(root, 'src/db/schema.sql'), 'utf8'));
  // 调拨单表由独立迁移创建（schema.sql 里没有）
  require('../src/db/migrateTransferNotes').run(db);
  // v_audit_logs 视图由审计迁移创建（schema.sql 只有 audit_logs 基表）
  require('../src/db/migrateAuditLogs').run(db);
  db.exec(`
    INSERT INTO menus(menu_code,menu_name,path) VALUES ('transfer_note','调拨单','transfer_note');
    INSERT INTO menus(menu_code,menu_name,path) VALUES ('log_all','全部日志','log_all');
    INSERT INTO roles(role_id,role_code,role_name,data_scope,is_readonly) VALUES (1,'super_admin','超管','all',0);
    INSERT INTO users(user_id,username,password_hash,display_name,role_id) VALUES (1,'admin','x','测试超管',1);
    INSERT INTO role_menus(role_id,menu_id) SELECT 1, menu_id FROM menus;
  `);
  const saved = process.env.ERP_JWT_SECRET;
  process.env.ERP_JWT_SECRET = secret;
  const app = express();
  app.use(express.json());
  try {
    app.use('/api/transfer-notes', require('../src/routes/transfer-notes'));
    app.use('/api/logs', require('../src/routes/logs'));
  } finally {
    if (saved === undefined) delete process.env.ERP_JWT_SECRET;
    else process.env.ERP_JWT_SECRET = saved;
  }
  server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  db.close();
  delete require.cache[dbEntry];
});
beforeEach(() => {
  db.exec('DELETE FROM audit_logs; DELETE FROM transfer_notes; DELETE FROM recycle_bin;');
});

function req(method, url, body) {
  return fetch(base + url, {
    method,
    headers: { 'Content-Type': 'application/json', 'X-ERP-Token': TOKEN },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

// ---------------- ① 调拨单 ----------------
test('POST /api/transfer-notes：2026-02-30 → 400，不落库', async () => {
  const r = await req('POST', '/api/transfer-notes', { transfer_date: '2026-02-30', out_owner: '甲', out_no: 'O1' });
  const j = await r.json();
  assert.equal(r.status, 400, JSON.stringify(j));
  assert.match(String(j.error), /日期格式不合法/);
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM transfer_notes').get().c, 0, '非法日期不得落库');
});

test('POST /api/transfer-notes：2026-13-01 → 400', async () => {
  const r = await req('POST', '/api/transfer-notes', { transfer_date: '2026-13-01', out_owner: '甲', out_no: 'O1' });
  assert.equal(r.status, 400, await r.text());
});

test('POST /api/transfer-notes：空日期草稿仍放行（保留新增行空草稿语义）', async () => {
  const r = await req('POST', '/api/transfer-notes', { transfer_date: '' });
  assert.equal(r.status, 201, await r.text());
  assert.equal(db.prepare('SELECT transfer_date FROM transfer_notes').get().transfer_date, '');
});

test('POST /api/transfer-notes：合法 2026-02-28 → 201', async () => {
  const r = await req('POST', '/api/transfer-notes', { transfer_date: '2026-02-28', out_owner: '甲', out_no: 'O1' });
  assert.equal(r.status, 201, await r.text());
  assert.equal(db.prepare('SELECT transfer_date FROM transfer_notes').get().transfer_date, '2026-02-28');
});

test('PUT /api/transfer-notes/:id：改成 2026-02-30 → 400，库内日期不变', async () => {
  const cr = await req('POST', '/api/transfer-notes', { transfer_date: '2026-02-28', out_owner: '甲', out_no: 'O1' });
  assert.equal(cr.status, 201);
  const id = (await cr.json()).data.transfer_id;
  const r = await req('PUT', `/api/transfer-notes/${id}`, { transfer_date: '2026-02-30' });
  assert.equal(r.status, 400, await r.text());
  assert.equal(db.prepare('SELECT transfer_date FROM transfer_notes WHERE transfer_id=?').get(id).transfer_date, '2026-02-28');
});

// ---------------- ② 日志中心查询 ----------------
test('GET /api/logs：dateFrom=2026-02-30 → 400（不再静默返回空列表）', async () => {
  const r = await req('GET', '/api/logs?scope=log_all&dateFrom=2026-02-30');
  const j = await r.json();
  assert.equal(r.status, 400, JSON.stringify(j));
  assert.match(String(j.error), /开始日期格式应为 YYYY-MM-DD/);
});

test('GET /api/logs：dateTo=2026-13-01 → 400', async () => {
  const r = await req('GET', '/api/logs?scope=log_all&dateTo=2026-13-01');
  assert.equal(r.status, 400, await r.text());
});

test('GET /api/logs：合法日期区间 → 200', async () => {
  const r = await req('GET', '/api/logs?scope=log_all&dateFrom=2026-02-01&dateTo=2026-02-28');
  assert.equal(r.status, 200, await r.text());
});
