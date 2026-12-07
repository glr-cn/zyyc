// 工时 service（深度重构）：类型配置 / 计算 / 校验 / 环比
// 维度：warehouse(五大仓) × work_type(发货/收货/库内/后勤/退货)
// ★ 2026-11-25：退货仓作为第 5 个仓库加入；退货工时只在退货仓使用（work_type='退货'，项目仅退货整理/单位包裹）。
const round3 = require('../utils/round');
const { normalizeYMD, isValidYMD } = require('../utils/date'); // ★ 第四批：统一日期校验

const WAREHOUSES = ['龙湖仓', '佳新仓', '速远仓', '开元仓', '退货仓'];
const WORK_TYPES = ['发货', '收货', '库内', '后勤', '退货'];
// 标准单位（新录入/下拉/模板）：单、件、箱、行、包裹
// ★ 2026-11-23：新增「行」并作为库内工时默认单位。
// ★ 2026-11-25：新增「包裹」并作为退货工时单位（退货整理按包裹计）。
const UNITS = ['单', '件', '箱', '行', '包裹'];
// 历史兼容单位：旧数据可能为「托/公斤」，仅校验放行以不破坏历史编辑，不进新下拉
const LEGACY_UNITS = ['托', '公斤'];
const PROJECT_OPTIONS = {
  // ★ 2026-11-23：按用户要求「上架」「补货」并轨为「上架补货」，不再单独出现在下拉/模板。
  库内: ['上架补货', '调拨', '退件', '盘点', '理货', '油叉', '转运', '卫生', '顶班', '快递装车', '其他'],
  后勤: ['制单人员', '管理人员', '其他'],
  // ★ 退货仓：退货工时项目仅「退货整理」，单位「包裹」
  退货: ['退货整理'],
};
// 历史兼容项目值：升级前库内可能存有「上架」「补货」，并轨后历史记录仍持有旧值。
// 校验放行以不破坏历史编辑/查看/导入幂等，但不进新下拉与模板（同 LEGACY_UNITS 口径）。
const LEGACY_PROJECT_OPTIONS = {
  库内: ['上架', '补货'],
  后勤: [],
  退货: [],
};

// 工时类型中文 → 内部 key
const TYPE_KEY = { 发货: 'shipment', 收货: 'receiving', 库内: 'internal', 后勤: 'support', 退货: 'returns' };
const KEY_LABEL = { shipment: '发货工时', receiving: '收货工时', internal: '库内工时', support: '后勤工时', returns: '退货工时' };

// 每类工时的字段 / 列 / 计算 / 环比键（配置驱动）
const TYPE_CONFIG = {
  shipment: {
    label: '发货工时',
    fields: ['customer_name', 'unit', 'date', 'ship_orders', 'main_hours', 'other_hours', 'shared_hours', 'remark'],
    columns: ['date', 'customer_name', 'unit', 'ship_orders', 'main_hours', 'efficiency', 'other_hours', 'shared_hours', 'total_hours', 'remark', 'unit_cost'],
    trendKeys: ['ship_orders', 'main_hours', 'efficiency'],
    calc: (r) => {
      r.total_hours = round3(Number(r.main_hours) + Number(r.other_hours) + Number(r.shared_hours));
      r.efficiency = Number(r.main_hours) ? round3(Number(r.ship_orders) / Number(r.main_hours)) : 0;
      r.unit_cost = Number(r.ship_orders) ? round3(r.total_hours / Number(r.ship_orders)) : 0;
    },
  },
  receiving: {
    label: '收货工时',
    fields: ['customer_name', 'unit', 'date', 'cartons', 'tons', 'cubic', 'pallets', 'main_hours', 'other_hours', 'remark'],
    columns: ['date', 'customer_name', 'unit', 'cartons', 'efficiency', 'tons', 'cubic', 'pallets', 'main_hours', 'other_hours', 'remark', 'doc_cost'],
    trendKeys: [],
    calc: (r) => {
      r.total_hours = round3(Number(r.main_hours) + Number(r.other_hours) + Number(r.shared_hours));
      r.efficiency = Number(r.main_hours) ? round3(Number(r.cartons) / Number(r.main_hours)) : 0;
      r.doc_cost = Number(r.cartons) ? round3(r.total_hours / Number(r.cartons)) : 0;
    },
  },
  internal: {
    label: '库内工时',
    fields: ['project', 'date', 'unit', 'workload', 'main_hours', 'other_hours', 'remark'],
    columns: ['date', 'project', 'unit', 'workload', 'main_hours', 'other_hours', 'remark'],
    trendKeys: [],
    calc: (r) => {
      r.total_hours = round3(Number(r.main_hours) + Number(r.other_hours) + Number(r.shared_hours));
    },
  },
  support: {
    label: '后勤工时',
    fields: ['project', 'date', 'main_hours', 'other_hours', 'remark'],
    columns: ['date', 'project', 'main_hours', 'other_hours', 'remark', 'total_hours'],
    trendKeys: [],
    calc: (r) => {
      r.total_hours = round3(Number(r.main_hours) + Number(r.other_hours) + Number(r.shared_hours));
    },
  },
  // ★ 退货仓：退货工时——结构与库内一致（项目+单位+作业量），计算同库内
  returns: {
    label: '退货工时',
    fields: ['project', 'date', 'unit', 'workload', 'main_hours', 'other_hours', 'remark'],
    columns: ['date', 'project', 'unit', 'workload', 'main_hours', 'other_hours', 'remark'],
    trendKeys: [],
    calc: (r) => {
      r.total_hours = round3(Number(r.main_hours) + Number(r.other_hours) + Number(r.shared_hours));
    },
  },
};

function workTypeKey(name) { return TYPE_KEY[name]; }
function configOf(name) { return TYPE_CONFIG[TYPE_KEY[name]]; }

// ---------------------------------------------------------------------------
// 发货单量（ship_orders）整数化
// ---------------------------------------------------------------------------
// 业务约束：单位为「单」，不允许小数；有效范围为 0 ~ 1,000,000 的整数。
// 单量 0 允许（如当日无单量但产生工时/需要备注说明），但整行必须还有其他有效内容
// （主工时/其他工时/备注）；空值（null/''）同样保留「无单量仅备注」场景。
const SHIP_MIN = 0;
const SHIP_MAX = 1000000;

// 表单/接口入参校验：不合法返回 error，合法返回值（不做四舍五入——非整数直接拒绝）
function normalizeShipOrders(input) {
  if (input == null || String(input).trim() === '') return { value: null, error: null };
  const n = Number(String(input).trim());
  if (!Number.isFinite(n)) return { value: null, error: '发货单量必须为数字' };
  if (!Number.isInteger(n)) return { value: null, error: '发货单量必须为整数，不支持小数' };
  if (n < SHIP_MIN) return { value: null, error: '发货单量不能为负数' };
  if (n > SHIP_MAX) return { value: null, error: `发货单量不能超过 ${SHIP_MAX}` };
  return { value: n, error: null };
}

// 四舍五入为整数（用于导入 Excel、历史数据等非表单场景；不做合法性拒绝）
function roundShipOrders(input) {
  if (input == null || String(input).trim() === '') return null;
  const n = Number(input);
  if (!Number.isFinite(n)) return null;
  return Math.round(n); // 四舍五入，禁止截断
}

// 计算派生字段（统一 round3 入库/返回），返回同一对象
function calcRow(name, raw) {
  const cfg = configOf(name);
  // ★ 发货单量强制整数化：任何浮点残留（历史数据/导入/计算）统一四舍五入，
  //   保证存储、派生计算（时效/单均成本）与接口返回都不含小数位。
  if (name === '发货') raw.ship_orders = roundShipOrders(raw.ship_orders);
  raw.main_hours = round3(raw.main_hours);
  raw.other_hours = round3(raw.other_hours);
  raw.shared_hours = round3(raw.shared_hours);
  cfg.calc(raw);
  return raw;
}

// 客户关联解析：优先按 customer_id，其次按 customer_name（兼容历史纯文本/旧客户端）。
// 返回 { customer_id, customer_name, status } 或 null。仅发货/收货使用。
// opts.includeDeleted=true：编辑历史工时保留已删除客户关联时使用（新增一律 exclude）。
// opts.allowInactive=true：编辑历史工时允许暂停/终止客户；新增一律拒绝（在下方统一拦截）。
function resolveCustomer(db, b, opts = {}) {
  if (!db) return null;
  let row = null;
  if (b.customer_id != null && b.customer_id !== '') {
    row = db.prepare('SELECT * FROM customers WHERE customer_id=?').get(b.customer_id);
    if (row && !opts.allowInactive && row.coop_status !== '合作中') return null;
    if (row) return {
      customer_id: row.customer_id,
      customer_name: row.short_name || row.company_name, // 下拉显示名=简称优先，与 /options 的 owner_name 一致
      warehouse: row.warehouse || '',
      status: row.is_deleted === 1 ? '已删除' : (row.coop_status !== '合作中' ? '停用' : '启用'),
    };
  }
  if (b.customer_name) {
    row = db.prepare(
      'SELECT * FROM customers WHERE (company_name=? OR short_name=?)'
      + (opts.includeDeleted ? '' : ' AND is_deleted=0')
      + (opts.allowInactive ? '' : " AND coop_status='合作中'")
    ).get(b.customer_name, b.customer_name);
    if (row) return {
      customer_id: row.customer_id,
      customer_name: b.customer_name,
      warehouse: row.warehouse || '',
      status: row.is_deleted === 1 ? '已删除' : (row.coop_status !== '合作中' ? '停用' : '启用'),
    };
  }
  return null;
}

// 客户归属仓校验：customers.warehouse 为多仓逗号串（如「龙湖仓,佳新仓」），
// 必须包含目标仓才允许录入，杜绝把 A 仓货主的工时写进 B 仓。
// 历史客户 warehouse 为空时无法判定归属，放行以免旧数据不可编辑。
function customerBelongs(cust, warehouse) {
  if (!cust) return false;
  const list = String(cust.warehouse || '').split(/[,，、]/).map((s) => s.trim()).filter(Boolean);
  if (!list.length) return true;
  return list.includes(warehouse);
}

// 校验：返回 errorMessage 字符串，或 null 表示通过。db 用于客户名关联校验。
// opts.allowInactiveCust=true：编辑历史工时且客户未变更时，允许保留已删除/停用客户关联。
function validateByType(name, b, db, opts = {}) {
  if (!b.warehouse || !WAREHOUSES.includes(b.warehouse)) return '仓库非法（应为 龙湖仓/佳新仓/速远仓/开元仓/退货仓）';
  if (!WORK_TYPES.includes(name)) return '工时类型非法';
  // ★ 退货工时只在退货仓录入；普通仓不接受退货类型，退货仓也不接受其他类型
  if (name === '退货' && b.warehouse !== '退货仓') return '退货工时只能在退货仓录入';
  if (name !== '退货' && b.warehouse === '退货仓') return '退货仓只能录入退货工时';
  // ★ 第四批：格式 + 真实日历双重校验（/ . 分隔自动归一化），错误文案保持不变
  if (!b.date || !isValidYMD(normalizeYMD(b.date))) return '日期格式应为 YYYY-MM-DD';

  const m = b.main_hours != null ? Number(b.main_hours) : 0;
  const o = b.other_hours != null ? Number(b.other_hours) : 0;
  const s = b.shared_hours != null ? Number(b.shared_hours) : 0;
  if ([m, o, s].some((x) => isNaN(x))) return '工时必须为数字';
  if (m < 0 || o < 0 || s < 0) return '三类工时均不得为负';

  if (b.unit && !UNITS.includes(b.unit) && !LEGACY_UNITS.includes(b.unit)) return '单位非法（应为 单/件/箱/行）';

  if (name === '发货') {
    if (!b.customer_name && (b.customer_id == null || b.customer_id === '')) return '客户名称必填';
    const cust = resolveCustomer(db, b, opts.customerOpts);
    if (!cust) return '客户名称在客户表中不存在（强制关联）';
    if (!opts.allowInactiveCust && (cust.status === '已删除' || cust.status === '停用'))
      return '不能选择「' + cust.status + '」客户录入新工时';
    if (!opts.allowInactiveCust && !customerBelongs(cust, b.warehouse))
      return '客户「' + cust.customer_name + '」不属于' + b.warehouse + '，禁止跨仓录入';
    // 放宽校验：ship_orders / main_hours / remark 三者任意有值即允许保存（支持"无单量仅备注"场景）；
    // 只有三者全空/全0 才算脏数据并拦截。
    // 发货单量：填了必须是 0 ~ SHIP_MAX 的整数（0 允许）；空值允许（仅备注场景）
    const shipCheck = normalizeShipOrders(b.ship_orders);
    if (shipCheck.error) return shipCheck.error;
    const ship = shipCheck.value || 0;
    const mh = Number(b.main_hours) || 0;
    const oh = Number(b.other_hours) || 0;
    const rk = (b.remark || '').trim();
    // 任意有效内容项即可提交：单量>0 / 主工时 / 其他工时 / 备注。
    // 单量为 0 或留空时，必须至少还有工时或备注，否则判为脏数据。
    if (!(ship > 0) && !(mh > 0) && !(oh > 0) && !rk)
      return '发货单量、工时、备注至少填写一项（单量为 0 时需填写工时或备注）';
  } else if (name === '收货') {
    if (!b.customer_name && (b.customer_id == null || b.customer_id === '')) return '客户名称必填';
    const cust = resolveCustomer(db, b, opts.customerOpts);
    if (!cust) return '客户名称在客户表中不存在（强制关联）';
    if (!opts.allowInactiveCust && (cust.status === '已删除' || cust.status === '停用'))
      return '不能选择「' + cust.status + '」客户录入新工时';
    if (!opts.allowInactiveCust && !customerBelongs(cust, b.warehouse))
      return '客户「' + cust.customer_name + '」不属于' + b.warehouse + '，禁止跨仓录入';
    if (Number(b.cartons) < 0 || Number(b.tons) < 0 || Number(b.cubic) < 0 || Number(b.pallets) < 0)
      return '箱数/吨/方/托盘不得为负';
  } else if (name === '库内') {
    // 历史项目值（上架/补货）校验放行以不破坏旧记录编辑；新录入仍只能用新下拉项。
    const projOk = b.project && (PROJECT_OPTIONS['库内'].includes(b.project) || LEGACY_PROJECT_OPTIONS['库内'].includes(b.project));
    if (!projOk) return '项目非法（库内下拉项）';
    // 作业量：可空；填了就必须是不小于 0 的数字
    if (b.workload != null && b.workload !== '') {
      const wl = Number(b.workload);
      if (!Number.isFinite(wl) || wl < 0) return '作业量必须为不小于 0 的数字';
    }
  } else if (name === '后勤') {
    if (!b.project || !PROJECT_OPTIONS['后勤'].includes(b.project)) return '项目非法（后勤下拉项）';
  } else if (name === '退货') {
    // ★ 退货工时：项目仅「退货整理」，单位仅「包裹」
    if (!b.project || !PROJECT_OPTIONS['退货'].includes(b.project)) return '项目非法（退货下拉项：退货整理）';
    if (b.unit && b.unit !== '包裹') return '退货工时单位仅支持「包裹」';
    if (b.workload != null && b.workload !== '') {
      const wl = Number(b.workload);
      if (!Number.isFinite(wl) || wl < 0) return '作业量必须为不小于 0 的数字';
    }
  }
  return null;
}

// ---------- 环比（仅发货类型）：同 warehouse+客户 的上期同维度对比 ----------
function ymd(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}
function weekMonday(dateStr) {
  const d = new Date(dateStr + 'T00:00:00');
  const dow = (d.getDay() + 6) % 7; // 周一=0
  d.setDate(d.getDate() - dow);
  return ymd(d);
}
// 返回上一周期闭区间 [start, end]
function prevRange(mode, dateStr) {
  const d = new Date(dateStr + 'T00:00:00');
  if (mode === 'month') {
    const m = new Date(d.getFullYear(), d.getMonth() - 1, 1);
    const last = new Date(d.getFullYear(), d.getMonth(), 0);
    return { start: ymd(new Date(m.getFullYear(), m.getMonth(), 1)), end: ymd(last) };
  }
  if (mode === 'week') {
    const mon = new Date(weekMonday(dateStr));
    const prevMon = new Date(mon); prevMon.setDate(mon.getDate() - 7);
    const prevSun = new Date(mon); prevSun.setDate(mon.getDate() - 1);
    return { start: ymd(prevMon), end: ymd(prevSun) };
  }
  // day
  const prev = new Date(d); prev.setDate(d.getDate() - 1);
  return { start: ymd(prev), end: ymd(prev) };
}
function trendObj(cur, prev) {
  if (prev == null || prev === 0) return { cur: round3(cur), prev: 0, deltaPct: null, dir: 'flat' };
  const deltaPct = round3(((cur - prev) / prev) * 100);
  const dir = deltaPct > 0 ? 'up' : deltaPct < 0 ? 'down' : 'flat';
  return { cur: round3(cur), prev: round3(prev), deltaPct, dir };
}
// 为发货类型明细行附加 trend（ship_orders/main_hours/efficiency 三列环比）
// 环比键优先用 customer_id（稳定、不受客户改名/简称-全称差异影响），
// 历史纯文本行无 id 时回退 customer_name（兼容旧数据）。
function attachTrend(rows, mode, db) {
  if (!rows.length) return rows;
  // ★ 2026-11-23 性能：原实现对每一行执行一次 SUM 子查询（N+1），
  //   pageSize 上限 1000 时单次请求最多 1000 次同步 SQL，阻塞事件循环。
  //   改为一次性 GROUP BY 预取所有行所需区间，再在 JS 内按各自的 [start,end] 累加。
  //   语义与原逐行版完全一致：id 优先、无 id 回退 customer_name；week/month 跨多天求和。
  const ranges = rows.map((r) => prevRange(mode, r.date));
  const minStart = ranges.reduce((a, r) => (r.start < a ? r.start : a), ranges[0].start);
  const maxEnd = ranges.reduce((a, r) => (r.end > a ? r.end : a), ranges[0].end);
  const bulk = db.prepare(
    `SELECT warehouse, customer_id, customer_name, date,
            COALESCE(SUM(ship_orders),0) s, COALESCE(SUM(main_hours),0) m
     FROM work_hours WHERE work_type='发货' AND date>=? AND date<=?
     GROUP BY warehouse, customer_id, customer_name, date`
  ).all(minStart, maxEnd);

  // 两个索引：id 命中优先（稳定键），name 回退（兼容历史纯文本行）
  const idxId = new Map();   // `${warehouse}|${customer_id}|${date}`   -> {s,m}
  const idxName = new Map(); // `${warehouse}|${customer_name}|${date}` -> {s,m}
  for (const b of bulk) {
    const sm = { s: b.s, m: b.m };
    if (b.customer_id != null) idxId.set(`${b.warehouse}|${b.customer_id}|${b.date}`, sm);
    if (b.customer_name != null) idxName.set(`${b.warehouse}|${b.customer_name}|${b.date}`, sm);
  }

  rows.forEach((r, i) => {
    const { start, end } = ranges[i];
    const useId = r.customer_id != null;
    const index = useId ? idxId : idxName;
    const keyVal = useId ? r.customer_id : r.customer_name;
    let s = 0, m = 0;
    for (let d = new Date(start + 'T00:00:00'), last = new Date(end + 'T00:00:00'); d <= last; d.setDate(d.getDate() + 1)) {
      const hit = index.get(`${r.warehouse}|${keyVal}|${ymd(d)}`);
      if (hit) { s += hit.s; m += hit.m; }
    }
    const prevEff = m > 0 ? s / m : 0;
    r.trend = {
      ship_orders: trendObj(r.ship_orders, s),
      main_hours: trendObj(r.main_hours, m),
      efficiency: trendObj(r.efficiency, prevEff),
    };
  });
  return rows;
}

// ---------- 导入重复判定（预览 / 导入共用同一实现） ----------
// 数值字段统一转 Number 比较：Excel 里 161 与库内 161.0、'161' 必须视为一致，
// 否则会被误判为「有差异」而触发覆盖写（无谓删除+重插，且审计噪音）。
function parseNum(v) {
  if (v == null || v === '') return 0;
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}
function isSameHoursRow(a, b) {
  const eqText = (x, y) => String(x ?? '').trim() === String(y ?? '').trim();
  return parseNum(a.ship_orders) === parseNum(b.ship_orders)
    && eqText(a.unit, b.unit)
    && parseNum(a.main_hours) === parseNum(b.main_hours)
    && parseNum(a.other_hours) === parseNum(b.other_hours)
    && eqText(a.remark ?? '', b.remark ?? '');
}

module.exports = {
  WAREHOUSES, WORK_TYPES, UNITS, LEGACY_UNITS, PROJECT_OPTIONS, LEGACY_PROJECT_OPTIONS,
  TYPE_CONFIG, TYPE_KEY, KEY_LABEL, workTypeKey, configOf,
  calcRow, validateByType, attachTrend, resolveCustomer,
  parseNum, isSameHoursRow,
  SHIP_MIN, SHIP_MAX, normalizeShipOrders, roundShipOrders,
};
