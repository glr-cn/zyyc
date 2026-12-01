// ============================================================================
// 面单异常 · 路由（2026-11-30）
// 三角色协作实时表格：客服导入 / 仓库录入 / 退货登记
// 业务唯一键：快递单号（幂等 upsert）
// ============================================================================

const express = require('express');
const router = express.Router();
const db = require('../db');
const { auth } = require('../middleware/auth');
const { menuGate, readonlyGate } = require('../middleware/rbac');
const { sendServerError } = require('../utils/errorResponse');
const multer = require('multer');
const svc = require('../services/waybillException');
const flow = require('../services/waybillExceptionFlow');
const { escLike } = require('../utils/likeEscape');

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 20 * 1024 * 1024 } });

router.use(auth);
router.use(menuGate('waybill_exception'));
router.use(readonlyGate);

function actor(req) {
  const u = req.user || {};
  return { operator: u.name || u.username || u.real_name || '', role: (u.role_name || u.role || '') };
}
function nowStr() {
  return new Date().toLocaleString('sv-SE', { hour12: false }).replace('T', ' ').slice(0, 19);
}

// ============================================================================
// 静态路径（必须在 /:id 之前）
// ============================================================================

// ---------- 列表筛选条件公共构造（list / export / summary 复用） ----------
function buildWhere(query) {
  const { keyword, status, role, tab, sla, doneToday } = query;
  let where = 'WHERE 1=1', params = [];
  if (status) { where += ' AND status=?'; params.push(status); }
  if (keyword) {
    where += ` AND (waybill_no LIKE ? ESCAPE char(92) OR customer LIKE ? ESCAPE char(92)
      OR warehouse LIKE ? ESCAPE char(92) OR carrier LIKE ? ESCAPE char(92)
      OR inbound_no LIKE ? ESCAPE char(92) OR return_reg_no LIKE ? ESCAPE char(92)
      OR reship_no LIKE ? ESCAPE char(92))`;
    const k = `%${escLike(keyword)}%`;
    params.push(k, k, k, k, k, k, k);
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
        AND datetime(sla_start_at, '+' || (CASE exception_reason WHEN '仓内拦截' THEN 72 WHEN '仓外拦截' THEN 168 WHEN '虚假路由' THEN 168 ELSE COALESCE(sla_days,0)*24 END) || ' hours') < datetime('now','localtime')`;
    } else {
      where += ` AND (finished_at='' OR finished_at IS NULL) AND sla_start_at<>''
        AND datetime(sla_start_at, '+' || (CASE exception_reason WHEN '仓内拦截' THEN 72 WHEN '仓外拦截' THEN 168 WHEN '虚假路由' THEN 168 ELSE COALESCE(sla_days,0)*24 END) || ' hours') >= datetime('now','localtime')
        AND datetime(sla_start_at, '+' || (CASE exception_reason WHEN '仓内拦截' THEN 72 WHEN '仓外拦截' THEN 168 WHEN '虚假路由' THEN 168 ELSE COALESCE(sla_days,0)*24 END) || ' hours') <= datetime('now','localtime','+24 hours')`;
    }
  }
  return { where, params };
}

// GET /list —— 筛选/排序/分页；支持 tab/sla 卡片联动过滤
router.get('/list', (req, res) => {
  try {
    const page = Math.max(1, Number(req.query.page) || 1);
    const pageSize = Math.min(5000, Math.max(1, Number(req.query.pageSize) || 5000));
    const sort = String(req.query.sort || 'updated_at');
    const order = String(req.query.order || 'DESC').toUpperCase() === 'ASC' ? 'ASC' : 'DESC';
    const sortable = ['ship_time', 'customer', 'warehouse', 'carrier', 'waybill_no', 'inbound_no', 'status',
      'updated_at', 'id', 'registered_at', 'sla_start_at', 'finished_at', 'exception_type', 'exception_reason'];
    const sortCol = sortable.includes(sort) ? sort : 'updated_at';
    const { where, params } = buildWhere(req.query);

    const { cnt } = db.prepare(`SELECT COUNT(*) AS cnt FROM waybill_exception ${where}`).get(...params);
    const rows = db.prepare(
      `SELECT * FROM waybill_exception ${where} ORDER BY ${sortCol} ${order}, id DESC LIMIT ? OFFSET ?`
    ).all(...params, pageSize, (page - 1) * pageSize);
    const now = Date.now();
    res.json({ rows: rows.map((r) => flow.withSla(r, now)), total: cnt, page, pageSize });
  } catch (e) { sendServerError(res, e); }
});

// GET /summary —— 4 张预警卡片数字（与 /list 同一 SLA 口径）
router.get('/summary', (req, res) => {
  try { res.json(flow.getSummary(db)); }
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
    const r = flow.applyFlowAction(db, waybill_no, action, payload, { operator, role });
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
    res.json({ rows: rows.map((r) => flow.withSla(r, now)), since: maxUpdated, summary: flow.getSummary(db, now) });
  } catch (e) { sendServerError(res, e); }
});

// GET /export —— 导出 Excel（当前筛选条件全量）
router.get('/export', async (req, res) => {
  try {
    const { where, params } = buildWhere(req.query);
    const rows = db.prepare(`SELECT * FROM waybill_exception ${where} ORDER BY id ASC`).all(...params);
    const now = Date.now();
    const buf = await svc.buildExportBuffer(rows.map((r) => flow.withSla(r, now)));
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    const fname = `面单异常-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}.xlsx`;
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(fname)}"`);
    res.send(buf);
  } catch (e) { sendServerError(res, e); }
});

// GET /template —— 导入模板
router.get('/template', async (req, res) => {
  try {
    const buf = await svc.buildTemplateBuffer();
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent('面单异常导入模板.xlsx')}"`);
    res.send(buf);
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
    const { items, skipped } = svc.parseImportExcel(req.file.buffer);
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
        pending_wh: matchedWh ? 0 : (existing ? existing.pending_wh : 1),
      };
      // 客服导入状态不直接覆盖人工状态：只在新建时写入
      if (!existing) data.status = item.status;
      const r = svc.upsert(db, data, { role: '客服' || role, operator, action: 'import',
        logFields: ['ship_time', 'customer', 'warehouse', 'carrier', 'waybill_no'] });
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
      logFields: ['customer', 'warehouse', 'carrier', 'inbound_no', 'pending_wh'] });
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
    const role = String(roleName || '').trim();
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
        let action = null;
        const reason = String(raw.exception_reason || '').trim();
        const inbound = String(raw.inbound_no || '').trim();
        const reship = String(raw.reship_no || '').trim();
        const regNo = String(raw.return_reg_no || '').trim();
        if (!existing && role === '客服' && payload.exception_type) {
          action = 'register';
        } else if (role === '仓库' && reason) {
          action = 'set_reason'; payload.exception_reason = reason;
        } else if (role === '客服' && inbound && ['仓内拦截处理中', '虚假路由处理中'].includes(existing && existing.status)) {
          action = 'fill_inbound'; payload.inbound_no = inbound;
        } else if (role === '客服' && reship && existing && existing.status === '虚假路由处理中') {
          action = 'fill_reship'; payload.reship_no = reship;
        } else if (role === '退货' && existing && existing.status === '仓外拦截处理中' && (regNo || payload.return_sign_status)) {
          action = 'return_register'; payload.return_reg_no = regNo;
          payload.return_sign_status = payload.return_sign_status || '待签收';
        }

        if (action) {
          flow.applyFlowAction(db, no, action, payload, { operator, role });
        } else {
          // 无状态流转：幂等普通字段补丁（不写状态；新建仅客服可建，默认待仓库核实）
          svc.upsert(db, { ...payload, ...(existing ? {} : { status: '待仓库核实' }) }, {
            role, operator, action: 'batch_edit',
            logFields: Object.keys(payload).filter((k) => k !== 'waybill_no'),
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
    const roleName = String(role || '').trim();
    const allowedByRole = {
      '客服': ['sign_time', 'sign_status', 'exception_type', 'inbound_no', 'reship_no', 'remark'],
      '仓库': ['customer', 'warehouse', 'carrier', 'exception_reason', 'remark', 'pending_wh'],
      '退货': ['return_reg_no', 'return_sign_status', 'sign_time', 'remark'],
    };
    const allowed = allowedByRole[roleName] || [];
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
        { role: roleName, operator, action: 'batch_edit', logFields: Object.keys(safe) });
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
    const roleName = String(fields._role || '').trim();
    const allowedByRole = {
      '客服': ['sign_time', 'sign_status', 'exception_type', 'inbound_no', 'reship_no', 'remark', 'customer', 'warehouse', 'carrier'],
      '仓库': ['customer', 'warehouse', 'carrier', 'exception_reason', 'remark', 'pending_wh'],
      '退货': ['return_reg_no', 'return_sign_status', 'sign_time', 'remark'],
    };
    const allowed = allowedByRole[roleName] || [];
    const safe = { waybill_no: row.waybill_no };
    for (const [k, v] of Object.entries(fields)) {
      if (k !== '_role' && allowed.includes(k)) safe[k] = v;
    }
    const { operator } = actor(req);
    const r = svc.upsert(db, safe, { role: roleName || '手工', operator, action: 'manual_edit',
      logFields: Object.keys(safe).filter((k) => k !== 'waybill_no') });
    res.json({ ok: true, ...r });
  } catch (e) { sendServerError(res, e); }
});

// DELETE /:id —— 删除记录（连同留痕与退货登记）
router.delete('/:id', (req, res) => {
  try {
    const row = db.prepare('SELECT * FROM waybill_exception WHERE id=?').get(req.params.id);
    if (!row) return res.status(404).json({ error: '记录不存在' });
    const { operator } = actor(req);
    svc.writeLog(db, row, 'delete', 'waybill_no', row.waybill_no, '', operator, '手工');
    db.prepare('DELETE FROM waybill_return_reg WHERE waybill_no=?').run(row.waybill_no);
    db.prepare('DELETE FROM waybill_exception_log WHERE waybill_no=?').run(row.waybill_no);
    db.prepare('DELETE FROM waybill_exception WHERE id=?').run(row.id);
    res.json({ ok: true });
  } catch (e) { sendServerError(res, e); }
});

module.exports = router;
