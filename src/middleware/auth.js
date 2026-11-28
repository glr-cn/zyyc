// JWT 鉴权中间件（RBAC：每次请求按 role_id 查库刷新角色字段，权限变更即时生效）
const jwt = require('jsonwebtoken');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// 仅鉴权时按 role_id 补全角色字段（role_name/role_code/data_scope/is_readonly）。
//
// 【重要】数据库路径必须与 src/db/index.js 完全一致，否则会出现「鉴权读 A 库、业务读 B 库」
// 的数据分裂（线上曾因此查不到角色）。这里直接复用主业务连接：
//   - 单一连接：避免同一库文件另开连接（wasm 驱动下多连接互不可见，会读到旧角色）；
//   - 每次请求实时查询，角色/权限变更立即生效。
const db = require('../db');
const SQLITE_BUSY_RETRY_MS = [5, 15, 45, 135]; // 指数退避重试
function roleOf(roleId) {
  let lastErr = null;
  for (let attempt = 0; attempt <= SQLITE_BUSY_RETRY_MS.length; attempt++) {
    try {
      return db.prepare('SELECT role_id, role_code, role_name, data_scope, is_readonly FROM roles WHERE role_id=?').get(roleId) || null;
    } catch (e) {
      lastErr = e;
      // SQLITE_BUSY / SQLITE_LOCKED 才重试（WAL 锁竞争）
      const msg = (e.message || '').toLowerCase();
      if ((msg.includes('busy') || msg.includes('locked')) && attempt < SQLITE_BUSY_RETRY_MS.length) {
        // 由于 roleOf 是同步函数（better-sqlite3 无 await），
        // 重试这里做不了真 sleep；但 db 连接已设 PRAGMA busy_timeout=10s，
        // 正常情况下单次 prepare().get() 就会等 busy_timeout 时间而非立即抛，
        // 所以这个 retry 是保险网——busy_timeout 到期仍抛时多试几次。
        // 注意：auth 中间件里 roleOf 下方还有一次 `if (!role)` 判定，
        // 本函数 return null 才会走到那里，抛异常会被 auth.js L101 catch 吞。
        continue;
      }
      // 非 BUSY 异常 → 直接 return null（让 auth 中间件走 L89 "角色不存在" 路径）
      return null;
    }
  }
  return null; // 所有重试耗尽
}

// 兼容旧调用（测试脚本会在收尾时调用）：角色读取已复用主连接，无需单独释放
function closeRoleDb() { /* no-op */ }

// 安全加固（公网发布前置）：
//   1) 优先读环境变量 ERP_JWT_SECRET（发布/运维可显式注入）；
//   2) 否则读随源码一起发布的根目录 jwt.secret（不在 public/ 下，HTTP 不可访问）。
//      必须随包预置：沙箱可能按请求解压源码，若运行时才随机生成，多实例密钥不一致，
//      会出现「登录成功但后续所有请求 401」。
//   3) 【新增·2026-11-16】包内 jwt.secret 缺失或读不到时，改用「代码包之外的持久目录」
//      ~/.light-erp-data/jwt.secret —— 与数据库同思路：落包外才能跨实例、跨发布保持一致。
//      线上实测症状：登录接口能签发 token，但后续业务请求一律 401「登录已过期」，
//      即签发与校验用了不同密钥（每实例随机）。持久目录可消除该分裂。
//   4) 全部不可用时才退回进程内随机值（极端只读文件系统）。
const SECRET_FILE = path.join(__dirname, '..', '..', 'jwt.secret');
function persistSecretFile() {
  // 与 dbPath.persistDir() 保持一致：包外持久目录
  const dir = path.join(require('os').homedir(), '.light-erp-data');
  try { fs.mkdirSync(dir, { recursive: true }); } catch (e) { /* ignore */ }
  return path.join(dir, 'jwt.secret');
}
let SECRET_SOURCE = 'random';
// ★ 修复 S-H1：公开占位密钥检测。仅告警不拒绝启动——线上 GUI 部署并不读 docker-compose，
//   其密钥来自包外持久目录，强行拒绝会锁死已有线上实例。真正的强制生效放在 compose 配置层（必填变量）。
const PLACEHOLDER_SECRETS = /^(please-change-me|change-me|changeme|your[_-]?secret|secret|test[_-]?secret)/i;
function resolveSecret() {
  if (process.env.ERP_JWT_SECRET) {
    const s = process.env.ERP_JWT_SECRET;
    if (PLACEHOLDER_SECRETS.test(s) || s.length < 32) {
      console.error('[security][CRITICAL] ERP_JWT_SECRET 是公开占位值或长度 < 32，任何人都可伪造超管 token！请立即设置强随机密钥（openssl rand -hex 48）。');
    }
    SECRET_SOURCE = 'env'; return s;
  }
  // 2) 包内预置密钥
  try {
    if (fs.existsSync(SECRET_FILE)) {
      const s = fs.readFileSync(SECRET_FILE, 'utf8').trim();
      if (s) { SECRET_SOURCE = 'package'; return s; }
    }
  } catch (e) { /* 落到持久目录 */ }
  // 3) 包外持久目录（跨实例/跨发布一致）
  try {
    const pf = persistSecretFile();
    if (fs.existsSync(pf)) {
      const s = fs.readFileSync(pf, 'utf8').trim();
      if (s) { SECRET_SOURCE = 'persist'; return s; }
    }
    const gen = crypto.randomBytes(48).toString('hex');
    fs.writeFileSync(pf, gen, { mode: 0o600 });
    SECRET_SOURCE = 'persist';
    return gen;
  } catch (e) { /* 落到随机值 */ }
  // 4) 兜底：进程内随机（重启即失效，多实例必然不一致）
  SECRET_SOURCE = 'random';
  return crypto.randomBytes(48).toString('hex');
}
const SECRET = resolveSecret();

// ★ 修复 B6：生产环境拒绝弱/占位 JWT 密钥（否则任何人可伪造超管 token）。
//   范围严格限定，避免误伤：
//     - 仅 NODE_ENV=production 且非 ERP_LOCAL_DEV=1 时强制；
//     - 包内 jwt.secret 是运维预置的 96 位强随机值，线上 env 亦为强值，不受影响；
//     - 本地开发/测试（未设 NODE_ENV 或显式本地开发）保持原行为；
//     - 极端场景需临时放行可用 ERP_ALLOW_WEAK_JWT=1（会在启动日志醒目告警）。
function enforceStrongSecret() {
  const isProd = process.env.NODE_ENV === 'production' && process.env.ERP_LOCAL_DEV !== '1';
  if (!isProd || process.env.ERP_ALLOW_WEAK_JWT === '1') return;
  const weak = PLACEHOLDER_SECRETS.test(SECRET) || SECRET.length < 32 || SECRET_SOURCE === 'random';
  if (weak) {
    throw new Error(
      `[security][FATAL] 生产环境检测到弱/占位/随机 JWT 密钥（来源=${SECRET_SOURCE}，长度=${SECRET.length}）。` +
      '请设置 ERP_JWT_SECRET 为强随机值（openssl rand -hex 48）后重启。' +
      '如确需在受控环境临时放行，设置 ERP_ALLOW_WEAK_JWT=1（不推荐）。'
    );
  }
  console.log(`[security] JWT 密钥校验通过（来源=${SECRET_SOURCE}，长度=${SECRET.length}）`);
}
enforceStrongSecret();

// ★ 2026-11-28 第三批：首登强制改密的「放行白名单」。
//   只允许这几个接口通过，其余 /api/* 一律 403，逼用户先把密码改掉。
//   ★ 静态资源（HTML/JS/CSS）不经过本中间件（只在各 /api 路由上挂载），
//     因此页面能正常加载，不会出现「白屏」。
const MUST_CHANGE_PWD_ALLOW = [
  '/api/auth/me',              // 前端需要它拿到用户信息（含 must_change_password）
  '/api/auth/change-password', // 改密本身
  '/api/auth/login',           // 理论上不走 auth，但列出以防未来复用
];

function auth(req, res, next) {
  // 托管平台网关会覆盖 Authorization 头（注入自身内部令牌），
  // 因此业务令牌优先走自定义头 X-ERP-Token；同时兼容本地开发与旧客户端。
  const custom = req.headers['x-erp-token'];
  const legacy = req.headers.authorization || '';
  let token = null;
  if (custom) {
    const c = String(custom);
    token = c.startsWith('Bearer ') ? c.slice(7) : c;
  } else if (legacy.startsWith('Bearer ')) {
    token = legacy.slice(7);
  }
  if (!token) return res.status(401).json({ error: '未登录' });
  try {
    const payload = jwt.verify(token, SECRET);
    // 按 role_id 实时刷新角色字段：管理员改权限/改角色后无需用户重登
    const role = roleOf(payload.role_id);
    // ★ 修复 S10：角色被删/查库异常时原逻辑降级为 data_scope='all'+非只读，等于越权提权。
    //   改为直接拒绝令牌，要求重新登录，杜绝无角色令牌获得全局数据权限。
    if (!role) return res.status(401).json({ error: '角色不存在或已失效，请重新登录' });
    req.user = {
      user_id: payload.user_id,
      username: payload.username,
      display_name: payload.display_name,
      role_id: payload.role_id,
      role: role.role_name,
      role_code: role.role_code,
      data_scope: role.data_scope,
      is_readonly: role.is_readonly,
    };

    // ★ 2026-11-28 第三批：首登强制改密拦截。
    //   仅当 must_change_password=1 时生效；默认 0 → 存量用户行为完全不变。
    //   用 originalUrl（含挂载前缀）判断白名单，避免各路由 mount 路径不同导致漏判。
    //   OPTIONS 预检放行，否则跨域预检失败会让前端连错误都看不到。
    const url = String(req.originalUrl || req.url || '');
    const isAllowlisted = MUST_CHANGE_PWD_ALLOW.some((p) => url === p || url.startsWith(p + '?'));
    if (req.method !== 'OPTIONS' && !isAllowlisted) {
      let must = 0;
      try {
        const row = db.prepare('SELECT must_change_password FROM users WHERE user_id=?').get(payload.user_id);
        must = row ? Number(row.must_change_password) || 0 : 0;
      } catch (e) {
        // 查询失败不阻断请求（列尚未迁移的极早期启动场景），按不需要改密处理
        must = 0;
      }
      if (must === 1) {
        return res.status(403).json({
          error: '请先修改初始密码后再使用系统',
          code: 'MUST_CHANGE_PASSWORD',
        });
      }
    }
    next();
  } catch (e) {
    return res.status(401).json({ error: '登录已过期，请重新登录' });
  }
}

module.exports = { auth, SECRET, closeRoleDb, secretSource: () => SECRET_SOURCE };
