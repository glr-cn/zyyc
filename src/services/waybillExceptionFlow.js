// ============================================================================
// waybillExceptionFlow.js · 面单异常「异常处理工作台」状态机 + SLA（2026-12-01）
// ----------------------------------------------------------------------------
// 所有状态变更必须收敛到 applyFlowAction：
//   register(客服登记) → set_reason(仓库定原因) → fill_inbound/fill_reship/return_register(闭环)
// 状态由显式动作驱动，不再由 calcStatus 按 inbound_no 自动推断。
// 每次动作都写 waybill_exception_log（动作/旧值/新值/操作人/角色/时间）。
// ============================================================================

const TABLE = 'waybill_exception';

// 新状态枚举（旧 calcStatus 的 7 态不再由新流程产生）
const FLOW_STATUSES = [
  '待仓库核实',
  '仓内拦截处理中', '仓外拦截处理中', '虚假路由处理中',
  '已入库', '退件入库', '已补发',
];
const LEGACY_STATUSES = ['客户正常签收', '拦截失败'];
const TRACKING_STATUSES = ['待仓库核实', '仓内拦截处理中', '仓外拦截处理中', '虚假路由处理中'];

const EXCEPTION_TYPES = ['未揽收', '未中转'];
const EXCEPTION_REASONS = ['仓内拦截', '仓外拦截', '虚假路由'];
const REASON_STATUS = {
  '仓内拦截': '仓内拦截处理中',
  '仓外拦截': '仓外拦截处理中',
  '虚假路由': '虚假路由处理中',
};
const SLA_HOURS = { '仓内拦截': 72, '仓外拦截': 168, '虚假路由': 168 };

// 各动作允许的角色与前置状态
const ACTION_RULES = {
  register:        { roles: ['客服'], from: [null] },
  set_reason:      { roles: ['仓库'], from: ['待仓库核实'] },
  fill_inbound:    { roles: ['客服'], from: ['仓内拦截处理中', '虚假路由处理中'] },
  fill_reship:     { roles: ['客服'], from: ['虚假路由处理中'] },
  return_register: { roles: ['退货'], from: ['仓外拦截处理中'] },
};

// 通用字段更新白名单（不触发状态流转的普通字段）
const PATCH_FIELDS = {
  客服: ['ship_time', 'customer', 'warehouse', 'carrier', 'exception_type', 'inbound_no', 'reship_no', 'remark'],
  仓库: ['customer', 'warehouse', 'carrier', 'exception_reason', 'remark'],
  退货: ['return_reg_no', 'return_sign_status', 'sign_status', 'sign_time', 'remark'],
};

function nowStr(d = new Date()) {
  return d.toLocaleString('sv-SE', { hour12: false }).replace('T', ' ').slice(0, 19);
}
function parseTime(s) {
  if (!s) return NaN;
  const t = new Date(String(s).replace(' ', 'T'));
  const ms = t.getTime();
  return Number.isFinite(ms) ? ms : NaN;
}
function writeFlowLog(db, waybillNo, action, field, oldValue, newValue, operator, role) {
  try {
    db.prepare(
      `INSERT INTO waybill_exception_log (waybill_no, action, field, old_value, new_value, operator, operator_role)
       VALUES (?,?,?,?,?,?,?)`
    ).run(
      waybillNo || '', action, field || '',
      String(oldValue == null ? '' : oldValue), String(newValue == null ? '' : newValue),
      operator || '', role || ''
    );
  } catch (e) { /* 留痕失败不阻断业务 */ }
}

// ---------- SLA 计算（后端统一口径，前端只做本地倒计时显示） ----------
function calcSla(row, nowMs = Date.now()) {
  const finished = String((row && row.finished_at) || '').trim();
  if (finished) {
    return {
      sla_level: 'done', deadline: '', remaining_ms: 0, remaining_text: '已完结',
      finished_at: finished,
    };
  }
  const startMs = parseTime(row && row.sla_start_at);
  if (!Number.isFinite(startMs)) {
    return { sla_level: 'normal', deadline: '', remaining_ms: null, remaining_text: '—' };
  }
  const hours = SLA_HOURS[String((row && row.exception_reason) || '').trim()]
    || Number(row && row.sla_days) * 24 || 0;
  if (!hours) return { sla_level: 'normal', deadline: '', remaining_ms: null, remaining_text: '—' };

  const deadlineMs = startMs + hours * 3600 * 1000;
  const remaining = deadlineMs - nowMs;
  const deadline = new Date(deadlineMs).toLocaleString('sv-SE', { hour12: false }).replace('T', ' ').slice(0, 19);
  let level = 'normal';
  if (remaining < 0) level = 'overdue';
  else if (remaining <= 24 * 3600 * 1000) level = 'warning';

  const abs = Math.abs(remaining);
  const d = Math.floor(abs / 86400000);
  const h = Math.floor((abs % 86400000) / 3600000);
  const m = Math.floor((abs % 3600000) / 60000);
  const text = (remaining < 0 ? '超时 ' : '剩余 ') + (d ? d + ' 天 ' : '') + h + ' 小时 ' + m + ' 分';
  return { sla_level: level, deadline, remaining_ms: remaining, remaining_text: text };
}

/** 给列表行附加 SLA 字段（不改原对象） */
function withSla(row, nowMs = Date.now()) {
  return Object.assign({}, row, calcSla(row, nowMs));
}

/** 汇总卡片：{ warning, overdue, tracking, doneToday } */
function getSummary(db, nowMs = Date.now()) {
  const rows = db.prepare(`SELECT exception_reason, sla_days, sla_start_at, finished_at, status FROM ${TABLE}`).all();
  let warning = 0, overdue = 0, tracking = 0, doneToday = 0;
  const today = nowStr(new Date(nowMs)).slice(0, 10);
  for (const r of rows) {
    const s = calcSla(r, nowMs);
    if (s.sla_level === 'done') {
      if (String(r.finished_at || '').slice(0, 10) === today) doneToday++;
    } else {
      tracking++;
      if (s.sla_level === 'warning') warning++;
      else if (s.sla_level === 'overdue') overdue++;
    }
  }
  return { warning, overdue, tracking, doneToday };
}

// ---------- 核心收敛：显式动作驱动状态流转 ----------
/**
 * applyFlowAction(db, waybillNo, action, payload, { operator, role })
 * @returns { id, waybill_no, status, created, changedFields }
 * 失败抛错（路由层捕获返回 400），保证非法流转不落库。
 */
function applyFlowAction(db, waybillNo, action, payload = {}, { operator = '', role = '' } = {}) {
  const no = String(waybillNo || '').trim();
  if (!no) throw new Error('快递单号不能为空');
  const rule = ACTION_RULES[action];
  if (!rule) throw new Error('未知动作：' + action);
  if (!rule.roles.includes(role)) throw new Error(`动作 ${action} 不允许角色「${role}」执行`);

  const existing = db.prepare(`SELECT * FROM ${TABLE} WHERE waybill_no=?`).get(no);
  if (rule.from[0] === null && existing) throw new Error('该快递单号已存在，无法重复登记');
  if (rule.from[0] !== null) {
    if (!existing) throw new Error('未找到该快递单号');
    if (!rule.from.includes(String(existing.status || '').trim())) {
      throw new Error(`当前状态「${existing.status}」不允许执行 ${action}`);
    }
  }

  const now = nowStr();
  const p = payload || {};
  const sets = {};
  const changedFields = [];
  const put = (field, value) => {
    const nv = value == null ? '' : String(value).trim();
    if (!existing || String(existing[field] || '') !== nv) {
      sets[field] = nv;
      changedFields.push(field);
    }
  };

  // 各动作的专有字段与状态变更
  let newStatus = '';
  if (action === 'register') {
    const type = String(p.exception_type || '').trim();
    if (!EXCEPTION_TYPES.includes(type)) throw new Error('异常类型必须为：未揽收 / 未中转');
    put('exception_type', type);
    put('registered_at', now);
    newStatus = '待仓库核实';
  } else if (action === 'set_reason') {
    const reason = String(p.exception_reason || '').trim();
    if (!EXCEPTION_REASONS.includes(reason)) throw new Error('异常原因必须为：仓内拦截 / 仓外拦截 / 虚假路由');
    put('exception_reason', reason);
    put('sla_start_at', now);
    put('sla_days', SLA_HOURS[reason] / 24);
    put('pending_wh', 0);
    newStatus = REASON_STATUS[reason];
  } else if (action === 'fill_inbound') {
    const inbound = String(p.inbound_no || '').trim();
    if (!inbound) throw new Error('入库单号不能为空');
    put('inbound_no', inbound);
    put('finished_at', now);
    newStatus = '已入库';
  } else if (action === 'fill_reship') {
    const reship = String(p.reship_no || '').trim();
    if (!reship) throw new Error('补发单号不能为空');
    put('reship_no', reship);
    put('finished_at', now);
    newStatus = '已补发';
  } else if (action === 'return_register') {
    const reg = String(p.return_reg_no || '').trim() || generateReturnRegNo(db);
    if (db.prepare('SELECT 1 FROM waybill_return_reg WHERE reg_no=?').get(reg)) {
      throw new Error('退件登记号已存在：' + reg);
    }
    if (db.prepare('SELECT 1 FROM waybill_return_reg WHERE waybill_no=? AND reg_no<>?').get(no, reg)) {
      throw new Error('该快递单号已有退件登记');
    }
    const signStatus = String(p.return_sign_status || '待签收').trim();
    const signTime = String(p.return_sign_status || '').includes('签收')
      ? String(p.return_sign_time || now).trim() : String(p.return_sign_time || '').trim();
    put('return_reg_no', reg);
    put('return_sign_status', signStatus);
    put('return_sign_time', signTime);
    put('finished_at', now);
    newStatus = '退件入库';
    // 退件登记表同步落一行
    try {
      db.prepare(
        `INSERT INTO waybill_return_reg (reg_no, waybill_no, sign_status, sign_time, remark, operator, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?,?)`
      ).run(reg, no, signStatus, signTime, String(p.remark || '').trim(), operator, now, now);
    } catch (e) { /* 登记表写入失败不阻断主表 */ }
  }

  // 通用字段（角色白名单）随动作一并写入，保持 Excel 粘贴习惯
  const patchAllowed = PATCH_FIELDS[role] || [];
  for (const f of patchAllowed) {
    if (Object.prototype.hasOwnProperty.call(p, f)) {
      if (f === 'exception_type' || f === 'ship_time' || f === 'customer' || f === 'warehouse'
        || f === 'carrier' || f === 'remark' || f === 'sign_status' || f === 'sign_time'
        || f === 'return_sign_status' || f === 'return_sign_time' || f === 'return_reg_no'
        || f === 'inbound_no' || f === 'reship_no' || f === 'exception_reason') {
        put(f, p[f]);
      }
    }
  }

  // 执行写入（新建 or 更新）
  let id;
  const cols = Object.keys(sets);
  if (!existing) {
    cols.push('waybill_no', 'status', 'operator', 'operator_role', 'created_at', 'updated_at');
    const vals = cols.map((c) => {
      if (c === 'waybill_no') return no;
      if (c === 'status') return newStatus;
      if (c === 'operator') return operator;
      if (c === 'operator_role') return role;
      if (c === 'created_at' || c === 'updated_at') return now;
      return sets[c];
    });
    const r = db.prepare(
      `INSERT INTO ${TABLE} (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`
    ).run(...vals);
    id = r.lastInsertRowid;
  } else {
    cols.push('status', 'operator', 'operator_role', 'updated_at');
    const vals = cols.map((c) => {
      if (c === 'status') return newStatus || String(existing.status || '');
      if (c === 'operator') return operator;
      if (c === 'operator_role') return role;
      if (c === 'updated_at') return now;
      return sets[c];
    });
    id = existing.id;
    db.prepare(`UPDATE ${TABLE} SET ${cols.map((c) => c + '=?').join(',')} WHERE id=?`).run(...vals, id);
  }

  // 留痕：状态变更单独一条 + 每个字段变更一条
  const fresh = db.prepare(`SELECT * FROM ${TABLE} WHERE id=?`).get(id);
  if (existing && newStatus && String(existing.status || '') !== newStatus) {
    writeFlowLog(db, no, action, 'status', existing.status, newStatus, operator, role);
  }
  for (const f of cols) {
    if (f === 'created_at' || f === 'updated_at' || f === 'operator' || f === 'operator_role' || f === 'status') continue;
    const ov = existing ? existing[f] : '';
    if (String(ov || '') !== String(fresh[f] || '')) {
      writeFlowLog(db, no, action, f, ov, fresh[f], operator, role);
    }
  }
  if (!existing) writeFlowLog(db, no, action, 'waybill_no', '', no, operator, role);

  return { id, waybill_no: no, status: fresh.status, created: !existing, changedFields };
}

// ---------- 退件登记号生成（TJ-YYYYMMDD-XXXX） ----------
function generateReturnRegNo(db) {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  const prefix = 'TJ-' + d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-';
  let n = 1;
  while (true) {
    const reg = prefix + String(n).padStart(4, '0');
    if (!db.prepare('SELECT 1 FROM waybill_return_reg WHERE reg_no=?').get(reg)) return reg;
    n++;
  }
}

module.exports = {
  FLOW_STATUSES, LEGACY_STATUSES, TRACKING_STATUSES, EXCEPTION_TYPES, EXCEPTION_REASONS,
  REASON_STATUS, SLA_HOURS, ACTION_RULES, PATCH_FIELDS,
  nowStr, parseTime, calcSla, withSla, getSummary, applyFlowAction, generateReturnRegNo,
};
