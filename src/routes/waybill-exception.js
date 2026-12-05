// ============================================================================
// 面单异常 · 路由（2026-11-30）
// 三角色协作实时表格：客服导入 / 仓库录入 / 退货登记
// 业务唯一键：快递单号（幂等 upsert）
// ============================================================================

const express = require('express');
const router = express.Router();
const db = require('../db');
const { auth } = require('../middleware/auth');
const { menuGate, readonlyGate, superAdminOnly } = require('../middleware/rbac');
const { sendServerError } = require('../utils/errorResponse');
const multer = require('multer');
const svc = require('../services/waybillException');
const flow = require('../services/waybillExceptionFlow');
const { escLike } = require('../utils/likeEscape');

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 20 * 1024 * 1024 } });

router.use(auth);
// 父级降为纯分组（is_built=0，无授权），改用 4 个子入口任一授权即放行。
router.use(menuGate('waybill_exception'));
router.use(readonlyGate);

function actor(req) {
  const u = req.user || {};
  return { operator: u.name || u.username || u.real_name || '', role: (u.role_name || u.role || '') };
}
// 创建人信息（删除权限判定用）：user_id + 显示名
function creator(req) {
  const u = (req && req.user) || {};
  return {
    created_by_id: u.user_id != null ? Number(u.user_id) : 0,
    created_by: u.display_name || u.name || u.username || u.real_name || '',
  };
}
// 删除权限：超管可删全部；其他人只能删自己创建的（created_by_id 相同）
function canDelete(req, row) {
  if (!row) return false;
  const u = (req && req.user) || {};
  if (u.role_code === 'super_admin') return true;
  const uid = u.user_id != null ? Number(u.user_id) : null;
  return uid != null && Number(row.created_by_id) === uid;
}
function nowStr() {
  return new Date().toLocaleString('sv-SE', { hour12: false }).replace('T', ' ').slice(0, 19);
}

// ============================================================================
// 静态路径（必须在 /:id 之前）
// ============================================================================

// 当前状态标卡 → SQL 条件（状态白名单防注入；done 按 finished_at 非空，与流程终态名解耦）
const STATUS_CARDS = {
  // 自提优先于其它卡：其余卡一律排除 exception_reason='自提'，与 flow.cardOf 口径一致。
  pending: { sql: `(status='待仓库核实' AND (exception_reason='' OR exception_reason IS NULL OR exception_reason<>'自提'))`, params: [] },
  inbound: { sql: `(status='仓内拦截处理中' AND (exception_reason='' OR exception_reason IS NULL OR exception_reason<>'自提'))`, params: [] },
  // 2026-12-05：跟踪路由标卡只显示需跟踪路由；其它两种状态留在库里但不在此卡显示
  tracking: { sql: `(status='需跟踪路由' AND (exception_reason='' OR exception_reason IS NULL OR exception_reason<>'自提'))`, params: [] },
  // 自提：初步核实状态=自提（优先于 done，代表无需再查看）
  ziti: { sql: `exception_reason='自提'`, params: [] },
  done: { sql: `(finished_at<>'' AND finished_at IS NOT NULL AND (exception_reason='' OR exception_reason IS NULL OR exception_reason<>'自提'))`, params: [] },
};

// ---------- 表头筛选（RevoGrid MultiFilterItem → SQL，白名单 + 参数化防注入） ----------
// 列白名单：前端 PROPS（20 列）与数据库字段一一对应；unknown 列直接忽略。
const FILTER_COLUMNS = {
  waybill_no: 'waybill_no', ship_time: 'ship_time', customer: 'customer', warehouse: 'warehouse',
  carrier: 'carrier', delivery_status: 'delivery_status', exception_type: 'exception_type',
  exception_reason: 'exception_reason', registered_at: 'registered_at', status: 'status',
  // remaining_text 是 SLA 计算列，库中无此字段；用预警卡片按 sla_level 过滤，不开放表头筛选
  inbound_no: 'inbound_no', reship_no: 'reship_no', secondary_review_status: 'secondary_review_status',
  return_reg_no: 'return_reg_no', sign_status: 'sign_status', return_sign_status: 'return_sign_status',
  sign_time: 'sign_time', finished_at: 'finished_at', remark: 'remark', updated_at: 'updated_at', operator: 'operator',
};
// RevoGrid 过滤类型 → SQL 条件。value 全部走 ? 占位符，杜绝注入。
const FILTER_TYPES = {
  // Excel 式值勾选：一列多选 → IN (?,?,...)。value 是字符串数组，全部参数化；空数组不过滤。
  in: (c) => {
    return (v) => {
      const vals = Array.isArray(v) ? v : [v];
      if (!vals.length) return null;
      return [`${c} IN (${vals.map(() => '?').join(',')})`, () => vals.slice()];
    };
  },
  eq: (c) => [`${c}=?`, (v) => [v]],
  notEq: (c) => [`(${c} IS NULL OR ${c}<>?)`, (v) => [v]],
  begins: (c) => [`${c} LIKE ? ESCAPE char(92)`, (v) => [`${escLike(v)}%`]],
  contains: (c) => [`${c} LIKE ? ESCAPE char(92)`, (v) => [`%${escLike(v)}%`]],
  notContains: (c) => [`(${c} IS NULL OR ${c} NOT LIKE ? ESCAPE char(92))`, (v) => [`%${escLike(v)}%`]],
  empty: (c) => [`(${c} IS NULL OR ${c}='')`, () => []],
  notEmpty: (c) => [`(${c} IS NOT NULL AND ${c}<>'')`, () => []],
  eqN: (c) => [`CAST(${c} AS REAL)=?`, (v) => [Number(v) || 0]],
  neqN: (c) => [`CAST(${c} AS REAL)<>?`, (v) => [Number(v) || 0]],
  gt: (c) => [`CAST(${c} AS REAL)>?`, (v) => [Number(v) || 0]],
  gte: (c) => [`CAST(${c} AS REAL)>=?`, (v) => [Number(v) || 0]],
  lt: (c) => [`CAST(${c} AS REAL)<?`, (v) => [Number(v) || 0]],
  lte: (c) => [`CAST(${c} AS REAL)<=?`, (v) => [Number(v) || 0]],
};
/**
 * 把 RevoGrid MultiFilterItem 转成 {sql, params}。
 * 结构：{ prop: [{type, value, relation?: 'and'|'or'}, ...] }（面板可加多条 eq + 切 or）。
 * 同一列内相邻的 and 条件合并为 AND；relation='or' 收尾则该组用 OR 拼接；列与列之间恒为 AND。
 */
function buildFilterWhere(filters) {
  if (!filters || typeof filters !== 'object') return { sql: '', params: [] };
  const chunks = [], params = [];
  Object.keys(filters).forEach(prop => {
    const col = FILTER_COLUMNS[prop];
    const items = Array.isArray(filters[prop]) ? filters[prop] : [];
    if (!col || !items.length) return;
    const group = [];
    items.forEach((item, i) => {
      if (!item || !FILTER_TYPES[item.type]) return;
      const make = FILTER_TYPES[item.type](col);
      // 'in' 返回 bind 工厂（参数为 values 数组），其余类型返回 [sql, bind]
      const built = typeof make === 'function' ? make(item.value) : make;
      if (!built) return;
      const [sql, bind] = built;
      const vals = bind(item.value);
      const relation = i === items.length - 1 ? 'AND' : (item.relation === 'or' ? 'OR' : 'AND');
      group.push({ sql, vals, relation });
    });
    if (!group.length) return;
    let expr = '', parts = [];
    group.forEach((g, i) => {
      expr += (i ? ' ' + group[i - 1].relation + ' ' : '') + g.sql;
      params.push(...g.vals);
    });
    chunks.push('(' + expr + ')');
  });
  return { sql: chunks.length ? ' AND ' + chunks.map(c => c).join(' AND ') : '', params };
}
function parseFilters(req) {
  if (!req.query.filters) return {};
  try {
    const v = JSON.parse(String(req.query.filters));
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  } catch (_) { return {}; }
}

// ---------- 列表筛选条件公共构造（list / export / summary 复用） ----------
function buildWhere(query, filters, opts = {}) {
  const { keyword, status, role, tab, sla, doneToday, card, dateFrom, dateTo } = query;
  let where = 'WHERE 1=1', params = [];
  // 日期查询：按发货时间 ship_time（内部统一 YYYY-MM-DD HH:MM:SS），起止日期含端点。
  const reDate = /^\d{4}-\d{2}-\d{2}$/;
  if (typeof dateFrom === 'string' && reDate.test(dateFrom)) { where += ` AND substr(ship_time,1,10)>=?`; params.push(dateFrom); }
  if (typeof dateTo === 'string' && reDate.test(dateTo)) { where += ` AND substr(ship_time,1,10)<=?`; params.push(dateTo); }
  // 当前状态标卡（与 sla/filters/view AND 叠加）；opts.ignoreCard 用于角标统计忽略自身
  if (!opts.ignoreCard) {
    const c = STATUS_CARDS[String(card || '')];
    if (c) { where += ` AND (${c.sql})`; params.push(...c.params); }
  }
  // 状态筛选：__empty__ 表示只查状态为空的新录入行
  if (status === '__empty__') { where += ` AND (status='' OR status IS NULL)`; }
  else if (status) { where += ' AND status=?'; params.push(status); }
  if (keyword) {
    // 多单号：逗号/中文逗号/分号/空白/换行拆分 → 按快递单号 IN 精确匹配（Excel 整列粘贴场景）。
    // 单关键词仍走原多列模糊匹配（客户/仓库/快递公司/入库单号等）。
    const nos = String(keyword).trim().split(/[,，;；\s\n\t]+/).filter(Boolean);
    if (nos.length > 1) {
      where += ` AND waybill_no IN (${nos.map(() => '?').join(',')})`;
      params.push(...nos);
    } else {
      where += ` AND (waybill_no LIKE ? ESCAPE char(92) OR customer LIKE ? ESCAPE char(92)
        OR warehouse LIKE ? ESCAPE char(92) OR carrier LIKE ? ESCAPE char(92)
        OR inbound_no LIKE ? ESCAPE char(92) OR return_reg_no LIKE ? ESCAPE char(92)
        OR reship_no LIKE ? ESCAPE char(92))`;
      const k = `%${escLike(keyword)}%`;
      params.push(k, k, k, k, k, k, k);
    }
  }
  // 角色视图只控制「字段可编辑权限」，不再按 pending_wh 过滤记录：
  // 新流程由显式状态驱动，客服需要看到自己登记的待核实单、以及处理中/已完结的单（填入库单号/补发单号闭环）。
  // 旧版 `if (role === 'cs') where += ' AND pending_wh=1'` 会把 set_reason 置 pending_wh=0 的记录全部隐藏，
  // 导致「导入/粘贴成功但列表为空」。记录范围统一由「报表 Tab（tab）+ SLA 卡片（sla）」筛选。
  // 报表 Tab：tracking=持续跟踪（未完结），done=已完结
  if (tab === 'tracking') {
    where += ` AND (finished_at='' OR finished_at IS NULL)`;
  } else if (tab === 'done') {
    where += ` AND finished_at<>'' AND finished_at IS NOT NULL`;
    if (doneToday === '1') where += ` AND substr(finished_at,1,10)=date('now','localtime')`;
  }
  // SLA 卡片过滤：warning=剩余≤24h未完结，overdue=超时未完结
  if (sla === 'warning' || sla === 'overdue') {
    const hours = sla === 'warning' ? 24 : 0;
    if (sla === 'overdue') {
      where += ` AND (finished_at='' OR finished_at IS NULL) AND sla_start_at<>''
        AND datetime(sla_start_at, '+' || (CASE WHEN COALESCE(sla_days,0)>0 THEN COALESCE(sla_days,0)*24 WHEN exception_reason='仓内拦截' THEN 72 WHEN exception_reason='仓外拦截' THEN 168 WHEN exception_reason='虚假路由' THEN 168 WHEN exception_reason='已揽收' THEN 168 ELSE 0 END) || ' hours') < datetime('now','localtime')`;
    } else {
      where += ` AND (finished_at='' OR finished_at IS NULL) AND sla_start_at<>''
        AND datetime(sla_start_at, '+' || (CASE WHEN COALESCE(sla_days,0)>0 THEN COALESCE(sla_days,0)*24 WHEN exception_reason='仓内拦截' THEN 72 WHEN exception_reason='仓外拦截' THEN 168 WHEN exception_reason='虚假路由' THEN 168 WHEN exception_reason='已揽收' THEN 168 ELSE 0 END) || ' hours') >= datetime('now','localtime')
        AND datetime(sla_start_at, '+' || (CASE WHEN COALESCE(sla_days,0)>0 THEN COALESCE(sla_days,0)*24 WHEN exception_reason='仓内拦截' THEN 72 WHEN exception_reason='仓外拦截' THEN 168 WHEN exception_reason='虚假路由' THEN 168 WHEN exception_reason='已揽收' THEN 168 ELSE 0 END) || ' hours') <= datetime('now','localtime','+24 hours')`;
    }
  }
  const f = buildFilterWhere(filters);
  where += f.sql;
  params.push(...f.params);
  return { where, params };
}

// GET /list —— 筛选/排序/分页；支持 tab/sla 卡片联动过滤
router.get('/list', (req, res) => {
  try {
    const page = Math.max(1, Number(req.query.page) || 1);
    const pageSize = Math.min(5000, Math.max(1, Number(req.query.pageSize) || 5000));
    const sort = String(req.query.sort || 'id');
    const order = String(req.query.order || 'ASC').toUpperCase() === 'DESC' ? 'DESC' : 'ASC';
    const sortable = ['ship_time', 'customer', 'warehouse', 'carrier', 'waybill_no', 'inbound_no', 'status',
      'updated_at', 'id', 'registered_at', 'sla_start_at', 'finished_at', 'exception_type', 'exception_reason'];
    const sortCol = sortable.includes(sort) ? sort : 'id';
    const { where, params } = buildWhere(req.query, parseFilters(req));

    const { cnt } = db.prepare(`SELECT COUNT(*) AS cnt FROM waybill_exception ${where}`).get(...params);
    const rows = db.prepare(
      `SELECT * FROM waybill_exception ${where} ORDER BY ${sortCol} ${order}, id DESC LIMIT ? OFFSET ?`
    ).all(...params, pageSize, (page - 1) * pageSize);
    const now = Date.now();
    res.json({
      rows: rows.map((r) => Object.assign(flow.withSla(r, now), {
        can_delete: canDelete(req, r),
        // 展示格式 YYYY/MM/DD HH:MM:SS（存储仍为横杠格式，SLA/统计口径不变）
        ship_time: svc.formatDateTime(r.ship_time),
        registered_at: svc.formatDateTime(r.registered_at),
        sign_time: svc.formatDateTime(r.sign_time),
      })),
      total: cnt, page, pageSize,
    });
  } catch (e) { sendServerError(res, e); }
});

// 汇总口径：KPI 数字按当前条件；状态标卡角标忽略 card 自身、保留其余筛选。
function summaryResponse(query, filters, now = Date.now()) {
  const { where, params } = buildWhere(query, filters);
  const rows = db.prepare(`SELECT * FROM waybill_exception ${where}`).all(...params);
  const out = flow.getSummary(db, now, null, rows);
  const base = buildWhere(query, filters, { ignoreCard: true });
  const cardRows = db.prepare(`SELECT status, finished_at, exception_reason FROM waybill_exception ${base.where}`).all(...base.params);
  const counts = { all: cardRows.length, pending: 0, inbound: 0, tracking: 0, ziti: 0, done: 0 };
  for (const r of cardRows) {
    const c = flow.cardOf(r);
    if (c) counts[c]++;
  }
  out.cards = counts;
  return out;
}

// GET /summary —— 4 张预警 KPI + 5 张状态标卡角标（与 /list 同一 SLA 口径 + 表头筛选）
router.get('/summary', (req, res) => {
  try { res.json(summaryResponse(req.query, parseFilters(req))); }
  catch (e) { sendServerError(res, e); }
});

// POST /action —— 显式流转动作（register/set_reason/fill_inbound/fill_reship/return_register）
router.post('/action', (req, res) => {
  try {
    const { waybill_no, action, payload, _role } = req.body || {};
    const { operator, role: userRole } = actor(req);
    // 与 batch-upsert 一致：前端视图角色（客服/仓库/退货）决定动作权限白名单
    const role = String(_role || '').trim() || userRole;
    if (!flow.PATCH_FIELDS[role]) return res.status(400).json({ error: '未知角色：' + role });
    const r = flow.applyFlowAction(db, waybill_no, action, payload, { operator, role, ...creator(req) });
    res.json({ ok: true, ...r });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// GET /poll —— 实时刷新：返回上次 since 之后有变更的记录（签名比对）
router.get('/poll', (req, res) => {
  try {
    const since = String(req.query.since || '');
    const where = since ? 'WHERE updated_at > ?' : '';
    const params = since ? [since] : [];
    const limit = 500;
    const rows = db.prepare(
      `SELECT * FROM waybill_exception ${where} ORDER BY updated_at ASC LIMIT ?`
    ).all(...params, limit);
    const maxUpdated = db.prepare('SELECT MAX(updated_at) AS m FROM waybill_exception').get().m || '';
    const now = Date.now();
    // 轮询摘要与列表/看板同一筛选口径（行数据仍按 since 返回，前端全量重拉时带筛选）
    const summary = summaryResponse(req.query, parseFilters(req), now);
    res.json({ rows: rows.map((r) => Object.assign(flow.withSla(r, now), {
      sign_time: svc.formatDateTime(r.sign_time),
    })), since: maxUpdated, summary });
  } catch (e) { sendServerError(res, e); }
});

// 当前筛选条件下的全量 Excel（导出与「按标卡下载数据模板」共用）
// props：按页面可见列顺序导出（待仓库核实卡等），null=全部列。
const CARD_EXPORT_PROPS = {
  pending: ['waybill_no', 'ship_time', 'customer', 'warehouse', 'carrier', 'delivery_status',
    'exception_reason', 'registered_at', 'status'],
  inbound: ['waybill_no', 'ship_time', 'customer', 'warehouse', 'carrier', 'delivery_status',
    'inbound_no', 'exception_reason', 'registered_at', 'status'],
  tracking: ['waybill_no', 'ship_time', 'customer', 'warehouse', 'carrier', 'delivery_status',
    'exception_reason', 'sign_time', 'registered_at', 'secondary_review_status', 'status'],
};
const CARD_LABELS = { pending: '待仓库核实', inbound: '拦截件', tracking: '跟踪路由', ziti: '自提', done: '已完结' };
async function filteredExportBuffer(query, label, visibleProps = null) {
  const { where, params } = buildWhere(query, parseFilters({ query }), { ignoreCard: false });
  const rows = db.prepare(`SELECT * FROM waybill_exception ${where} ORDER BY id ASC`).all(...params);
  const now = Date.now();
  const buf = await svc.buildExportBuffer(rows.map((r) => Object.assign(flow.withSla(r, now), {
    ship_time: svc.formatDateTime(r.ship_time),
    registered_at: svc.formatDateTime(r.registered_at),
    sign_time: svc.formatDateTime(r.sign_time),
  })), visibleProps);
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  // 文件名按「功能-日期-单量」命名，例：待仓库核实-20261203-6单.xlsx
  const ymd = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}`;
  const fname = `${label || '全部'}-${ymd}-${rows.length}单.xlsx`;
  return { buf, fname };
}

function sendExcel(res, buf, fname) {
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  // 中文文件名必须用标准 filename*=UTF-8''，否则浏览器把 percent 编码当字面显示成乱码。
  // filename= 仅留 ASCII 兜底（老浏览器）。
  const ascii = fname.replace(/[^\x20-\x7E]/g, '_').replace(/"/g, '');
  res.setHeader('Content-Disposition', `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(fname)}`);
  res.send(buf);
}

// GET /export —— 导出 Excel（当前筛选条件全量）
router.get('/export', async (req, res) => {
  try {
    const card = String(req.query.card || '').trim();
    const { buf, fname } = await filteredExportBuffer(req.query, CARD_LABELS[card] || '全部', CARD_EXPORT_PROPS[card] || null);
    sendExcel(res, buf, fname);
  } catch (e) { sendServerError(res, e); }
});

// GET /template —— 导入模板
// mode=data：按当前视图筛选下载已有数据（改完再导入）；其余：原 7 列空模板
router.get('/template', async (req, res) => {
  try {
    if (String(req.query.mode || '').trim() === 'data') {
      const card = String(req.query.card || '').trim();
      const label = CARD_LABELS[card] || '全部';
      const { buf, fname } = await filteredExportBuffer(req.query, label, CARD_EXPORT_PROPS[card] || null);
      return sendExcel(res, buf, fname);
    }
    const buf = await svc.buildTemplateBuffer();
    sendExcel(res, buf, '面单异常导入模板.xlsx');
  } catch (e) { sendServerError(res, e); }
});

// GET /logs —— 留痕查询
router.get('/logs', (req, res) => {
  try {
    const waybillNo = String(req.query.waybill_no || '').trim();
    const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 100));
    const rows = waybillNo
      ? db.prepare('SELECT * FROM waybill_exception_log WHERE waybill_no=? ORDER BY id DESC LIMIT ?').all(waybillNo, limit)
      : db.prepare('SELECT * FROM waybill_exception_log ORDER BY id DESC LIMIT ?').all(limit);
    res.json({ rows });
  } catch (e) { sendServerError(res, e); }
});

// POST /import —— 客服导入“仓库发运”数据（幂等；匹配仓库已登记的“仓内拦截”则合并）
router.post('/import', upload.single('file'), (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: '请选择 Excel 文件' });
    const full = String(req.body && req.body.mode || '').trim() === 'full';
    const { items, skipped } = svc.parseImportExcel(req.file.buffer, full);
    if (full) {
      // 全列导入：按快递单号幂等更新业务列，动作按列推断（与 batch-upsert 同口径）
      const { operator } = actor(req);
      let created = 0, updated = 0, unchanged = 0;
      const errors = [];
      const editable = ['ship_time', 'customer', 'warehouse', 'carrier', 'delivery_status', 'exception_type',
        'exception_reason', 'inbound_no', 'reship_no', 'secondary_review_status', 'return_reg_no', 'return_sign_status', 'sign_time', 'remark'];
      for (const item of items) {
        try {
          const existing = db.prepare('SELECT * FROM waybill_exception WHERE waybill_no=?').get(item.waybill_no);
          // 只保留真正改动过的列：原样回传不得重置 SLA/完结时间（幂等导入核心）
          const raw = {};
          for (const k of editable) {
            if (!Object.prototype.hasOwnProperty.call(item, k)) continue;
            const v = String(item[k] || '').trim();
            if (!existing || String(existing[k] || '').trim() !== v) raw[k] = v;
          }
          if (existing && !Object.keys(raw).length) { unchanged++; continue; }
          // 动作只看「本次真正改动的列」：导出回传的原有值不得触发流转/重置 SLA
          let action = null;
          if (!existing && Object.prototype.hasOwnProperty.call(raw, 'exception_type') && raw.exception_type) action = 'register';
          else if (Object.prototype.hasOwnProperty.call(raw, 'exception_reason')) action = 'set_reason';
          else if (Object.prototype.hasOwnProperty.call(raw, 'inbound_no') && raw.inbound_no && existing
            && ['仓内拦截处理中', '虚假路由处理中'].includes(existing.status)) action = 'fill_inbound';
          else if (Object.prototype.hasOwnProperty.call(raw, 'reship_no') && raw.reship_no && existing
            && existing.status === '虚假路由处理中') action = 'fill_reship';
          else if (Object.prototype.hasOwnProperty.call(raw, 'sign_time') && raw.sign_time && existing
            && existing.status === '需跟踪路由') action = 'fill_sign';
          else if (Object.prototype.hasOwnProperty.call(raw, 'secondary_review_status') && raw.secondary_review_status === '拦截入库' && existing
            && existing.status === '需跟踪路由') action = 'secondary_inbound';
          else if (Object.prototype.hasOwnProperty.call(raw, 'secondary_review_status') && raw.secondary_review_status.startsWith('换单补发：') && existing
            && existing.status === '需跟踪路由') {
            action = 'secondary_reship';
            raw.reship_no = raw.secondary_review_status.slice('换单补发：'.length).trim();
          } else if (existing && existing.status === '仓外拦截处理中'
            && (Object.prototype.hasOwnProperty.call(raw, 'return_reg_no') || Object.prototype.hasOwnProperty.call(raw, 'return_sign_status'))) action = 'return_register';
          if (action) {
            const payload = { waybill_no: item.waybill_no, ...raw };
            const actionRole = { register: '客服', set_reason: '仓库', fill_inbound: '客服', fill_reship: '客服', fill_sign: '客服', secondary_inbound: '客服', secondary_reship: '客服', return_register: '退货' }[action];
            flow.applyFlowAction(db, item.waybill_no, action, payload, { operator, role: actionRole, ...creator(req) });
          } else {
            const payload = { waybill_no: item.waybill_no };
            for (const k of editable) if (Object.prototype.hasOwnProperty.call(raw, k)) payload[k] = raw[k];
            svc.upsert(db, { ...payload, ...(existing ? {} : { status: '' }) }, {
              role: '客服', operator, action: 'full_import', logFields: Object.keys(payload).filter((k) => k !== 'waybill_no'), ...creator(req),
            });
          }
          if (existing) updated++; else created++;
        } catch (e) { errors.push(item.waybill_no + '：' + e.message); }
      }
      return res.json({ ok: true, total: items.length, created, updated, unchanged, merged: 0, skipped: errors.length, errors });
    }
    const { operator, role } = actor(req);
    let created = 0, updated = 0, merged = 0;
    for (const item of items) {
      const existing = db.prepare('SELECT pending_wh, status FROM waybill_exception WHERE waybill_no=?').get(item.waybill_no);
      // 匹配仓库已登记且状态为“仓内拦截”→ 合并（pending_wh=0），补客服字段
      const matchedWh = existing && existing.pending_wh === 0 && existing.status === '仓内拦截';
      const data = {
        waybill_no: item.waybill_no,
        ship_time: item.ship_time,
        customer: item.customer || (existing ? undefined : ''),
        warehouse: item.warehouse || (existing ? undefined : ''),
        carrier: item.carrier || (existing ? undefined : ''),
        delivery_status: item.delivery_status || (existing ? undefined : ''),
        pending_wh: matchedWh ? 0 : (existing ? existing.pending_wh : 1),
      };
      // 客服导入状态不直接覆盖人工状态；新建写新流程初值「待仓库核实」
      data.status = '待仓库核实';
      // 历史导入行（旧词表「仓库发运」→calcStatus 推断为「仓内拦截」/「已揽收」）就地纠正，使子视图可见；
      // 已进入新流程的行（待仓库核实/仓内拦截处理中/...）不动，避免覆盖人工进度
      if (existing && !['', '仓内拦截', '已揽收', '仓库发运'].includes(String(existing.status || '').trim())) {
        delete data.status;
      }
      const r = svc.upsert(db, data, { role: '客服' || role, operator, action: 'import',
        logFields: ['ship_time', 'customer', 'warehouse', 'carrier', 'delivery_status', 'waybill_no'], ...creator(req) });
      if (r.created) created++; else updated++;
      if (matchedWh) merged++;
    }
    res.json({ ok: true, total: items.length, created, updated, merged, skipped });
  } catch (e) { sendServerError(res, e); }
});

// POST /warehouse-entry —— 仓库录入揽收时剔除的拦截单号（状态“仓内拦截”，pending_wh=0）
router.post('/warehouse-entry', (req, res) => {
  try {
    const { waybill_no, customer, warehouse, carrier, inbound_no, remark } = req.body || {};
    const no = String(waybill_no || '').trim();
    if (!no) return res.status(400).json({ error: '快递单号不能为空' });
    const { operator } = actor(req);
    const existing = db.prepare('SELECT * FROM waybill_exception WHERE waybill_no=?').get(no);
    const data = {
      waybill_no: no,
      customer: customer != null ? String(customer).trim() : (existing ? undefined : ''),
      warehouse: warehouse != null ? String(warehouse).trim() : (existing ? undefined : ''),
      carrier: carrier != null ? String(carrier).trim() : (existing ? undefined : ''),
      inbound_no: inbound_no != null ? String(inbound_no).trim() : (existing ? undefined : ''),
      pending_wh: 0, // 仓库已登记
      remark: remark != null ? String(remark).trim() : (existing ? undefined : ''),
    };
    if (!existing) data.status = '仓内拦截';
    const r = svc.upsert(db, data, { role: '仓库', operator, action: 'warehouse_entry',
      logFields: ['customer', 'warehouse', 'carrier', 'inbound_no', 'pending_wh'], ...creator(req) });
    res.json({ ok: true, ...r });
  } catch (e) { sendServerError(res, e); }
});

// POST /batch-upsert —— Excel 式批量粘贴录入（幂等；按快递单号合并，快递单号为空忽略）
// 每行是一个对象；role 决定可写字段白名单。新行自动建，重复单号覆盖更新，绝不产生重复行。
// 新流程：客服行带 exception_type → register；仓库行带 exception_reason → set_reason；
//         客服行带 inbound_no → fill_inbound；带 reship_no → fill_reship；退货行 → return_register；
//         其余按角色普通字段补丁写入（PATCH_FIELDS）。
router.post('/batch-upsert', (req, res) => {
  try {
    const { rows: inputRows, role: roleName } = req.body || {};
    if (!Array.isArray(inputRows) || !inputRows.length) return res.status(400).json({ error: '无数据行' });
    // 取消三视图后前端不再传角色；回退到统一白名单（三角色共用 ALL_PATCH_FIELDS）
    const role = String(roleName || '').trim() || '客服';
    if (!flow.PATCH_FIELDS[role]) return res.status(400).json({ error: '未知角色：' + role });
    const { operator } = actor(req);
    let created = 0, updated = 0, skipped = 0;
    const errors = [];

    for (const raw of inputRows) {
      const no = String((raw && raw.waybill_no) || '').trim();
      if (!no) { skipped++; continue; } // 快递单号为空 → 忽略该行
      try {
        const existing = db.prepare('SELECT status FROM waybill_exception WHERE waybill_no=?').get(no);
        const payload = { waybill_no: no };
        const patchKeys = flow.PATCH_FIELDS[role];
        for (const f of patchKeys) {
          if (raw[f] != null && String(raw[f]).trim()) payload[f] = String(raw[f]).trim();
        }
        // 取消三视图后，动作完全由数据 + 当前状态推断（与视图角色无关）
        let action = null;
        const reason = String(raw.exception_reason || '').trim();
        const inbound = String(raw.inbound_no || '').trim();
        const reship = String(raw.reship_no || '').trim();
        const signTime = String(raw.sign_time || '').trim();
        const secondary = String(raw.secondary_review_status || '').trim();
        const regNo = String(raw.return_reg_no || '').trim();
        if (!existing && payload.exception_type) {
          action = 'register';
        } else if (reason) {
          // 初步核实状态可随时改：任意已存在行（含已完结/自提）均走 set_reason 重算标卡。
          action = 'set_reason'; payload.exception_reason = reason;
        } else if (inbound && existing && ['仓内拦截处理中', '虚假路由处理中'].includes(existing.status)) {
          action = 'fill_inbound'; payload.inbound_no = inbound;
        } else if (reship && existing && existing.status === '虚假路由处理中') {
          action = 'fill_reship'; payload.reship_no = reship;
        } else if (signTime && existing && existing.status === '需跟踪路由') {
          // 需跟踪路由 → 填签收时间 → 已完结（后端校验格式与「不能晚于当前时间」）
          action = 'fill_sign'; payload.sign_time = signTime;
        } else if (secondary === '拦截入库' && existing && existing.status === '需跟踪路由') {
          action = 'secondary_inbound'; payload.secondary_review_status = secondary;
        } else if (secondary.startsWith('换单补发：') && existing && existing.status === '需跟踪路由') {
          action = 'secondary_reship';
          payload.secondary_review_status = secondary;
          payload.reship_no = secondary.slice('换单补发：'.length).trim();
        } else if (existing && existing.status === '仓外拦截处理中' && (regNo || payload.return_sign_status)) {
          action = 'return_register'; payload.return_reg_no = regNo;
          payload.return_sign_status = payload.return_sign_status || '待签收';
        }

        if (action) {
          // 动作角色按动作本身推断，不再依赖前端视图角色
          const actionRole = { register: '客服', set_reason: '仓库', fill_inbound: '客服', fill_reship: '客服', fill_sign: '客服', secondary_inbound: '客服', secondary_reship: '客服', return_register: '退货' }[action] || role;
          flow.applyFlowAction(db, no, action, payload, { operator, role: actionRole, ...creator(req) });
        } else {
          // 无状态流转：幂等普通字段补丁（不写状态；新建行状态默认为空，
          // 只有登记了异常类型的行才经 register 动作进入「待仓库核实」）
          svc.upsert(db, { ...payload, ...(existing ? {} : { status: '' }) }, {
            role, operator, action: 'batch_edit',
            logFields: Object.keys(payload).filter((k) => k !== 'waybill_no'), ...creator(req),
          });
        }
        if (existing) updated++; else created++;
      } catch (e) {
        skipped++; errors.push(no + '：' + e.message);
      }
    }
    res.json({ ok: true, total: inputRows.length, created, updated, skipped, errors });
  } catch (e) { sendServerError(res, e); }
});

// POST /batch-update —— 批量编辑（按角色字段白名单校验）
router.post('/batch-update', (req, res) => {
  try {
    const { ids, fields, role } = req.body || {};
    if (!Array.isArray(ids) || !ids.length) return res.status(400).json({ error: '未选择记录' });
    if (!fields || typeof fields !== 'object') return res.status(400).json({ error: '无更新字段' });
    // 取消三视图后前端不再传角色；非空字段统一按 ALL_PATCH_FIELDS 放行
    const allowed = flow.PATCH_FIELDS['客服'] || [];
    const safe = {};
    for (const [k, v] of Object.entries(fields)) {
      if (allowed.includes(k)) safe[k] = v;
    }
    if (!Object.keys(safe).length) return res.status(400).json({ error: '当前角色无可编辑字段或字段不在白名单内' });
    const { operator } = actor(req);
    let changed = 0;
    for (const id of ids) {
      const row = db.prepare('SELECT * FROM waybill_exception WHERE id=?').get(id);
      if (!row) continue;
      svc.upsert(db, { waybill_no: row.waybill_no, ...safe },
        { role: String(role || '').trim() || '客服', operator, action: 'batch_edit', logFields: Object.keys(safe), ...creator(req) });
      changed++;
    }
    res.json({ ok: true, changed });
  } catch (e) { sendServerError(res, e); }
});

// POST /return-register —— 退货登记（必须关联“出仓拦截中”记录，形成退件签收闭环）
router.post('/return-register', (req, res) => {
  try {
    const { waybill_no, sign_status, sign_time, remark } = req.body || {};
    const no = String(waybill_no || '').trim();
    if (!no) return res.status(400).json({ error: '关联快递单号不能为空' });
    const row = db.prepare('SELECT * FROM waybill_exception WHERE waybill_no=?').get(no);
    if (!row) return res.status(400).json({ error: '未找到该快递单号的记录' });
    if (row.status !== '出仓拦截中') {
      return res.status(400).json({ error: '退货登记必须关联「出仓拦截中」的记录（当前状态：' + row.status + '）' });
    }
    const { operator } = actor(req);
    const regNo = svc.nextReturnRegNo(db);
    const st = String(sign_status || '待签收').trim();
    const stTime = String(sign_time || '').trim();
    const now = nowStr();
    db.prepare(
      `INSERT INTO waybill_return_reg (reg_no, waybill_no, sign_status, sign_time, remark, operator, created_at, updated_at)
       VALUES (?,?,?,?,?,?,?,?)`
    ).run(regNo, no, st, stTime, String(remark || '').trim(), operator, now, now);
    // 更新主表：退件登记号 + 签收状态/时间（状态由 calcStatus 收敛为“退件签收”）
    svc.upsert(db, {
      waybill_no: no, return_reg_no: regNo, return_sign_status: st, return_sign_time: stTime,
    }, { role: '退货', operator, action: 'return_register',
      logFields: ['return_reg_no', 'return_sign_status', 'return_sign_time'] });
    res.json({ ok: true, reg_no: regNo });
  } catch (e) { sendServerError(res, e); }
});

// POST /return-update/:regNo —— 退货登记签收状态更新
router.post('/return-update/:regNo', (req, res) => {
  try {
    const regNo = String(req.params.regNo || '').trim();
    const { sign_status, sign_time, remark } = req.body || {};
    const reg = db.prepare('SELECT * FROM waybill_return_reg WHERE reg_no=?').get(regNo);
    if (!reg) return res.status(404).json({ error: '退件登记不存在' });
    const { operator } = actor(req);
    const st = String(sign_status || reg.sign_status).trim();
    const stTime = String(sign_time || reg.sign_time).trim();
    db.prepare('UPDATE waybill_return_reg SET sign_status=?, sign_time=?, remark=?, operator=?, updated_at=? WHERE reg_no=?')
      .run(st, stTime, remark != null ? String(remark).trim() : reg.remark, operator, nowStr(), regNo);
    svc.upsert(db, { waybill_no: reg.waybill_no, return_sign_status: st, return_sign_time: stTime },
      { role: '退货', operator, action: 'return_register', logFields: ['return_sign_status', 'return_sign_time'] });
    res.json({ ok: true });
  } catch (e) { sendServerError(res, e); }
});

// ============================================================================
// 初步核实状态选项字典（内置 4 项不可删 + 自定义项，存 app_settings）
// ============================================================================

// GET /reason-options —— 列表 + 标卡选项，前端网格下拉与维护弹窗共用
router.get('/reason-options', (req, res) => {
  try { res.json({ options: flow.getReasonOptions(db), cards: flow.REASON_CARDS }); }
  catch (e) { sendServerError(res, e); }
});

// POST /reason-options —— 保存全量选项（整体覆盖；仅超级管理员可操作）
router.post('/reason-options', superAdminOnly, (req, res) => {
  try {
    const list = Array.isArray(req.body && req.body.options) ? req.body.options : [];
    const seen = new Set();
    const custom = [];
    for (const o of list) {
      const item = flow.normalizeReasonOption ? flow.normalizeReasonOption(o) : null;
      if (!item || seen.has(item.value)) continue;
      seen.add(item.value);
      custom.push(item);
    }
    db.prepare(`INSERT INTO app_settings (key, value, updated_at) VALUES ('waybill_exception_reason_options', ?, ?)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`)
      .run(JSON.stringify(custom), nowStr());
    res.json({ ok: true, options: flow.getReasonOptions(db) });
  } catch (e) { sendServerError(res, e); }
});

// ============================================================================
// 动态路径 /:id（放最后）
// ============================================================================

// GET /:id —— 详情 + 留痕
router.get('/:id', (req, res) => {
  try {
    const row = db.prepare('SELECT * FROM waybill_exception WHERE id=?').get(req.params.id);
    if (!row) return res.status(404).json({ error: '记录不存在' });
    const logs = db.prepare('SELECT * FROM waybill_exception_log WHERE waybill_no=? ORDER BY id DESC LIMIT 50').all(row.waybill_no);
    const returns = db.prepare('SELECT * FROM waybill_return_reg WHERE waybill_no=? ORDER BY id DESC').all(row.waybill_no);
    res.json({ row, logs, returns });
  } catch (e) { sendServerError(res, e); }
});

// PUT /:id —— 单行字段更新（按角色白名单强校验）
router.put('/:id', (req, res) => {
  try {
    const row = db.prepare('SELECT * FROM waybill_exception WHERE id=?').get(req.params.id);
    if (!row) return res.status(404).json({ error: '记录不存在' });
    const fields = req.body || {};
    // 取消三视图后前端不再传角色；仅用于留痕，默认客服
    const roleName = String(fields._role || '').trim() || '客服';
    // 清空字段（空字符串）也必须放行，统一按 ALL_PATCH_FIELDS 处理
    const allowed = flow.PATCH_FIELDS['客服'] || [];
    const { operator } = actor(req);
    // 快递单号是业务唯一键：改单号走专门的换键迁移（同步留痕/退货登记，目标已存在则拒绝）
    const rawNewNo = String(fields.waybill_no == null ? '' : fields.waybill_no).trim();
    if (rawNewNo && rawNewNo !== row.waybill_no) {
      const renamed = svc.renameWaybill(db, row.waybill_no, rawNewNo, { operator, role: roleName });
      res.json({ ok: true, ...renamed });
      return;
    }
    const safe = { waybill_no: row.waybill_no };
    for (const [k, v] of Object.entries(fields)) {
      if (k !== '_role' && allowed.includes(k)) safe[k] = v;
    }
    const r = svc.upsert(db, safe, { role: roleName || '手工', operator, action: 'manual_edit',
      logFields: Object.keys(safe).filter((k) => k !== 'waybill_no') });
    res.json({ ok: true, ...r });
  } catch (e) { sendServerError(res, e); }
});

// DELETE /:id —— 删除记录（连同留痕与退货登记）
// 权限：超级管理员可删除任意记录；其他角色只能删除自己创建的记录。
router.delete('/:id', (req, res) => {
  try {
    const row = db.prepare('SELECT * FROM waybill_exception WHERE id=?').get(req.params.id);
    if (!row) return res.status(404).json({ error: '记录不存在' });
    if (!canDelete(req, row)) {
      return res.status(403).json({ error: '无权删除：只能删除自己创建的记录（超级管理员可删除全部）' });
    }
    const { operator } = actor(req);
    svc.writeLog(db, row, 'delete', 'waybill_no', row.waybill_no, '', operator, '手工');
    db.prepare('DELETE FROM waybill_return_reg WHERE waybill_no=?').run(row.waybill_no);
    db.prepare('DELETE FROM waybill_exception_log WHERE waybill_no=?').run(row.waybill_no);
    db.prepare('DELETE FROM waybill_exception WHERE id=?').run(row.id);
    res.json({ ok: true });
  } catch (e) { sendServerError(res, e); }
});

module.exports = router;
