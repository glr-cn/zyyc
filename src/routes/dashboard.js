// 经营看板 · 统一聚合接口
// GET /api/dashboard/summary?warehouse=xxx&startDate=xxx&endDate=xxx&periodType=day|week|month
// 只统计 status='archived' 的归档数据。
// 返回 { periodLabel, prevPeriodLabel, shippingList, receivingList, internalList, logisticsList }

const express = require('express');
const router = express.Router();
const db = require('../db');
const { auth } = require('../middleware/auth');
const { ownerScope } = require('../middleware/rbac');
const { warehouseExactLikeValue } = require('../utils/likeEscape');
const round3 = require('../utils/round');
// ★ 工时费率统一从 utils 引入（与 analytics.js 单一来源，杜绝漂移）
const { RATE_NORMAL, calcRate } = require('../utils/workhourRate');
// ★ 看板 Excel 导出（exceljs）：前端 SheetJS 无法设置字体色，环比红绿着色必须走后端
const { buildSummaryWorkbook, buildDetailWorkbook } = require('../services/dashboardExport');

router.use(auth);

// ========== 周期计算 ==========
function ymd(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/**
 * 根据 startDate / endDate / periodType 推导本期和上期。
 * ★ 修复 M24：明确各模式口径并与前端日期选择器契约对齐——
 *   · day  ：以传入 startDate/endDate 为本期边界，上期按「同跨度」向前平移（单日即前一日）；
 *   · week ：前端选择器只产出完整自然周（周一~周日），本期/上期均按自然周计算；
 *   · month：前端选择器只产出完整自然月（1号~月末），本期/上期均按自然月计算。
 *   前端不存在「部分周 / 部分月」入参，故 week/month 按自然周期计算与本期边界并不矛盾。
 */
function computePeriods(startDate, endDate, periodType) {
  const s = new Date(startDate + 'T00:00:00');
  const e = new Date(endDate + 'T00:00:00');

  // 优先按 periodType 推导（用户显式选择日/周/月）
  if (periodType === 'day') {
    // ★ 修复：原来 prevEnd = 本期起始日，导致上期区间 = [昨天, 今天]，
    //   把今天的归档数据也计进上期（环比因此偏小）。上期应为完整的前一个同跨度区间。
    const span = Math.max(0, Math.round((e - s) / 86400000));
    const prevStart = new Date(s); prevStart.setDate(s.getDate() - span - 1);
    const prevEnd = new Date(e); prevEnd.setDate(e.getDate() - span - 1);
    return {
      cur: { start: ymd(s), end: ymd(e), label: ymd(s) },
      prev: { start: ymd(prevStart), end: ymd(prevEnd), label: ymd(prevStart) },
    };
  }
  if (periodType === 'week') {
    // 以传入 startDate 所在周的周一为起点
    const dayOffset = (s.getDay() + 6) % 7;
    const curMon = new Date(s); curMon.setDate(s.getDate() - dayOffset);
    const curSun = new Date(curMon); curSun.setDate(curMon.getDate() + 6);
    const prevMon = new Date(curMon); prevMon.setDate(curMon.getDate() - 7);
    const prevSun = new Date(curSun); prevSun.setDate(curSun.getDate() - 7);
    return {
      cur: { start: ymd(curMon), end: ymd(curSun), label: `${ymd(curMon)} ~ ${ymd(curSun)}` },
      prev: { start: ymd(prevMon), end: ymd(prevSun), label: `${ymd(prevMon)} ~ ${ymd(prevSun)}` },
    };
  }
  if (periodType === 'month') {
    const curFirst = new Date(s.getFullYear(), s.getMonth(), 1);
    const curLast  = new Date(s.getFullYear(), s.getMonth() + 1, 0);
    const prevFirst = new Date(s.getFullYear(), s.getMonth() - 1, 1);
    const prevLast  = new Date(s.getFullYear(), s.getMonth(), 0);
    return {
      cur: { start: ymd(curFirst), end: ymd(curLast), label: ymd(curFirst).slice(0, 7) },
      prev: { start: ymd(prevFirst), end: ymd(prevLast), label: ymd(prevFirst).slice(0, 7) },
    };
  }

  // fallback：按日期差平移
  const diffDays = Math.max(1, Math.round((e - s) / 86400000));
  const prevStart = new Date(s); prevStart.setDate(s.getDate() - diffDays);
  const prevEnd = new Date(e); prevEnd.setDate(e.getDate() - diffDays);
  return {
    cur: { start: ymd(s), end: ymd(e), label: `${ymd(s)} ~ ${ymd(e)}` },
    prev: { start: ymd(prevStart), end: ymd(prevEnd), label: `${ymd(prevStart)} ~ ${ymd(prevEnd)}` },
  };
}

// ========== 环比 ==========
/** prev 为 0 或 null 时返回 null（前端渲染为 "-"） */
function wow(cur, prev) {
  if (prev == null || Number(prev) === 0) return null;
  if (cur == null) cur = 0;
  return round3(((cur - prev) / prev) * 100);
}

// ========== 库内"核心数量"选取规则 ==========
// 优先 cartons → 再 workload（库内作业量）→ 再 pallets → 再 tons。绝不混加。
function coreQty(row) {
  if (row.cartons != null && Number(row.cartons) > 0) return Number(row.cartons);
  if (row.workload != null && Number(row.workload) > 0) return Number(row.workload);
  if (row.pallets != null && Number(row.pallets) > 0) return Number(row.pallets);
  if (row.tons != null && Number(row.tons) > 0)       return Number(row.tons);
  return 0;
}

// ========== 查询归档工时原始行 ==========
// scope: ownerScope 参数；warehouse：仓库；workType：可选；start~end：日期闭区间
function fetchArchivedRows({ req, warehouse, workType, startDate, endDate }) {
  const scope = ownerScope(req);
  const clauses = ["status = 'archived'"];
  const params = [];
  if (scope.sql)   { clauses.push(scope.sql);   params.push(...scope.params); }
  if (warehouse)   { clauses.push('warehouse = ?'); params.push(warehouse); }
  if (workType)    { clauses.push('work_type = ?'); params.push(workType); }
  clauses.push('date >= ?'); params.push(startDate);
  clauses.push('date <= ?'); params.push(endDate);
  const sql = `SELECT warehouse, work_type, customer_id, customer_name, project,
                      unit, ship_orders, cartons, tons, cubic, pallets, workload,
                      main_hours, other_hours, shared_hours, date
               FROM work_hours WHERE ${clauses.join(' AND ')}`;
  return db.prepare(sql).all(...params);
}

// ========== 汇总：某工时类型的公摊池总额（分摊给发货客户） ==========
// 业务口径：该类型工时的 main_hours + other_hours + shared_hours 都算作"公摊成本"，
// 按发货客户单量比例分摊出去（shared_hours 字段原本是独立的公摊工时录入列，
// 但录入页从未暴露此字段，所以改为用 main+other+shared 汇总）。
// ★ m07922：参数化 workType —— 支持 '库内' | '收货' | '后勤' 三个独立公摊来源。
function fetchSharedPool({ req, warehouse, startDate, endDate, workType }) {
  const scope = ownerScope(req);
  const clauses = ["status = 'archived'", "work_type = ?"];
  const params = [workType];
  if (scope.sql)   { clauses.push(scope.sql);   params.push(...scope.params); }
  if (warehouse)   { clauses.push('warehouse = ?'); params.push(warehouse); }
  clauses.push('date >= ?'); params.push(startDate);
  clauses.push('date <= ?'); params.push(endDate);
  const row = db.prepare(
    `SELECT COALESCE(SUM(main_hours + other_hours + shared_hours), 0) AS total
     FROM work_hours WHERE ${clauses.join(' AND ')}`
  ).get(...params);
  return Number(row.total) || 0;
}

// ========== 聚合：按 (customer_id, customer_name) ==========
function aggregateByCustomer(rows) {
  const map = new Map();
  for (const r of rows) {
    const cid = r.customer_id != null ? Number(r.customer_id) : -1;
    const cname = r.customer_name || '';
    const k = `${cid}|${cname}`;
    if (!map.has(k)) {
      map.set(k, {
        customer_id: r.customer_id,
        customer_name: cname,
        main_hours: 0, other_hours: 0, shared_hours: 0,
        ship_orders: 0, cartons: 0,
      });
    }
    const o = map.get(k);
    o.main_hours  += Number(r.main_hours)  || 0;
    o.other_hours += Number(r.other_hours) || 0;
    o.shared_hours+= Number(r.shared_hours)|| 0;
    o.ship_orders += Number(r.ship_orders) || 0;
    o.cartons     += Number(r.cartons)     || 0;
  }
  return [...map.values()];
}

// ========== 聚合：按 project ==========
function aggregateByProject(rows, workType) {
  const map = new Map();
  for (const r of rows) {
    const proj = r.project || '';
    if (!map.has(proj)) {
      map.set(proj, { project: proj, main_hours: 0, other_hours: 0, shared_hours: 0 });
    }
    const o = map.get(proj);
    o.main_hours   += Number(r.main_hours)   || 0;
    o.other_hours  += Number(r.other_hours)  || 0;
    o.shared_hours += Number(r.shared_hours) || 0;
  }
  // 附加 workType / 数量（库内用）
  for (const o of map.values()) o._workType = workType;
  return [...map.values()];
}

// ========== 发货组 ==========
// 主表 = 本仓未删除客户，按 sort_order ASC；每个客户填 0 或匹配到的归档数据
function buildShippingList({ req, warehouse, curStart, curEnd, prevStart, prevEnd }) {
  // 1. 取客户主表（多仓 LIKE 匹配）；customers 表只有 short_name + company_name，
  //    展示名优先 short_name（简称），fallback company_name（公司全称）
  //    ★ 2026-11-24 修复：共享单号/快运物流客户不维护仓库（customers.warehouse=''），
  //    原 SQL 的 `c.warehouse = '' OR ...` 会让这些无仓客户漏进【每一个】仓库的看板
  //    （佳新仓/速远仓/开元仓等全部出现）。看板客户主表必须真实归属于当前仓，
  //    故去掉空仓放行分支，只保留逗号边界的精确仓库匹配。
  //    ★ 2026-11-23 安全加固：客户主表此前未加行级隔离，data_scope='self' 业务员
  //    可看到全仓客户名单（归档工时已隔离，但客户名单泄露）。补 ownerScope 保持一致。
  const scope = ownerScope(req);
  const scopeSql = scope.sql ? ` AND (${scope.sql.replace(/owner_user_id/g, 'c.owner_user_id')})` : '';
  const custRows = db.prepare(
    `SELECT customer_id, COALESCE(NULLIF(short_name,''), company_name) AS customer_name, sort_order
     FROM customers c WHERE is_deleted = 0
       AND ',' || c.warehouse || ',' LIKE ? ESCAPE '\\'
       ${scopeSql}
     ORDER BY sort_order ASC, COALESCE(NULLIF(short_name,''), company_name) ASC`
  ).all(warehouseExactLikeValue(warehouse), ...scope.params);

  // 2. 本期、上期发货归档
  const curRows  = fetchArchivedRows({ req, warehouse, workType: '发货', startDate: curStart,  endDate: curEnd });
  const prevRows = fetchArchivedRows({ req, warehouse, workType: '发货', startDate: prevStart, endDate: prevEnd });
  const curAgg  = aggregateByCustomer(curRows);
  const prevAgg = aggregateByCustomer(prevRows);

  const curMap  = new Map(curAgg.map(o => [`${o.customer_id != null ? o.customer_id : '-'}|${o.customer_name}`, o]));
  const prevMap = new Map(prevAgg.map(o => [`${o.customer_id != null ? o.customer_id : '-'}|${o.customer_name}`, o]));

  // 3. 以客户表为主，左连接
  const out = [];
  for (const c of custRows) {
    const key = `${c.customer_id}|${c.customer_name}`;
    const cur  = curMap.get(key)  || { ship_orders: 0, main_hours: 0, other_hours: 0, shared_hours: 0 };
    const prev = prevMap.get(key) || { ship_orders: 0, main_hours: 0, other_hours: 0, shared_hours: 0 };

    const curMain    = round3(cur.main_hours);
    const curOther   = round3(cur.other_hours);
    const curShared  = round3(cur.shared_hours);
    const curTotal   = round3(curMain + curOther + curShared);
    const curShip    = round3(cur.ship_orders);

    const prevMain   = round3(prev.main_hours);
    const prevShared = round3(prev.shared_hours);
    const prevTotal  = round3(prev.main_hours + prev.other_hours + prev.shared_hours);
    const prevShip   = round3(prev.ship_orders);

    const curEff  = curMain > 0 && curShip > 0 ? round3(curShip / curMain) : 0;
    const prevEff = prevMain > 0 && prevShip > 0 ? round3(prevShip / prevMain) : 0;

    // 单均成本 = 工时成本(元) / 本期单量，工时费率固定 17（发货）
    const COST_RATE = RATE_NORMAL;
    const curCost  = round3(curTotal  * COST_RATE);
    const prevCost = round3(prevTotal * COST_RATE);
    const curUnitCost  = curShip  > 0 ? round3(curCost  / curShip)  : 0;
    const prevUnitCost = prevShip > 0 ? round3(prevCost / prevShip) : 0;

    out.push({
      customer_id: c.customer_id,
      customer_name: c.customer_name,
      sort_order: c.sort_order,
      // 本期
      cur_ship_qty: curShip,
      cur_main_hours: curMain,
      cur_other_hours: curOther,
      cur_shared_hours: curShared,
      cur_total_hours: curTotal,
      cur_cost: curCost,
      cur_efficiency: curEff,
      cur_unit_cost: curUnitCost,
      // 上期
      prev_ship_qty: prevShip,
      prev_main_hours: prevMain,
      prev_other_hours: round3(prev.other_hours),  // ★ 修复 F14：本期有 cur_other_hours，上期缺同字段导致前端上期「其他工时」列恒空
      prev_shared_hours: prevShared,
      prev_total_hours: prevTotal,
      prev_cost: prevCost,
      prev_efficiency: prevEff,
      prev_unit_cost: prevUnitCost,
      // 环比（null 表示 "-"）
      ship_qty_wow:   wow(curShip, prevShip),
      main_hours_wow: wow(curMain, prevMain),
      efficiency_wow:  wow(curEff, prevEff),
      unit_cost_wow:  wow(curUnitCost, prevUnitCost),
    });
  }

  // ========== 公摊工时 → 发货客户（仅参考，不计入成本）==========
  // ★ 理论计算口径（2026-12-04）：单均成本只看发货组自身工时(main+other)，
  //   三组公摊列全部为参考展示，不进 total_hours / cost / unit_cost，避免重复计费。
  // ★ 库内/后勤：按发货客户单量占比分摊（单量 > 100 才参与），仅供展示。
  // ★ 收货口径变更（2026-12-04）：不再把收货公摊池按单量平摊给所有发货客户，
  //   改为取该客户在收货组的实际总工时(main+other+shared)直接填入；
  //   发货客户在收货组无记录时该项为 0。结果分别挂到三个 shared_* 字段，
  //   cur_shared_hours 保留为三者合计（兼容旧字段/导出）。
  const pools = {
    internal:   { cur: fetchSharedPool({ req, warehouse, startDate: curStart,  endDate: curEnd,  workType: '库内' }),
                  prev: fetchSharedPool({ req, warehouse, startDate: prevStart, endDate: prevEnd, workType: '库内' }) },
    logistics:  { cur: fetchSharedPool({ req, warehouse, startDate: curStart,  endDate: curEnd,  workType: '后勤' }),
                  prev: fetchSharedPool({ req, warehouse, startDate: prevStart, endDate: prevEnd, workType: '后勤' }) },
  };
  // 收货组按货主聚合实际总工时（main+other+shared），键为 customer_id
  const recvHoursByCust = (startDate, endDate) => {
    const rows = fetchArchivedRows({ req, warehouse, workType: '收货', startDate, endDate });
    const map = new Map();
    for (const o of aggregateByCustomer(rows)) {
      const cid = o.customer_id != null ? Number(o.customer_id) : -1;
      map.set(cid, round3(o.main_hours + o.other_hours + o.shared_hours));
    }
    return map;
  };
  const recvCurMap  = recvHoursByCust(curStart,  curEnd);
  const recvPrevMap = recvHoursByCust(prevStart, prevEnd);
  const recvHours = (map, cid) => map.get(cid != null ? Number(cid) : -1) || 0;
  const curQualSumQty  = out.filter(o => o.cur_ship_qty  > 100).reduce((s, o) => s + o.cur_ship_qty,  0);
  const prevQualSumQty = out.filter(o => o.prev_ship_qty > 100).reduce((s, o) => s + o.prev_ship_qty, 0);
  const alloc = (pool, qty, qualSum) =>
    (pool > 0 && qualSum > 0 && qty > 100) ? round3(pool * (qty / qualSum)) : 0;
  for (const o of out) {
    const curInt   = alloc(pools.internal.cur,  o.cur_ship_qty,  curQualSumQty);
    const curRec   = recvHours(recvCurMap,  o.customer_id);
    const curLog   = alloc(pools.logistics.cur, o.cur_ship_qty,  curQualSumQty);
    const prevInt  = alloc(pools.internal.prev,  o.prev_ship_qty, prevQualSumQty);
    const prevRec  = recvHours(recvPrevMap, o.customer_id);
    const prevLog  = alloc(pools.logistics.prev, o.prev_ship_qty, prevQualSumQty);

    o.cur_shared_internal  = curInt;
    o.cur_shared_receiving = curRec;
    o.cur_shared_logistics = curLog;
    o.prev_shared_internal  = prevInt;
    o.prev_shared_receiving = prevRec;
    o.prev_shared_logistics = prevLog;
    o.cur_shared_hours  = round3(curInt  + curRec  + curLog);
    o.prev_shared_hours = round3(prevInt + prevRec + prevLog);

    // 总工时/成本/单均成本不叠加公摊列（公摊仅供展示，避免重复计费）
    const curTotal  = round3(o.cur_main_hours + o.cur_other_hours);
    const prevTotal = round3(o.prev_main_hours + o.prev_other_hours);
    const curCost   = round3(curTotal  * RATE_NORMAL);
    const prevCost  = round3(prevTotal * RATE_NORMAL);
    const curUC     = o.cur_ship_qty  > 0 ? round3(curCost  / o.cur_ship_qty)  : 0;
    const prevUC    = o.prev_ship_qty > 0 ? round3(prevCost / o.prev_ship_qty) : 0;

    o.cur_total_hours  = curTotal;
    o.prev_total_hours = prevTotal;
    o.cur_cost   = curCost;
    o.prev_cost  = prevCost;
    o.cur_unit_cost  = curUC;
    o.prev_unit_cost = prevUC;
    o.unit_cost_wow  = wow(curUC, prevUC);
  }

  return out;
}

// ========== 收货组 ==========
function buildReceivingList({ req, warehouse, curStart, curEnd, prevStart, prevEnd }) {
  const curRows  = fetchArchivedRows({ req, warehouse, workType: '收货', startDate: curStart,  endDate: curEnd });
  const prevRows = fetchArchivedRows({ req, warehouse, workType: '收货', startDate: prevStart, endDate: prevEnd });
  const curAgg  = aggregateByCustomer(curRows);
  const prevAgg = aggregateByCustomer(prevRows);

  // 按 (customer_id, customer_name) 合并
  const key = (o) => `${o.customer_id != null ? o.customer_id : '-'}|${o.customer_name}`;
  const merged = new Map();
  for (const o of curAgg)  merged.set(key(o),  { cur: o, prev: null });
  for (const o of prevAgg) {
    const k = key(o);
    if (merged.has(k)) merged.get(k).prev = o;
    else merged.set(k, { cur: null, prev: o });
  }

  const out = [];
  const COST_RATE = RATE_NORMAL;
  for (const { cur, prev } of merged.values()) {
    // 只保留有本期箱数 OR 上期箱数 的客户
    const curCartons  = cur  ? round3(cur.cartons)  : 0;
    const prevCartons = prev ? round3(prev.cartons) : 0;
    if (curCartons === 0 && prevCartons === 0) continue;

    const curMain   = cur  ? round3(cur.main_hours)  : 0;
    const curOther  = cur  ? round3(cur.other_hours) : 0;
    const curShared = cur  ? round3(cur.shared_hours): 0;
    const curTotal  = round3(curMain + curOther + curShared);

    const prevMain   = prev ? round3(prev.main_hours)  : 0;
    const prevShared = prev ? round3(prev.shared_hours): 0;
    const prevTotal  = round3((prev ? prev.main_hours : 0) + (prev ? prev.other_hours : 0) + (prev ? prev.shared_hours : 0));

    const curEff  = curMain  > 0 && curCartons  > 0 ? round3(curCartons  / curMain)  : 0;
    const prevEff = prevMain > 0 && prevCartons > 0 ? round3(prevCartons / prevMain) : 0;

    const curCost  = round3(curTotal  * COST_RATE);
    const prevCost = round3(prevTotal * COST_RATE);
    const curDocCost  = curCartons  > 0 ? round3(curCost  / curCartons)  : 0;
    const prevDocCost = prevCartons > 0 ? round3(prevCost / prevCartons) : 0;

    out.push({
      customer_id:  cur  ? cur.customer_id  : (prev ? prev.customer_id  : null),
      customer_name: cur ? cur.customer_name : (prev ? prev.customer_name : ''),
      cur_cartons: curCartons,
      cur_main_hours: curMain,
      cur_other_hours: curOther,
      cur_shared_hours: curShared,
      cur_total_hours: curTotal,
      cur_cost: curCost,
      cur_efficiency: curEff,
      cur_doc_cost: curDocCost,
      prev_cartons: prevCartons,
      prev_main_hours: prevMain,
      prev_shared_hours: prevShared,
      prev_total_hours: prevTotal,
      prev_cost: prevCost,
      prev_efficiency: prevEff,
      prev_doc_cost: prevDocCost,
      cartons_wow:   wow(curCartons, prevCartons),
      main_hours_wow: wow(curMain, prevMain),
      efficiency_wow:  wow(curEff, prevEff),
      doc_cost_wow:    wow(curDocCost, prevDocCost),
    });
  }
  out.sort((a, b) => (a.customer_name || '').localeCompare(b.customer_name || ''));
  return out;
}

// ========== 库内组 ==========
// 库内行没有单独 cartons 求和列——先按 project 聚合原始行，再对每行取 coreQty(cartons→workload→pallets→tons) 然后求和
function aggregateInternalByProject(rows) {
  const map = new Map();
  for (const r of rows) {
    const proj = r.project || '';
    if (!map.has(proj)) {
      map.set(proj, { project: proj, main_hours: 0, other_hours: 0, shared_hours: 0, qty: 0 });
    }
    const o = map.get(proj);
    o.main_hours   += Number(r.main_hours)   || 0;
    o.other_hours  += Number(r.other_hours)  || 0;
    o.shared_hours += Number(r.shared_hours) || 0;
    // 核心数量：cartons → workload（库内作业量）→ pallets → tons（绝不变量混加）
    o.qty += coreQty(r);
  }
  return [...map.values()];
}

function buildInternalList({ req, warehouse, curStart, curEnd, prevStart, prevEnd }) {
  const curRows  = fetchArchivedRows({ req, warehouse, workType: '库内', startDate: curStart,  endDate: curEnd });
  const prevRows = fetchArchivedRows({ req, warehouse, workType: '库内', startDate: prevStart, endDate: prevEnd });
  const curAgg  = aggregateInternalByProject(curRows);
  const prevAgg = aggregateInternalByProject(prevRows);

  const merged = new Map();
  for (const o of curAgg)  merged.set(o.project,  { cur: o, prev: null });
  for (const o of prevAgg) {
    if (merged.has(o.project)) merged.get(o.project).prev = o;
    else merged.set(o.project, { cur: null, prev: o });
  }

  const out = [];
  for (const { cur, prev } of merged.values()) {
    const curMain = cur ? round3(cur.main_hours) : 0;
    const curQty  = cur ? round3(cur.qty) : 0;
    const prevMain = prev ? round3(prev.main_hours) : 0;
    const prevQty  = prev ? round3(prev.qty) : 0;

    // 没有数量且上期也没有数量 → 不展示
    if (curQty === 0 && prevQty === 0 && curMain === 0 && prevMain === 0) continue;

    const curOther  = cur  ? round3(cur.other_hours)  : 0;
    const curShared = cur  ? round3(cur.shared_hours) : 0;
    const curTotal  = round3(curMain + curOther + curShared);

    const prevOther  = prev ? round3(prev.other_hours)  : 0;
    const prevShared = prev ? round3(prev.shared_hours) : 0;
    const prevTotal  = round3(prevMain + prevOther + prevShared);

    // 时效：qty>0 才计算；否则 0
    const curEff  = curQty  > 0 && curMain  > 0 ? round3(curQty  / curMain)  : 0;
    const prevEff = prevQty > 0 && prevMain > 0 ? round3(prevQty / prevMain) : 0;

    const COST_RATE = RATE_NORMAL;
    const curCost  = round3(curTotal  * COST_RATE);
    const prevCost = round3(prevTotal * COST_RATE);
    const curUnitCost  = curQty  > 0 ? round3(curCost  / curQty)  : 0;
    const prevUnitCost = prevQty > 0 ? round3(prevCost / prevQty) : 0;

    out.push({
      project: cur ? cur.project : prev.project,
      cur_qty: curQty,
      cur_main_hours: curMain,
      cur_other_hours: curOther,
      cur_shared_hours: curShared,
      cur_total_hours: curTotal,
      cur_cost: curCost,
      cur_efficiency: curEff,
      cur_unit_cost: curUnitCost,
      prev_qty: prevQty,
      prev_main_hours: prevMain,
      prev_efficiency: prevEff,
      qty_wow:       wow(curQty, prevQty),
      main_hours_wow: wow(curMain, prevMain),
      efficiency_wow:  wow(curEff, prevEff),
      unit_cost_wow:  wow(curUnitCost, prevUnitCost),
    });
  }
  out.sort((a, b) => (a.project || '').localeCompare(b.project || ''));
  return out;
}

// ========== 退货组（2026-11-25） ==========
// 结构与库内一致（项目+数量+工时），但独立统计，不计入库内公摊。
function buildReturnList({ req, warehouse, curStart, curEnd, prevStart, prevEnd }) {
  const curRows  = fetchArchivedRows({ req, warehouse, workType: '退货', startDate: curStart,  endDate: curEnd });
  const prevRows = fetchArchivedRows({ req, warehouse, workType: '退货', startDate: prevStart, endDate: prevEnd });
  const curAgg  = aggregateInternalByProject(curRows);
  const prevAgg = aggregateInternalByProject(prevRows);

  const merged = new Map();
  for (const o of curAgg)  merged.set(o.project,  { cur: o, prev: null });
  for (const o of prevAgg) {
    if (merged.has(o.project)) merged.get(o.project).prev = o;
    else merged.set(o.project, { cur: null, prev: o });
  }

  const out = [];
  for (const { cur, prev } of merged.values()) {
    const curMain = cur ? round3(cur.main_hours) : 0;
    const curQty  = cur ? round3(cur.qty) : 0;
    const prevMain = prev ? round3(prev.main_hours) : 0;
    const prevQty  = prev ? round3(prev.qty) : 0;
    if (curQty === 0 && prevQty === 0 && curMain === 0 && prevMain === 0) continue;

    const curOther  = cur  ? round3(cur.other_hours)  : 0;
    const curShared = cur  ? round3(cur.shared_hours) : 0;
    const curTotal  = round3(curMain + curOther + curShared);
    const prevOther  = prev ? round3(prev.other_hours)  : 0;
    const prevShared = prev ? round3(prev.shared_hours) : 0;
    const prevTotal  = round3(prevMain + prevOther + prevShared);

    const curEff  = curQty  > 0 && curMain  > 0 ? round3(curQty  / curMain)  : 0;
    const prevEff = prevQty > 0 && prevMain > 0 ? round3(prevQty / prevMain) : 0;

    const COST_RATE = RATE_NORMAL;
    const curCost  = round3(curTotal  * COST_RATE);
    const prevCost = round3(prevTotal * COST_RATE);
    const curUnitCost  = curQty  > 0 ? round3(curCost  / curQty)  : 0;
    const prevUnitCost = prevQty > 0 ? round3(prevCost / prevQty) : 0;

    out.push({
      project: cur ? cur.project : prev.project,
      cur_qty: curQty,
      cur_main_hours: curMain,
      cur_other_hours: curOther,
      cur_shared_hours: curShared,
      cur_total_hours: curTotal,
      cur_cost: curCost,
      cur_efficiency: curEff,
      cur_unit_cost: curUnitCost,
      prev_qty: prevQty,
      prev_main_hours: prevMain,
      prev_efficiency: prevEff,
      qty_wow:       wow(curQty, prevQty),
      main_hours_wow: wow(curMain, prevMain),
      efficiency_wow:  wow(curEff, prevEff),
      unit_cost_wow:  wow(curUnitCost, prevUnitCost),
    });
  }
  out.sort((a, b) => (a.project || '').localeCompare(b.project || ''));
  return out;
}

// ========== 后勤组 ==========
function buildLogisticsList({ req, warehouse, curStart, curEnd, prevStart, prevEnd }) {
  const curRows  = fetchArchivedRows({ req, warehouse, workType: '后勤', startDate: curStart,  endDate: curEnd });
  const prevRows = fetchArchivedRows({ req, warehouse, workType: '后勤', startDate: prevStart, endDate: prevEnd });
  const curAgg  = aggregateByProject(curRows, '后勤');
  const prevAgg = aggregateByProject(prevRows, '后勤');

  const merged = new Map();
  for (const o of curAgg)  merged.set(o.project,  { cur: o, prev: null });
  for (const o of prevAgg) {
    if (merged.has(o.project)) merged.get(o.project).prev = o;
    else merged.set(o.project, { cur: null, prev: o });
  }

  const out = [];
  for (const { cur, prev } of merged.values()) {
    const curTotal  = cur  ? round3(cur.main_hours + cur.other_hours + cur.shared_hours) : 0;
    const prevTotal = prev ? round3(prev.main_hours + prev.other_hours + prev.shared_hours) : 0;
    if (curTotal === 0 && prevTotal === 0) continue;

    const project = cur ? cur.project : prev.project;
    const rate = calcRate('后勤', project);
    const curCost  = round3(curTotal  * rate);
    const prevCost = round3(prevTotal * rate);

    out.push({
      project,
      cost_rate: rate,
      cur_total_hours: curTotal,
      cur_cost: curCost,
      prev_total_hours: prevTotal,
      prev_cost: prevCost,
      total_hours_wow: wow(curTotal, prevTotal),
      cost_wow:         wow(curCost, prevCost),
    });
  }
  out.sort((a, b) => (a.project || '').localeCompare(b.project || ''));
  return out;
}

// ========== 看板日期选择器「数据完整度」标注 ==========
// GET /api/dashboard/day-coverage?warehouse=xxx&startDate=...&endDate=...
// 返回 { days: { 'yyyy-MM-dd': { types:[...], count:n, full:0|1 } } }
// full=1 判定：发货/收货/库内/后勤 四类全部有归档记录；只有部分 → 前端淡绿，全齐 → 深绿。
// 挂 dashboard 路由（只挂 auth）而非 workhours：后者有按仓菜单门禁，看板用户可能无某仓工时权限而误 403。
const DAY_COV_RE = /^\d{4}-\d{2}-\d{2}$/;
router.get('/day-coverage', (req, res) => {
  const warehouse = (req.query.warehouse || '').trim();
  const startDate = (req.query.startDate || '').trim();
  const endDate = (req.query.endDate || '').trim();
  if (!warehouse || !startDate || !endDate) {
    return res.status(400).json({ error: 'warehouse / startDate / endDate 必填' });
  }
  if (!DAY_COV_RE.test(startDate) || !DAY_COV_RE.test(endDate) || startDate > endDate) {
    return res.status(400).json({ error: '日期格式非法或起止倒置' });
  }
  // 跨度上限 180 天：防全表扫描；日期选择器一次最多显示两个月，正常用不到
  const lim = new Date(startDate + 'T00:00:00');
  lim.setDate(lim.getDate() + 180);
  if (new Date(endDate + 'T00:00:00') > lim) {
    return res.status(400).json({ error: '日期跨度不能超过180天' });
  }
  const scope = ownerScope(req);
  const where = ['warehouse = ?', 'status = ?', 'date >= ?', 'date <= ?'];
  const params = [warehouse, 'archived', startDate, endDate];
  if (scope.sql) { where.push(scope.sql); params.push(...scope.params); }
  const rows = db.prepare(
    `SELECT date, work_type, COUNT(*) AS c
       FROM work_hours
      WHERE ${where.join(' AND ')}
      GROUP BY date, work_type`
  ).all(...params);
  const ALL_TYPES = ['发货', '收货', '库内', '后勤'];
  const days = {};
  for (const r of rows) {
    if (!days[r.date]) days[r.date] = { types: [], count: 0, full: 0 };
    days[r.date].types.push(r.work_type);
    days[r.date].count += r.c;
  }
  for (const d of Object.keys(days)) {
    days[d].full = ALL_TYPES.every((t) => days[d].types.includes(t)) ? 1 : 0;
  }
  res.json({ warehouse, startDate, endDate, days });
});

// ========== 主接口 ==========
router.get('/summary', (req, res) => {
  const warehouse  = (req.query.warehouse || '').trim();
  const periodType = ['day', 'week', 'month'].includes(req.query.periodType) ? req.query.periodType : 'month';
  // startDate / endDate 允许前端传自定义区间；不传则默认本月
  const now = new Date();
  let startDate = (req.query.startDate || '').trim();
  let endDate   = (req.query.endDate   || '').trim();
  if (!startDate || !endDate) {
    if (periodType === 'day') { startDate = endDate = ymd(now); }
    else if (periodType === 'week') {
      const dayOffset = (now.getDay() + 6) % 7;
      const mon = new Date(now); mon.setDate(now.getDate() - dayOffset);
      const sun = new Date(mon); sun.setDate(mon.getDate() + 6);
      startDate = ymd(mon); endDate = ymd(sun);
    } else {
      const first = new Date(now.getFullYear(), now.getMonth(), 1);
      const last  = new Date(now.getFullYear(), now.getMonth() + 1, 0);
      startDate = ymd(first); endDate = ymd(last);
    }
  }

  const { cur, prev } = computePeriods(startDate, endDate, periodType);

  const lists = buildAllLists({ req, warehouse, curStart: cur.start, curEnd: cur.end, prevStart: prev.start, prevEnd: prev.end });

  res.json({
    warehouse,
    periodType,
    periodLabel: cur.label,
    prevPeriodLabel: prev.label,
    curRange:  { start: cur.start,  end: cur.end },
    prevRange: { start: prev.start, end: prev.end },
    shippingList: lists.shippingList,
    receivingList: lists.receivingList,
    internalList: lists.internalList,
    returnList: lists.returnList,
    logisticsList: lists.logisticsList,
  });
});

// ========== 导出 Excel ==========
// GET /api/dashboard/export?type=summary|detail&warehouse=xxx&startDate=xxx&endDate=xxx&periodType=day|week|month
// · summary：与页面「导出汇总」逐列一致，环比列按正负着色（红降/绿升）
// · detail ：按天拆分，最左侧加「日期」列，逐日列出各客户/项目明细，环比列同样着色
function buildAllLists({ req, warehouse, curStart, curEnd, prevStart, prevEnd }) {
  return {
    shippingList:  buildShippingList({ req, warehouse, curStart, curEnd, prevStart, prevEnd }),
    receivingList: buildReceivingList({ req, warehouse, curStart, curEnd, prevStart, prevEnd }),
    internalList:  buildInternalList({ req, warehouse, curStart, curEnd, prevStart, prevEnd }),
    returnList:    buildReturnList({ req, warehouse, curStart, curEnd, prevStart, prevEnd }),
    logisticsList: buildLogisticsList({ req, warehouse, curStart, curEnd, prevStart, prevEnd }),
  };
}

// 从 req.query 解析并校验导出区间（与 /summary 完全一致的默认周期口径）
function parseExportQuery(req) {
  const warehouse  = (req.query.warehouse || '').trim();
  const periodType = ['day', 'week', 'month'].includes(req.query.periodType) ? req.query.periodType : 'month';
  const now = new Date();
  let startDate = (req.query.startDate || '').trim();
  let endDate   = (req.query.endDate   || '').trim();
  if (!startDate || !endDate) {
    if (periodType === 'day') { startDate = endDate = ymd(now); }
    else if (periodType === 'week') {
      const dayOffset = (now.getDay() + 6) % 7;
      const mon = new Date(now); mon.setDate(now.getDate() - dayOffset);
      const sun = new Date(mon); sun.setDate(mon.getDate() + 6);
      startDate = ymd(mon); endDate = ymd(sun);
    } else {
      const first = new Date(now.getFullYear(), now.getMonth(), 1);
      const last  = new Date(now.getFullYear(), now.getMonth() + 1, 0);
      startDate = ymd(first); endDate = ymd(last);
    }
  }
  return { warehouse, periodType, startDate, endDate };
}

function enumerateDays(startDate, endDate) {
  const days = [];
  const d = new Date(startDate + 'T00:00:00');
  const e = new Date(endDate + 'T00:00:00');
  // 防呆：最多 366 天，避免恶意超长区间拖垮服务
  let guard = 0;
  while (d <= e && guard++ < 366) {
    days.push(ymd(d));
    d.setDate(d.getDate() + 1);
  }
  return days;
}

router.get('/export', async (req, res) => {
  try {
    const type = req.query.type === 'detail' ? 'detail' : 'summary';
    const { warehouse, periodType, startDate, endDate } = parseExportQuery(req);
    const { cur, prev } = computePeriods(startDate, endDate, periodType);
    const isReturn = warehouse === '退货仓';
    let buf;
    let suffix;

    if (type === 'detail') {
      // 逐日：每天用「当日 vs 前一日」算环比，复用全部 5 组 builder（含三组公摊分摊口径）
      const days = enumerateDays(startDate, endDate);
      const dayLists = days.map((date) => {
        const { prev } = computePeriods(date, date, 'day');
        return {
          date,
          lists: buildAllLists({
            req, warehouse,
            curStart: date, curEnd: date,
            prevStart: prev.start, prevEnd: prev.end,
          }),
        };
      });
      buf = await buildDetailWorkbook({ warehouse, periodText: cur.label, dayLists, isReturnWarehouse: isReturn });
      suffix = '经营看板_详情_' + startDate + '_' + endDate;
    } else {
      const lists = buildAllLists({
        req, warehouse,
        curStart: cur.start, curEnd: cur.end,
        prevStart: prev.start, prevEnd: prev.end,
      });
      buf = await buildSummaryWorkbook({ warehouse, periodText: cur.label, lists, isReturnWarehouse: isReturn });
      suffix = '经营看板_' + (cur.label || startDate);
    }

    const fname = encodeURIComponent('佐雍云仓数据中心_' + suffix + '.xlsx');
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', "attachment; filename*=UTF-8''" + fname);
    res.setHeader('Cache-Control', 'no-store');
    res.send(buf);
  } catch (e) {
    if (res.headersSent) return;
    res.status(500).json({ error: '导出 Excel 失败', detail: String(e && e.message || e) });
  }
});

module.exports = router;
