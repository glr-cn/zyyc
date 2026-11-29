// 用户管理路由（按菜单权限放行）
// 列表 / 新增 / 修改（账号+密码+角色）/ 删除；角色来自 roles 表。
// ★ 密码留空（新增或修改）统一默认为 zyyc1234，不记录明文/哈希进审计日志。
// ★ 2026-11-24 修复：原 roleGate('管理员','超级管理员') 硬编码角色名——线上「管理员」
//   角色已被历史迁移清理（现为 超级管理员/仓库管理/数据管理），导致「拥有用户管理菜单
//   权限但角色名不在白名单」的用户能看到页面却创建不了账号。改为 menuGate('users')，
//   与菜单授权保持一致：被授予 users 菜单的角色即可访问。只读角色另由 readonlyGate 拦截写操作。
const express = require('express');
const router = express.Router();
const db = require('../db');
const { auth } = require('../middleware/auth');
const { menuGate, readonlyGate } = require('../middleware/rbac');
const bcrypt = require('bcryptjs');

// ★ 默认密码：新增/修改时密码留空一律使用此密码
const DEFAULT_PASSWORD = 'zyyc1234';

router.use(auth);
router.use(menuGate('users')); // 与「用户管理」菜单授权一致（超管短路）
// 只读角色只能查看，不能新增/修改/删除
router.use((req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS') return readonlyGate(req, res, next);
  next();
});

// 列表（不含密码）★ 2026-11-29 分页标准化：支持 page/pageSize（默认 20，上限 1000；pageSize=all 全量——工时页提交人下拉等场景），返回 total
router.get('/', (req, res) => {
  const pageSizeRaw = req.query.pageSize;
  const pageSize = pageSizeRaw === 'all' ? 100000
    : Math.min(1000, Math.max(1, Number(pageSizeRaw) || 20));
  const page = Math.max(1, Number(req.query.page) || 1);
  const total = db.prepare('SELECT COUNT(*) AS n FROM users').get().n;
  const rows = db
    .prepare(`SELECT u.user_id,u.username,u.display_name,r.role_name,u.created_at,u.last_login_at FROM users u JOIN roles r ON r.role_id=u.role_id ORDER BY u.user_id LIMIT ? OFFSET ?`)
    .all(pageSize, (page - 1) * pageSize);
  res.json({ data: rows, total, page, pages: Math.max(1, Math.ceil(total / pageSize)) });
});

// 新增用户
router.post('/', (req, res) => {
  const b = req.body || {};
  const username = String(b.username || '').trim();
  // ★ 密码留空 → 默认 zyyc1234（不再强制必填）
  const passwordInput = String(b.password || '');
  const usingDefault = !passwordInput;              // ★ 第三批：是否为默认密码
  const password = passwordInput || DEFAULT_PASSWORD;
  const display_name = String(b.display_name || '').trim() || username;
  const role_name = String(b.role_name || '');
  if (!username) return res.status(400).json({ error: '用户名必填' });
  if (password.length < 6) return res.status(400).json({ error: '密码至少 6 位' });
  // 角色来自 roles 表（RBAC：可配置角色）；超管角色仅超管可分配
  const role = db.prepare('SELECT role_id, role_code FROM roles WHERE role_name=?').get(role_name);
  if (!role) return res.status(400).json({ error: '角色非法' });
  if (role.role_code === 'super_admin' && req.user.role_code !== 'super_admin') {
    return res.status(403).json({ error: '仅超级管理员可创建超级管理员账号' });
  }
  if (db.prepare('SELECT 1 FROM users WHERE username=?').get(username)) {
    return res.status(409).json({ error: '用户名已存在' });
  }
  const roleId = role.role_id;
  const hash = bcrypt.hashSync(password, 10);
  // ★ 2026-11-28 第三批：使用默认密码的新用户 → 首次登录强制改密（must_change_password=1）。
  //   管理员显式设置了密码 → 0（管理员已知口令，无需强制）。
  const info = db
    .prepare(`INSERT INTO users (username,password_hash,display_name,role_id,must_change_password)
              VALUES (?,?,?,?,?)`)
    .run(username, hash, display_name, roleId, usingDefault ? 1 : 0);
  // 用户管理审计（原先遗漏）：不记录密码/哈希
  require('../services/auditLog').writeLog(req, {
    table: 'users', module: '系统/权限', action: 'create', targetId: info.lastInsertRowid,
    after: { user_id: Number(info.lastInsertRowid), username, display_name, role_name },
  });
  res.status(201).json({ user_id: info.lastInsertRowid });
});

// 修改用户（账号 + 显示名 + 角色 + 密码）
// ★ 用户明确要求：「如密码不填写，则全部默认为 zyyc1234」——
//   新增与修改一律适用：密码留空 → 设为默认密码 zyyc1234（界面已明确提示此语义）。
router.put('/:id', (req, res) => {
  const id = req.params.id;
  const old = db.prepare('SELECT u.user_id,u.username,u.display_name,u.role_id,r.role_name,r.role_code FROM users u JOIN roles r ON r.role_id=u.role_id WHERE u.user_id=?').get(id);
  if (!old) return res.status(404).json({ error: '用户不存在' });
  const b = req.body || {};
  const username = String(b.username == null ? old.username : String(b.username).trim());
  const display_name = String(b.display_name == null ? old.display_name : String(b.display_name).trim()) || username;
  const role_name = String(b.role_name || '');
  if (!username) return res.status(400).json({ error: '用户名必填' });
  const role = db.prepare('SELECT role_id, role_code FROM roles WHERE role_name=?').get(role_name);
  if (!role) return res.status(400).json({ error: '角色非法' });
  if (role.role_code === 'super_admin' && req.user.role_code !== 'super_admin') {
    return res.status(403).json({ error: '仅超级管理员可分配超级管理员角色' });
  }
  // ★ 防误降权：不能修改自己的角色为其他角色（避免把自己降权后无人可管）
  if (Number(id) === Number(req.user.user_id) && role.role_id !== old.role_id) {
    return res.status(400).json({ error: '不能修改当前登录账号的角色' });
  }
  const dup = db.prepare('SELECT 1 FROM users WHERE username=? AND user_id<>?').get(username, id);
  if (dup) return res.status(409).json({ error: '用户名已存在' });

  // ★ 密码留空 → 默认 zyyc1234（与新增口径一致：用户明确「不填写则全部默认 zyyc1234」）
  const passwordInput = String(b.password || '');
  const usingDefault = !passwordInput;              // ★ 第三批：是否为重置为默认密码
  const password = passwordInput || DEFAULT_PASSWORD;
  if (password.length < 6) return res.status(400).json({ error: '密码至少 6 位' });
  const hash = bcrypt.hashSync(password, 10);
  // ★ 2026-11-28 第三批：管理员把密码重置为默认值 → 用户下次登录须改密；
  //   管理员显式设了新密码 → 清除标记（说明他知道并在用这个新口令）。
  db.prepare(`UPDATE users SET username=?, display_name=?, role_id=?, password_hash=?,
              must_change_password=? WHERE user_id=?`)
    .run(username, display_name, role.role_id, hash, usingDefault ? 1 : 0, id);
  // 审计：不记录密码/哈希
  require('../services/auditLog').writeLog(req, {
    table: 'users', module: '系统/权限', action: 'update', targetId: id,
    before: { username: old.username, display_name: old.display_name, role_name: old.role_name },
    after: { username, display_name, role_name, password_reset_to_default: !b.password },
  });
  res.json({ ok: true, password_defaulted: !b.password });
});

// 删除用户（不能删除自己）
// ★ 高危操作：任何人（含超管）须在请求体带 opPassword='BEST' 才允许删除
router.delete('/:id', (req, res) => {
  const { checkOpPasscode } = require('../services/opPasscode');
  if (!checkOpPasscode((req.body || {}).opPassword)) {
    return res.status(403).json({ error: '删除用户需要输入正确的确认口令' });
  }
  const id = Number(req.params.id);
  if (id === req.user.user_id) return res.status(400).json({ error: '不能删除当前登录账号' });
  const before = db.prepare('SELECT user_id, username, display_name, role_id FROM users WHERE user_id=?').get(id);
  if (!before) return res.status(404).json({ error: '用户不存在' });
  // ★ 修复 F4：customers.owner_user_id / work_hours.owner_user_id 外键无级联，
  //   直接 DELETE 会抛 FOREIGN KEY constraint failed → 500。先查引用，友好拒绝并提示转移负责人。
  const refs = {
    customers: db.prepare('SELECT COUNT(*) c FROM customers WHERE owner_user_id=?').get(id).c,
    work_hours: db.prepare('SELECT COUNT(*) c FROM work_hours WHERE owner_user_id=?').get(id).c,
  };
  if (refs.customers || refs.work_hours) {
    return res.status(409).json({
      error: '该用户仍负责业务数据，无法删除',
      detail: `名下客户 ${refs.customers} 条、工时 ${refs.work_hours} 条，请先在对应模块转移负责人后再删除`,
      refs,
    });
  }
  try {
    // ★ 回收站留档：整行快照（password_hash 为 bcrypt 单向哈希，且不通过列表 API 暴露，
    //   保留它是恢复后能原样登录的必要条件）
    const full = db.prepare('SELECT * FROM users WHERE user_id=?').get(id);
    require('../services/recycleService').archiveRows({
      req, module: '系统/权限', table: 'users', recordId: id,
      label: full.display_name || full.username || String(id),
      tables: [{ table: 'users', pk: 'user_id', rows: [full] }],
      note: '用户删除',
    });
    db.prepare('DELETE FROM users WHERE user_id=?').run(id);
  } catch (e) {
    if (/FOREIGN KEY/i.test(e.message)) {
      return res.status(409).json({ error: '该用户被其他业务数据引用，无法删除', detail: e.message });
    }
    throw e;
  }
  require('../services/auditLog').writeLog(req, {
    table: 'users', module: '系统/权限', action: 'delete', targetId: id,
    before, after: { deleted: true },
  });
  res.json({ ok: true });
});

module.exports = router;
