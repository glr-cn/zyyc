// 经营看板 Excel 导出服务（exceljs）
// 之所以走后端：前端 SheetJS 社区版无法设置单元格字体色，而需求要求「环比列红绿着色」。
// 两种 workbook：
//   · buildSummaryWorkbook —— 与页面「导出汇总」现有结构逐列一致（4/5 个 sheet），环比列上色
//   · buildDetailWorkbook  —— 按天拆分，最左侧加「日期」列，每天的明细逐日列出，环比列上色
//
// 展示口径与前端 public/js/dashboard.js 的 num0/num2/num3/wowStr 完全一致，
// 保证「导出汇总」与旧前端导出逐格等价（仅新增字体色）。

const ExcelJS = require('exceljs');

// 需求指定色值：红=下降、绿=上升；0 / 不可比(null) 沿用默认黑色
const COLOR_DOWN = 'FFFF0000'; // 红
const COLOR_UP   = 'FF00B050'; // 绿

// ---------- 与前端一致的格式化 ----------
function num3(x) { if (x == null || x === 0) return '0.000'; return Number(x).toFixed(3); }
function num2(x) { if (x == null || x === 0) return '0.00';  return Number(x).toFixed(2); }
function num0(x) { return Math.round(x == null ? 0 : Number(x)).toFixed(0); }

/** 环比展示：null → '-'；0 → '0.00%'；>0 → '↑ X.XX%'；<0 → '↓ X.XX%' */
function wowStr(v) {
  if (v == null) return '-';
  const n = Number(v);
  if (n === 0) return '0.00%';
  return (n > 0 ? '↑ ' : '↓ ') + Math.abs(n).toFixed(2) + '%';
}
/** 环比颜色：>0 绿、<0 红、0/null 默认（返回 null 表示不设置字体色） */
function wowColor(v) {
  if (v == null) return null;
  const n = Number(v);
  if (n > 0) return COLOR_UP;
  if (n < 0) return COLOR_DOWN;
  return null;
}

// ---------- 列头（逐字复制前端，保证汇总导出不变） ----------
const shipHeader = ['序号', '客户名称', '本期单量', '上期单量', '单量环比', '本期发货工时', '上期发货工时', '工时环比', '本期时效', '上期时效', '时效环比', '其他工时', '公摊工时(库内)', '公摊工时(收货)', '公摊工时(后勤)', '单均成本(元)'];
const recvHeader = ['序号', '客户名称', '本期箱数', '上期箱数', '箱数环比', '本期收货工时', '上期收货工时', '工时环比', '本期时效', '上期时效', '时效环比', '其他工时', '公摊工时', '单箱成本(元)'];
const intHeader  = ['序号', '项目名称', '本期数量', '上期数量', '数量环比', '本期工时', '上期工时', '工时环比', '本期时效', '上期时效', '时效环比', '其他工时', '单均成本(元)'];
const logHeader  = ['序号', '项目名称', '工时单价(元/小时)', '本期工时', '上期工时', '工时环比', '发货总单量', '后勤单均成本(元/单)'];

// 各 sheet 的环比列（0 基列索引）——写入 exceljs 时 +1 转 1 基
const WOW_COLS = { ship: [4, 7, 10], recv: [4, 7, 10], int: [4, 7, 10], ret: [4, 7, 10], log: [5] };

/** 每个客户/项目行 → { cells, wows }；wows: { 0基列索引: 环比值 } */
function shipRows(list) {
  return (list || []).map((o, i) => ({
    cells: [
      i + 1, o.customer_name || '', num0(o.cur_ship_qty), num0(o.prev_ship_qty), wowStr(o.ship_qty_wow),
      num2(o.cur_main_hours), num2(o.prev_main_hours), wowStr(o.main_hours_wow),
      o.cur_efficiency ? num2(o.cur_efficiency) : '-', o.prev_efficiency ? num2(o.prev_efficiency) : '-', wowStr(o.efficiency_wow),
      num2(o.cur_other_hours), num2(o.cur_shared_internal), num2(o.cur_shared_receiving), num2(o.cur_shared_logistics),
      o.cur_unit_cost ? num3(o.cur_unit_cost) : '-',
    ],
    wows: { 4: o.ship_qty_wow, 7: o.main_hours_wow, 10: o.efficiency_wow },
  }));
}
function recvRows(list) {
  return (list || []).map((o, i) => ({
    cells: [
      i + 1, o.customer_name || '', num0(o.cur_cartons), num0(o.prev_cartons), wowStr(o.cartons_wow),
      num2(o.cur_main_hours), num2(o.prev_main_hours), wowStr(o.main_hours_wow),
      o.cur_efficiency ? num2(o.cur_efficiency) : '-', o.prev_efficiency ? num2(o.prev_efficiency) : '-', wowStr(o.efficiency_wow),
      num2(o.cur_other_hours), num2(o.cur_shared_hours),
      o.cur_doc_cost ? num3(o.cur_doc_cost) : '-',
    ],
    wows: { 4: o.cartons_wow, 7: o.main_hours_wow, 10: o.efficiency_wow },
  }));
}
function intRows(list) {
  return (list || []).map((o, i) => ({
    cells: [
      i + 1, o.project || '', num0(o.cur_qty), num0(o.prev_qty), wowStr(o.qty_wow),
      num2(o.cur_main_hours), num2(o.prev_main_hours), wowStr(o.main_hours_wow),
      o.cur_efficiency ? num2(o.cur_efficiency) : '-', o.prev_efficiency ? num2(o.prev_efficiency) : '-', wowStr(o.efficiency_wow),
      num2(o.cur_other_hours), o.cur_unit_cost ? num3(o.cur_unit_cost) : '-',
    ],
    wows: { 4: o.qty_wow, 7: o.main_hours_wow, 10: o.efficiency_wow },
  }));
}
function logRows(list, shipQty) {
  const amt = (o) => (Number(o.cost_rate) || 0) * (Number(o.cur_total_hours) || 0);
  return (list || []).map((o, i) => ({
    cells: [
      i + 1, o.project || '', num2(o.cost_rate),
      num2(o.cur_total_hours), num2(o.prev_total_hours), wowStr(o.total_hours_wow),
      num0(shipQty), shipQty > 0 ? num3(amt(o) / shipQty) : '-',
    ],
    wows: { 5: o.total_hours_wow },
  }));
}

/** 把一组 lists 转成 sheet 定义数组（key 与 sheet 名一一对应） */
function sheetsFromLists(lists, isReturnWarehouse, periodText, warehouse) {
  const title = `佐雍云仓数据中心 · 经营看板（${warehouse} · ${periodText}）`;
  const shipQty = (lists.shippingList || []).reduce((s, o) => s + (Number(o.cur_ship_qty) || 0), 0);
  if (isReturnWarehouse) {
    return [{ name: '退货组', title, header: intHeader, rows: intRows(lists.returnList), wowCols: WOW_COLS.ret, nameColW: 25 }];
  }
  return [
    { name: '发货组', title, header: shipHeader, rows: shipRows(lists.shippingList), wowCols: WOW_COLS.ship, nameColW: 25 },
    { name: '收货组', title, header: recvHeader, rows: recvRows(lists.receivingList), wowCols: WOW_COLS.recv, nameColW: 25 },
    { name: '库内组', title, header: intHeader,  rows: intRows(lists.internalList),  wowCols: WOW_COLS.int,  nameColW: 25 },
    { name: '后勤组', title, header: logHeader,  rows: logRows(lists.logisticsList, shipQty), wowCols: WOW_COLS.log, nameColW: 20 },
  ];
}

// ---------- 通用 sheet 写入（表头样式 + 环比着色 + 列宽 + 冻结） ----------
function writeSheet(wb, def) {
  const ws = wb.addWorksheet(def.name);
  const colCount = def.header.length;
  const headerFill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD9E1F2' } };
  const titleFill  = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1F4E79' } };
  const thin = { style: 'thin', color: { argb: 'FFBFBFBF' } };
  const border = { top: thin, left: thin, bottom: thin, right: thin };

  // 第 1 行：标题（合并）
  const titleRow = ws.addRow([def.title]);
  ws.mergeCells(1, 1, 1, colCount);
  const tc = titleRow.getCell(1);
  tc.font = { bold: true, size: 13, color: { argb: 'FFFFFFFF' } };
  tc.fill = titleFill;
  tc.alignment = { vertical: 'middle', horizontal: 'left' };
  titleRow.height = 30;

  // 第 2 行：表头
  const hr = ws.addRow(def.header);
  hr.height = 24;
  hr.eachCell((cell) => {
    cell.font = { bold: true };
    cell.fill = headerFill;
    cell.border = border;
    cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
  });

  // 数据行：环比列按数值正负着色
  for (const row of def.rows) {
    const r = ws.addRow(row.cells);
    for (const colIdx of def.wowCols) {
      const color = wowColor(row.wows[colIdx]);
      if (color) r.getCell(colIdx + 1).font = { color: { argb: color } };
    }
  }

  // 列宽：第 1 列序号窄，第 2 列名称/日期宽，其余数值列紧凑
  // 详情 sheet 的 def.dateFirst=true 时第 1 列是日期、第 2 列是名称
  const nameIdx = def.dateFirst ? 2 : 1;
  const widths = def.header.map((_, i) => {
    if (def.dateFirst && i === 0) return 13; // 日期
    if (i === 0) return 6;                   // 序号
    if (i === nameIdx) return def.nameColW || 25;
    return 12;
  });
  ws.columns = widths.map((w) => ({ width: w }));
  ws.views = [{ state: 'frozen', ySplit: 2 }];
  return ws;
}

/** 详情：把某天的 sheet 行加上「日期」列并右移环比列索引 */
function withDate(def, date) {
  return {
    ...def,
    dateFirst: true,
    header: ['日期', ...def.header],
    rows: def.rows.map((row, i) => {
      const wows = {};
      for (const k of Object.keys(row.wows)) wows[Number(k) + 1] = row.wows[k];
      return { cells: [date, ...row.cells], wows };
    }),
    wowCols: def.wowCols.map((c) => c + 1),
  };
}

// ---------- 对外：汇总 workbook ----------
async function buildSummaryWorkbook({ warehouse, periodText, lists, isReturnWarehouse }) {
  const wb = new ExcelJS.Workbook();
  wb.creator = '佐雍云仓数据中心';
  wb.created = new Date();
  const defs = sheetsFromLists(lists, isReturnWarehouse, periodText, warehouse);
  for (const def of defs) writeSheet(wb, def);
  return Buffer.from(await wb.xlsx.writeBuffer());
}

// ---------- 对外：按天拆分详情 workbook ----------
// dayLists: [{ date: 'YYYY-MM-DD', lists: {...} }, ...]（按日期升序，由路由生成）
async function buildDetailWorkbook({ warehouse, periodText, dayLists, isReturnWarehouse }) {
  const wb = new ExcelJS.Workbook();
  wb.creator = '佐雍云仓数据中心';
  wb.created = new Date();

  // 每个分组一张 sheet，跨天累计行；每天一段（行之间留空行分隔，便于肉眼核对）
  const acc = new Map(); // name -> { title, header, wowCols, nameColW, rows, dateFirst }
  for (const day of dayLists) {
    const defs = sheetsFromLists(day.lists, isReturnWarehouse, periodText, warehouse);
    for (const def of defs) {
      const dated = withDate(def, day.date);
      if (!acc.has(def.name)) {
        acc.set(def.name, { ...dated, rows: [] });
      }
      const target = acc.get(def.name);
      if (target.rows.length) target.rows.push({ cells: Array(target.header.length).fill(''), wows: {} }); // 空行分隔
      target.rows.push(...dated.rows);
    }
  }
  for (const def of acc.values()) writeSheet(wb, def);
  // 若范围内无任何数据，仍产出一张空表头 sheet，避免「下载到空文件」
  if (acc.size === 0) {
    const def = sheetsFromLists({}, isReturnWarehouse, periodText, warehouse)[0];
    writeSheet(wb, withDate({ ...def, rows: [] }, periodText));
  }
  return Buffer.from(await wb.xlsx.writeBuffer());
}

module.exports = {
  buildSummaryWorkbook,
  buildDetailWorkbook,
  // 导出内部工具供测试断言
  _internals: { num0, num2, num3, wowStr, wowColor, sheetsFromLists, COLOR_UP, COLOR_DOWN },
};
