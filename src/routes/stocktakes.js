// 盘点单（顶级直达主菜单）：Excel 导入 + 清洗分析在前端完成（SheetJS），
// 本路由负责「分析结果的归档」：保存快照 / 查看 / 再次打印 / 删除。
// 权限：auth + menuGate('stocktake')；只读角色只能看，不能归档/删除。
// 归档行仅归档人本人与超级管理员可删除；其他人只读（与调拨单行级规则一致）。
const express = require('express');
const router = express.Router();
const db = require('../db');
const { auth } = require('../middleware/auth');
const { menuGate, readonlyGate } = require('../middleware/rbac');
const { writeLog } = require('../services/auditLog');
const { sendServerError } = require('../utils/errorResponse');
const reportSvc = require('../services/stocktakeReport');
const entrySvc = require('../services/stocktakeEntry');
const { escLike } = require('../utils/likeEscape');
const { validateQuantity } = require('../utils/quantity');
const { normalizeYMD, validateYMD } = require('../utils/date');
const { rowKey } = require('../utils/stocktake');

router.use(auth);
router.use(menuGate('stocktake'));
router.use((req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS') return readonlyGate(req, res, next);
  next();
});

const TABLE = 'stocktake_archives';
const REPORT_TABLE = 'stocktake_reports';
const BATCH_TABLE = 'stocktake_print_batches';
// ★ 盘点方式：location=库位盘点（默认，向后兼容所有旧归档）/ goods=货品盘点
const MODE_LOCATION = 'location';
const MODE_GOODS = 'goods';
const VALID_MODES = [MODE_LOCATION, MODE_GOODS];
function normMode(m) { return VALID_MODES.indexOf(String(m || '').trim()) >= 0 ? String(m).trim() : MODE_LOCATION; }
const MODULE = '其他业务'; // 沿用现有审计模块枚举，不新增
// ★ 单次请求允许的最大行数：防止单请求写入超大 JSON 撑爆内存/磁盘（盘点表通常几百到几千行）
const MAX_ROWS = 20000;

// ★ 2026-11-27：行指纹（与 stocktakeEntry.rowKey 同口径）——用于判断归档行是否被批次覆盖
// ★ 2026-11-28（第三批）：公共实现已抽离到 src/utils/stocktake.js，保留薄包装以保持调用点不变。
function rowFp(r) { return rowKey(r); }

function clean(v) { return v == null ? '' : String(v).trim(); }
function operatorName(req) { return clean(req.user.display_name || req.user.username) || '未知用户'; }
function localDate(d) {
  const x = d instanceof Date ? d : new Date();
  const p = (n) => String(n).padStart(2, '0');
  return x.getFullYear() + '-' + p(x.getMonth() + 1) + '-' + p(x.getDate());
}
// 归档命名：货主名称-YYYY-MM-DD（导入日期=归档当天）
function makeArchiveName(owner, d) { return clean(owner || '未命名') + '-' + localDate(d); }

function canDelete(req, row) {
  if (!row) return false;
  if (req && req.user && req.user.role_code === 'super_admin') return true;
  const uid = req ? (req.user && req.user.user_id) : null;
  return uid != null && Number(row.created_by_id) === Number(uid);
}

// ★ 2026-11-28：录入人 = 报告创建人（首次录入者；报告 UPDATE 不覆盖 created_by）。
//   仅当状态为「部分录入/全部录入」（即报告存在）时有录入人；未录入为空。
function entryOwner(archiveId) {
  const rep = db.prepare(`SELECT created_by, created_by_id FROM ${REPORT_TABLE}
    WHERE archive_id=? ORDER BY report_id DESC LIMIT 1`).get(archiveId);
  return rep ? { entry_by: rep.created_by || '', entry_by_id: rep.created_by_id } : { entry_by: '', entry_by_id: null };
}
// 是否允许继续录入/编辑：未录入(entryById 为空)→不限；超级管理员→可绕过；否则仅录入人本人。
function canEntry(req, entryById) {
  if (entryById == null) return true; // 未录入不做限制
  if (req && req.user && req.user.role_code === 'super_admin') return true; // 超管可绕过
  const uid = req ? (req.user && req.user.user_id) : null;
  return uid != null && Number(entryById) === Number(uid);
}

// ★ 数字解析：必须兼容千分位逗号与空白（Excel 常见 "1,234"）。
//   旧实现直接 Number(v) 会把 "1,234" 解析成 NaN → 归 0，导致库存/可用合计与差异全部算错。
//   与前端 toNum() 保持同一语义。
function num(v) {
  const n = Number(String(v == null ? '' : v).replace(/,/g, '').trim());
  return Number.isFinite(n) ? n : 0;
}

function toDto(req, r, includeRows = true) {
  let rows = [];
  try { rows = JSON.parse(r.rows_json || '[]'); } catch (e) { rows = []; }
  // ★ 2026-11-27：录入状态（供列表页展示「状态」列）——区分「未录入/部分录入/全部录入」。
  //   判定：① 没有任何报告 → 'unsubmitted'；
  //        ② 报告存在但 submitted_batches 未覆盖「所有应该提交的批次」（打印批次 + 未打印数据）→ 'partial'；
  //        ③ submitted_batches 覆盖了「all」或覆盖了所有批次 → 'complete'。
  //   说明：对尚未产生任何打印批次的归档（rows 非空但 batches 为空），视为 'all' 这一个提交单位；
  //        一旦打印过批次，就是「打印批次 + 未打印数据」这套体系。
  let entry_status = 'unsubmitted';
  try {
    const rep = db.prepare(`SELECT submitted_batches FROM ${REPORT_TABLE}
      WHERE archive_id=? ORDER BY report_id DESC LIMIT 1`).get(r.archive_id);
    if (rep) {
      const submitted = JSON.parse(rep.submitted_batches || '[]');
      if (submitted.indexOf('all') >= 0) {
        entry_status = 'complete';
      } else {
        const batches = db.prepare(`SELECT batch_id FROM ${BATCH_TABLE} WHERE archive_id=?`).all(r.archive_id);
        const expectedBatches = batches.map((b) => 'batch_' + b.batch_id);
        // 已提交批次键集合
        const submittedSet = new Set(submitted);
        // 打印批次中未提交的
        const missingBatch = expectedBatches.some((k) => !submittedSet.has(k));
        // 若存在未打印数据（rows 中有未被任何已关联批次覆盖的），未打印数据批次键为 'unprinted'
        let hasUnprinted = false;
        if (rows.length) {
          // 用 row fingerprint 简单判断：任何 rows 未被 batches 的 rows 包含即视为有未打印数据
          const batchAllRows = [];
          for (const b of batches) {
            const br = db.prepare(`SELECT rows_json FROM ${BATCH_TABLE} WHERE batch_id=?`).get(b.batch_id);
            try { batchAllRows.push(...(JSON.parse(br.rows_json || '[]'))); } catch (_) {}
          }
          const fpSet = new Set(batchAllRows.map((x) => rowFp(x)));
          hasUnprinted = rows.some((x) => !fpSet.has(rowFp(x)));
        }
        const missingUnprinted = hasUnprinted && !submittedSet.has('unprinted');
        if (!missingBatch && !missingUnprinted) entry_status = 'complete';
        else entry_status = 'partial';
      }
    }
  } catch (_) { /* 任何异常都退化成 unsubmitted */ }
  // ★ 2026-11-28：录入人（报告创建人）+ 当前用户是否可继续录入
  const entryOwnerInfo = entryOwner(r.archive_id);
  const dto = {
    archive_id: r.archive_id,
    archive_name: r.archive_name || '',
    owner_name: r.owner_name || '',
    source: r.source || 'bests',                        // 数据来源：bests=百世WMS / wdt=旺店通WMS
    source_label: (r.source === 'wdt' ? '旺店通WMS' : '百世WMS'),
    stocktake_mode: r.stocktake_mode || MODE_LOCATION,     // 盘点方式：location / goods（旧归档默认 location）
    mode_label: (r.stocktake_mode === 'goods' ? '货品盘点' : '库位盘点'),
    batch_no: r.batch_no || '',                       // 归档时的打印批次
    archive_date: String(r.created_at || '').slice(0, 10), // 归档日期 YYYY-MM-DD
    archive_time: String(r.created_at || '').slice(0, 19), // 归档时间 YYYY-MM-DD HH:MM:SS（列表展示用）
    stocktake_mode: r.stocktake_mode || MODE_LOCATION,     // 盘点方式：location / goods（旧归档默认 location）
    stocktotal: rows.reduce((s, x) => s + num(x.stock_qty), 0),   // 库存数量合计
    avail_total: rows.reduce((s, x) => s + num(x.avail_qty), 0),   // 可用包装数量合计
    type_filter: r.type_filter || '',
    rows_per_page: r.rows_per_page || 20,
    total_count: r.total_count || rows.length,
    rows,                                   // 归档的行数据（查看/再次打印用）
    printed_at: r.printed_at || '',
    remark: r.remark || '',
    remark_by: r.remark_by || '',
    remark_time: r.remark_time || '',
    created_by: r.created_by || '',
    created_by_id: r.created_by_id,
    created_at: r.created_at,
    can_delete: canDelete(req, r),
    entry_status,
    entry_by: entryOwnerInfo.entry_by,       // 录入人（未录入为空）
    entry_by_id: entryOwnerInfo.entry_by_id,
    can_entry: canEntry(req, entryOwnerInfo.entry_by_id), // 当前用户可否继续录入/编辑
  };
  if (!includeRows) delete dto.rows;   // 列表不传输行数据，避免大 JSON
  return dto;
}

// 列表：只返回元数据不含 rows（避免列表传输大 JSON），查看/打印走 /:id
router.get('/', (req, res) => {
  try {
    // ★ 需求2：归档记录筛选。
    //   date=YYYY-MM-DD（单日期） / startDate=YYYY-MM-DD&endDate=YYYY-MM-DD（日期范围，默认本月）
    //   owner_name=模糊匹配；source=bests|wdt（可选筛选）
    //   limit=20|30|50|100|200|500（默认 20）；offset=N
    const date = clean(req.query.date);
    const startDate = clean(req.query.startDate);
    const endDate = clean(req.query.endDate);
    const ownerQ = clean(req.query.owner_name || req.query.owner);
    const sourceQ = clean(req.query.source);
    const limit = Math.min(500, Math.max(10, parseInt(req.query.limit, 10) || 20));
    const offset = Math.max(0, parseInt(req.query.offset, 10) || 0);
    const where = [], args = [];
    if (/^\d{4}-\d{2}-\d{2}$/.test(startDate)) {
      where.push("substr(created_at,1,10)>=?"); args.push(startDate);
    }
    if (/^\d{4}-\d{2}-\d{2}$/.test(endDate)) {
      where.push("substr(created_at,1,10)<=?"); args.push(endDate);
    }
    // 兼容旧版单日期筛选
    if (!startDate && !endDate && /^\d{4}-\d{2}-\d{2}$/.test(date)) {
      where.push("substr(created_at,1,10)=?"); args.push(date);
    }
    if (sourceQ === 'bests' || sourceQ === 'wdt') {
      where.push("source=?"); args.push(sourceQ);
    }
    if (ownerQ) {
      where.push("(owner_name LIKE ? ESCAPE char(92) OR archive_name LIKE ? ESCAPE char(92))"); const pat = '%' + escLike(ownerQ) + '%'; args.push(pat, pat);
    }
    const countSql = `SELECT COUNT(*) AS c FROM ${TABLE} ${where.length ? 'WHERE ' + where.join(' AND ') : ''}`;
    const total = db.prepare(countSql).get(...args).c;
    const sql = `SELECT archive_id, archive_name, owner_name, batch_no, stocktake_mode, source, type_filter, rows_per_page, total_count,
      rows_json, printed_at, remark, remark_by, remark_time, created_by, created_by_id, created_at FROM ${TABLE}
      ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY archive_id DESC LIMIT ? OFFSET ?`;
    const list = db.prepare(sql).all(...args, limit, offset);
    res.json({ data: list.map((r) => toDto(req, r, false)), total, limit, offset });
  } catch (e) {
    sendServerError(res, e);
  }
});

// GET /api/stocktakes/archives/day-coverage?startDate=YYYY-MM-DD&endDate=YYYY-MM-DD
// 有归档数据的日期标绿（供「盘点结果录入」页 DateRangePicker 的 coverageProvider 使用）。
// ★ created_at 存本地时间字符串，用 substr(created_at,1,10) 直取日期，勿用 date()/localtime（UTC 会偏 8h）。
router.get('/archives/day-coverage', (req, res) => {
  const RE = /^\d{4}-\d{2}-\d{2}$/;
  const startDate = String(req.query.startDate || '').trim();
  const endDate = String(req.query.endDate || '').trim();
  if (!RE.test(startDate) || !RE.test(endDate) || startDate > endDate) {
    return res.status(400).json({ error: '日期格式非法或起止倒置' });
  }
  try {
    const rows = db.prepare(
      `SELECT substr(created_at,1,10) AS d, COUNT(*) AS c FROM ${TABLE}
       WHERE substr(created_at,1,10) >= ? AND substr(created_at,1,10) <= ?
       GROUP BY substr(created_at,1,10)`
    ).all(startDate, endDate);
    const days = {};
    for (const r of rows) days[r.d] = { count: r.c };
    res.json({ startDate, endDate, days });
  } catch (e) { sendServerError(res, e); }
});


// ---------- 打印批次 ----------
// 批次号：PD + YYYYMMDD + 3 位序号（当天从 001 起），每次点击打印生成
function nextBatchNo() {
  const ymd = localDate(new Date()).replace(/-/g, '');
  const prefix = 'PD' + ymd;
  // ★ 用 SQL 取「前缀之后数字部分」的最大值：
  //   - 不能用 ORDER BY batch_no DESC 取末条：字符串比较下 '...099' > '...1000'，序号破千会错乱
  //   - 用 substr 精确匹配前缀（避免 LIKE 无 ESCAPE 触发安全测试；前缀为内部生成非用户输入）
  const row = db.prepare(
    `SELECT MAX(CAST(substr(batch_no, ?) AS INTEGER)) AS mx FROM ${BATCH_TABLE} WHERE substr(batch_no,1,?)=?`
  ).get(prefix.length + 1, prefix.length, prefix);
  const seq = (row && Number(row.mx) > 0 ? Number(row.mx) : 0) + 1;
  return prefix + String(seq).padStart(3, '0');
}

// 列表（供录入盘点结果时按批次筛选）：★ 优先按 archive_id 过滤——只显示本次归档关联的批次，
//   避免同货主其它表格/历史批次混入干扰判断。owner_name 仅作兼容回退（无归档上下文时用）。
// ★ 不取 rows_json：total_count 用 SQL 的 json_array_length 计算，避免把最多 200 条大 JSON
//   全部解析进内存（旧实现每条都 JSON.parse 一遍上千行，列表接口白白消耗 CPU/内存）。
//   json_valid 兜底：历史脏数据不是合法 JSON 时按 0 计，不抛错。
const COUNT_SQL = `CASE WHEN json_valid(rows_json) THEN json_array_length(rows_json) ELSE 0 END AS total_count`;
router.get('/batches', (req, res) => {
  try {
    const archiveId = parseInt(req.query.archive_id, 10);
    const owner = clean(req.query.owner_name);
    const cols = `batch_id, batch_no, owner_name, print_time, archive_id, created_by, created_at, ${COUNT_SQL}`;
    const all = Number.isFinite(archiveId) && archiveId > 0
      ? db.prepare(`SELECT ${cols} FROM ${BATCH_TABLE} WHERE archive_id=? ORDER BY batch_id DESC LIMIT 200`).all(archiveId)
      : owner
        ? db.prepare(`SELECT ${cols} FROM ${BATCH_TABLE} WHERE owner_name=? ORDER BY batch_id DESC LIMIT 200`).all(owner)
        : db.prepare(`SELECT ${cols} FROM ${BATCH_TABLE} ORDER BY batch_id DESC LIMIT 200`).all();
    const data = all.map((r) => ({
      batch_id: r.batch_id, batch_no: r.batch_no, owner_name: r.owner_name,
      print_time: r.print_time, archive_id: r.archive_id, created_by: r.created_by,
      created_at: r.created_at, total_count: Number(r.total_count) || 0,
    }));
    res.json({ data, total: data.length });
  } catch (e) { sendServerError(res, e); }
});

// 单条批次（含行数据）：录入时切换批次加载对应行。
// ★ 2026-11-25：同一行只归最后打印它的批次——若该批次有 archive_id，按同归档所有批次做「最后批次」分配，
//   只返回真正归属本批次的行（旧批次里被新批次覆盖的行不再返回，避免重复录入）。
router.get('/batches/:id', (req, res) => {
  try {
    const r = db.prepare(`SELECT * FROM ${BATCH_TABLE} WHERE batch_id=?`).get(req.params.id);
    if (!r) return res.status(404).json({ error: '批次不存在' });
    let rows = [];
    try { rows = JSON.parse(r.rows_json || '[]'); } catch (e) { rows = []; }
    if (r.archive_id) {
      const siblings = associatedBatches(r.archive_id);
      const mine = siblings.find((b) => Number(b.batch_id) === Number(r.batch_id));
      if (mine) rows = mine.rows;
    }
    res.json({ data: { batch_id: r.batch_id, batch_no: r.batch_no, owner_name: r.owner_name,
      print_time: r.print_time, rows } });
  } catch (e) { sendServerError(res, e); }
});

// 记录一次打印：★每次点击打印都新建一条批次（2026-11-25 用户需求：一份数据多次打印都要记录）。
//   内容去重已取消：同一行数据归属哪个批次，交给录入时的「只归最后打印它的批次」逻辑处理
//   （见 stocktakeEntry.assignRowsToLastBatch，按行指纹把每行只分给最后打印的批次）。
// ★ 批次号生成 + 写入放在同一个事务里（BEGIN IMMEDIATE 先取写锁）：
//   nextBatchNo() 是「读最大值 +1」，两个并发请求同时读到同一个序号会撞号。
router.post('/batches', (req, res) => {
  try {
    const b = req.body || {};
    const rows = Array.isArray(b.rows) ? b.rows : [];
    if (!rows.length) return res.status(400).json({ error: '没有可记录的打印数据' });
    if (rows.length > MAX_ROWS) return res.status(400).json({ error: '打印数据行数超出上限（' + MAX_ROWS + ' 行）' });
    const owner = clean(b.owner_name);
    const hash = clean(b.content_hash) || (owner + '|' + JSON.stringify(rows));
    const perPage = Math.min(100, Math.max(1, parseInt(b.rows_per_page, 10) || 20));
    const printTime = clean(b.print_time);
    const archiveId = parseInt(b.archive_id, 10);
    const archiveFk = Number.isFinite(archiveId) && archiveId > 0 ? archiveId : null;
    const who = operatorName(req), uid = req.user.user_id;
    let batchNo = '', id = 0;
    db.exec('BEGIN IMMEDIATE');
    try {
      batchNo = nextBatchNo();
      const info = db.prepare(`INSERT INTO ${BATCH_TABLE}
        (batch_no, owner_name, content_hash, rows_json, rows_per_page, print_time, archive_id, created_by, created_by_id)
        VALUES (?,?,?,?,?,?,?,?,?)`).run(batchNo, owner, hash, JSON.stringify(rows), perPage, printTime, archiveFk, who, uid);
      id = info.lastInsertRowid;
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
    writeLog(req, { module: MODULE, action: 'create', table: BATCH_TABLE, targetId: id,
      content: { batchNo, owner, count: rows.length, archive_id: archiveFk } });
    res.status(201).json({ ok: true, batch_id: id, batch_no: batchNo });
  } catch (e) { sendServerError(res, e); }
});

// 查看单条（含行数据）
router.get('/:id', (req, res) => {
  try {
    const r = db.prepare(`SELECT * FROM ${TABLE} WHERE archive_id=?`).get(req.params.id);
    if (!r) return res.status(404).json({ error: '归档不存在' });
    res.json({ data: toDto(req, r) });
  } catch (e) {
    sendServerError(res, e);
  }
});

// ★ 需求3：保存归档备注（列表点「备注」填写）。受 readonlyGate 保护（写操作）。
router.put('/:id/remark', (req, res) => {
  try {
    const r = db.prepare(`SELECT archive_id FROM ${TABLE} WHERE archive_id=?`).get(req.params.id);
    if (!r) return res.status(404).json({ error: '归档不存在' });
    const remark = String((req.body && req.body.remark) || '').trim().slice(0, 500);
    const time = String(new Date().toLocaleString('zh-CN', { hour12: false }));
    db.prepare(`UPDATE ${TABLE} SET remark=?, remark_by=?, remark_time=? WHERE archive_id=?`).run(
      remark, operatorName(req), time, req.params.id
    );
    writeLog(req, { module: MODULE, action: 'update', table: TABLE, targetId: req.params.id,
      content: { remark } });
    res.json({ ok: true, remark, remark_by: operatorName(req), remark_time: time });
  } catch (e) { sendServerError(res, e); }
});

// 保存归档：前端把分析后的行数据以 JSON 传回
router.post('/', (req, res) => {
  try {
    const b = req.body || {};
    const rows = Array.isArray(b.rows) ? b.rows : [];
    if (!rows.length) return res.status(400).json({ error: '没有可归档的数据' });
    if (rows.length > MAX_ROWS) return res.status(400).json({ error: '归档数据行数超出上限（' + MAX_ROWS + ' 行）' });
    const owner = clean(b.owner_name);
    const typeFilter = clean(b.type_filter);
    const stocktakeMode = normMode(b.stocktake_mode); // location / goods
    const source = b.source === 'wdt' ? 'wdt' : 'bests';  // bests=百世WMS / wdt=旺店通WMS（默认 bests，向后兼容）
    const perPage = Math.min(100, Math.max(1, parseInt(b.rows_per_page, 10) || 20));
    const printedAt = clean(b.printed_at);
    const batchNo = clean(b.batch_no);   // 归档时的打印批次（可为空，用户口径）
    const archiveName = makeArchiveName(owner, new Date());
    // ★ 2026-11-25：一份数据多次打印的每个批次都要关联本归档。
    //   batch_ids（前端本次会话所有已打印批次 ID）+ batch_no（兼容旧版/未传 ids 时按批次号认领）。
    const batchIds = Array.isArray(b.batch_ids) ? b.batch_ids.map((x) => parseInt(x, 10)).filter((x) => Number.isFinite(x) && x > 0) : [];
    const info = db.prepare(`INSERT INTO ${TABLE}
      (owner_name, type_filter, stocktake_mode, source, rows_per_page, total_count, rows_json, archive_name, batch_no, printed_at, created_by, created_by_id)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      owner, typeFilter, stocktakeMode, source, perPage, rows.length, JSON.stringify(rows), archiveName, batchNo, printedAt,
      operatorName(req), req.user.user_id
    );
    // 批次关联到本归档：只认领「尚未归属任何归档」的批次，避免改绑历史批次。
    const link = db.prepare(`UPDATE ${BATCH_TABLE} SET archive_id=? WHERE batch_id=? AND archive_id IS NULL`);
    for (const bid of batchIds) link.run(info.lastInsertRowid, bid);
    if (!batchIds.length && batchNo) {
      db.prepare(`UPDATE ${BATCH_TABLE} SET archive_id=? WHERE batch_no=? AND archive_id IS NULL`)
        .run(info.lastInsertRowid, batchNo);
    }
    writeLog(req, { module: MODULE, action: 'create', table: TABLE, targetId: info.lastInsertRowid,
      content: { owner, archiveName, typeFilter, count: rows.length, batchNo, batchIds } });
    res.status(201).json({ ok: true, id: info.lastInsertRowid });
  } catch (e) {
    sendServerError(res, e);
  }
});

// ---------- 盘点录入（多批次累积报告） ----------
function parseJsonArr(s) { try { const a = JSON.parse(s || '[]'); return Array.isArray(a) ? a : []; } catch (e) { return []; } }

function getArchiveRows(archiveId) {
  const arc = db.prepare(`SELECT rows_json FROM ${TABLE} WHERE archive_id=?`).get(archiveId);
  return arc ? parseJsonArr(arc.rows_json) : [];
}

// 归档关联的批次（含各自行），供「未打印数据」抵消与下拉选项。
// ★ 2026-11-25：一份数据多次打印会留下多个批次；录入时同一行只归「最后打印它的批次」，
//   避免同一行被多个批次重复录入。用 stocktakeEntry.assignRowsToLastBatch 按行指纹分配。
function associatedBatches(archiveId) {
  const raw = db.prepare(`SELECT batch_id, batch_no, print_time, rows_json FROM ${BATCH_TABLE}
    WHERE archive_id=? ORDER BY batch_id`).all(archiveId).map((b) => {
    const rows = parseJsonArr(b.rows_json);
    return { batch_id: b.batch_id, batch_no: b.batch_no, print_time: b.print_time, rows };
  });
  return entrySvc.assignRowsToLastBatch(raw).map((b) => ({ ...b, total_count: b.rows.length }));
}

// 录入状态：报告是否存在、已提交批次、下拉选项、未提交批次
function entryStatus(archiveId, req) {
  const report = db.prepare(`SELECT report_id, submitted_batches, created_by, created_by_id FROM ${REPORT_TABLE}
    WHERE archive_id=? ORDER BY report_id DESC LIMIT 1`).get(archiveId);
  const submitted = report ? parseJsonArr(report.submitted_batches) : [];
  const arcRows = getArchiveRows(archiveId);
  const batches = associatedBatches(archiveId);
  const unprinted = entrySvc.unprintedRows(arcRows, batches.map((b) => b.rows));
  // ★ 一旦提交过任何「具体批次/未打印数据」，「全部」就不再作为候选项：
  //   否则已录入的批次会被「全部」按默认值再覆盖一遍，且提醒里会出现无意义的「全部」。
  const partialDone = submitted.some((k) => k !== 'all');
  let options = [{ key: 'all', label: '全部', total_count: arcRows.length }]
    .concat(batches.map((b) => ({ key: 'batch_' + b.batch_id, label: b.batch_no,
      print_time: b.print_time, total_count: b.total_count })));
  if (unprinted.length) options.push({ key: 'unprinted', label: '未打印数据', total_count: unprinted.length });
  if (partialDone) options = options.filter((o) => o.key !== 'all');
  const allDone = submitted.indexOf('all') >= 0;
  const unsubmitted = allDone ? [] : options.filter((o) => submitted.indexOf(o.key) < 0);
  return {
    report_id: report ? report.report_id : 0,
    submitted_batches: submitted,
    options, unsubmitted,
    unprinted_count: unprinted.length,
    has_report: !!report,
    entry_by: report ? (report.created_by || '') : '',   // ★ 2026-11-28 录入人
    can_entry: canEntry(req, report ? report.created_by_id : null), // ★ 2026-11-28 当前用户可否继续录入
  };
}

// 录入状态查询（前端进入录入页 / 提交后刷新提醒用）
router.get('/:id/entry-status', (req, res) => {
  try { res.json({ data: entryStatus(req.params.id, req) }); }
  catch (e) { sendServerError(res, e); }
});

// 未打印数据 = 归档行中未被任何已关联批次覆盖的行
router.get('/:id/unprinted', (req, res) => {
  try {
    const arcRows = getArchiveRows(req.params.id);
    const batches = associatedBatches(req.params.id);
    const rows = entrySvc.unprintedRows(arcRows, batches.map((b) => b.rows));
    res.json({ data: { rows }, total: rows.length });
  } catch (e) { sendServerError(res, e); }
});

// 提交某批次录入：合并进该归档唯一的「累积报告」（按行指纹匹配），记录已提交批次。
// batch_key: 'all' | 'batch_<id>' | 'unprinted'
router.post('/:id/report', async (req, res) => {
  try {
    const arc = db.prepare(`SELECT * FROM ${TABLE} WHERE archive_id=?`).get(req.params.id);
    if (!arc) return res.status(404).json({ error: '归档不存在' });
    const b = req.body || {};
    const batchKey = clean(b.batch_key) || 'all';
    if (!['all', 'unprinted'].includes(batchKey) && !/^batch_\d+$/.test(batchKey)) {
      return res.status(400).json({ error: '批次标识非法' });
    }
    const baseRows = getArchiveRows(req.params.id);
    if (!baseRows.length) return res.status(400).json({ error: '归档数据为空，无法生成报告' });
    const submittedRows = Array.isArray(b.rows) ? b.rows : [];
    if (submittedRows.length > MAX_ROWS) return res.status(400).json({ error: '录入数据行数超出上限（' + MAX_ROWS + ' 行）' });
    // ★ 2026-11-28：录入校验（后端二次保障）——数量非负整数 / 盘盈行字段规则 / 日期格式。
    for (let i = 0; i < submittedRows.length; i++) {
      const s = submittedRows[i] || {};
      if (s.is_manual) {
        // 盘盈行：至少填写条码/名称/代码中的一项
        const hasIdentity = [s.goods_barcode, s.goods_name, s.goods_code]
          .some((v) => v != null && String(v).trim() !== '');
        if (!hasIdentity) return res.status(400).json({ error: '第' + (i + 1) + '行（盘盈行）：请至少填写条码、名称、代码中的一项' });
        // 盘盈行：实盘数量必填且为非负整数
        const err = validateQuantity(s.actual_qty, '实盘数量');
        if (err) return res.status(400).json({ error: '第' + (i + 1) + '行（盘盈行）' + err });
        // ★ 盘盈行：可用数量必须为 0——校验拦截非 0 值（后端亦需拦截）
        if (String(s.avail_qty == null ? '' : s.avail_qty).trim() !== '0' && String(s.avail_qty == null ? '' : s.avail_qty).trim() !== '') {
          return res.status(400).json({ error: '第' + (i + 1) + '行（盘盈行）：可用数量必须为 0' });
        }
        s.avail_qty = '0'; // 强制落库 0
        s.purpose = '盘盈'; // ★ 库位用途固定写入「盘盈」（不允许修改）
      } else {
        // 普通行：实盘数量可空（未录入），但填了就必须是非负整数
        const err = validateQuantity(s.actual_qty, '实盘数量', { allowBlank: true });
        if (err) return res.status(400).json({ error: '第' + (i + 1) + '行' + err });
      }
      // ★ 日期：修改了生产/失效日期的（date_edits），分隔符规范化 + 合法性校验
      if (s.date_edits && typeof s.date_edits === 'object') {
        for (const [f, label] of [['prod_date', '生产日期'], ['expire_date', '失效日期']]) {
          if (s.date_edits[f] != null && String(s.date_edits[f]).trim() !== '') {
            const derr = validateYMD(s.date_edits[f], label, { allowBlank: true });
            if (derr) return res.status(400).json({ error: '第' + (i + 1) + '行：' + derr });
            s.date_edits[f] = normalizeYMD(s.date_edits[f]);
          }
        }
      }
    }
    // 合并：从「当前累积报告的行」开始（若已有），再把本次提交按行指纹写回
    // ★ 2026-11-28 第二批：读-改-写必须在同一事务内完成。
    //   原实现「先 SELECT 报告 → JS 合并 → UPDATE/INSERT」没有事务包裹，两人同时录入
    //   同一归档时后写会覆盖前写（A 的实盘数凭空消失）。用 BEGIN IMMEDIATE 先取写锁，
    //   让并发的第二个请求排队而不是基于过期快照合并；写完立即 COMMIT，异常一律 ROLLBACK。
    //   注意：本项目 node:sqlite 驱动没有 db.transaction()，必须手写 BEGIN/COMMIT/ROLLBACK。
    let reportId, reportName, mergedCount, wasUpdate;
    db.exec('BEGIN IMMEDIATE');
    try {
      const report = db.prepare(`SELECT * FROM ${REPORT_TABLE} WHERE archive_id=? ORDER BY report_id DESC LIMIT 1`).get(req.params.id);
      // ★ 2026-11-28：录入权限限制——已有录入结果（状态部分/全部录入）时，只有录入人本人或超管可继续编辑。
      //   未录入（报告不存在）→ 任何人可录入；录入人 = 报告创建人（首次录入者，UPDATE 不改 created_by_id）。
      if (report && !canEntry(req, report.created_by_id)) {
        db.exec('ROLLBACK');
        return res.status(403).json({ error: '该盘点已由「' + (report.created_by || '他人') + '」录入，仅录入人本人或超级管理员可继续编辑' });
      }
      const currentRows = report ? parseJsonArr(report.rows_json) : baseRows.map((r) => ({ ...r, actual_qty: '' }));
      const merged = entrySvc.mergeSubmission(currentRows, submittedRows);
      const submittedSet = new Set(report ? parseJsonArr(report.submitted_batches) : []);
      submittedSet.add(batchKey);
      if (batchKey === 'all') { // 全部提交 = 所有批次完成
        associatedBatches(req.params.id).forEach((x) => submittedSet.add('batch_' + x.batch_id));
      }
      reportName = clean(b.report_name) || arc.archive_name || makeArchiveName(arc.owner_name, new Date());
      mergedCount = merged.length;
      wasUpdate = !!report;
      if (report) {
        db.prepare(`UPDATE ${REPORT_TABLE} SET rows_json=?, submitted_batches=?, report_name=? WHERE report_id=?`).run(
          JSON.stringify(merged), JSON.stringify(Array.from(submittedSet)), reportName, report.report_id
        );
        reportId = report.report_id;
      } else {
        const info = db.prepare(`INSERT INTO ${REPORT_TABLE}
          (archive_id, report_name, rows_json, submitted_batches, created_by, created_by_id)
          VALUES (?,?,?,?,?,?)`).run(
          req.params.id, reportName, JSON.stringify(merged), JSON.stringify(Array.from(submittedSet)), operatorName(req), req.user.user_id
        );
        reportId = info.lastInsertRowid;
      }
      db.exec('COMMIT');
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch (_) { /* 已回滚或未开启 */ }
      throw e;
    }
    // 事务已提交：审计日志与响应在事务外执行，避免把"已提交"误判为可回滚。
    // （writeLog 若抛错不应回滚已完成的业务写入，也不应让客户端看到 500 却实际已落库。）
    try {
      writeLog(req, { module: MODULE, action: wasUpdate ? 'update' : 'create', table: REPORT_TABLE, targetId: reportId,
        content: { archiveId: req.params.id, reportName, batchKey, count: mergedCount } });
    } catch (logErr) {
      console.error('[stocktakes/report] 审计日志写入失败（业务已提交）:', logErr && logErr.message);
    }
    res.status(201).json({ ok: true, id: reportId, report_name: reportName, status: entryStatus(req.params.id, req) });
  } catch (e) {
    sendServerError(res, e);
  }
});

// 报告列表（某归档下）
router.get('/:id/reports', (req, res) => {
  try {
    const list = db.prepare(`SELECT report_id, archive_id, report_name, created_by, created_at
      FROM ${REPORT_TABLE} WHERE archive_id=? ORDER BY report_id DESC`).all(req.params.id);
    res.json({ data: list, total: list.length });
  } catch (e) {
    sendServerError(res, e);
  }
});

// 查看单份报告（含行数据）
router.get('/report/:reportId', (req, res) => {
  try {
    const r = db.prepare(`SELECT * FROM ${REPORT_TABLE} WHERE report_id=?`).get(req.params.reportId);
    if (!r) return res.status(404).json({ error: '报告不存在' });
    let rows = [];
    try { rows = JSON.parse(r.rows_json || '[]'); } catch (e) { rows = []; }
    // ★ 2026-11-27：带出归档来源，供前端报告详情按旺店通口径渲染（货位/商家编码/是否正品）
    const repArc = db.prepare(`SELECT source FROM ${TABLE} WHERE archive_id=?`).get(r.archive_id) || {};
    res.json({ data: {
      report_id: r.report_id, archive_id: r.archive_id, report_name: r.report_name,
      source: repArc.source || 'bests',
      rows: reportSvc.withDiff(rows), submitted_batches: parseJsonArr(r.submitted_batches),
      status: entryStatus(r.archive_id, req), created_by: r.created_by, created_at: r.created_at,
    } });
  } catch (e) {
    sendServerError(res, e);
  }
});

// 导出报告 Excel（2 sheet：汇总 + 明细；差异行黄色）
router.get('/report/:reportId/export', async (req, res) => {
  try {
    const r = db.prepare(`SELECT * FROM ${REPORT_TABLE} WHERE report_id=?`).get(req.params.reportId);
    if (!r) return res.status(404).json({ error: '报告不存在' });
    let rows = [];
    try { rows = JSON.parse(r.rows_json || '[]'); } catch (e) { rows = []; }
    // ★ 2026-11-24 用户口径变更：未录入（实盘为空）不再按 0 计算，
    //   明细显示「未录入」、汇总显示「数据不全」（由 stocktakeReport.withDiff 统一处理）。
    //   历史参数 unsubmitted_zero=1 仅为兼容旧前端，保留但不再改写数据。
    // ★ 2026-11-27：归档来源决定导出口径（wdt=旺店通：商家编码/货位/可发库存/货区类型 + 是否正品）
    const arc = db.prepare(`SELECT owner_name, remark, created_at, source FROM ${TABLE} WHERE archive_id=?`).get(r.archive_id) || {};
    const buf = await reportSvc.buildReportWorkbook(rows, r.report_name, { source: arc.source === 'wdt' ? 'wdt' : 'bests' });
    // ★ 2026-11-25 需求2：命名 = 盘点报告+归档日期+货主+备注（例 盘点报告2026-11-25文多多…【全盘】）
    const date = String(arc.created_at || r.created_at || '').slice(0, 10);
    const owner = String(arc.owner_name || r.report_name || '盘点').trim();
    let remark = String(arc.remark || '').trim();
    if (remark && !/^【.*】$/.test(remark)) remark = '【' + remark + '】';
    const fname = encodeURIComponent('盘点报告' + date + owner + remark + '.xlsx');
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${fname}`);
    writeLog(req, { module: MODULE, action: 'export', table: REPORT_TABLE, targetId: r.report_id,
      content: { reportName: r.report_name, count: rows.length } });
    res.send(buf);
  } catch (e) {
    sendServerError(res, e);
  }
});

// 删除归档：仅归档人本人 / 超管（前端用随机 4 位数字做防误触确认，后端做行级权限校验）
router.delete('/:id', (req, res) => {
  try {
    const r = db.prepare(`SELECT * FROM ${TABLE} WHERE archive_id=?`).get(req.params.id);
    if (!r) return res.status(404).json({ error: '归档不存在' });
    if (!canDelete(req, r)) return res.status(403).json({ error: '仅归档人本人或超级管理员可删除' });
    // ★ 回收站留档：先快照归档 + 其下报告 + 被解绑的打印批次（在 BEGIN 之前读取），
    //   按恢复插入顺序：父表（归档）在前、子表（报告）在后；打印批次只是 UPDATE 解除关联，
    //   通过 restoreUpdates 恢复 archive_id 链接，不重复 INSERT 批次行本身。
    const reports = db.prepare(`SELECT * FROM ${REPORT_TABLE} WHERE archive_id=?`).all(req.params.id);
    const batches = db.prepare(`SELECT * FROM ${BATCH_TABLE} WHERE archive_id=?`).all(req.params.id);
    require('../services/recycleService').archiveRows({
      req, module: MODULE, table: TABLE, recordId: req.params.id,
      label: r.owner_name || r.archive_name || String(req.params.id),
      tables: [
        { table: TABLE, pk: 'archive_id', rows: [r] },
        { table: REPORT_TABLE, pk: 'report_id', rows: reports },
      ],
      extras: { linkedBatchIds: batches.map((b) => b.batch_id) },
      restoreUpdates: batches.map((b) => ({
        table: BATCH_TABLE,
        set: 'archive_id=' + Number(req.params.id),
        where: 'batch_id=?',
        params: [b.batch_id],
      })),
      note: '删除盘点归档（含报告，并解除打印批次关联）',
    });
    // 事务：删除归档 + 其下所有盘点报告 + 解除关联的打印批次（避免孤儿数据）
    // ★ 本项目 node:sqlite 无 db.transaction()，统一手写 BEGIN/COMMIT/ROLLBACK
    // 打印批次：归档删除后批次本身保留（它是打印流水，可能被其它地方引用），
    //   只把 archive_id 置空，避免指向已不存在的归档造成悬空引用。
    db.exec('BEGIN');
    try {
      db.prepare(`DELETE FROM ${REPORT_TABLE} WHERE archive_id=?`).run(req.params.id);
      db.prepare(`DELETE FROM ${TABLE} WHERE archive_id=?`).run(req.params.id);
      db.prepare(`UPDATE ${BATCH_TABLE} SET archive_id=NULL WHERE archive_id=?`).run(req.params.id);
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
    writeLog(req, { module: MODULE, action: 'delete', table: TABLE, targetId: req.params.id,
      content: { owner: r.owner_name, count: r.total_count } });
    res.json({ ok: true });
  } catch (e) {
    sendServerError(res, e);
  }
});

module.exports = router;
module.exports.canDelete = canDelete;
module.exports.entryOwner = entryOwner;
module.exports.canEntry = canEntry;
