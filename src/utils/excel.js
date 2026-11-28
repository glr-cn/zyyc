// Excel 读取助手：首个工作表 → 对象数组；表头容错匹配；日期解析
const xlsx = require('xlsx');
const { isValidYMD } = require('./date'); // ★ 第四批：统一日历校验

// 字段别名（表头容错：中英文、大小写、WMS/打单系统原始列名）
// ★ WMS/打单系统 8 家适配：百世wms/旺店通wms/吉客云/快麦/多多打单/聚水潭/店管家/风速
const ALIASES = {
  order_no: ['订单号', '订单', 'orderno', 'order_no',
    '外部单号', '客户单号', '原始单号', '平台订单号', '内部单号', '运单号', '快递单号',
    '发货单号', '物流单号', '单号', '使用单号'],
  customer_name: ['客户名称', '客户', 'customername', 'customer',
    '货主', '店铺', '使用方公司名称', '客户店铺', '使用单号店铺', '取号店铺名称',
    '订单店铺名称', '收件人'],
  owner_name: ['货主名称', '货主', 'ownername', 'owner_name', 'owner'],
  ship_quantity: ['发货量', '数量', 'qty', 'ship_quantity',
    '货品数量', '包裹数', '商品数量', '商品总数'],
  quantity: ['数量', '期初数量', 'qty', 'quantity'],
  unit: ['单位', 'unit'],
  order_date: ['订单日期', '日期', 'date', 'order_date',
    'OMS接单时间', '付款时间', '平台下单时间', '下单时间', '发货时间',
    '预约时间', '单号申请时间', '获取时间', '操作时间', '创建时间', '申请时间',
    '最新时间', 'WMS接单时间', '打印时间'],
  business_date: ['业务日期', '日期', 'date', '期初日期', 'business_date'],
  remark: ['备注', 'remark', '卖家备注', '客户备注', '便签'],
};

// module-level：最近一次 readRows 读到的日期系统，供 parseDate 默认取用（不破坏既有单参调用）
let _lastDate1904 = false;
function readRows(buffer, opts) {
  opts = opts || {};
  let wb;
  try {
    wb = xlsx.read(buffer, { type: 'buffer', cellDates: true });
  } catch (e) {
    throw new Error('文件解析失败，请确认是 xlsx/xls 格式');
  }
  _lastDate1904 = !!(wb.Workbook && wb.Workbook.WBProps && wb.Workbook.WBProps.date1904);
  // 默认读所有 Sheet 合并（加 _sheet 字段标记来源）；
  // singleSheet=true 时只读第一个 Sheet（旧行为，供其他模块用）
  if (opts.singleSheet) {
    const name = wb.SheetNames[0];
    if (!name) throw new Error('文件中没有工作表');
    return xlsx.utils.sheet_to_json(wb.Sheets[name], { defval: '' });
  }
  // ★ 修复：按指定 Sheet 名读取（多 Sheet 合并工作簿按平台分流）。
  //   sheetName 精确匹配优先，其次包含匹配（兼容「店管家ERP」选「店管家」Sheet）。
  if (opts.sheetName) {
    let name = wb.SheetNames.find((n) => n === opts.sheetName);
    if (!name) name = wb.SheetNames.find((n) => n.includes(opts.sheetName) || opts.sheetName.includes(n));
    if (!name) throw new Error('文件中找不到工作表：' + opts.sheetName + '（现有：' + wb.SheetNames.join('、') + '）');
    const rows = xlsx.utils.sheet_to_json(wb.Sheets[name], { defval: '' });
    for (const r of rows) { r._sheet = name; }
    return rows;
  }
  const all = [];
  wb.SheetNames.forEach(name => {
    const rows = xlsx.utils.sheet_to_json(wb.Sheets[name], { defval: '' });
    for (const r of rows) { r._sheet = name; }
    all.push(...rows);
  });
  return all;
}

function pick(row, key) {
  // 1. 先查 key 本身（支持 normalizeRow 归一化后的英文 schema key）
  if (Object.prototype.hasOwnProperty.call(row, key)) return row[key];
  const lowerKey = String(key).toLowerCase();
  for (const k of Object.keys(row)) {
    if (String(k).toLowerCase() === lowerKey) return row[k];
  }
  // 2. 再查 ALIASES 里的中文别名
  const aliases = ALIASES[key] || [];
  for (const a of aliases) {
    if (Object.prototype.hasOwnProperty.call(row, a)) return row[a];
    const lower = String(a).toLowerCase();
    for (const k of Object.keys(row)) {
      if (String(k).toLowerCase() === lower) return row[k];
    }
  }
  return undefined;
}

// 返回 YYYY-MM-DD；无法解析返回 null
// ★ 2026-11-20 修复根因：xlsx cellDates:true 把 Excel 日期序列号转 JS Date 时，
//   内部有毫秒级溢出（23:59:59.999 → 跨日前一天），导致 getDate() 比实际小 1 天。
//   三条分支全部走"字符串拆分 / 整数运算"，**彻底避免 Date 时区/精度陷阱**。
function parseDate(v, date1904) {
  if (v == null || v === '') return null;

  // 分支 1: Excel 日期序列号（xlsx.SSF.parse_date_code 已是整数 y/m/d，无精度问题）
  // ★ 修复 M9-backend：透传 date1904（1904 日期系统，旧版 Mac Excel），否则日期偏移约 4 年。
  if (typeof v === 'number' && !isNaN(v)) {
    const dt = xlsx.SSF.parse_date_code(v, { date1904: date1904 == null ? _lastDate1904 : !!date1904 });
    if (!dt) return null;
    return `${dt.y}-${String(dt.m).padStart(2, '0')}-${String(dt.d).padStart(2, '0')}`;
  }

  // 分支 2: JS Date 对象（xlsx cellDates:true 返回）
  // 用 Math.round 把毫秒时间戳四舍五入到最近的 UTC 整天，消除 xlsx 溢出 bug
  if (v instanceof Date) {
    if (isNaN(v.getTime())) return null;
    const days = Math.round(v.getTime() / 86400000);
    const fixed = new Date(Date.UTC(1970, 0, 1 + days));
    const y = fixed.getUTCFullYear();
    const m = String(fixed.getUTCMonth() + 1).padStart(2, '0');
    const day = String(fixed.getUTCDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  }

  // 分支 3: 字符串日期（"2026/11/19" 或 "2026-11-19"）
  // ★ 绝不走 new Date() —— 在 UTC-X 时区服务器上会把 "2026-11-19" 解析为 UTC 时间，
  //   getDate() 返回前一天。直接正则拆分，原样补零输出。
  const s = String(v).trim();
  if (!s) return null;
  const m = s.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
  if (m) {
    const out = `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
    // ★ 第四批：非法日历（2026-02-30 / 2026-13-01）返回 null，调用方据此抛行级错误，
    //   绝不允许静默回退当天造成账目错乱。
    return isValidYMD(out) ? out : null;
  }

  return null;
}

module.exports = { ALIASES, readRows, pick, parseDate };
