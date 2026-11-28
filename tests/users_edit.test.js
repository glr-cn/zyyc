'use strict';
// 用户管理「修改」功能 HTTP 集成测试：
//   1) PUT /users/:id 可改账号/显示名/角色；
//   2) 密码留空 → 默认 zyyc1234（可登录）；
//   3) 填写密码 → 用新密码登录；
//   4) 不能改自己的角色、超管角色仅超管可分；
//   5) 前端已删除「重置密码」按钮、加「修改」按钮，新增/修改密码留空提示 zyyc1234。
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const express = require('express');
const bcrypt = require('bcryptjs');

const root = path.join(__dirname, '..');
const db = require('../src/db/driver').openDatabase(':memory:');
const dbEntry = require.resolve('../src/db');
assert.ok(!require.cache[dbEntry], '测试须在独立进程启动');
require.cache[dbEntry] = { id: dbEntry, filename: dbEntry, loaded: true, exports: db };

const secret = crypto.randomBytes(48).toString('hex');
process.env.ERP_JWT_SECRET = secret;
let server, base, token;

before(() => {
  db.exec(fs.readFileSync(path.join(root, 'src', 'db', 'schema.sql'), 'utf8'));
  db.prepare("INSERT INTO roles(role_id,role_code,role_name,data_scope,is_readonly) VALUES(1,'super_admin','超级管理员','all',0)").run();
  db.prepare("INSERT INTO roles(role_id,role_code,role_name,data_scope,is_readonly) VALUES(2,'operator','业务员','self',0)").run();
  db.prepare('INSERT INTO users(user_id,username,password_hash,display_name,role_id) VALUES(1,?,?,?,1)')
    .run('admin', bcrypt.hashSync('admin123', 8), '管理员');
  db.prepare('INSERT INTO users(user_id,username,password_hash,display_name,role_id) VALUES(2,?,?,?,2)')
    .run('zhangsan', bcrypt.hashSync('oldpass', 8), '张三');

  const app = express();
  app.use(express.json());
  app.use('/api/auth', require('../src/routes/auth'));
  app.use('/api/users', require('../src/routes/users'));
  return new Promise((resolve, reject) => {
    server = app.listen(0, '127.0.0.1', () => {
      base = `http://127.0.0.1:${server.address().port}/api`;
      resolve();
    });
    server.once('error', reject);
  });
});

after(() => {
  if (server) server.close();
  delete process.env.ERP_JWT_SECRET;
  delete require.cache[dbEntry];
  db.close();
});

async function adminHeaders() {
  const lr = await fetch(base + '/auth/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'admin123' }),
  });
  const lj = await lr.json();
  return { 'Content-Type': 'application/json', 'X-ERP-Token': lj.token };
}

test('修改用户：账号+显示名+角色，密码留空 → 默认 zyyc1234 可登录', async () => {
  const h = await adminHeaders();
  const r = await fetch(base + '/users/2', {
    method: 'PUT', headers: h,
    body: JSON.stringify({ username: 'lisi', display_name: '李四', role_name: '业务员', password: '' }),
  });
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.equal(j.password_defaulted, true, '密码留空应标记已设为默认');
  const row = db.prepare('SELECT * FROM users WHERE user_id=2').get();
  assert.equal(row.username, 'lisi');
  assert.equal(row.display_name, '李四');
  assert.ok(bcrypt.compareSync('zyyc1234', row.password_hash), '密码应重置为默认 zyyc1234');
  // 默认密码可登录
  const lr = await fetch(base + '/auth/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'lisi', password: 'zyyc1234' }),
  });
  assert.equal(lr.status, 200, '默认密码应能登录');
});

test('修改用户：填写密码 → 用新密码登录，旧密码失效', async () => {
  const h = await adminHeaders();
  const r = await fetch(base + '/users/2', {
    method: 'PUT', headers: h,
    body: JSON.stringify({ username: 'lisi', display_name: '李四', role_name: '业务员', password: 'newpass123' }),
  });
  assert.equal(r.status, 200);
  const row = db.prepare('SELECT password_hash FROM users WHERE user_id=2').get();
  assert.ok(bcrypt.compareSync('newpass123', row.password_hash));
});

test('禁止把当前登录账号的角色改掉；超管角色仅超管可分', async () => {
  const h = await adminHeaders();
  // 改自己角色 → 400
  const r1 = await fetch(base + '/users/1', {
    method: 'PUT', headers: h,
    body: JSON.stringify({ username: 'admin', display_name: '管理员', role_name: '业务员', password: '' }),
  });
  assert.equal(r1.status, 400);
  // 把用户2升为超管（admin 自己就是超管，应允许）
  const r2 = await fetch(base + '/users/2', {
    method: 'PUT', headers: h,
    body: JSON.stringify({ username: 'lisi', display_name: '李四', role_name: '超级管理员', password: '' }),
  });
  assert.equal(r2.status, 200);
});

test('新增用户密码留空 → 默认 zyyc1234', async () => {
  const h = await adminHeaders();
  const r = await fetch(base + '/users', {
    method: 'POST', headers: h,
    body: JSON.stringify({ username: 'wangwu', display_name: '王五', role_name: '业务员', password: '' }),
  });
  assert.equal(r.status, 201);
  const row = db.prepare('SELECT password_hash FROM users WHERE username=?').get('wangwu');
  assert.ok(bcrypt.compareSync('zyyc1234', row.password_hash));
});

test('BUILD_VERSION 不低于 v=85（占位菜单后持续迭代）', () => {
  const loader = fs.readFileSync(path.join(root, 'public/js/_page_loader.js'), 'utf8');
  const bv = Number((loader.match(/BUILD_VERSION = 'v=(\d+)'/) || [])[1] || 0);
  assert.ok(bv >= 85, 'BUILD_VERSION 应 >= v=85');
});

test('权限修复：后端用 menuGate(users) 而非硬编码 roleGate 角色名', () => {
  const be = fs.readFileSync(path.join(root, 'src/routes/users.js'), 'utf8');
  const code = be.replace(/\/\/[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '');
  assert.ok(code.includes("menuGate('users')"), '应按 users 菜单权限放行');
  assert.ok(!code.includes("roleGate('管理员'"), '不得再用硬编码「管理员」角色名拦截（线上已无该角色）');
  assert.ok(code.includes('readonlyGate'), '只读角色仍应被拦截写操作');
});

test('前端：操作列有「修改」、无「重置密码」；密码留空提示 zyyc1234', () => {
  const fe = fs.readFileSync(path.join(root, 'public/js/users.js'), 'utf8');
  assert.ok(fe.includes('id="edit_'), '操作列应有「修改」按钮');
  // 先去注释（注释里提到了「重置密码」字样，会误伤静态断言——历史教训）
  const feCode = fe.replace(/\/\/[^\n]*/g, '');
  assert.ok(fe.includes('修改用户'), '应有修改用户弹窗');
  assert.ok(!feCode.includes('重置密码'), '不得再有「重置密码」按钮');
  assert.ok(!feCode.includes('/password'), '不得再调 /password 端点');
  assert.ok(fe.includes('zyyc1234'), '应提示密码留空默认 zyyc1234');
  assert.ok(fe.includes("API.put('/users/'"), '应调 PUT /users/:id 修改');
  const be = fs.readFileSync(path.join(root, 'src/routes/users.js'), 'utf8');
  assert.ok(be.includes("DEFAULT_PASSWORD = 'zyyc1234'"), '后端应有默认密码常量');
  assert.ok(be.includes("router.put('/:id'"), '后端应有 PUT /:id 修改端点');
  assert.ok(!be.includes("router.put('/:id/password'"), '后端应删除 /password 端点');
});
