// 用户「最后登录时间」HTTP 集成回归：
//   1) POST /api/auth/login 成功后写入 last_login_at；
//   2) GET /api/users 列表返回该字段；
//   3) 登录失败不写入。
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const express = require('express');
const bcrypt = require('bcryptjs');

const root = path.join(__dirname, '..');
const db = require('../src/db/driver').openDatabase(':memory:');
// 拦截 src/db 入口，让所有 require('../db') 复用此内存库（避免触发生产库启动流程）
const dbEntry = require.resolve('../src/db');
assert.ok(!require.cache[dbEntry], '测试须在独立进程启动');
require.cache[dbEntry] = { id: dbEntry, filename: dbEntry, loaded: true, exports: db };

const secret = crypto.randomBytes(48).toString('hex');
process.env.ERP_JWT_SECRET = secret;
let server, base;

before(() => {
  db.exec(fs.readFileSync(path.join(root, 'src', 'db', 'schema.sql'), 'utf8'));
  db.prepare("INSERT INTO roles(role_id,role_code,role_name,data_scope,is_readonly) VALUES(1,'super_admin','超级管理员','all',0)").run();
  db.prepare('INSERT INTO users(user_id,username,password_hash,display_name,role_id) VALUES(1,?,?,?,1)')
    .run('admin', bcrypt.hashSync('admin123', 8), '管理员');

  const app = express();
  app.use(express.json());
  app.use('/api/auth', require('../src/routes/auth'));
  app.use('/api/users', require('../src/routes/users'));
  return new Promise((resolve, reject) => {
    server = app.listen(0, '127.0.0.1', () => { base = `http://127.0.0.1:${server.address().port}/api`; resolve(); });
    server.once('error', reject);
  });
});

after(() => {
  if (server) server.close();
  delete process.env.ERP_JWT_SECRET;
  delete require.cache[dbEntry];
  db.close();
});

test('登录成功后写入 last_login_at，用户列表可读到', async () => {
  // 登录前为 NULL
  assert.equal(db.prepare('SELECT last_login_at FROM users WHERE user_id=1').get().last_login_at, null);
  const lr = await fetch(base + '/auth/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'admin123' }),
  });
  assert.equal(lr.status, 200);
  const lj = await lr.json();
  const stored = db.prepare('SELECT last_login_at FROM users WHERE user_id=1').get().last_login_at;
  assert.match(stored, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/, '登录后应写入本地时间');

  // 用户列表（管理员 token）返回该字段
  const ur = await fetch(base + '/users', { headers: { Authorization: 'Bearer ' + lj.token, 'X-ERP-Token': lj.token } });
  assert.equal(ur.status, 200);
  const uj = await ur.json();
  const row = (uj.data || []).find((u) => u.user_id === 1);
  assert.ok(row, '列表应含 admin');
  assert.equal(row.last_login_at, stored, '列表返回最后登录时间');
});

test('登录失败不写入 last_login_at', async () => {
  db.prepare('UPDATE users SET last_login_at=NULL WHERE user_id=1').run();
  const lr = await fetch(base + '/auth/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'wrong-pass' }),
  });
  assert.equal(lr.status, 401);
  assert.equal(db.prepare('SELECT last_login_at FROM users WHERE user_id=1').get().last_login_at, null);
});
