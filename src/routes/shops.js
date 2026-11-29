// 店铺管理（基础资料 → 店铺）：维护各平台店铺的账号/密码/链接等信息
// 权限：menuGate('shops') 把关访问；写操作（增/改/删）再加 roleGate（管理员/超管）
// ★ 密码 AES-256-GCM 加密入库；列表/详情永不返回明文，脱敏显示；明文仅在「查看密码」时按需解密。
const express = require('express');
const router = express.Router();
const db = require('../db');
const { auth } = require('../middleware/auth');
const { menuGate, roleGate } = require('../middleware/rbac');
const { writeLog } = require('../services/auditLog');
const shopCrypto = require('../services/shopCrypto');

router.use(auth);
router.use(menuGate('shops'));

const MODULE = '系统/权限';
const TABLE = 'shops';
const FIELDS = ['platform', 'shop_name', 'account', 'contact', 'contact_phone', 'remark', 'link'];

function clean(v) { return v == null ? '' : String(v).trim(); }

// 列表：不返回 password_enc 明文，统一脱敏
router.get('/', (req, res) => {
  const q = clean(req.query.q);
  const where = [];
  const params = [];
  if (q) {
    where.push('(platform LIKE ? ESCAPE char(92) OR shop_name LIKE ? ESCAPE char(92) OR account LIKE ? ESCAPE char(92))');
    const like = '%' + q.replace(/[\\%_]/g, '\\$&') + '%';
    params.push(like, like, like);
  }
  const whereSql = where.length ? 'WHERE ' + where.join(' AND ') : '';
  const rows = db.prepare(
    `SELECT shop_id, platform, shop_name, account,
            CASE WHEN password_enc<>'' THEN '••••••' ELSE '' END AS password_masked,
            contact, contact_phone, remark, link, sort_order,
            last_enter_by, last_enter_at, created_at, updated_at
       FROM shops ${whereSql}
      ORDER BY sort_order, shop_id`
  ).all(...params);
  // ★ 2026-11-29 分页标准化：支持 page/pageSize（默认 20，上限 1000），返回 total/pages；
  //   不传分页参数时保持旧全量行为（page=1&pageSize=all 兼容）
  const pageSizeRaw = req.query.pageSize;
  const pageSize = pageSizeRaw === 'all' ? rows.length
    : Math.min(1000, Math.max(1, Number(pageSizeRaw) || 20));
  const page = Math.max(1, Number(req.query.page) || 1);
  const total = rows.length;
  const paged = pageSizeRaw === 'all' || total === 0 ? rows
    : rows.slice((page - 1) * pageSize, page * pageSize);
  res.json({ data: paged, total, page, pages: Math.max(1, Math.ceil(total / pageSize)) });
});

// 进入记录：谁点了「进入」（★ 2026-11-24 需求：平台登录态存浏览器 Cookie 与 ERP 账号无关，
// 记录每次进入者，让下一个人知道上次是谁进入的，防止误认登录态。auth+menuGate 已把关。）
router.post('/:id/enter', (req, res) => {
  const id = req.params.id;
  const row = db.prepare('SELECT shop_id FROM shops WHERE shop_id=?').get(id);
  if (!row) return res.status(404).json({ error: '店铺不存在' });
  const by = (req.user.display_name || req.user.username || '').trim();
  db.prepare(
    `UPDATE shops SET last_enter_by=?, last_enter_by_id=?, last_enter_at=datetime('now','localtime')
      WHERE shop_id=?`
  ).run(by, req.user.user_id, id);
  res.json({ ok: true, last_enter_by: by, last_enter_at: db.prepare('SELECT last_enter_at FROM shops WHERE shop_id=?').get(id).last_enter_at });
});

// ★ 2026-11-24 登录隔离进入：把店铺信息+解密账密转发给本机店铺助手（127.0.0.1:17777），
// 助手为每个店铺维护独立 Chrome 配置目录（独立 Cookie），点哪个店就是哪个账号的登录态。
// 安全：助手只监听本机回环；账密仅经 localhost 转发，不落日志。
const ASSISTANT_URL = process.env.ERP_SHOP_ASSISTANT_URL || 'http://127.0.0.1:17777';
function assistantFetch(pathname, payload, timeoutMs = 120000) {
  // Node 18+ 自带全局 fetch；超时用 AbortController
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  return fetch(ASSISTANT_URL + pathname, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal: ctl.signal,
  }).finally(() => clearTimeout(t));
}

router.post('/:id/launch', async (req, res) => {
  const id = req.params.id;
  const row = db.prepare('SELECT * FROM shops WHERE shop_id=?').get(id);
  if (!row) return res.status(404).json({ error: '店铺不存在' });
  if (!row.link) return res.status(400).json({ error: '店铺未填写链接，请先到「编辑」补充' });

  // 登记进入记录（与 /enter 一致，方便统计）
  const by = (req.user.display_name || req.user.username || '').trim();
  db.prepare(
    `UPDATE shops SET last_enter_by=?, last_enter_by_id=?, last_enter_at=datetime('now','localtime')
      WHERE shop_id=?`
  ).run(by, req.user.user_id, id);

  const password = shopCrypto.decrypt(row.password_enc);
  try {
    const r = await assistantFetch('/open', {
      shopId: String(row.shop_id),
      shopName: row.shop_name,
      account: row.account || '',
      password,
      link: row.link,
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok || data.ok === false) {
      return res.status(502).json({ error: '店铺助手响应异常：' + (data.error || ('HTTP ' + r.status)) });
    }
    res.json({ ok: true, reused: !!data.reused, assistant: true });
  } catch (e) {
    const msg = e.name === 'AbortError' ? '助手响应超时' : (e.cause && e.cause.code === 'ECONNREFUSED'
      ? '未检测到本机店铺助手（未安装或未启动）'
      : '助手连接失败: ' + e.message);
    res.status(502).json({ error: msg });
  }
});

// 详情：含密码明文（仅管理员/超管、用于编辑回填与「查看密码」）
router.get('/:id', roleGate('管理员', '超级管理员'), (req, res) => {
  const row = db.prepare('SELECT * FROM shops WHERE shop_id=?').get(req.params.id);
  if (!row) return res.status(404).json({ error: '店铺不存在' });
  res.json({
    ...row,
    password: shopCrypto.decrypt(row.password_enc),
  });
});

// 新增
router.post('/', roleGate('管理员', '超级管理员'), (req, res) => {
  const b = req.body || {};
  const vals = {};
  for (const f of FIELDS) vals[f] = clean(b[f]);
  if (!vals.shop_name) return res.status(400).json({ error: '店铺名称必填' });
  const passwordEnc = shopCrypto.encrypt(clean(b.password));
  const info = db.prepare(
    `INSERT INTO shops (platform, shop_name, account, password_enc, contact, contact_phone, remark, link, sort_order)
     VALUES (?,?,?,?,?,?,?,?,?)`
  ).run(vals.platform, vals.shop_name, vals.account, passwordEnc, vals.contact,
        vals.contact_phone, vals.remark, vals.link, Number(b.sort_order) || 0);
  writeLog(req, { table: TABLE, module: MODULE, action: 'create', targetId: info.lastInsertRowid, after: vals });
  res.json({ ok: true, shop_id: info.lastInsertRowid });
});

// 修改
router.put('/:id', roleGate('管理员', '超级管理员'), (req, res) => {
  const id = req.params.id;
  const old = db.prepare('SELECT * FROM shops WHERE shop_id=?').get(id);
  if (!old) return res.status(404).json({ error: '店铺不存在' });
  const b = req.body || {};
  const vals = {};
  for (const f of FIELDS) vals[f] = clean(b[f]);
  if (!vals.shop_name) return res.status(400).json({ error: '店铺名称必填' });
  // 密码留空 = 不改动；否则覆盖
  const passwordEnc = b.password === undefined || b.password === null || String(b.password) === ''
    ? old.password_enc
    : shopCrypto.encrypt(clean(b.password));
  db.prepare(
    `UPDATE shops SET platform=?, shop_name=?, account=?, password_enc=?, contact=?, contact_phone=?,
            remark=?, link=?, sort_order=?, updated_at=datetime('now','localtime')
      WHERE shop_id=?`
  ).run(vals.platform, vals.shop_name, vals.account, passwordEnc, vals.contact,
        vals.contact_phone, vals.remark, vals.link, Number(b.sort_order) || 0, id);
  writeLog(req, { table: TABLE, module: MODULE, action: 'update', targetId: id, before: old, after: vals });
  res.json({ ok: true });
});

// 删除
router.delete('/:id', roleGate('管理员', '超级管理员'), (req, res) => {
  const id = req.params.id;
  const old = db.prepare('SELECT * FROM shops WHERE shop_id=?').get(id);
  if (!old) return res.status(404).json({ error: '店铺不存在' });
  // ★ 回收站留档：先存整行快照，再物理删除
  require('../services/recycleService').archiveRows({
    req, module: MODULE, table: TABLE, recordId: id,
    label: old.shop_name || String(id),
    tables: [{ table: TABLE, pk: 'shop_id', rows: [old] }],
    note: '店铺删除',
  });
  db.prepare('DELETE FROM shops WHERE shop_id=?').run(id);
  writeLog(req, { table: TABLE, module: MODULE, action: 'delete', targetId: id, before: old });
  res.json({ ok: true });
});

module.exports = router;
