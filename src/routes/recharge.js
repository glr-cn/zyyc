// ============================================================
//  充值记录（顶级直达主菜单）：快递充值 + 客户充值
//  ------------------------------------------------------------
//  快照原则：充值/领用记录一经录入，金额、单价、折算单号数为快照；
//  单价变更实时生效，只影响「变更后新录入」的记录；历史记录不重算。
//  记录编辑：仅允许改金额/备注/截图；单价与折算规则锁定，
//            金额修正时按原快照单价重算折算单号数（原记录单价不变）。
//  权限：auth + menuGate('recharge_records')；写操作另需 admin 角色（业务员默认无菜单）。
//  图片：multer memoryStorage → 校验魔数与大小 → BLOB 存 DB → GET /image/:id 带鉴权读取。
// ============================================================
const express = require('express');
const router = express.Router();
const db = require('../db');
const xlsx = require('xlsx');
const multer = require('multer');
const { auth } = require('../middleware/auth');
const { menuGate, readonlyGate } = require('../middleware/rbac');
const { writeLog } = require('../services/auditLog');
const { escLike } = require('../utils/likeEscape');
const { sendServerError } = require('../utils/errorResponse');
const { isValidYMD } = require('../utils/date'); // ★ 第四批：统一日历校验

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } });

router.use(auth);
router.use(menuGate('recharge_records'));
// 只读角色只能查看
router.use((req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS') return readonlyGate(req, res, next);
  next();
});

const MODULE = '其他业务'; // 沿用审计模块受控枚举，不新增
const TABLE_COMPANY = 'rc_express_companies';
const TABLE_EXP_PH = 'rc_express_price_history';
const TABLE_LINK = 'rc_customer_carriers';
const TABLE_CUST_PH = 'rc_customer_price_history';
const TABLE_RECORD = 'rc_recharge_records';
const TABLE_ISSUE = 'rc_label_issues';

// ---------- 工具 ----------
function clean(v) { return v == null ? '' : String(v).trim(); }
function operatorName(req) { return clean(req.user && req.user.display_name) || clean(req.user && req.user.username) || '未知用户'; }
function round4(x) {
  const n = Number(x);
  return isFinite(n) ? Math.round((Math.abs(n) + Number.EPSILON) * 10000) / 10000 * Math.sign(n || 1) : 0;
}
function round2(x) {
  const n = Number(x);
  return isFinite(n) ? Math.round((Math.abs(n) + Number.EPSILON) * 100) / 100 * Math.sign(n || 1) : 0;
}
function parsePositive(v, field) {
  const n = Number(v);
  if (!isFinite(n) || n <= 0) throw new Error(field + '必须大于 0');
  return n;
}
function parseAmount(v) {
  const n = Number(v);
  if (!isFinite(n) || n <= 0) throw new Error('充值金额必须大于 0');
  return round2(n);
}
function parseTime(v) {
  const s = clean(v);
  if (!/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}$/.test(s)) throw new Error('时间格式应为 YYYY-MM-DD HH:mm');
  // ★ 第四批：日期部分必须真实合法（2026-02-30 拦截），错误文案保持不变
  if (!isValidYMD(s.slice(0, 10))) throw new Error('时间格式应为 YYYY-MM-DD HH:mm');
  // ★ 2026-11-28 第一批：时分也必须真实合法。原正则只保证「两位数字」，
  //   25:99 / 24:00 这类值能直接落库，污染 recharge_time / issue_time 的排序与区间筛选。
  const hh = Number(s.slice(11, 13));
  const mm = Number(s.slice(14, 16));
  if (!(hh >= 0 && hh <= 23) || !(mm >= 0 && mm <= 59)) throw new Error('时间格式应为 YYYY-MM-DD HH:mm');
  return s.replace('T', ' ');
}
function floorCount(amount, price) {
  return Math.floor(amount / price);
}
function validImage(buf) {
  if (!buf || buf.length < 8) return null;
  const sig = buf.slice(0, 8).toString('hex');
  if (sig.startsWith('ffd8ff')) return 'image/jpeg';
  if (sig.startsWith('89504e470d0a1a0a')) return 'image/png';
  if (sig.startsWith('474946383761') || sig.startsWith('474946383961')) return 'image/gif';
  if (sig.startsWith('52494646') && buf.slice(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  if (buf.slice(0, 2).toString('hex') === '424d') return 'image/bmp';
  return null;
}
function parsePagination(req) {
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const pageSize = Math.min(200, Math.max(1, parseInt(req.query.pageSize, 10) || 20));
  return { page, pageSize, offset: (page - 1) * pageSize };
}

// ========== 快递公司档案 ==========
router.get('/companies', (req, res) => {
  const q = clean(req.query.q);
  const includeDeleted = req.query.includeDeleted === '1';
  const where = [];
  const params = [];
  if (!includeDeleted) where.push('is_deleted=0');
  if (q) { where.push('company_name LIKE ? ESCAPE char(92)'); params.push('%' + escLike(q) + '%'); }
  const sql = where.length ? 'WHERE ' + where.join(' AND ') : '';
  const rows = db.prepare(`SELECT * FROM ${TABLE_COMPANY} ${sql} ORDER BY company_id DESC`).all(...params);
  // 附带单价变更历史条数
  const cH = db.prepare(`SELECT COUNT(*) c FROM ${TABLE_EXP_PH} WHERE company_id=?`);
  res.json({
    data: rows.map((r) => ({ ...r, price_history_count: cH.get(r.company_id).c })),
    total: rows.length,
  });
});

router.post('/companies', (req, res) => {
  try {
    const name = clean(req.body.company_name);
    if (!name) return res.status(400).json({ error: '快递公司名称必填' });
    const price = parsePositive(req.body.current_price, '当前充值单价');
    if (db.prepare(`SELECT 1 FROM ${TABLE_COMPANY} WHERE company_name=? AND is_deleted=0`).get(name)) {
      return res.status(400).json({ error: '快递公司名称已存在' });
    }
    const info = db.prepare(`INSERT INTO ${TABLE_COMPANY} (company_name,current_price,remark) VALUES (?,?,?)`)
      .run(name, round4(price), clean(req.body.remark));
    db.prepare(`INSERT INTO ${TABLE_EXP_PH} (company_id,old_price,new_price,operator) VALUES (?,?,?,?)`)
      .run(info.lastInsertRowid, 0, round4(price), operatorName(req));
    writeLog(req, { table: TABLE_COMPANY, module: MODULE, action: 'create', targetId: info.lastInsertRowid,
      after: { company_name: name, current_price: round4(price) } });
    res.status(201).json({ ok: true, company_id: info.lastInsertRowid });
  } catch (e) {
    if (/必须大于|必填|已存在/.test(e.message)) return res.status(400).json({ error: e.message });
    return sendServerError(res, e);
  }
});

router.put('/companies/:id', (req, res) => {
  try {
    const id = Number(req.params.id);
    const old = db.prepare(`SELECT * FROM ${TABLE_COMPANY} WHERE company_id=? AND is_deleted=0`).get(id);
    if (!old) return res.status(404).json({ error: '快递公司不存在' });
    const name = clean(req.body.company_name) || old.company_name;
    const dup = db.prepare(`SELECT 1 FROM ${TABLE_COMPANY} WHERE company_name=? AND is_deleted=0 AND company_id<>?`).get(name, id);
    if (dup) return res.status(400).json({ error: '快递公司名称已存在' });
    const newPrice = parsePositive(req.body.current_price, '当前充值单价');
    const p = round4(newPrice);
    db.exec('BEGIN');
    try {
      db.prepare(`UPDATE ${TABLE_COMPANY} SET company_name=?,remark=?,updated_at=datetime('now','localtime') WHERE company_id=?`)
        .run(name, clean(req.body.remark), id);
      if (p !== old.current_price) {
        // ★ 单价变更留痕：只影响变更后新录入的记录，历史记录不动
        db.prepare(`INSERT INTO ${TABLE_EXP_PH} (company_id,old_price,new_price,operator) VALUES (?,?,?,?)`)
          .run(id, old.current_price, p, operatorName(req));
        db.prepare(`UPDATE ${TABLE_COMPANY} SET current_price=? WHERE company_id=?`).run(p, id);
      }
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
    const updated = db.prepare(`SELECT * FROM ${TABLE_COMPANY} WHERE company_id=?`).get(id);
    writeLog(req, { table: TABLE_COMPANY, module: MODULE, action: 'update', targetId: id, before: old, after: updated });
    res.json({ ok: true, price_changed: p !== old.current_price });
  } catch (e) {
    if (/必须大于|已存在/.test(e.message)) return res.status(400).json({ error: e.message });
    return sendServerError(res, e);
  }
});

router.delete('/companies/:id', (req, res) => {
  const id = Number(req.params.id);
  const old = db.prepare(`SELECT * FROM ${TABLE_COMPANY} WHERE company_id=? AND is_deleted=0`).get(id);
  if (!old) return res.status(404).json({ error: '快递公司不存在' });
  // 有历史充值记录时禁止删除（保护快照关联）
  const used = db.prepare(`SELECT COUNT(*) c FROM ${TABLE_RECORD} WHERE scope='express' AND company_id=?`).get(id).c;
  if (used > 0) return res.status(400).json({ error: '该公司已有充值记录，不可删除（可改名或停用）' });
  db.prepare(`UPDATE ${TABLE_COMPANY} SET is_deleted=1,updated_at=datetime('now','localtime') WHERE company_id=?`).run(id);
  writeLog(req, { table: TABLE_COMPANY, module: MODULE, action: 'delete', targetId: id, before: old });
  res.json({ ok: true });
});

router.get('/companies/:id/history', (req, res) => {
  const id = Number(req.params.id);
  const rows = db.prepare(`SELECT * FROM ${TABLE_EXP_PH} WHERE company_id=? ORDER BY effective_at DESC, history_id DESC`).all(id);
  res.json({ data: rows, total: rows.length });
});

// ========== 客户-快递关系（复用 customers 表） ==========
router.get('/customers', (req, res) => {
  const q = clean(req.query.q);
  const where = ['is_deleted=0'];
  const params = [];
  if (q) {
    where.push('(company_name LIKE ? ESCAPE char(92) OR short_name LIKE ? ESCAPE char(92) OR customer_code LIKE ? ESCAPE char(92))');
    const like = '%' + escLike(q) + '%'; params.push(like, like, like);
  }
  const rows = db.prepare(`SELECT customer_id,company_name,short_name,customer_code,customer_type
    FROM customers WHERE ${where.join(' AND ')} ORDER BY company_name LIMIT 200`).all(...params);
  res.json({ data: rows, total: rows.length });
});

router.get('/links', (req, res) => {
  const q = clean(req.query.q);
  const customerId = clean(req.query.customer_id);
  const where = ['l.is_deleted=0'];
  const params = [];
  if (customerId) { where.push('l.customer_id=?'); params.push(customerId); }
  if (q) {
    where.push('(l.customer_name LIKE ? ESCAPE char(92) OR l.carrier LIKE ? ESCAPE char(92))');
    const like = '%' + escLike(q) + '%'; params.push(like, like);
  }
  const rows = db.prepare(`SELECT l.* FROM ${TABLE_LINK} l WHERE ${where.join(' AND ')}
    ORDER BY l.customer_name, l.carrier`).all(...params);
  const cH = db.prepare(`SELECT COUNT(*) c FROM ${TABLE_CUST_PH} WHERE link_id=?`);
  res.json({ data: rows.map((r) => ({ ...r, price_history_count: cH.get(r.link_id).c })), total: rows.length });
});

router.post('/links', (req, res) => {
  try {
    const customerId = Number(req.body.customer_id);
    const carrier = clean(req.body.carrier);
    if (!customerId || !carrier) return res.status(400).json({ error: '请选择客户并填写快递名称' });
    const cust = db.prepare('SELECT company_name FROM customers WHERE customer_id=? AND is_deleted=0').get(customerId);
    if (!cust) return res.status(400).json({ error: '客户不存在或已删除' });
    if (db.prepare(`SELECT 1 FROM ${TABLE_LINK} WHERE customer_id=? AND carrier=?`).get(customerId, carrier)) {
      return res.status(400).json({ error: '该客户+快递已配置，请勿重复添加' });
    }
    const price = parsePositive(req.body.current_price, '当前充值单价');
    const info = db.prepare(`INSERT INTO ${TABLE_LINK} (customer_id,customer_name,carrier,current_price,remark)
      VALUES (?,?,?,?,?)`).run(customerId, cust.company_name, carrier, round4(price), clean(req.body.remark));
    db.prepare(`INSERT INTO ${TABLE_CUST_PH} (link_id,old_price,new_price,operator) VALUES (?,?,?,?)`)
      .run(info.lastInsertRowid, 0, round4(price), operatorName(req));
    writeLog(req, { table: TABLE_LINK, module: MODULE, action: 'create', targetId: info.lastInsertRowid,
      after: { customer_id: customerId, carrier, current_price: round4(price) } });
    res.status(201).json({ ok: true, link_id: info.lastInsertRowid });
  } catch (e) {
    if (/必须大于|已配置|请选择|不存在/.test(e.message)) return res.status(400).json({ error: e.message });
    return sendServerError(res, e);
  }
});

router.put('/links/:id', (req, res) => {
  try {
    const id = Number(req.params.id);
    const old = db.prepare(`SELECT * FROM ${TABLE_LINK} WHERE link_id=? AND is_deleted=0`).get(id);
    if (!old) return res.status(404).json({ error: '客户快递配置不存在' });
    const price = parsePositive(req.body.current_price, '当前充值单价');
    const p = round4(price);
    db.exec('BEGIN');
    try {
      db.prepare(`UPDATE ${TABLE_LINK} SET remark=?,updated_at=datetime('now','localtime') WHERE link_id=?`)
        .run(clean(req.body.remark), id);
      if (p !== old.current_price) {
        db.prepare(`INSERT INTO ${TABLE_CUST_PH} (link_id,old_price,new_price,operator) VALUES (?,?,?,?)`)
          .run(id, old.current_price, p, operatorName(req));
        db.prepare(`UPDATE ${TABLE_LINK} SET current_price=? WHERE link_id=?`).run(p, id);
      }
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
    const updated = db.prepare(`SELECT * FROM ${TABLE_LINK} WHERE link_id=?`).get(id);
    writeLog(req, { table: TABLE_LINK, module: MODULE, action: 'update', targetId: id, before: old, after: updated });
    res.json({ ok: true, price_changed: p !== old.current_price });
  } catch (e) {
    if (/必须大于/.test(e.message)) return res.status(400).json({ error: e.message });
    return sendServerError(res, e);
  }
});

router.delete('/links/:id', (req, res) => {
  const id = Number(req.params.id);
  const old = db.prepare(`SELECT * FROM ${TABLE_LINK} WHERE link_id=? AND is_deleted=0`).get(id);
  if (!old) return res.status(404).json({ error: '客户快递配置不存在' });
  const used = db.prepare(`SELECT COUNT(*) c FROM ${TABLE_RECORD} WHERE scope='customer' AND link_id=?`).get(id).c
    + db.prepare(`SELECT COUNT(*) c FROM ${TABLE_ISSUE} WHERE link_id=?`).get(id).c;
  if (used > 0) return res.status(400).json({ error: '该配置已有充值/领用记录，不可删除' });
  db.prepare(`UPDATE ${TABLE_LINK} SET is_deleted=1,updated_at=datetime('now','localtime') WHERE link_id=?`).run(id);
  writeLog(req, { table: TABLE_LINK, module: MODULE, action: 'delete', targetId: id, before: old });
  res.json({ ok: true });
});

router.get('/links/:id/history', (req, res) => {
  const id = Number(req.params.id);
  const rows = db.prepare(`SELECT * FROM ${TABLE_CUST_PH} WHERE link_id=? ORDER BY effective_at DESC, history_id DESC`).all(id);
  res.json({ data: rows, total: rows.length });
});

// ========== 充值记录 ==========
function queryRecords(req) {
  const query = req.query || {};
  const scope = query.scope === 'customer' ? 'customer' : 'express';
  const where = [`scope=?`];
  const params = [scope];
  if (scope === 'express') {
    const cid = clean(query.company_id);
    if (cid) { where.push('company_id=?'); params.push(cid); }
  } else {
    const cid = clean(query.customer_id);
    if (cid) { where.push('customer_id=?'); params.push(cid); }
    const lid = clean(query.link_id);
    if (lid) { where.push('link_id=?'); params.push(lid); }
  }
  const carrier = clean(query.carrier);
  if (carrier) { where.push('carrier LIKE ? ESCAPE char(92)'); params.push('%' + escLike(carrier) + '%'); }
  const dtFrom = clean(query.dateFrom);
  if (dtFrom) { where.push('recharge_time >= ?'); params.push(dtFrom.length === 10 ? dtFrom + ' 00:00' : dtFrom); }
  const dtTo = clean(query.dateTo);
  if (dtTo) { where.push('recharge_time <= ?'); params.push(dtTo.length === 10 ? dtTo + ' 23:59' : dtTo); }
  const keyword = clean(query.q);
  if (keyword) {
    where.push('(company_name LIKE ? ESCAPE char(92) OR customer_name LIKE ? ESCAPE char(92) OR remark LIKE ? ESCAPE char(92))');
    const like = '%' + escLike(keyword) + '%'; params.push(like, like, like);
  }
  const whereSql = 'WHERE ' + where.join(' AND ');
  const { page, pageSize, offset } = parsePagination({ query });
  const total = db.prepare(`SELECT COUNT(*) c FROM ${TABLE_RECORD} ${whereSql}`).get(...params).c;
  const rows = db.prepare(`SELECT record_id,scope,company_id,customer_id,link_id,carrier,company_name,customer_name,
    amount,unit_price,waybill_count,recharge_time,image_mime,image_name,remark,created_by,created_at,updated_at
    FROM ${TABLE_RECORD} ${whereSql} ORDER BY recharge_time DESC, record_id DESC LIMIT ? OFFSET ?`)
    .all(...params, pageSize, offset);
  return { rows, data: rows, total, page, pageSize };
}

router.get('/records', (req, res) => {
  try { res.json(queryRecords(req)); } catch (e) { return sendServerError(res, e); }
});

// 读取图片（带鉴权；列表不返回 BLOB，靠此接口按需加载缩略图）
router.get('/image/:id', (req, res) => {
  const row = db.prepare(`SELECT image_blob,image_mime FROM ${TABLE_RECORD} WHERE record_id=?`).get(Number(req.params.id));
  if (!row || !row.image_blob) return res.status(404).json({ error: '图片不存在' });
  res.set('Content-Type', row.image_mime || 'application/octet-stream');
  res.set('Cache-Control', 'private, max-age=3600');
  res.send(row.image_blob);
});

// 导出 Excel（静态路径必须在任何 /:id 前）
router.get('/records/export', (req, res) => {
  try {
    const { rows } = queryRecords({ ...req.query, page: 1, pageSize: 200000 });
    const header = ['充值时间', '范围', '公司/客户', '快递', '充值金额', '单价(快照)', '折算单号(快照)', '备注', '录入人', '创建时间'];
    const aoa = [header].concat(rows.map((r) => [
      r.recharge_time, r.scope === 'express' ? '快递充值' : '客户充值',
      r.scope === 'express' ? r.company_name : r.customer_name,
      r.carrier, r.amount, r.unit_price, r.waybill_count, r.remark, r.created_by, r.created_at,
    ]));
    const ws = xlsx.utils.aoa_to_sheet(aoa);
    ws['!cols'] = header.map((h) => ({ wch: Math.max(10, String(h).length * 2) }));
    const wb = xlsx.utils.book_new();
    xlsx.utils.book_append_sheet(wb, ws, '充值记录');
    const buf = xlsx.write(wb, { type: 'buffer', bookType: 'xlsx', compression: true });
    const fname = '充值记录_' + new Date().toISOString().slice(0, 10).replace(/-/g, '') + '.xlsx';
    res.setHeader('Content-Disposition', "attachment; filename*=UTF-8''" + encodeURIComponent(fname));
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Cache-Control', 'no-store');
    writeLog(req, { table: TABLE_RECORD, module: MODULE, action: 'export', targetId: 'all', content: { rows: rows.length } });
    res.send(buf);
  } catch (e) { return sendServerError(res, e); }
});

function resolveScopeRefs(reqBody, scope) {
  if (scope === 'express') {
    const companyId = Number(reqBody.company_id);
    const company = db.prepare(`SELECT * FROM ${TABLE_COMPANY} WHERE company_id=? AND is_deleted=0`).get(companyId);
    if (!company) throw new Error('快递公司不存在或已停用');
    return {
      company_id: companyId, customer_id: null, link_id: null,
      carrier: company.company_name, company_name: company.company_name, customer_name: '',
      price: company.current_price,
    };
  }
  const linkId = Number(reqBody.link_id);
  const link = db.prepare(`SELECT * FROM ${TABLE_LINK} WHERE link_id=? AND is_deleted=0`).get(linkId);
  if (!link) throw new Error('客户快递配置不存在或已停用');
  return {
    company_id: null, customer_id: link.customer_id, link_id: linkId,
    carrier: link.carrier, company_name: link.customer_name, customer_name: link.customer_name,
    price: link.current_price,
  };
}

function extractImage(file) {
  if (!file) return { blob: null, mime: null, name: '' };
  const mime = validImage(file.buffer);
  if (!mime) throw new Error('图片格式不支持，请上传 JPG/PNG/GIF/WEBP/BMP');
  return { blob: file.buffer, mime, name: clean(file.originalname).slice(0, 255) };
}

// 录入充值记录：单价默认取当前单价（可人工调整，但必须 >0）；折算 = floor(amount/price)
router.post('/records', upload.single('image'), (req, res) => {
  try {
    const scope = req.body.scope === 'customer' ? 'customer' : 'express';
    const refs = resolveScopeRefs(req.body, scope);
    const amount = parseAmount(req.body.amount);
    const price = req.body.unit_price !== '' && req.body.unit_price != null
      ? parsePositive(req.body.unit_price, '单价') : refs.price;
    if (!(price > 0)) throw new Error('单价必须大于 0');
    const t = parseTime(req.body.recharge_time);
    const img = extractImage(req.file);
    const count = floorCount(amount, price);
    const info = db.prepare(`INSERT INTO ${TABLE_RECORD}
      (scope,company_id,customer_id,link_id,carrier,company_name,customer_name,amount,unit_price,waybill_count,
       recharge_time,image_blob,image_mime,image_name,remark,created_by,created_by_id)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(scope, refs.company_id, refs.customer_id, refs.link_id, refs.carrier, refs.company_name, refs.customer_name,
        amount, round4(price), count, t, img.blob, img.mime, img.name, clean(req.body.remark),
        operatorName(req), req.user.user_id);
    writeLog(req, { table: TABLE_RECORD, module: MODULE, action: 'create', targetId: info.lastInsertRowid,
      after: { scope, amount, unit_price: round4(price), waybill_count: count } });
    res.status(201).json({ ok: true, record_id: info.lastInsertRowid, waybill_count: count });
  } catch (e) {
    if (/必须大于|不存在|已停用|不支持|格式/.test(e.message)) return res.status(400).json({ error: e.message });
    return sendServerError(res, e);
  }
});

// 编辑充值记录：单价与折算规则锁定；仅金额/备注/截图可改
router.put('/records/:id', upload.single('image'), (req, res) => {
  try {
    const id = Number(req.params.id);
    const old = db.prepare(`SELECT * FROM ${TABLE_RECORD} WHERE record_id=?`).get(id);
    if (!old) return res.status(404).json({ error: '充值记录不存在' });
    const amount = parseAmount(req.body.amount);
    const count = floorCount(amount, old.unit_price); // 用原快照单价重算
    let imageBlob = old.image_blob, imageMime = old.image_mime, imageName = old.image_name;
    if (req.file) {
      const img = extractImage(req.file);
      imageBlob = img.blob; imageMime = img.mime; imageName = img.name;
    }
    db.prepare(`UPDATE ${TABLE_RECORD} SET amount=?,waybill_count=?,remark=?,
      image_blob=?,image_mime=?,image_name=?,updated_at=datetime('now','localtime') WHERE record_id=?`)
      .run(amount, count, clean(req.body.remark), imageBlob, imageMime, imageName, id);
    writeLog(req, { table: TABLE_RECORD, module: MODULE, action: 'update', targetId: id,
      before: { amount: old.amount, waybill_count: old.waybill_count, remark: old.remark },
      after: { amount, waybill_count: count, remark: clean(req.body.remark) } });
    res.json({ ok: true, waybill_count: count });
  } catch (e) {
    if (/必须大于|不支持|格式/.test(e.message)) return res.status(400).json({ error: e.message });
    return sendServerError(res, e);
  }
});

router.delete('/records/:id', (req, res) => {
  const id = Number(req.params.id);
  const old = db.prepare(`SELECT record_id,scope,company_name,customer_name,amount FROM ${TABLE_RECORD} WHERE record_id=?`).get(id);
  if (!old) return res.status(404).json({ error: '充值记录不存在' });
  db.prepare(`DELETE FROM ${TABLE_RECORD} WHERE record_id=?`).run(id);
  writeLog(req, { table: TABLE_RECORD, module: MODULE, action: 'delete', targetId: id, before: old });
  res.json({ ok: true });
});

// ========== 面单领用记录 ==========
function queryIssues(req) {
  const where = ['1=1'];
  const params = [];
  const lid = clean(req.query.link_id);
  if (lid) { where.push('link_id=?'); params.push(lid); }
  const cid = clean(req.query.customer_id);
  if (cid) { where.push('customer_id=?'); params.push(cid); }
  const carrier = clean(req.query.carrier);
  if (carrier) { where.push('carrier LIKE ? ESCAPE char(92)'); params.push('%' + escLike(carrier) + '%'); }
  const dtFrom = clean(req.query.dateFrom);
  if (dtFrom) { where.push('issue_time >= ?'); params.push(dtFrom.length === 10 ? dtFrom + ' 00:00' : dtFrom); }
  const dtTo = clean(req.query.dateTo);
  if (dtTo) { where.push('issue_time <= ?'); params.push(dtTo.length === 10 ? dtTo + ' 23:59' : dtTo); }
  const { page, pageSize, offset } = parsePagination(req);
  const w = 'WHERE ' + where.join(' AND ');
  const total = db.prepare(`SELECT COUNT(*) c FROM ${TABLE_ISSUE} ${w}`).get(...params).c;
  const rows = db.prepare(`SELECT * FROM ${TABLE_ISSUE} ${w} ORDER BY issue_time DESC, issue_id DESC LIMIT ? OFFSET ?`)
    .all(...params, pageSize, offset);
  return { rows, data: rows, total, page, pageSize };
}

router.get('/issues', (req, res) => {
  try { res.json(queryIssues(req)); } catch (e) { return sendServerError(res, e); }
});

// 导出面单领用（静态路径必须在 /issues/:id 前）
router.get('/issues/export', (req, res) => {
  try {
    const { rows } = queryIssues({ ...req.query, page: 1, pageSize: 200000 });
    const header = ['领用时间', '客户', '快递', '领用数量', '备注', '录入人', '创建时间'];
    const aoa = [header].concat(rows.map((r) => [
      r.issue_time, r.customer_name, r.carrier, r.quantity, r.remark, r.created_by, r.created_at,
    ]));
    const ws = xlsx.utils.aoa_to_sheet(aoa);
    ws['!cols'] = header.map((h) => ({ wch: Math.max(10, String(h).length * 2) }));
    const wb = xlsx.utils.book_new();
    xlsx.utils.book_append_sheet(wb, ws, '面单领用');
    const buf = xlsx.write(wb, { type: 'buffer', bookType: 'xlsx', compression: true });
    const fname = '面单领用记录_' + new Date().toISOString().slice(0, 10).replace(/-/g, '') + '.xlsx';
    res.setHeader('Content-Disposition', "attachment; filename*=UTF-8''" + encodeURIComponent(fname));
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Cache-Control', 'no-store');
    writeLog(req, { table: TABLE_ISSUE, module: MODULE, action: 'export', targetId: 'all', content: { rows: rows.length } });
    res.send(buf);
  } catch (e) { return sendServerError(res, e); }
});

router.post('/issues', (req, res) => {
  try {
    const linkId = Number(req.body.link_id);
    const link = db.prepare(`SELECT * FROM ${TABLE_LINK} WHERE link_id=? AND is_deleted=0`).get(linkId);
    if (!link) return res.status(400).json({ error: '客户快递配置不存在或已停用' });
    const qty = Number(req.body.quantity);
    if (!Number.isInteger(qty) || qty <= 0) return res.status(400).json({ error: '领用单号数量必须为正整数' });
    const t = parseTime(req.body.issue_time);
    const info = db.prepare(`INSERT INTO ${TABLE_ISSUE}
      (customer_id,link_id,customer_name,carrier,quantity,issue_time,remark,created_by,created_by_id)
      VALUES (?,?,?,?,?,?,?,?,?)`)
      .run(link.customer_id, linkId, link.customer_name, link.carrier, qty, t,
        clean(req.body.remark), operatorName(req), req.user.user_id);
    writeLog(req, { table: TABLE_ISSUE, module: MODULE, action: 'create', targetId: info.lastInsertRowid,
      after: { link_id: linkId, quantity: qty } });
    res.status(201).json({ ok: true, issue_id: info.lastInsertRowid });
  } catch (e) {
    if (/必须|不存在|格式/.test(e.message)) return res.status(400).json({ error: e.message });
    return sendServerError(res, e);
  }
});

router.put('/issues/:id', (req, res) => {
  try {
    const id = Number(req.params.id);
    const old = db.prepare(`SELECT * FROM ${TABLE_ISSUE} WHERE issue_id=?`).get(id);
    if (!old) return res.status(404).json({ error: '领用记录不存在' });
    const qty = Number(req.body.quantity);
    if (!Number.isInteger(qty) || qty <= 0) return res.status(400).json({ error: '领用单号数量必须为正整数' });
    const t = parseTime(req.body.issue_time);
    db.prepare(`UPDATE ${TABLE_ISSUE} SET quantity=?,issue_time=?,remark=?,updated_at=datetime('now','localtime') WHERE issue_id=?`)
      .run(qty, t, clean(req.body.remark), id);
    writeLog(req, { table: TABLE_ISSUE, module: MODULE, action: 'update', targetId: id, before: old,
      after: { quantity: qty, issue_time: t, remark: clean(req.body.remark) } });
    res.json({ ok: true });
  } catch (e) {
    if (/必须|格式/.test(e.message)) return res.status(400).json({ error: e.message });
    return sendServerError(res, e);
  }
});

router.delete('/issues/:id', (req, res) => {
  const id = Number(req.params.id);
  const old = db.prepare(`SELECT * FROM ${TABLE_ISSUE} WHERE issue_id=?`).get(id);
  if (!old) return res.status(404).json({ error: '领用记录不存在' });
  db.prepare(`DELETE FROM ${TABLE_ISSUE} WHERE issue_id=?`).run(id);
  writeLog(req, { table: TABLE_ISSUE, module: MODULE, action: 'delete', targetId: id, before: old });
  res.json({ ok: true });
});

// ========== 库存统计（按 客户+快递 实时汇总，不存冗余） ==========
function stockRows(req) {
  const where = ['l.is_deleted=0'];
  const params = [];
  const cid = clean(req.query.customer_id);
  if (cid) { where.push('l.customer_id=?'); params.push(cid); }
  const carrier = clean(req.query.carrier);
  if (carrier) { where.push('l.carrier LIKE ? ESCAPE char(92)'); params.push('%' + escLike(carrier) + '%'); }
  const w = 'WHERE ' + where.join(' AND ');
  // ★ 2026-11-28 性能等价替换：相关子查询 → 预聚合 LEFT JOIN。
  //   两个一对多表必须各自先 GROUP BY 聚合，直接 JOIN 会使 SUM 翻倍（笛卡尔积）。
  //   字段名/类型/COALESCE 空值处理/remaining 计算完全不变。
  const rows = db.prepare(`SELECT l.link_id,l.customer_id,l.customer_name,l.carrier,l.current_price,
    COALESCE(rs.total_recharge,0) AS total_recharge,
    COALESCE(iss.total_issued,0) AS total_issued
    FROM ${TABLE_LINK} l
    LEFT JOIN (SELECT link_id, SUM(waybill_count) AS total_recharge FROM ${TABLE_RECORD} WHERE scope='customer' GROUP BY link_id) rs ON rs.link_id=l.link_id
    LEFT JOIN (SELECT link_id, SUM(quantity) AS total_issued FROM ${TABLE_ISSUE} GROUP BY link_id) iss ON iss.link_id=l.link_id
    ${w}
    ORDER BY l.customer_name, l.carrier`).all(...params);
  return rows.map((r) => ({ ...r, remaining: r.total_recharge - r.total_issued }));
}

router.get('/stock', (req, res) => {
  try {
    const rows = stockRows(req);
    res.json({ data: rows, total: rows.length });
  } catch (e) { return sendServerError(res, e); }
});

router.get('/stock/export', (req, res) => {
  try {
    const rows = stockRows(req);
    const header = ['客户', '快递', '当前单价', '累计充值单号数', '累计领用单号数', '剩余库存'];
    const aoa = [header].concat(rows.map((r) => [
      r.customer_name, r.carrier, r.current_price, r.total_recharge, r.total_issued, r.remaining,
    ]));
    const ws = xlsx.utils.aoa_to_sheet(aoa);
    ws['!cols'] = header.map((h) => ({ wch: Math.max(12, String(h).length * 2) }));
    const wb = xlsx.utils.book_new();
    xlsx.utils.book_append_sheet(wb, ws, '库存统计');
    const buf = xlsx.write(wb, { type: 'buffer', bookType: 'xlsx', compression: true });
    const fname = '充值库存统计_' + new Date().toISOString().slice(0, 10).replace(/-/g, '') + '.xlsx';
    res.setHeader('Content-Disposition', "attachment; filename*=UTF-8''" + encodeURIComponent(fname));
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Cache-Control', 'no-store');
    writeLog(req, { table: TABLE_LINK, module: MODULE, action: 'export', targetId: 'stock', content: { rows: rows.length } });
    res.send(buf);
  } catch (e) { return sendServerError(res, e); }
});

module.exports = router;
