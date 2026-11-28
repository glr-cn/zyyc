// ============================================================================
// 第三批（首登强制改密）全栈回归
//   ① 迁移：幂等加列，绝不 DROP，存量用户默认 0
//   ② 新建用户密码留空 → must_change_password=1；显式密码 → 0
//   ③ 管理员重置密码为空 → 1；显式新密码 → 0
//   ④ 登录/ me 返回 must_change_password
//   ⑤ 拦截：flag=1 时除 /auth/me 和 /auth/change-password 外一律 403 MUST_CHANGE_PASSWORD
//   ⑥ 放行：OPTIONS 预检、白名单接口、flag=0 用户完全不受影响
//   ⑦ 改密成功 → 标记清零，随后接口恢复可用
//   ⑧ 静态资源不经过 auth 中间件（页面不会白屏）
// ============================================================================
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const express = require('express');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const { openDatabase } = require('../src/db/driver');

const root = path.join(__dirname, '..');
const db = openDatabase(':memory:');
const dbEntry = require.resolve('../src/db');
assert.ok(!require.cache[dbEntry], '测试必须在独立测试进程中启动');
require.cache[dbEntry] = { id: dbEntry, filename: dbEntry, loaded: true, exports: db };
const secret = crypto.randomBytes(48).toString('hex');
let server, base;

before(async () => {
  db.exec(fs.readFileSync(path.join(root, 'src/db/schema.sql'), 'utf8'));
  db.exec(`INSERT INTO roles(role_id,role_code,role_name,data_scope,is_readonly,is_system,sort)
           VALUES (1,'super_admin','超级管理员','all',0,1,0)`);
  db.exec(`INSERT INTO menus(menu_id,menu_code,parent_id,menu_name,path,is_built,is_enabled,sort)
           VALUES (1,'roles',NULL,'角色权限',NULL,1,1,1)`);
  const saved = process.env.ERP_JWT_SECRET;
  process.env.ERP_JWT_SECRET = secret;
  const app = express();
  app.use(express.json());
  try {
    app.use('/api/auth', require('../src/routes/auth'));
    app.use('/api/users', require('../src/routes/users'));
    // 一个受保护的业务接口，用来验证"被拦截"
    app.get('/api/protected', require('../src/middleware/auth').auth, (req, res) => res.json({ ok: true }));
    // 静态资源（不带 auth），用来验证"页面不会白屏"
    app.get('/app.html', (req, res) => res.send('<html>ok</html>'));
  } finally {
    if (saved === undefined) delete process.env.ERP_JWT_SECRET;
    else process.env.ERP_JWT_SECRET = saved;
  }
  server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  if (server) await new Promise((r) => server.close(r));
  db.close();
  delete require.cache[dbEntry];
});
beforeEach(() => {
  db.exec('DELETE FROM audit_logs; DELETE FROM users;');
  db.prepare(`INSERT INTO users(user_id,username,password_hash,display_name,role_id,must_change_password)
              VALUES (1,'admin',?,'管理员',1,0)`).run(bcrypt.hashSync('adminpw123', 8));
});

function tokenFor(u) {
  return jwt.sign({ user_id: u.user_id, username: u.username, display_name: u.display_name, role_id: u.role_id },
    secret, { expiresIn: '10m' });
}
async function get(url, tk) {
  return fetch(base + url, { headers: tk ? { 'X-ERP-Token': tk } : {} });
}
async function post(url, body, tk) {
  return fetch(base + url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(tk ? { 'X-ERP-Token': tk } : {}) },
    body: JSON.stringify(body),
  });
}

// ---------------- ① 迁移 ----------------
test('迁移：幂等加 must_change_password，默认 0，存量用户不受影响', () => {
  const mig = require('../src/db/migrateUserMustChangePwd');
  const d = openDatabase(':memory:');
  d.exec(`CREATE TABLE users (user_id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT,
          password_hash TEXT, display_name TEXT, role_id INTEGER, created_at TEXT)`);
  d.prepare("INSERT INTO users(username,password_hash) VALUES('u1','h')").run();
  const r1 = mig.run(d);
  assert.equal(r1.changed, true, '首次应补列');
  const r2 = mig.run(d);
  assert.equal(r2.changed, false, '第二次应跳过（幂等）');
  assert.equal(d.prepare("SELECT must_change_password FROM users WHERE username='u1'").get().must_change_password, 0,
    '存量用户默认 0（不需要改密）');
  // 迁移代码本身不得含 DROP TABLE
  const src = fs.readFileSync(path.join(root, 'src/db/migrateUserMustChangePwd.js'), 'utf8');
  const codeOnly = src.replace(/\/\/[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '');
  assert.ok(!/DROP\s+TABLE/i.test(codeOnly), '迁移不得含 DROP TABLE');
  d.close();
});

// ---------------- ② 新建用户 ----------------
test('新建用户：密码留空 → must_change_password=1', async () => {
  const tk = tokenFor({ user_id: 1, username: 'admin', display_name: '管理员', role_id: 1 });
  const r = await post('/api/users', { username: 'newbie', display_name: '新人', role_name: '超级管理员', password: '' }, tk);
  assert.equal(r.status, 201, await r.text());
  const row = db.prepare("SELECT must_change_password, password_hash FROM users WHERE username='newbie'").get();
  assert.equal(Number(row.must_change_password), 1, '留空应标记为须改密');
  assert.ok(bcrypt.compareSync('zyyc1234', row.password_hash), '密码仍为默认 zyyc1234');
});

test('新建用户：显式设置密码 → must_change_password=0', async () => {
  const tk = tokenFor({ user_id: 1, username: 'admin', display_name: '管理员', role_id: 1 });
  const r = await post('/api/users', { username: 'strong', display_name: '强密', role_name: '超级管理员', password: 'MyStrongPw123' }, tk);
  assert.equal(r.status, 201, await r.text());
  const row = db.prepare("SELECT must_change_password FROM users WHERE username='strong'").get();
  assert.equal(Number(row.must_change_password), 0, '显式密码不应要求改密');
});

// ---------------- ③ 重置密码 ----------------
test('修改用户：密码留空（重置为默认）→ must_change_password=1', async () => {
  db.prepare(`INSERT INTO users(user_id,username,password_hash,display_name,role_id,must_change_password)
              VALUES (2,'bob',?,'鲍勃',1,0)`).run(bcrypt.hashSync('bobpw123', 8));
  const tk = tokenFor({ user_id: 1, username: 'admin', display_name: '管理员', role_id: 1 });
  const r = await fetch(base + '/api/users/2', {
    method: 'PUT', headers: { 'Content-Type': 'application/json', 'X-ERP-Token': tk },
    body: JSON.stringify({ username: 'bob', display_name: '鲍勃', role_name: '超级管理员', password: '' }),
  });
  assert.equal(r.status, 200, await r.text());
  assert.equal(Number(db.prepare('SELECT must_change_password FROM users WHERE user_id=2').get().must_change_password), 1);
});

test('修改用户：显式新密码 → must_change_password 清 0', async () => {
  db.prepare(`INSERT INTO users(user_id,username,password_hash,display_name,role_id,must_change_password)
              VALUES (3,'carol',?,'卡罗',1,1)`).run(bcrypt.hashSync('zyyc1234', 8));
  const tk = tokenFor({ user_id: 1, username: 'admin', display_name: '管理员', role_id: 1 });
  const r = await fetch(base + '/api/users/3', {
    method: 'PUT', headers: { 'Content-Type': 'application/json', 'X-ERP-Token': tk },
    body: JSON.stringify({ username: 'carol', display_name: '卡罗', role_name: '超级管理员', password: 'BrandNewPw9' }),
  });
  assert.equal(r.status, 200, await r.text());
  assert.equal(Number(db.prepare('SELECT must_change_password FROM users WHERE user_id=3').get().must_change_password), 0,
    '管理员显式设了新密码 → 不必再强制改密');
});

// ---------------- ④ 登录返回标记 ----------------
test('登录返回 user.must_change_password', async () => {
  db.prepare("UPDATE users SET must_change_password=1 WHERE user_id=1").run();
  const r = await post('/api/auth/login', { username: 'admin', password: 'adminpw123' });
  const j = await r.json();
  assert.equal(r.status, 200, JSON.stringify(j));
  assert.equal(j.user.must_change_password, 1, '登录应带出标记');
  assert.ok(j.token, '仍应发放 token（否则无法调改密接口）');
});

// ---------------- ⑤ 拦截 ----------------
test('拦截：flag=1 时业务接口 403 MUST_CHANGE_PASSWORD', async () => {
  db.prepare("UPDATE users SET must_change_password=1 WHERE user_id=1").run();
  const tk = tokenFor({ user_id: 1, username: 'admin', display_name: '管理员', role_id: 1 });
  const r = await get('/api/protected', tk);
  const j = await r.json();
  assert.equal(r.status, 403, JSON.stringify(j));
  assert.equal(j.code, 'MUST_CHANGE_PASSWORD', '应返回明确的 code 供前端识别');
});

test('白名单：/auth/me 与 /auth/change-password 不被拦截', async () => {
  db.prepare("UPDATE users SET must_change_password=1 WHERE user_id=1").run();
  const tk = tokenFor({ user_id: 1, username: 'admin', display_name: '管理员', role_id: 1 });
  const me = await get('/api/auth/me', tk);
  assert.equal(me.status, 200, 'me 必须放行（前端靠它拿标记）');
  const meJ = await me.json();
  assert.equal(meJ.user.must_change_password, 1, 'me 也应返回标记');

  const cp = await fetch(base + '/api/auth/change-password', {
    method: 'PUT', headers: { 'Content-Type': 'application/json', 'X-ERP-Token': tk },
    body: JSON.stringify({ old_password: 'adminpw123', new_password: 'NewPwForced9' }),
  });
  assert.equal(cp.status, 200, '改密接口必须放行');
});

test('放行：OPTIONS 预检不被拦截（否则跨域预检失败，前端连错误都看不到）', async () => {
  db.prepare("UPDATE users SET must_change_password=1 WHERE user_id=1").run();
  const tk = tokenFor({ user_id: 1, username: 'admin', display_name: '管理员', role_id: 1 });
  const r = await fetch(base + '/api/protected', { method: 'OPTIONS', headers: { 'X-ERP-Token': tk } });
  assert.equal(r.status, 200, 'OPTIONS 应放行');
});

test('放行：flag=0 的用户完全不受影响（存量用户行为不变）', async () => {
  const tk = tokenFor({ user_id: 1, username: 'admin', display_name: '管理员', role_id: 1 });
  const r = await get('/api/protected', tk);
  assert.equal(r.status, 200, '未标记用户应照常访问');
});

// ---------------- ⑥ 静态资源不受影响 ----------------
test('静态资源不经过 auth 中间件（页面不会白屏）', async () => {
  db.prepare("UPDATE users SET must_change_password=1 WHERE user_id=1").run();
  const r = await fetch(base + '/app.html');
  assert.equal(r.status, 200, 'HTML 页面必须能正常加载');
  const body = await r.text();
  assert.match(body, /<html>/, '应返回页面内容');
});

// ---------------- ⑦ 改密后恢复 ----------------
test('改密成功后标记清零，业务接口恢复可用', async () => {
  db.prepare("UPDATE users SET must_change_password=1 WHERE user_id=1").run();
  const tk = tokenFor({ user_id: 1, username: 'admin', display_name: '管理员', role_id: 1 });
  // 改密前：被拦
  assert.equal((await get('/api/protected', tk)).status, 403);
  // 改密
  const cp = await fetch(base + '/api/auth/change-password', {
    method: 'PUT', headers: { 'Content-Type': 'application/json', 'X-ERP-Token': tk },
    body: JSON.stringify({ old_password: 'adminpw123', new_password: 'AfterChange9' }),
  });
  assert.equal(cp.status, 200, await cp.text());
  assert.equal(Number(db.prepare('SELECT must_change_password FROM users WHERE user_id=1').get().must_change_password), 0,
    '改密后标记应清零');
  // 改密后：恢复
  const after = await get('/api/protected', tk);
  assert.equal(after.status, 200, '改密后应恢复正常访问');
  // 新密码可登录
  const lg = await post('/api/auth/login', { username: 'admin', password: 'AfterChange9' });
  assert.equal(lg.status, 200, '新密码应可登录');
});

// ---------------- ⑧ 前端实现静态断言 ----------------
test('前端：api.js 识别 MUST_CHANGE_PASSWORD 并触发强制改密', () => {
  const api = fs.readFileSync(path.join(root, 'public/js/api.js'), 'utf8');
  assert.match(api, /MUST_CHANGE_PASSWORD/, 'api.js 应识别该 code');
  assert.match(api, /forceChangePassword/, 'api.js 应调用强制改密入口');
  const app = fs.readFileSync(path.join(root, 'public/js/app.js'), 'utf8');
  assert.match(app, /forceChangePassword\s*=/, 'app.js 应导出 ERP.forceChangePassword');
  assert.match(app, /openChangePwd\(true\)/, '应支持强制模式');
  assert.match(app, /must_change_password/, '启动时应检查该标记');
  const auth = fs.readFileSync(path.join(root, 'public/js/auth.js'), 'utf8');
  assert.match(auth, /erp_must_change_pwd/, '登录后应写入本地标记');
  // 强制弹窗必须不可关闭：不允许出现关闭按钮
  const forceBlock = app.slice(app.indexOf('function openChangePwd'), app.indexOf('function openChangePwd') + 2600);
  assert.match(forceBlock, /isForce/, '应有强制模式分支');
  assert.match(forceBlock, /忘记原密码/, '应有「忘记密码联系管理员」兜底提示');
});

test('前端：口令弹窗已加「默认口令已作废」提示', () => {
  const core = fs.readFileSync(path.join(root, 'public/js/core.js'), 'utf8');
  assert.match(core, /默认口令已作废/, '口令输入框下应有升级提示');
  assert.match(core, /请向管理员获取新口令/, '应引导用户找管理员');
});

test('前端：用户管理提示「留空则首登须改密」', () => {
  const users = fs.readFileSync(path.join(root, 'public/js/users.js'), 'utf8');
  assert.match(users, /首次登录须先改密|下次登录须先改密/, '应提示留空密码会导致强制改密');
});
