// ============================================================================
// 面单异常 · 核心业务逻辑（2026-11-30）
// ----------------------------------------------------------------------------
// 1. 状态机：calcStatus 单一计算函数，杜绝同一快递单号状态冲突
// 2. 幂等 upsert：快递单号 waybill_no 唯一键，重复导入/录入只更新不建行
// 3. Excel 导入解析（客服“仓库发运”数据）+ 全文本导出（exceljs numFmt='@'）
// 4. 操作留痕（状态/入库单号/退件登记号/操作人/时间）
// ============================================================================

const xlsx = require('xlsx');
const ExcelJS = require('exceljs');

const STATUSES = ['仓内拦截', '已入库', '已揽收', '出仓拦截中', '客户正常签收', '拦截失败', '退件签收'];
// 新流程状态（显式动作驱动，见 services/waybillExceptionFlow.js）
// 2026-12-02 状态标卡改造：新增需跟踪路由（异常原因=已揽收）与已完结（填签收时间）。
const STATUSES_V2 = ['待仓库核实', '仓内拦截处理中', '仓外拦截处理中', '虚假路由处理中', '需跟踪路由', '已入库', '退件入库', '已补发', '已完结'];

// ---------- 日期时间格式 ----------
// 内部存储统一用 YYYY-MM-DD HH:MM:SS（SLA 计算、今日完结统计都按这个口径）；
// 展示给用户的「发货时间 / 登记时间」统一格式化为 YYYY/MM/DD HH:MM:SS。
// 支持的输入格式（全部自动规范化）：
//   完整格式：2026-10-03 09:05:07 / 2026/10/03 09:05:07 / 2026.10.03 09:05:07 / 2026-10-03T09:05:07
//   缺年份：10-3 / 10/3 / 10.3 → 今年 10-03 00:00:00
//   缺年份+时间：10-3 9:05 / 10/3 9:05 → 今年 10-03 09:05:00
// 不支持的模糊形式：1003 → 留给常规输入框自行校验，这里不猜。
const pad2 = (n) => String(n).padStart(2, '0');
// 正则匹配「月-日 [时:分[:秒]]」的短格式（不出现年份）
const SHORT_DATE_RE = /^(\d{1,2})[-/.](\d{1,2})(?:\s+(\d{1,2}):(\d{1,2})(?::(\d{1,2}))?)?$/;
// 中文日期时间：2026年12月02日 上午11:14:18 / 2026年12月2日下午2:05 / 2026年12月02日 11:14:18
const CN_DATE_RE = /^(\d{4})年(\d{1,2})月(\d{1,2})日?\s*(上午|下午|AM|PM)?\s*(\d{1,2}):(\d{1,2})(?::(\d{1,2}))?$/i;
function toDate(v) {
  const raw = String(v == null ? '' : v).trim();
  if (!raw) return null;
  const s = raw.replace('T', ' ');
  // 先试中文格式（含上午/下午 12 小时制）
  const cn = CN_DATE_RE.exec(s);
  if (cn) {
    let hh = Number(cn[5]);
    const ap = (cn[4] || '').toLowerCase();
    if ((ap === '下午' || ap === 'pm') && hh < 12) hh += 12;
    else if ((ap === '上午' || ap === 'am') && hh === 12) hh = 0;
    const d = new Date(Number(cn[1]), Number(cn[2]) - 1, Number(cn[3]), hh, Number(cn[6]), Number(cn[7] || 0));
    if (Number.isFinite(d.getTime()) && d.getMonth() === Number(cn[2]) - 1 && d.getDate() === Number(cn[3])) return d;
    return null;
  }
  // 再试短格式「月-日 [时:分[:秒]]」
  const m = SHORT_DATE_RE.exec(s);
  if (m) {
    const mm = Number(m[1]), dd = Number(m[2]);
    const hh = m[3] != null ? Number(m[3]) : 0;
    const mi = m[4] != null ? Number(m[4]) : 0;
    const ss = m[5] != null ? Number(m[5]) : 0;
    const d = new Date(new Date().getFullYear(), mm - 1, dd, hh, mi, ss);
    if (Number.isFinite(d.getTime()) && d.getMonth() === mm - 1 && d.getDate() === dd) return d;
    return null;
  }
  const d = new Date(s);
  return Number.isFinite(d.getTime()) ? d : null;
}
function formatDateTime(v) {
  const d = toDate(v);
  if (!d) return String(v == null ? '' : v).trim();
  return `${d.getFullYear()}/${pad2(d.getMonth() + 1)}/${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}
function normalizeDateTime(v) {
  const d = toDate(v);
  if (!d) return String(v == null ? '' : v).trim();
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

// ---------- 表头别名（客服导入字段） ----------
const HEADER_ALIASES = {
  ship_time:   ['发货时间', '发货日期', '出库时间', '出库日期', 'ship_time', '时间', 'date'],
  customer:    ['客户', '客户名称', '货主', '店铺', 'customer', '客户店铺'],
  warehouse:   ['仓库', '仓库名称', 'warehouse', '发货仓'],
  carrier:     ['快递公司', '承运商', '快递商', 'carrier', '快递商代码', '物流商'],
  waybill_no:  ['快递单号', '运单号', '发运面单号', '面单号', 'waybill_no', '物流单号', '单号'],
  delivery_status: ['派送状态', '派送状态(物流)', '派送状态（物流）', 'delivery_status'],
  status:      ['状态', '当前状态', '物流状态', 'status'],
};
// 全列导入（下载数据改完再导入）：导出文件里的业务列别名。
// 系统计算列（当前状态/SLA倒计时/登记时间/更新时间/操作人）不在其中，避免覆盖状态机。
const FULL_HEADER_ALIASES = {
  waybill_no: ['快递单号', '运单号', '面单号', 'waybill_no'],
  ship_time: ['发货时间', '发货日期'],
  customer: ['客户', '客户名称'],
  warehouse: ['仓库', '仓库名称'],
  carrier: ['快递公司', '承运商'],
  delivery_status: ['派送状态'],
  exception_type: ['异常类型'],
  exception_reason: ['初步核实状态', '异常原因'],
  inbound_no: ['入库单号'],
  reship_no: ['补发单号'],
  return_reg_no: ['退件登记号'],
  return_sign_status: ['退件签收状态'],
  sign_time: ['签收时间'],
  secondary_review_status: ['二次复核状态'],
  remark: ['备注'],
};

// resolveCol：精确匹配 → 模糊包含匹配（与蟹卡模块一致）
function resolveCol(headers, aliases) {
  const norm = (s) => String(s == null ? '' : s).replace(/\s+/g, '').toLowerCase();
  for (const a of aliases) {
    const i = headers.findIndex((h) => norm(h) === norm(a));
    if (i >= 0) return i;
  }
  for (const a of aliases) {
    const i = headers.findIndex((h) => {
      const hn = norm(h), an = norm(a);
      return hn && an && (hn.includes(an) || an.includes(hn));
    });
    if (i >= 0) return i;
  }
  return -1;
}

// ---------- 状态计算（单一收敛函数） ----------
// 入参 row 为 waybill_exception 的一行对象
// 规则：
//   - 退件签收闭环（return_sign_status 含“签收”）→ 退件签收
//   - 人工状态已到终态（客户正常签收/拦截失败/退件签收）→ 保留
//   - 人工状态为 已揽收/出仓拦截中 → 保留（客服/仓库跟进结果）
//   - 否则按入库单号计算：空=仓内拦截，有=已入库
function calcStatus(row) {
  const s = String(row.status || '').trim();
  const retSign = String(row.return_sign_status || '').trim();
  // 新录入行状态默认为空：只填了单号、未登记异常前不自动推断状态。
  if (!s) return '';
  // 新流程状态（显式动作驱动）不再被旧规则推断覆盖；仅旧数据/导入行（旧7态）走下面规则。
  if (STATUSES_V2.includes(s)) return s;
  if (retSign.includes('签收')) return '退件签收';
  if (s === '客户正常签收' || s === '拦截失败' || s === '退件签收') return s;
  if (s === '已揽收' || s === '出仓拦截中') return s;
  // 基础计算：入库单号有无
  return String(row.inbound_no || '').trim() ? '已入库' : '仓内拦截';
}

// ---------- 留痕 ----------
function writeLog(db, row, action, field, oldValue, newValue, operator, role) {
  try {
    db.prepare(
      `INSERT INTO waybill_exception_log (waybill_no, action, field, old_value, new_value, operator, operator_role)
       VALUES (?,?,?,?,?,?,?)`
    ).run(
      row.waybill_no || '', action, field || '',
      String(oldValue == null ? '' : oldValue), String(newValue == null ? '' : newValue),
      operator || '', role || ''
    );
  } catch (e) { /* 留痕失败不阻断业务 */ }
}

// ---------- 通用幂等 upsert ----------
// data 为要写入的字段对象；role/operator 用于留痕
// 返回 { id, waybill_no, created:boolean, changes:Object }
function upsert(db, data, { role = '', operator = '', action = '', logFields = [], created_by_id = 0, created_by = '' } = {}) {
  const waybillNo = String(data.waybill_no || '').trim();
  if (!waybillNo) throw new Error('快递单号不能为空');
  const existing = db.prepare('SELECT * FROM waybill_exception WHERE waybill_no=?').get(waybillNo);
  // 入库单号全表唯一（硬拦截）：粘贴/导入/批量改/PUT 都经过这里，与 flow 动作口径一致。
  const inbound = String(data.inbound_no == null ? '' : data.inbound_no).trim();
  if (inbound) {
    const hit = db.prepare('SELECT waybill_no FROM waybill_exception WHERE inbound_no=? AND waybill_no<>?').get(inbound, waybillNo);
    if (hit) throw new Error(`入库单号 ${inbound} 已被单号 ${hit.waybill_no} 占用，请检查`);
  }
  const now = new Date().toLocaleString('sv-SE', { hour12: false }).replace('T', ' ').slice(0, 19);
  // 发货时间/签收时间统一以横杠格式存储、斜杠格式展示（SLA/统计口径不变）
  for (const dtField of ['ship_time', 'sign_time']) {
    if (Object.prototype.hasOwnProperty.call(data, dtField) && String(data[dtField] || '').trim()) {
      data = { ...data, [dtField]: normalizeDateTime(data[dtField]) };
    }
  }
  let id, created = false;

  if (!existing) {
    const cols = ['waybill_no', 'ship_time', 'customer', 'warehouse', 'carrier', 'delivery_status', 'inbound_no', 'status',
      'sign_time', 'sign_status', 'return_reg_no', 'return_sign_status', 'return_sign_time',
      'exception_type', 'exception_reason', 'registered_at', 'sla_start_at', 'sla_days', 'finished_at', 'reship_no',
      'secondary_review_status', 'pending_wh', 'remark', 'operator', 'operator_role', 'created_by_id', 'created_by'];
    const vals = cols.map((c) => {
      if (c === 'created_by_id') return Number(created_by_id) || 0;
      if (c === 'created_by') return created_by || operator;
      // 登记时间：快递单号一有数据（新建行）就自动登记当前时间
      if (c === 'registered_at') return String(data.registered_at || '').trim() ? normalizeDateTime(data.registered_at) : now;
      // 当前状态默认为空：状态由显式动作驱动，未登记异常前不预设值
      if (c === 'status') return String(data.status || '').trim() || '';
      return data[c] == null ? '' : data[c];
    });
    const r = db.prepare(
      `INSERT INTO waybill_exception (${cols.join(',')}, created_at, updated_at)
       VALUES (${cols.map(() => '?').join(',')}, ?, ?)`
    ).run(...vals, now, now);
    id = r.lastInsertRowid;
    created = true;
  } else {
    id = existing.id;
    const allowed = ['ship_time', 'customer', 'warehouse', 'carrier', 'delivery_status', 'inbound_no', 'status',
      'sign_time', 'sign_status', 'return_reg_no', 'return_sign_status', 'return_sign_time',
      'exception_type', 'exception_reason', 'registered_at', 'sla_start_at', 'sla_days', 'finished_at', 'reship_no',
      'secondary_review_status', 'pending_wh', 'remark'];
    const sets = [], vals = [];
    for (const c of allowed) {
      if (Object.prototype.hasOwnProperty.call(data, c)) {
        sets.push(`${c}=?`);
        vals.push(data[c] == null ? '' : data[c]);
      }
    }
    if (operator !== undefined) { sets.push('operator=?'); vals.push(operator); }
    if (role !== undefined) { sets.push('operator_role=?'); vals.push(role); }
    sets.push('updated_at=?'); vals.push(now);
    if (sets.length) {
      db.prepare(`UPDATE waybill_exception SET ${sets.join(',')} WHERE id=?`).run(...vals, id);
    }
  }

  // 重算状态（基于最新的库内行）
  const fresh = db.prepare('SELECT * FROM waybill_exception WHERE id=?').get(id);
  const finalStatus = calcStatus(fresh);
  if (finalStatus !== fresh.status) {
    db.prepare('UPDATE waybill_exception SET status=?, updated_at=? WHERE id=?').run(finalStatus, now, id);
    writeLog(db, fresh, 'status_change', 'status', fresh.status, finalStatus, operator, role);
  }

  // 记录本次 upsert 的字段变更留痕
  if (existing) {
    for (const f of logFields.length ? logFields : Object.keys(data)) {
      const ov = existing[f], nv = data[f];
      if (ov !== nv && ov != null && nv != null) {
        writeLog(db, existing, action || 'manual_edit', f, ov, nv, operator, role);
      }
    }
  } else {
    writeLog(db, { waybill_no: waybillNo }, action || 'import', 'waybill_no', '', waybillNo, operator, role);
  }
  return { id, waybill_no: waybillNo, created, status: finalStatus };
}

// ---------- 快递单号换键（业务唯一键重命名） ----------
// waybill_no 是幂等唯一键，不能直接 UPDATE；改单号 = 把旧单号的整条业务记录迁移到新单号。
// 安全约束：新单号不能已存在（否则拒绝，绝不覆盖合并）；主表/留痕表/退货登记表的单号同步迁移；
//           新键已存在时抛错回滚（用事务）。
function renameWaybill(db, oldNo, newNo, { operator = '', role = '' } = {}) {
  oldNo = String(oldNo || '').trim();
  newNo = String(newNo || '').trim();
  if (!oldNo) throw new Error('原快递单号不能为空');
  if (!newNo) throw new Error('新快递单号不能为空');
  if (oldNo === newNo) return { id: null, waybill_no: newNo, renamed: false };
  const row = db.prepare('SELECT * FROM waybill_exception WHERE waybill_no=?').get(oldNo);
  if (!row) throw new Error('原快递单号不存在：' + oldNo);
  if (db.prepare('SELECT 1 FROM waybill_exception WHERE waybill_no=?').get(newNo)) {
    throw new Error('新快递单号已存在，不能覆盖合并：' + newNo);
  }
  const now = new Date().toLocaleString('sv-SE', { hour12: false }).replace('T', ' ').slice(0, 19);
  // 注意：生产用统一驱动适配层 src/db/driver.js（node:sqlite / wasm），没有 better-sqlite3 的
  // db.transaction() 方法。用通用 SQL 事务 BEGIN/COMMIT/ROLLBACK，三种驱动都支持。
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare('UPDATE waybill_exception SET waybill_no=?, operator=?, operator_role=?, updated_at=? WHERE id=?')
      .run(newNo, operator || row.operator, role || row.operator_role, now, row.id);
    db.prepare('UPDATE waybill_exception_log SET waybill_no=? WHERE waybill_no=?').run(newNo, oldNo);
    db.prepare('UPDATE waybill_return_reg SET waybill_no=? WHERE waybill_no=?').run(newNo, oldNo);
    writeLog(db, { waybill_no: newNo }, 'manual_edit', 'waybill_no', oldNo, newNo, operator, role);
    db.exec('COMMIT');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch (_) { /* 回滚失败不覆盖原始错误 */ }
    throw e;
  }
  return { id: row.id, waybill_no: newNo, renamed: true };
}

// ---------- 客服导入 Excel 解析 ----------
// 返回 { items:[...], skipped:number, error:String }
function parseImportExcel(buffer, full = false) {
  let wb;
  try { wb = xlsx.read(buffer, { type: 'buffer', cellDates: false, raw: false }); }
  catch (e) { throw new Error('文件解析失败，请确认是 xlsx/xls 格式'); }
  const sheet = wb.Sheets[wb.SheetNames[0]];
  if (!sheet) throw new Error('文件中没有工作表');
  const aoa = xlsx.utils.sheet_to_json(sheet, { header: 1, defval: '', blankrows: false, raw: false });
  if (aoa.length < 2) throw new Error('Excel 文件为空或仅含表头');

  const aliases = full ? FULL_HEADER_ALIASES : HEADER_ALIASES;
  // 在前 5 行找表头
  let headerRow = 0;
  for (let i = 0; i < Math.min(5, aoa.length); i++) {
    if (resolveCol(aoa[i], aliases.waybill_no) >= 0) { headerRow = i; break; }
  }
  const headers = aoa[headerRow];
  const idx = {};
  for (const key of Object.keys(aliases)) idx[key] = resolveCol(headers, aliases[key]);
  if (idx.waybill_no < 0) throw new Error('Excel 必须包含「快递单号」列');

  const items = [], seen = new Set();
  let skipped = 0;
  const fmt = (v) => {
    if (v == null) return '';
    if (typeof v === 'number') return Number.isInteger(v) ? String(v) : String(Math.round(v));
    return String(v).trim().replace(/\.0+$/, '');
  };
  for (let i = headerRow + 1; i < aoa.length; i++) {
    const row = aoa[i];
    const waybillNo = fmt(row[idx.waybill_no]);
    if (!waybillNo || seen.has(waybillNo)) { skipped++; continue; }
    seen.add(waybillNo);
    const item = { waybill_no: waybillNo };
    for (const key of Object.keys(idx)) {
      if (key === 'waybill_no') continue;
      item[key] = fmt(idx[key] >= 0 ? row[idx[key]] : '');
    }
    if (full) {
      // 全列导入：发货时间/签收时间统一转横杠存储格式
      for (const k of ['ship_time', 'sign_time']) {
        if (item[k]) item[k] = normalizeDateTime(item[k]);
      }
    } else {
      // 发货时间统一转横杠存储格式（斜杠展示由 formatDateTime 负责）
      item.ship_time = normalizeDateTime(item.ship_time || '');
      // 新流程初值：导入行进入「待仓库核实」，客服视图可见（原「仓库发运」是旧词表，已废弃）
      item.status = '待仓库核实';
    }
    items.push(item);
  }
  return { items, skipped };
}

// ---------- 生成退件登记号 ----------
function nextReturnRegNo(db) {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  const prefix = 'TJ-' + d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-';
  let n = 1;
  while (true) {
    const regNo = prefix + String(n).padStart(4, '0');
    if (!db.prepare('SELECT 1 FROM waybill_return_reg WHERE reg_no=?').get(regNo)) return regNo;
    n++;
  }
}

// ---------- 导出 Excel（全文本，numFmt='@'） ----------
// 列名表：与前端 COLS 一一对应。「初步核实状态」用于回导识别 exception_reason。
const EXPORT_COLUMNS = [
  ['waybill_no', '快递单号 *', 22], ['ship_time', '发货时间', 18], ['customer', '客户', 16],
  ['warehouse', '仓库', 14], ['carrier', '快递公司', 14], ['delivery_status', '派送状态', 14],
  ['exception_type', '异常类型', 12], ['exception_reason', '初步核实状态', 16], ['registered_at', '登记时间', 20],
  ['deadline', 'SLA 截止', 20], ['remaining_text', '剩余时间', 18], ['status', '当前状态', 18],
  ['inbound_no', '入库单号', 18], ['reship_no', '补发单号', 18], ['secondary_review_status', '二次复核状态', 18], ['return_reg_no', '退件登记号', 18],
  ['return_sign_status', '退件签收状态', 16], ['sign_time', '签收时间', 18], ['remark', '备注', 24],
  ['operator', '操作人', 12], ['updated_at', '更新时间', 20],
];
const EXPORT_PROP_SET = new Set(EXPORT_COLUMNS.map(c => c[0]));
const EXPORT_HEADER = EXPORT_COLUMNS.map(c => c[1]);
// props=null → 全部列；props=[prop,...] → 按页面可见列顺序导出（待仓库核实卡等）
async function buildExportBuffer(rows, props = null) {
  const cols = props && props.length
    ? props.filter(p => EXPORT_PROP_SET.has(p)).map(p => EXPORT_COLUMNS.find(c => c[0] === p))
    : EXPORT_COLUMNS;
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('面单异常');
  const addRow = (vals, isHeader) => {
    const r = ws.addRow(vals.map((v) => v == null ? '' : String(v)));
    r.eachCell((cell) => {
      cell.numFmt = '@';
      cell.alignment = { vertical: 'middle', horizontal: 'left' };
      if (isHeader) cell.font = { bold: true };
    });
  };
  addRow(cols.map((c) => c[1]), true);
  for (const r of rows) {
    addRow(cols.map((c) => r[c[0]]), false);
  }
  ws.columns = cols.map((c) => ({ width: c[2] }));
  return Buffer.from(await wb.xlsx.writeBuffer());
}

// ---------- 导入模板 Excel ----------
async function buildTemplateBuffer() {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('面单异常导入模板');
  const header = ['发货时间', '客户', '仓库', '快递公司', '快递单号', '派送状态', '状态'];
  const sample = ['2026/11/30 10:00:00', '示例客户', '示例仓库', 'SF', 'SF1234567890', '仓库发运', '待仓库核实'];
  const addRow = (vals, isHeader) => {
    const r = ws.addRow(vals.map((v) => String(v)));
    r.eachCell((cell) => { cell.numFmt = '@'; if (isHeader) cell.font = { bold: true }; });
  };
  addRow(header, true);
  addRow(sample, false);
  ws.columns = [{ width: 20 }, { width: 16 }, { width: 14 }, { width: 14 }, { width: 22 }, { width: 14 }, { width: 14 }];
  return Buffer.from(await wb.xlsx.writeBuffer());
}

module.exports = {
  STATUSES, STATUSES_V2, HEADER_ALIASES, resolveCol, calcStatus, writeLog, upsert, renameWaybill,
  formatDateTime, normalizeDateTime,
  EXPORT_COLUMNS, EXPORT_HEADER, parseImportExcel, nextReturnRegNo, buildExportBuffer, buildTemplateBuffer,
};
