// 认证路由：登录（返回菜单树+权限白名单）+ 首个管理员自助注册（仅当无用户时）
const express = require('express');
const router = express.Router();
const db = require('../db');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { auth, SECRET } = require('../middleware/auth');
const menuService = require('../services/menuService');
const { validate, rules, body } = require('../middleware/validate');
const logger = require('../utils/logger');

// JWT 只带身份标识，不带菜单列表（避免 token 膨胀、改权限需重登）；
// role 字段仅作旧客户端兼容显示，鉴权以 auth 中间件按 role_id 查库刷新为准。
function signToken(u) {
  return jwt.sign(
    { user_id: u.user_id, username: u.username, display_name: u.display_name, role: u.role_name, role_id: u.role_id },
    SECRET,
    { expiresIn: '12h' }
  );
}

// 组装登录/me 的统一返回体
function authPayload(u) {
  const role = { role_id: u.role_id, role_code: u.role_code, role_name: u.role_name };
  return {
    token: signToken(u),
    user: {
      user_id: u.user_id,
      username: u.username,
      display_name: u.display_name,
      role: u.role_name,
      role_id: u.role_id,
      role_code: u.role_code,
      data_scope: u.data_scope,
      is_readonly: u.is_readonly,
      // ★ 2026-11-28 第三批：1 = 下次登录必须先改密（默认密码用户 / 管理员重置）。
      //   前端据此弹出「不可关闭」的改密框；默认 0，存量用户行为不变。
      must_change_password: Number(u.must_change_password) || 0,
    },
    role_id: u.role_id,
    menus: menuService.getMenuTree(role),
    permissions: menuService.permissionsOf(role),
    menu_version: 21, // ★ v21 = 面单异常撤销 3 个子视图，恢复父级直达；v20 = 曾拆 3 预设筛选子菜单；v19 = 充值记录顶级直达菜单
  };
}

router.post('/login', rules.login, validate(400), (req, res) => {
  const { username, password } = req.body;
  const u = db
    .prepare(`SELECT u.*, r.role_name, r.role_code, r.data_scope, r.is_readonly
              FROM users u JOIN roles r ON r.role_id=u.role_id WHERE u.username=?`)
    .get(username);
  if (!u || !bcrypt.compareSync(password, u.password_hash)) {
    logger.warn('登录失败', { username, ip: req.ip });
    return res.status(401).json({ error: '用户名或密码错误' });
  }
  // ★ 记录最后登录时间（本地时间，与 created_at 同口径）；失败不阻断登录
  try {
    db.prepare("UPDATE users SET last_login_at = datetime('now','localtime') WHERE user_id=?").run(u.user_id);
  } catch (e) {
    logger.warn('写入最后登录时间失败（不阻断登录）', { userId: u.user_id, error: e.message });
  }
  logger.info('用户登录', { userId: u.user_id, username: u.username, ip: req.ip });
  res.json(authPayload(u));
});

// 仅当系统中尚无任何用户时允许注册首个超管；发布阶段已关闭
router.post('/register', (req, res) => {
  const cnt = db.prepare('SELECT COUNT(*) c FROM users').get().c;
  if (cnt > 0) return res.status(403).json({ error: '系统已初始化，禁止自助注册' });
  const { username, password, display_name } = req.body || {};
  if (!username || !password) return res.status(400).json({ error: '用户名和密码必填' });
  const hash = bcrypt.hashSync(password, 10);
  const roleId = db.prepare("SELECT role_id FROM roles WHERE role_code='super_admin'").get().role_id;
  const info = db
    .prepare('INSERT INTO users (username,password_hash,display_name,role_id) VALUES (?,?,?,?)')
    .run(username, hash, display_name || username, roleId);
  const u = db
    .prepare(`SELECT u.*, r.role_name, r.role_code, r.data_scope, r.is_readonly
              FROM users u JOIN roles r ON r.role_id=u.role_id WHERE u.user_id=?`)
    .get(info.lastInsertRowid);
  // 首个超管账号创建也是一次业务写入，纳入「系统/权限」日志（此时尚无登录态，显式传 user）
  require('../services/auditLog').writeLog(req, {
    table: 'users', module: '系统/权限', action: 'create', targetId: info.lastInsertRowid,
    user: { user_id: info.lastInsertRowid, username, display_name: display_name || username },
    after: { user_id: Number(info.lastInsertRowid), username, display_name: display_name || username, role: '超级管理员' },
  });
  // 首个超管注册后即进入系统，视作首次登录；写入失败不阻断
  try {
    db.prepare("UPDATE users SET last_login_at = datetime('now','localtime') WHERE user_id=?").run(info.lastInsertRowid);
    u.last_login_at = db.prepare('SELECT last_login_at FROM users WHERE user_id=?').get(info.lastInsertRowid).last_login_at;
  } catch (e) { /* ignore */ }
  res.json(authPayload(u));
});

router.get('/me', auth, (req, res) => {
  // 角色/菜单变更必须即时生效，禁止任何中间层缓存旧响应
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.set('Pragma', 'no-cache');
  // 以库内最新角色字段为准（权限/角色变更即时生效）
  const u = db
    .prepare(`SELECT u.user_id, u.username, u.display_name, u.role_id, u.must_change_password,
                     r.role_name, r.role_code, r.data_scope, r.is_readonly
              FROM users u JOIN roles r ON r.role_id=u.role_id WHERE u.user_id=?`)
    .get(req.user.user_id);
  if (!u) return res.status(401).json({ error: '用户不存在' });
  res.json(authPayload(u));
});

// 自助修改密码：当前登录用户凭旧密码修改自己的密码（无需管理员介入）
router.put('/change-password', auth, (req, res) => {
  const b = req.body || {};
  const oldPassword = String(b.old_password || '');
  const newPassword = String(b.new_password || '');
  if (!oldPassword || !newPassword) return res.status(400).json({ error: '旧密码和新密码必填' });
  if (newPassword.length < 6) return res.status(400).json({ error: '新密码至少 6 位' });
  const u = db.prepare('SELECT user_id, password_hash FROM users WHERE user_id=?').get(req.user.user_id);
  if (!u) return res.status(401).json({ error: '用户不存在' });
  if (!bcrypt.compareSync(oldPassword, u.password_hash)) {
    return res.status(400).json({ error: '旧密码不正确' });
  }
  db.prepare('UPDATE users SET password_hash=?, must_change_password=0 WHERE user_id=?')
    .run(bcrypt.hashSync(newPassword, 10), req.user.user_id);
  // 审计只记「改过密码」，绝不记录明文或哈希（与管理员重置密码一致）
  require('../services/auditLog').writeLog(req, {
    table: 'users', module: '系统/权限', action: 'update', targetId: req.user.user_id,
    content: { before: { password_hash: '***' }, after: { password_hash: '***' }, note: '用户自助修改密码' },
  });
  res.json({ ok: true });
});

module.exports = router;
