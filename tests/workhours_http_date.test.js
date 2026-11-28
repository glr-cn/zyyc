// HTTP 级回归：POST /api/workhours 直接发送非法日历日期必须 400（第四批漏网之鱼修复）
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
require.cache[dbEntry] = { id: dbEntry, filename: dbEntry, loaded: true, exports: db };
const secret = crypto.randomBytes(48).toString('hex');
const TOKEN = jwt.sign({ user_id: 1, username: '超管', role_id: 1 }, secret, { expiresIn: '10m' });
let server, base;

before(async () => {
  db.exec(fs.readFileSync(path.join(root, 'src/db/schema.sql'), 'utf8'));
  db.exec(`INSERT INTO menus(menu_code,menu_name,path) VALUES ('wh_lh','龙湖仓','wh_lh');
    INSERT INTO roles(role_id,role_code,role_name,data_scope,is_readonly) VALUES (1,'super_admin','超管','all',0);
    INSERT INTO users(user_id,username,password_hash,display_name,role_id) VALUES (1,'admin','x','测试超管',1);
    INSERT INTO role_menus VALUES (1,1);`);
  const saved = process.env.ERP_JWT_SECRET;
  process.env.ERP_JWT_SECRET = secret;
  const app = express();
  app.use(express.json());
  try { app.use('/api/workhours', require('../src/routes/workhours')); }
  finally {
    if (saved === undefined) delete process.env.ERP_JWT_SECRET;
    else process.env.ERP_JWT_SECRET = saved;
  }
  server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  base = `http://127.0.0.1:${server.address().port}/api/workhours`;
});
after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  db.close();
  delete require.cache[dbEntry];
});
beforeEach(() => { db.exec('DELETE FROM audit_logs; DELETE FROM work_hours;'); });

function post(body) {
  return fetch(base, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-ERP-Token': TOKEN },
    body: JSON.stringify(body),
  });
}

test('POST /api/workhours：非法日历 2026-02-30 → 必须 400，不落库', async () => {
  const body = {
    warehouse: '龙湖仓', work_type: '后勤', date: '2026-02-30',
    project: '制单人员', main_hours: 1, unit: '单',
  };
  const r = await post(body);
  const j = await r.json();
  assert.equal(r.status, 400, JSON.stringify(j));
  assert.match(JSON.stringify(j), /日期格式应为 YYYY-MM-DD/, '错误文案保持原样');
  assert.equal(db.prepare('SELECT COUNT(*) AS c FROM work_hours').get().c, 0, '非法日期未落库');
});

test('POST /api/workhours：合法日期 2026-02-28 → 201 正常落库', async () => {
  const r = await post({
    warehouse: '龙湖仓', work_type: '后勤', date: '2026-02-28',
    project: '制单人员', main_hours: 1, unit: '单',
  });
  assert.equal(r.status, 201, await r.text());
  const row = db.prepare('SELECT date FROM work_hours').get();
  assert.equal(row.date, '2026-02-28');
});

test('PUT /api/workhours/:id：编辑为非法日期 2026-02-30 → 400，库内日期不变', async () => {
  const cr = await post({
    warehouse: '龙湖仓', work_type: '后勤', date: '2026-02-28',
    project: '制单人员', main_hours: 1, unit: '单',
  });
  assert.equal(cr.status, 201);
  const id = (await cr.json()).data.work_id;
  const r = await fetch(base + '/' + id, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', 'X-ERP-Token': TOKEN },
    body: JSON.stringify({ date: '2026-02-30' }),
  });
  assert.equal(r.status, 400, await r.text());
  assert.equal(db.prepare('SELECT date FROM work_hours WHERE work_id=?').get(id).date, '2026-02-28');
});
