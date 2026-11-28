'use strict';
// 高危操作口令确认（任何人含超管须输口令 BEST）：
//   1) opPasscode 服务默认 BEST，环境变量可覆盖；
//   2) DELETE /users/:id 无口令/错口令 → 403，正确口令 → 成功；
//   3) PUT /roles/:id/menus 无口令/错口令 → 403，正确 → 成功；
//   4) 前端 core.js 有 promptPassword，users/roles 两页均调用且把 opPassword 传给后端。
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
let server, base, adminToken;

before(() => {
  db.exec(fs.readFileSync(path.join(root, 'src', 'db', 'schema.sql'), 'utf8'));
  db.prepare("INSERT INTO roles(role_id,role_code,role_name,data_scope,is_readonly,is_system,sort) VALUES(1,'super_admin','超级管理员','all',0,1,0)").run();
  db.prepare("INSERT INTO roles(role_id,role_code,role_name,data_scope,is_readonly,is_system,sort) VALUES(2,'custom_x','测试角色','all',0,0,10)").run();
  db.prepare('INSERT INTO users(user_id,username,password_hash,display_name,role_id) VALUES(1,?,?,?,1)')
    .run('admin', bcrypt.hashSync('admin123', 8), '管理员');
  // 一个可删的用户
  db.prepare('INSERT INTO users(user_id,username,password_hash,display_name,role_id) VALUES(2,?,?,?,2)')
    .run('victim', bcrypt.hashSync('pw123456', 8), '待删除');
  db.prepare("INSERT INTO menus(menu_id,menu_code,parent_id,menu_name,path,is_built,is_enabled,sort) VALUES(1,'roles',NULL,'角色权限',NULL,1,1,1)").run();
  db.prepare("INSERT INTO menus(menu_id,menu_code,parent_id,menu_name,path,is_built,is_enabled,sort) VALUES(2,'role_edit',1,'角色编辑','role_edit',1,1,1)").run();

  const app = express();
  app.use(express.json());
  app.use('/api/auth', require('../src/routes/auth'));
  app.use('/api/users', require('../src/routes/users'));
  app.use('/api/roles', require('../src/routes/roles'));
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

async function login() {
  const lr = await fetch(base + '/auth/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'admin123' }),
  });
  return (await lr.json()).token;
}

test('口令服务：默认 BEST；错误口令拒绝', () => {
  const svc = require('../src/services/opPasscode');
  assert.equal(svc.checkOpPasscode('BEST'), true);
  assert.equal(svc.checkOpPasscode('best'), false, '口令区分大小写');
  assert.equal(svc.checkOpPasscode(''), false);
  assert.equal(svc.checkOpPasscode(null), false);
});

test('超管删用户：无口令/错口令 403，正确口令 BEST 成功', async () => {
  const token = await login();
  const H = { 'Content-Type': 'application/json', 'X-ERP-Token': token };
  let r = await fetch(base + '/users/2', { method: 'DELETE', headers: H, body: JSON.stringify({}) });
  assert.equal(r.status, 403, '无口令应拒绝');
  r = await fetch(base + '/users/2', { method: 'DELETE', headers: H, body: JSON.stringify({ opPassword: 'WRONG' }) });
  assert.equal(r.status, 403, '错口令应拒绝');
  assert.ok(db.prepare('SELECT 1 FROM users WHERE user_id=2').get(), '被拒后用户仍在');
  r = await fetch(base + '/users/2', { method: 'DELETE', headers: H, body: JSON.stringify({ opPassword: 'BEST' }) });
  assert.equal(r.status, 200, '正确口令应成功（超管也不例外）');
  assert.ok(!db.prepare('SELECT 1 FROM users WHERE user_id=2').get(), '用户已删除');
});

test('保存权限：无口令/错口令 403，正确口令成功且不写入 role_menus', async () => {
  const token = await login();
  const H = { 'Content-Type': 'application/json', 'X-ERP-Token': token };
  let r = await fetch(base + '/roles/2/menus', {
    method: 'PUT', headers: H, body: JSON.stringify({ menuIds: [1, 2] }),
  });
  assert.equal(r.status, 403, '无口令应拒绝');
  r = await fetch(base + '/roles/2/menus', {
    method: 'PUT', headers: H, body: JSON.stringify({ menuIds: [1, 2], opPassword: 'WRONG' }),
  });
  assert.equal(r.status, 403, '错口令应拒绝');
  assert.equal(db.prepare('SELECT COUNT(*) c FROM role_menus WHERE role_id=2').get().c, 0, '被拒后不应写入授权');
  r = await fetch(base + '/roles/2/menus', {
    method: 'PUT', headers: H, body: JSON.stringify({ menuIds: [1, 2], opPassword: 'BEST' }),
  });
  assert.equal(r.status, 200, '正确口令应成功');
  assert.ok(db.prepare('SELECT COUNT(*) c FROM role_menus WHERE role_id=2').get().c > 0, '授权已写入');
});

test('超管新增角色：无口令/错口令 403，正确口令 BEST 成功', async () => {
  const token = await login();
  const H = { 'Content-Type': 'application/json', 'X-ERP-Token': token };
  let r = await fetch(base + '/roles', {
    method: 'POST', headers: H, body: JSON.stringify({ role_name: '口令测试角色A' }),
  });
  assert.equal(r.status, 403, '无口令应拒绝');
  r = await fetch(base + '/roles', {
    method: 'POST', headers: H, body: JSON.stringify({ role_name: '口令测试角色A', opPassword: 'WRONG' }),
  });
  assert.equal(r.status, 403, '错口令应拒绝');
  r = await fetch(base + '/roles', {
    method: 'POST', headers: H, body: JSON.stringify({ role_name: '口令测试角色A', opPassword: 'BEST' }),
  });
  assert.equal(r.status, 201, '正确口令应成功');
  const created = await r.json();
  assert.ok(created.data && created.data.role_id, '应返回新角色');
  // 为删除测试准备：删掉它（带口令）
  r = await fetch(base + '/roles/' + created.data.role_id, {
    method: 'DELETE', headers: H, body: JSON.stringify({ opPassword: 'BEST' }),
  });
  assert.equal(r.status, 200);
});

test('超管删除角色：无口令/错口令 403，正确口令成功', async () => {
  const token = await login();
  const H = { 'Content-Type': 'application/json', 'X-ERP-Token': token };
  // 直接建库绕过口令造一个待删角色
  db.prepare("INSERT INTO roles(role_code,role_name,description,is_system,sort) VALUES('del_test','待删角色',NULL,0,99)").run();
  const role = db.prepare("SELECT role_id FROM roles WHERE role_code='del_test'").get();
  let r = await fetch(base + '/roles/' + role.role_id, { method: 'DELETE', headers: H, body: JSON.stringify({}) });
  assert.equal(r.status, 403, '无口令应拒绝');
  r = await fetch(base + '/roles/' + role.role_id, { method: 'DELETE', headers: H, body: JSON.stringify({ opPassword: 'WRONG' }) });
  assert.equal(r.status, 403, '错口令应拒绝');
  assert.ok(db.prepare('SELECT 1 FROM roles WHERE role_id=?').get(role.role_id), '被拒后角色仍在');
  r = await fetch(base + '/roles/' + role.role_id, { method: 'DELETE', headers: H, body: JSON.stringify({ opPassword: 'BEST' }) });
  assert.equal(r.status, 200, '正确口令应成功');
  assert.ok(!db.prepare('SELECT 1 FROM roles WHERE role_id=?').get(role.role_id), '角色已删除');
});

test('前端：core.js 提供 promptPassword；users 删除与 roles 保存权限均传 opPassword', () => {
  const core = fs.readFileSync(path.join(root, 'public/js/core.js'), 'utf8');
  assert.ok(core.includes('ERP.promptPassword = promptPassword'), 'core.js 应提供公共口令弹窗');
  const users = fs.readFileSync(path.join(root, 'public/js/users.js'), 'utf8');
  assert.ok(users.includes('promptPassword'), '用户删除应弹口令窗');
  assert.ok(users.includes('opPassword: pwd'), '用户删除应把口令传给后端');
  const roles = fs.readFileSync(path.join(root, 'public/js/roles.js'), 'utf8');
  assert.ok(roles.includes('promptPassword'), '保存权限应弹口令窗');
  assert.ok(roles.includes('opPassword: pwd'), '保存权限应把口令传给后端');
  // ★ 新增角色 / 删除角色也需口令
  assert.ok(roles.includes('新增角色 · 口令确认'), '新增角色应弹口令窗');
  assert.ok(roles.includes('删除角色 · 口令确认'), '删除角色应弹口令窗');
  assert.ok(roles.includes('opPassword,'), '新增角色应把口令传给后端');
  assert.ok(roles.includes("opPassword: pwd }"), '删除角色应把口令传给后端');
  const be = fs.readFileSync(path.join(root, 'src/routes/roles.js'), 'utf8');
  const beCode = be.replace(/\/\/[^\n]*/g, '');
  assert.ok(beCode.includes('新增角色需要输入正确的确认口令'), '后端新增角色应校验口令');
  assert.ok(beCode.includes('删除角色需要输入正确的确认口令'), '后端删除角色应校验口令');
});
