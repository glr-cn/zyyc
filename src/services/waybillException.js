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
const STATUSES_V2 = ['待仓库核实', '仓内拦截处理中', '仓外拦截处理中', '虚假路由处理中', '已入库', '退件入库', '已补发'];

// ---------- 表头别名（客服导入字段） ----------
const HEADER_ALIASES = {
  ship_time:   ['发货时间', '发货日期', '出库时间', '出库日期', 'ship_time', '时间', 'date'],
  customer:    ['客户', '客户名称', '货主', '店铺', 'customer', '客户店铺'],
  warehouse:   ['仓库', '仓库名称', 'warehouse', '发货仓'],
  carrier:     ['快递公司', '承运商', '快递商', 'carrier', '快递商代码', '物流商'],
  waybill_no:  ['快递单号', '运单号', '发运面单号', '面单号', 'waybill_no', '物流单号', '单号'],
  status:      ['状态', '当前状态', '物流状态', 'status'],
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
function upsert(db, data, { role = '', operator = '', action = '', logFields = [] } = {}) {
  const waybillNo = String(data.waybill_no || '').trim();
  if (!waybillNo) throw new Error('快递单号不能为空');
  const existing = db.prepare('SELECT * FROM waybill_exception WHERE waybill_no=?').get(waybillNo);
  const now = new Date().toLocaleString('sv-SE', { hour12: false }).replace('T', ' ').slice(0, 19);
  let id, created = false;

  if (!existing) {
    const cols = ['waybill_no', 'ship_time', 'customer', 'warehouse', 'carrier', 'inbound_no', 'status',
      'sign_time', 'sign_status', 'return_reg_no', 'return_sign_status', 'return_sign_time',
      'exception_type', 'exception_reason', 'registered_at', 'sla_start_at', 'sla_days', 'finished_at', 'reship_no',
      'pending_wh', 'remark', 'operator', 'operator_role'];
    const vals = cols.map((c) => data[c] == null ? '' : data[c]);
    const r = db.prepare(
      `INSERT INTO waybill_exception (${cols.join(',')}, created_at, updated_at)
       VALUES (${cols.map(() => '?').join(',')}, ?, ?)`
    ).run(...vals, now, now);
    id = r.lastInsertRowid;
    created = true;
  } else {
    id = existing.id;
    const allowed = ['ship_time', 'customer', 'warehouse', 'carrier', 'inbound_no', 'status',
      'sign_time', 'sign_status', 'return_reg_no', 'return_sign_status', 'return_sign_time',
      'exception_type', 'exception_reason', 'registered_at', 'sla_start_at', 'sla_days', 'finished_at', 'reship_no',
      'pending_wh', 'remark'];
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

// ---------- 客服导入 Excel 解析 ----------
// 返回 { items:[...], skipped:number, error:String }
function parseImportExcel(buffer) {
  let wb;
  try { wb = xlsx.read(buffer, { type: 'buffer', cellDates: false, raw: false }); }
  catch (e) { throw new Error('文件解析失败，请确认是 xlsx/xls 格式'); }
  const sheet = wb.Sheets[wb.SheetNames[0]];
  if (!sheet) throw new Error('文件中没有工作表');
  const aoa = xlsx.utils.sheet_to_json(sheet, { header: 1, defval: '', blankrows: false, raw: false });
  if (aoa.length < 2) throw new Error('Excel 文件为空或仅含表头');

  // 在前 5 行找表头
  let headerRow = 0;
  for (let i = 0; i < Math.min(5, aoa.length); i++) {
    if (resolveCol(aoa[i], HEADER_ALIASES.waybill_no) >= 0) { headerRow = i; break; }
  }
  const headers = aoa[headerRow];
  const idx = {
    ship_time: resolveCol(headers, HEADER_ALIASES.ship_time),
    customer: resolveCol(headers, HEADER_ALIASES.customer),
    warehouse: resolveCol(headers, HEADER_ALIASES.warehouse),
    carrier: resolveCol(headers, HEADER_ALIASES.carrier),
    waybill_no: resolveCol(headers, HEADER_ALIASES.waybill_no),
    status: resolveCol(headers, HEADER_ALIASES.status),
  };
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
    items.push({
      waybill_no: waybillNo,
      ship_time: fmt(idx.ship_time >= 0 ? row[idx.ship_time] : ''),
      customer: fmt(idx.customer >= 0 ? row[idx.customer] : ''),
      warehouse: fmt(idx.warehouse >= 0 ? row[idx.warehouse] : ''),
      carrier: fmt(idx.carrier >= 0 ? row[idx.carrier] : ''),
      status: fmt(idx.status >= 0 ? row[idx.status] : '') || '仓库发运',
    });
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
const EXPORT_HEADER = ['发货时间', '客户', '仓库', '快递公司', '快递单号', '异常类型', '异常原因', '登记时间',
  'SLA 截止', '剩余时间', '当前状态', '入库单号', '补发单号',
  '退件登记号', '退件签收状态', '签收时间', '备注', '操作人', '更新时间'];
async function buildExportBuffer(rows) {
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
  addRow(EXPORT_HEADER, true);
  for (const r of rows) {
    addRow([r.ship_time, r.customer, r.warehouse, r.carrier, r.waybill_no, r.exception_type,
      r.exception_reason, r.registered_at, r.deadline, r.remaining_text, r.status,
      r.inbound_no, r.reship_no, r.return_reg_no, r.return_sign_status, r.sign_time,
      r.remark, r.operator, r.updated_at], false);
  }
  ws.columns = [{ width: 18 }, { width: 16 }, { width: 14 }, { width: 14 }, { width: 22 },
    { width: 12 }, { width: 12 }, { width: 20 }, { width: 20 }, { width: 18 },
    { width: 18 }, { width: 18 }, { width: 18 }, { width: 18 }, { width: 14 },
    { width: 18 }, { width: 24 }, { width: 12 }, { width: 20 }];
  return Buffer.from(await wb.xlsx.writeBuffer());
}

// ---------- 导入模板 Excel ----------
async function buildTemplateBuffer() {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('面单异常导入模板');
  const header = ['发货时间', '客户', '仓库', '快递公司', '快递单号', '状态'];
  const sample = ['2026-11-30 10:00:00', '示例客户', '示例仓库', 'SF', 'SF1234567890', '仓库发运'];
  const addRow = (vals, isHeader) => {
    const r = ws.addRow(vals.map((v) => String(v)));
    r.eachCell((cell) => { cell.numFmt = '@'; if (isHeader) cell.font = { bold: true }; });
  };
  addRow(header, true);
  addRow(sample, false);
  ws.columns = [{ width: 20 }, { width: 16 }, { width: 14 }, { width: 14 }, { width: 22 }, { width: 14 }];
  return Buffer.from(await wb.xlsx.writeBuffer());
}

module.exports = {
  STATUSES, STATUSES_V2, HEADER_ALIASES, resolveCol, calcStatus, writeLog, upsert,
  parseImportExcel, nextReturnRegNo, buildExportBuffer, buildTemplateBuffer,
};
