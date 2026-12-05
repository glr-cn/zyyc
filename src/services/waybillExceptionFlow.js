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
// 2026-12-02 状态标卡改造：新增「需跟踪路由」（异常原因=已揽收）与「已完结」（填签收时间）。
const FLOW_STATUSES = [
  '待仓库核实',
  '仓内拦截处理中', '仓外拦截处理中', '虚假路由处理中', '需跟踪路由',
  '已入库', '退件入库', '已补发', '已完结',
];
const LEGACY_STATUSES = ['客户正常签收', '拦截失败'];
const TRACKING_STATUSES = ['待仓库核实', '仓内拦截处理中', '仓外拦截处理中', '虚假路由处理中', '需跟踪路由'];

const EXCEPTION_TYPES = ['未揽收', '未中转'];
const EXCEPTION_REASONS = ['仓内拦截', '仓外拦截', '虚假路由', '已揽收'];
const REASON_STATUS = {
  '仓内拦截': '仓内拦截处理中',
  '仓外拦截': '仓外拦截处理中',
  '虚假路由': '虚假路由处理中',
  '已揽收': '需跟踪路由',
};
const SLA_HOURS = { '仓内拦截': 72, '仓外拦截': 168, '虚假路由': 168, '已揽收': 168 };

// 跟踪路由卡二次复核状态：拦截入库（转拦截件）/ 换单补发（写补发单号，不移卡）
const SECONDARY_REVIEW_STATUSES = ['拦截入库', '换单补发'];

// 初步核实状态（原「异常原因」）：全部选项都可改名/改进入标卡/删除，字典表里存全量。
// card 是进入的标卡（pending/inbound/tracking/done），决定保存后单据出现在哪个标卡；
// flow 是内部流转环节（仓内拦截/仓外拦截/虚假路由/已揽收），决定内部状态、SLA 时长与后续可填字段。
// 初次使用（字典表无记录）用内置 4 项作为种子。
const REASON_CARDS = [
  { key: 'pending', label: '待仓库核实' },
  { key: 'inbound', label: '拦截件' },
  { key: 'tracking', label: '跟踪路由' },
  { key: 'ziti', label: '自提' },
  { key: 'done', label: '已完结' },
];
const CARD_KEYS = REASON_CARDS.map((c) => c.key);
const FLOW_TO_CARD = { '仓内拦截': 'inbound', '仓外拦截': 'tracking', '虚假路由': 'tracking', '已揽收': 'tracking' };
// 换卡时给新卡一个默认内部环节；旧环节保留时沿用（兼容历史字典数据）
const CARD_DEFAULT_FLOW = { inbound: '仓内拦截', tracking: '已揽收', pending: '', ziti: '', done: '' };
const DEFAULT_REASON_OPTIONS = [
  { value: '仓内拦截', card: 'inbound', flow: '仓内拦截' },
  { value: '仓外拦截', card: 'tracking', flow: '仓外拦截' },
  { value: '虚假路由', card: 'tracking', flow: '虚假路由' },
  { value: '已揽收', card: 'tracking', flow: '已揽收' },
  { value: '自提', card: 'ziti', flow: '' },
];
function normalizeReasonOption(o) {
  if (!o) return null;
  const value = typeof o.value === 'string' ? o.value.trim() : '';
  if (!value) return null;
  let card = CARD_KEYS.includes(o.card) ? o.card : '';
  let f = String(o.flow || '').trim();
  if (!REASON_STATUS[f]) f = '';
  // 历史字典只有 flow：按 flow 反推 card
  if (!card && f) card = FLOW_TO_CARD[f];
  // 新字典只有 card：按 card 补默认 flow
  if (card && !f) f = CARD_DEFAULT_FLOW[card];
  if (!card) return null;
  return { value, card, flow: f };
}
function getReasonOptions(db) {
  try {
    const row = db.prepare("SELECT value FROM app_settings WHERE key='waybill_exception_reason_options'").get();
    if (row && row.value) {
      const parsed = JSON.parse(row.value);
      if (Array.isArray(parsed)) {
        const seen = new Set();
        const list = [];
        for (const o of parsed) {
          const item = normalizeReasonOption(o);
          if (!item || seen.has(item.value)) continue;
          seen.add(item.value);
          list.push(item);
        }
        return list;
      }
    }
  } catch (_) { /* 字典损坏时用内置种子 */ }
  return DEFAULT_REASON_OPTIONS.map((o) => Object.assign({}, o));
}
function resolveReason(db, reason) {
  return getReasonOptions(db).find((o) => o.value === String(reason || '').trim()) || null;
}
function assertInboundUnique(db, inbound, excludeNo) {
  const no = String(inbound || '').trim();
  if (!no) return;
  const hit = db.prepare(`SELECT waybill_no FROM ${TABLE} WHERE inbound_no=? AND waybill_no<>?`).get(no, String(excludeNo || ''));
  if (hit) throw new Error(`入库单号 ${no} 已被单号 ${hit.waybill_no} 占用，请检查`);
}

// 各动作允许的角色与前置状态
const ACTION_RULES = {
  register:        { roles: ['客服'], from: [null] },
  // 初步核实状态允许随时修改（含已完结/自提）：按新字典项重算标卡、状态与 SLA。
  set_reason:      { roles: ['仓库'], from: '*' },
  fill_inbound:    { roles: ['客服'], from: ['仓内拦截处理中', '虚假路由处理中'] },
  fill_reship:     { roles: ['客服'], from: ['虚假路由处理中'] },
  // 需跟踪路由：客服填签收时间（不能晚于当前时间）→ 已完结
  fill_sign:       { roles: ['客服'], from: ['需跟踪路由'] },
  // 二次复核：拦截入库转拦截件重起 72h；换单补发只记录补发单号，不移卡/不清 SLA
  secondary_inbound: { roles: ['客服'], from: ['需跟踪路由'] },
  secondary_reship:  { roles: ['客服'], from: ['需跟踪路由'] },
  return_register: { roles: ['退货'], from: ['仓外拦截处理中'] },
};

// 通用字段更新白名单（不触发状态流转的普通字段）
// 2026-12-01：取消三视图后，所有业务字段对所有角色放开；系统计算列
// （status/operator/remaining_text/registered_at/sla_*/finished_at/updated_at）仍不可直接改。
const ALL_PATCH_FIELDS = [
  'ship_time', 'customer', 'warehouse', 'carrier', 'delivery_status',
  'exception_type', 'exception_reason', 'inbound_no', 'reship_no',
  'return_reg_no', 'return_sign_status', 'sign_status', 'sign_time',
  'remark', 'pending_wh',
];
const PATCH_FIELDS = {
  客服: ALL_PATCH_FIELDS,
  仓库: ALL_PATCH_FIELDS,
  退货: ALL_PATCH_FIELDS,
};

function nowStr(d = new Date()) {
  return d.toLocaleString('sv-SE', { hour12: false }).replace('T', ' ').slice(0, 19);
}
function parseTime(s) {
  if (!s) return NaN;
  const raw = String(s).trim().replace('T', ' ');
  let t;
  // 中文日期时间：2026年12月02日 上午11:14:18（含上午/下午 12 小时制）
  const cn = /^(\d{4})年(\d{1,2})月(\d{1,2})日?\s*(上午|下午|AM|PM)?\s*(\d{1,2}):(\d{1,2})(?::(\d{1,2}))?$/i.exec(raw);
  if (cn) {
    let hh = Number(cn[5]);
    const ap = (cn[4] || '').toLowerCase();
    if ((ap === '下午' || ap === 'pm') && hh < 12) hh += 12;
    else if ((ap === '上午' || ap === 'am') && hh === 12) hh = 0;
    t = new Date(Number(cn[1]), Number(cn[2]) - 1, Number(cn[3]), hh, Number(cn[6]), Number(cn[7] || 0));
    if (t.getMonth() !== Number(cn[2]) - 1 || t.getDate() !== Number(cn[3])) return NaN;
  } else {
    // 与 svc.toDate 一致的「月-日」短格式：补当前年份，避免 new Date('10-3') 变 Invalid Date
    const short = /^(\d{1,2})[-/.](\d{1,2})(?:\s+(\d{1,2}):(\d{1,2})(?::(\d{1,2}))?)?$/.exec(raw);
    if (short) {
      const mm = Number(short[1]), dd = Number(short[2]);
      t = new Date(new Date().getFullYear(), mm - 1, dd,
        Number(short[3] || 0), Number(short[4] || 0), Number(short[5] || 0));
      if (t.getMonth() !== mm - 1 || t.getDate() !== dd) return NaN;
    } else {
      // 斜杠/点号日期统一为横杠再解析：new Date('2026/12/02T11:14:18') 是 Invalid Date
      t = new Date(raw.replace(/[/.]/g, '-').replace(' ', 'T'));
    }
  }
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
  // 二次复核「拦截入库」保留初步核实状态（已揽收）但按 72h 重起，
  // 故优先取动作落库的 sla_days；旧数据 sla_days=0 时回退按原因取时长。
  const hours = Number(row && row.sla_days) * 24
    || SLA_HOURS[String((row && row.exception_reason) || '').trim()] || 0;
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

/**
 * 汇总卡片：{ warning, overdue, tracking, doneToday, cards }。
 * viewStatuses 传入时只统计该子视图负责的状态；filteredRows 传入时基于已筛选行统计（口径与列表一致）。
 * cards 为 5 张状态标卡计数（all/pending/inbound/tracking/done），调用方传入忽略 card 自身、
 * 保留其他筛选的行；这里按 CARD_STATUS 判定归属。
 */
const CARD_STATUS = {
  pending: ['待仓库核实'],
  inbound: ['仓内拦截处理中'],
  // 2026-12-05：跟踪路由标卡只归入需跟踪路由；虚假路由处理中/仓外拦截处理中留在库里但不显示
  tracking: ['需跟踪路由'],
};
function cardOf(r) {
  const st = String((r && r.status) || '');
  // 自提：初步核实状态=自提，放在已完结前，代表无需再查看；优先于 finished_at 判定，避免被 done 吞掉。
  if (String((r && r.exception_reason) || '').trim() === '自提') return 'ziti';
  if (String((r && r.finished_at) || '').trim()) return 'done';
  if (CARD_STATUS.pending.includes(st)) return 'pending';
  if (CARD_STATUS.inbound.includes(st)) return 'inbound';
  if (CARD_STATUS.tracking.includes(st)) return 'tracking';
  return null; // 空状态 / 归档旧数据 / 其它：不计入 6 卡（all 用总数）
}
function getSummary(db, nowMs = Date.now(), viewStatuses = null, filteredRows = null) {
  const rows = filteredRows || db.prepare(`SELECT exception_reason, sla_days, sla_start_at, finished_at, status FROM ${TABLE}`).all();
  let warning = 0, overdue = 0, tracking = 0, doneToday = 0;
  const cards = { all: rows.length, pending: 0, inbound: 0, tracking: 0, ziti: 0, done: 0 };
  const today = nowStr(new Date(nowMs)).slice(0, 10);
  for (const r of rows) {
    if (viewStatuses && !viewStatuses.includes(String(r.status || ''))) continue;
    const s = calcSla(r, nowMs);
    if (s.sla_level === 'done') {
      if (String(r.finished_at || '').slice(0, 10) === today) doneToday++;
    } else {
      tracking++;
      if (s.sla_level === 'warning') warning++;
      else if (s.sla_level === 'overdue') overdue++;
    }
    const c = cardOf(r);
    if (c) cards[c]++;
  }
  return { warning, overdue, tracking, doneToday, cards };
}

// ---------- 核心收敛：显式动作驱动状态流转 ----------
/**
 * applyFlowAction(db, waybillNo, action, payload, { operator, role })
 * @returns { id, waybill_no, status, created, changedFields }
 * 失败抛错（路由层捕获返回 400），保证非法流转不落库。
 */
function applyFlowAction(db, waybillNo, action, payload = {}, { operator = '', role = '', created_by_id = 0, created_by = '' } = {}) {
  const no = String(waybillNo || '').trim();
  if (!no) throw new Error('快递单号不能为空');
  const rule = ACTION_RULES[action];
  if (!rule) throw new Error('未知动作：' + action);
  if (!rule.roles.includes(role)) throw new Error(`动作 ${action} 不允许角色「${role}」执行`);

  const existing = db.prepare(`SELECT * FROM ${TABLE} WHERE waybill_no=?`).get(no);
  // register 是「新建登记」动作，但新录入行状态默认为空（只填了单号）时，
  // 允许补填异常类型完成登记；只有已经有状态的重复登记才拒绝。
  if (rule.from[0] === null && existing && String(existing.status || '').trim()) {
    throw new Error('该快递单号已存在，无法重复登记');
  }
  if (rule.from[0] !== null) {
    if (!existing) throw new Error('未找到该快递单号');
    // from='*'：任意当前状态都允许（初步核实状态可随时改）；仍需记录存在。
    if (rule.from !== '*' && !rule.from.includes(String(existing.status || '').trim())) {
      throw new Error(`当前状态「${existing.status}」不允许执行 ${action}`);
    }
  }

  const now = nowStr();
  const p = payload || {};
  const sets = {};
  const changedFields = [];
  const put = (field, value) => {
    let nv = value == null ? '' : String(value).trim();
    // 发货时间：斜杠展示格式统一转横杠存储（SLA/统计口径一致）
    if (field === 'ship_time' && nv) {
      const d = new Date(nv.replace('T', ' '));
      if (Number.isFinite(d.getTime())) {
        const p2 = (x) => String(x).padStart(2, '0');
        nv = `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`;
      }
    }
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
    // 初步核实状态：按字典项的 card（进入标卡）与 flow（内部环节）决定内部状态与 SLA。
    const opt = resolveReason(db, reason);
    if (!opt) throw new Error('初步核实状态无效：' + (reason || '空'));
    put('exception_reason', reason);
    put('pending_wh', 0);
    if (opt.flow && REASON_STATUS[opt.flow]) {
      put('sla_start_at', now);
      put('sla_days', SLA_HOURS[opt.flow] / 24);
      newStatus = REASON_STATUS[opt.flow];
    } else if (opt.card === 'pending') {
      put('sla_start_at', '');
      put('sla_days', 0);
      newStatus = '待仓库核实';
    } else if (opt.card === 'ziti' || opt.card === 'done') {
      // 自提/已完结均为无需再查看的终态：写完结时间与终态；自提由 cardOf 优先归入自提卡。
      put('finished_at', now);
      newStatus = '已完结';
    } else if (opt.card === 'inbound') {
      put('sla_start_at', now);
      put('sla_days', 3);
      newStatus = '仓内拦截处理中';
    } else if (opt.card === 'tracking') {
      put('sla_start_at', now);
      put('sla_days', 7);
      newStatus = '需跟踪路由';
    } else {
      throw new Error('初步核实状态未配置进入标卡：' + reason);
    }
    // 从终态（已完结/自提/已入库等）改到非终态时清空完结时间，否则 cardOf/calcSla 仍判为已完结
    if (newStatus !== '已完结') put('finished_at', '');
  } else if (action === 'fill_inbound') {
    const inbound = String(p.inbound_no || '').trim();
    if (!inbound) throw new Error('入库单号不能为空');
    assertInboundUnique(db, inbound, no);
    put('inbound_no', inbound);
    put('finished_at', now);
    newStatus = '已入库';
  } else if (action === 'fill_reship') {
    const reship = String(p.reship_no || '').trim();
    if (!reship) throw new Error('补发单号不能为空');
    put('reship_no', reship);
    put('finished_at', now);
    newStatus = '已补发';
  } else if (action === 'fill_sign') {
    // 需跟踪路由 → 已完结：签收时间必填、格式有效、不能晚于当前时间（前端也校验，后端再兜底）
    const signTime = String(p.sign_time || '').trim();
    if (!signTime) throw new Error('签收时间不能为空');
    // 必须为「日期+时间」：含时间分隔符 :（与发货时间同口径，但签收强制带时间）
    if (!/:/.test(signTime)) throw new Error('签收时间必须为日期+时间格式，例如 2026/12/02 11:14:18');
    const signMs = parseTime(signTime);
    if (!Number.isFinite(signMs)) throw new Error('签收时间格式无效');
    if (signMs > Date.now() + 60 * 1000) throw new Error('签收时间不能晚于当前时间');
    put('sign_time', nowStr(new Date(signMs)));
    put('finished_at', now);
    newStatus = '已完结';
  } else if (action === 'secondary_inbound') {
    const value = String(p.secondary_review_status || '').trim();
    if (value !== '拦截入库') throw new Error('二次复核状态必须为：拦截入库');
    put('secondary_review_status', value);
    put('sla_start_at', now);
    put('sla_days', 3);
    put('finished_at', '');
    newStatus = '仓内拦截处理中';
  } else if (action === 'secondary_reship') {
    const reship = String(p.reship_no || '').trim();
    if (!reship) throw new Error('补发单号不能为空');
    put('secondary_review_status', '换单补发');
    put('reship_no', reship);
    newStatus = '';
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
        if (f === 'inbound_no' && String(p[f] || '').trim()) assertInboundUnique(db, p[f], no);
        put(f, p[f]);
      }
    }
  }

  // 执行写入（新建 or 更新）
  let id;
  const cols = Object.keys(sets);
  if (!existing) {
    cols.push('waybill_no', 'status', 'operator', 'operator_role', 'created_by_id', 'created_by', 'created_at', 'updated_at');
    const vals = cols.map((c) => {
      if (c === 'waybill_no') return no;
      if (c === 'status') return newStatus;
      if (c === 'operator') return operator;
      if (c === 'operator_role') return role;
      if (c === 'created_by_id') return Number(created_by_id) || 0;
      if (c === 'created_by') return created_by || operator;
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
  FLOW_STATUSES, LEGACY_STATUSES, TRACKING_STATUSES, CARD_STATUS, EXCEPTION_TYPES, EXCEPTION_REASONS,
  SECONDARY_REVIEW_STATUSES, DEFAULT_REASON_OPTIONS, getReasonOptions, resolveReason, normalizeReasonOption, assertInboundUnique,
  REASON_CARDS, CARD_KEYS, FLOW_TO_CARD, CARD_DEFAULT_FLOW,
  REASON_STATUS, SLA_HOURS, ACTION_RULES, PATCH_FIELDS,
  nowStr, parseTime, calcSla, withSla, getSummary, cardOf, applyFlowAction, generateReturnRegNo,
};
