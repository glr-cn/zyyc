// ============================================================================
// 蟹卡（海洋演义）核心业务逻辑
// ----------------------------------------------------------------------------
// 1. Excel 清洗：丢弃带"卡套"的数据行，仅保留蟹卡行
// 2. 卡号分配：按货物代码匹配库存，按导入顺序有序排号
// 3. 归档校验：未分配完卡号的禁止归档
// 4. WMS 模板生成：SF → 面单产品类型=247
// ============================================================================

const xlsx = require('xlsx');
// ★ 2026-11-30 导出锁文本：exceljs 支持单元格 numFmt='@'（SheetJS 社区版不支持样式），
//   所有导出单元格强制 String(value) 且 numFmt='@'，防止 247/单号/卡号等被 Excel 转数字或科学计数法。
const ExcelJS = require('exceljs');

// 新建一张「全文本」工作表：表头和数据行每个单元格都 numFmt='@' + String(value)
function addTextSheet(wb, name, header, rows) {
  const ws = wb.addWorksheet(name);
  const writeRow = (values, isHeader) => {
    const row = ws.addRow(values.map(v => v == null ? '' : String(v))); // 强制字符串
    row.eachCell((cell) => {
      cell.numFmt = '@'; // 文本格式：锁死，Excel 不转数字/科学计数法
      if (isHeader) cell.font = { bold: true };
      cell.alignment = { vertical: 'middle', horizontal: 'left' };
    });
    return row;
  };
  writeRow(header, true);
  for (const r of rows) writeRow(r, false);
  return ws;
}

// ---------- 表头别名 ----------
// expected_qty 增加更多常见变体；resolveCol 升级为模糊包含匹配
const HEADER_ALIASES = {
  grid_order:    ['格子顺序', '格子序号', '格位顺序', '顺序', 'grid_order', 'sort_order'],
  so_no:         ['SO单号', 'SO号', 'so_no', 'so'],
  carrier:       ['承运商', '快递商代码', '物流商', 'carrier', '物流'],
  tracking_no:   ['运单号', '发运面单号', '面单号', 'tracking_no', 'waybill'],
  product_code:  ['货物代码', '商品编码', 'product_code', '货号'],
  product_name:  ['货物名称', '商品名称', 'product_name'],
  // ★ expected_qty 扩展所有"数量"变体，用户 Excel 表头可能叫订购数量/件数/实际出库数量/订购件数/出库件数 等
  expected_qty:  ['数量', '件数', '订购数量', '订购件数', '预期出库数量', '出库数量', '实际出库数量', '出库件数', 'qty', 'quantity'],
  card_type:     ['类型', '商品类型', 'card_type'],
  // ★ 回传模板字段（2026-11-30）：发货日期、客户单号
  ship_date:     ['发货日期', '发货时间', '出库日期', '出库时间', 'ship_date'],
  // ★ 2026-11-30 补齐：销售单号 / 平台单号（业务 Excel 常见写法），导出映射到「客户单号」列
  customer_no:   ['客户单号', '客户订单号', '销售单号', '平台单号', '平台订单号', '原始单号', '外部单号', 'customer_no'],
};

// ★ resolveCol 升级：先精确匹配 → 再模糊包含匹配（表头是别名的子串，或别名是表头的子串）
//   解决"订购数量"、"件数"这类非精确匹配表头无法识别的问题
function resolveCol(headerRow, aliases) {
  const a = Array.isArray(aliases) ? aliases : [aliases];
  // 第一轮：精确匹配
  for (let i = 0; i < headerRow.length; i++) {
    const cell = String(headerRow[i] || '').trim();
    for (const alias of a) {
      if (cell === alias || cell.toLowerCase() === alias.toLowerCase()) return i;
    }
  }
  // 第二轮：模糊包含匹配（排除空别名和空表头）
  for (let i = 0; i < headerRow.length; i++) {
    const cell = String(headerRow[i] || '').trim();
    if (!cell) continue;
    for (const alias of a) {
      if (!alias) continue;
      if (cell.includes(alias) || alias.includes(cell)) return i;
    }
  }
  return -1;
}

// 把 Excel 日期单元格规范成 YYYY-MM-DD（兼容 "2026/11/30" / "2026-11-30 12:00" / Date / Excel序列号）
// 判断是否为「有效日期」：形如 YYYY-MM-DD（或 YYYY/M/D 等），排除空值/横杠/N/A 等占位符
function isValidShipDate(s) {
  if (!s) return false;
  const t = String(s).trim();
  if (!t) return false;
  // 占位符黑名单：- -- --- / N/A n/a NA 无 暂无 空 待定 等
  if (/^[-—–/\\.]+$/.test(t)) return false;
  if (/^(n\/a|na|none|null|无|暂无|空|待定|-)$/i.test(t)) return false;
  // 必须是 yyyy-m-d 结构才算有效日期
  return /^\d{4}[-/.]\d{1,2}[-/.]\d{1,2}/.test(t);
}

function normDate(v) {
  if (v == null || v === '') return '';
  // Excel 序列号（raw:false 下若单元格无日期格式，可能是 45000+ 的数字）
  if (typeof v === 'number') {
    if (v > 30000 && v < 80000) {
      const d = XLSX.SSF.parse_date_code(v);
      if (d) return `${d.y}-${String(d.m).padStart(2,'0')}-${String(d.d).padStart(2,'0')}`;
    }
    return String(v);
  }
  const s = String(v).trim();
  // 提取 yyyy[-/.]m[-/.]d
  const m = s.match(/(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})/);
  if (m) return `${m[1]}-${m[2].padStart(2,'0')}-${m[3].padStart(2,'0')}`;
  // ★ 无日期含义的占位符（- -- N/A 无 等）统一转空，避免"-"被当作日期入库
  if (!isValidShipDate(s)) return '';
  return s;
}

// ---------- 解析 Excel 订单 ----------
function parseOrderExcel(buffer) {
  const wb = xlsx.read(buffer, { type: 'buffer', cellDates: false });
  const sheet = wb.Sheets[wb.SheetNames[0]];
  const aoa = xlsx.utils.sheet_to_json(sheet, { header: 1, defval: '', blankrows: false, raw: false });
  if (aoa.length < 2) throw new Error('Excel 文件为空或仅含表头');

  let headerRow = 0;
  for (let i = 0; i < Math.min(5, aoa.length); i++) {
    const soIdx = resolveCol(aoa[i], HEADER_ALIASES.so_no);
    if (soIdx >= 0 && resolveCol(aoa[i], HEADER_ALIASES.product_code) >= 0) {
      headerRow = i; break;
    }
  }
  const headers = aoa[headerRow];
  const idx = {
    grid:     resolveCol(headers, HEADER_ALIASES.grid_order),
    so:       resolveCol(headers, HEADER_ALIASES.so_no),
    carrier:  resolveCol(headers, HEADER_ALIASES.carrier),
    tracking: resolveCol(headers, HEADER_ALIASES.tracking_no),
    code:     resolveCol(headers, HEADER_ALIASES.product_code),
    name:     resolveCol(headers, HEADER_ALIASES.product_name),
    qty:      resolveCol(headers, HEADER_ALIASES.expected_qty),
    cardType: resolveCol(headers, HEADER_ALIASES.card_type),
    shipDate: resolveCol(headers, HEADER_ALIASES.ship_date),
    customerNo: resolveCol(headers, HEADER_ALIASES.customer_no),
  };

  const orders = [];
  const skippedSleeve = [];
  for (let i = headerRow + 1; i < aoa.length; i++) {
    const row = aoa[i];
    const so = String(row[idx.so] || '').trim();
    if (!so) continue;

    // 卡套过滤（★ 增强：类型列含"套" 或 货物名称列含"卡套"都视为卡套行）
    //   实际 Excel 中卡套信息常写在「货物名称」里，如「海洋演义-蟹卡-卡套 1088型」，
    //   单靠类型列识别不到，导致卡套行混入订单，必须同时按货物名称过滤。
    const ct = idx.cardType >= 0 ? String(row[idx.cardType] || '').trim() : '';
    const pname = idx.name >= 0 ? String(row[idx.name] || '').trim() : '';
    if (/套/.test(ct) || /卡套/.test(pname)) {
      skippedSleeve.push({ row: i + 1, so, cardType: ct, productName: pname });
      continue;
    }

    const qty = Number(row[idx.qty]) || 1;
    const grid = idx.grid >= 0 ? String(row[idx.grid] || '').trim() : '';
    orders.push({
      grid_order: grid,
      so_no: so,
      carrier: String(row[idx.carrier] || '').trim(),
      tracking_no: String(row[idx.tracking] || '').trim(),
      product_code: String(row[idx.code] || '').trim(),
      product_name: String(row[idx.name] || '').trim(),
      expected_qty: qty,
      ship_date: normDate(idx.shipDate >= 0 ? row[idx.shipDate] : ''),
      customer_no: idx.customerNo >= 0 ? String(row[idx.customerNo] || '').trim() : '',
    });
  }

  // ★ 导入时按「格子顺序」排序：SO01/SO02/SO03 这种带数字前缀的字符串按自然数排序，
  //   避免字典序把 SO10 排到 SO2 前面；无格子顺序的行（空值）排在最后。
  const naturalCompare = (a, b) => {
    const sa = String(a || ''), sb = String(b || '');
    const re = /(\d+)/g;
    const aa = sa.match(re) || [], bb = sb.match(re) || [];
    const len = Math.max(aa.length, bb.length);
    for (let i = 0; i < len; i++) {
      const na = aa[i] != null ? Number(aa[i]) : null;
      const nb = bb[i] != null ? Number(bb[i]) : null;
      if (na !== nb) {
        if (na == null) return 1;   // a 段数少 → 排后
        if (nb == null) return -1;
        return na - nb;
      }
    }
    // 数字段完全相同则按原字符串比较
    return sa.localeCompare(sb, 'zh-CN');
  };
  orders.sort((a, b) => {
    if (!a.grid_order && !b.grid_order) return 0;
    if (!a.grid_order) return 1;   // 无格子顺序 → 排最后
    if (!b.grid_order) return -1;
    return naturalCompare(a.grid_order, b.grid_order);
  });

  return { orders, skippedSleeve, totalRows: aoa.length - headerRow - 1 };
}

// ---------- 解析 Excel 库存（卡号导入） ----------
function parseInventoryExcel(buffer) {
  const wb = xlsx.read(buffer, { type: 'buffer', cellDates: false });
  const sheet = wb.Sheets[wb.SheetNames[0]];
  // raw:true 才能拿到数字类型的卡号，否则 Excel 把 "20240000214" 存成数字 → JS 转成 2.0240000214E+11 丢失精度
  const aoa = xlsx.utils.sheet_to_json(sheet, { header: 1, defval: '', blankrows: false, raw: true });
  if (aoa.length < 2) throw new Error('库存 Excel 文件为空或仅含表头');

  let headerRow = 0;
  for (let i = 0; i < Math.min(5, aoa.length); i++) {
    if (resolveCol(aoa[i], ['卡号', 'card_no', '溯源码']) >= 0) { headerRow = i; break; }
  }
  const headers = aoa[headerRow];
  const idx = {
    cardNo: resolveCol(headers, ['卡号', 'card_no', '溯源码', '卡号/溯源码']),
    code:   resolveCol(headers, HEADER_ALIASES.product_code),
    name:   resolveCol(headers, HEADER_ALIASES.product_name),
  };
  if (idx.cardNo < 0) throw new Error('库存 Excel 必须包含"卡号"列');

  const items = [];
  const dup = new Set();
  for (let i = headerRow + 1; i < aoa.length; i++) {
    const row = aoa[i];
    const rawCardNo = row[idx.cardNo];
    // ★ 卡号处理：Excel 长数字 → JS number 会丢精度（2.024E+11），必须转成字符串
    // 方式1：如果是数字且整数部分 ≤ 15 位，直接 toString()（16 位+ Excel 本身可能已丢精度）
    // 方式2：如果是带 .0 的浮点（xlsx 把整数写成 20240000214.0），parseInt 还原
    let cardNo = '';
    if (rawCardNo === null || rawCardNo === undefined) continue;
    if (typeof rawCardNo === 'number') {
      // Excel 对 ≥ 16 位数字会用科学计数法并截断精度，这里尽力恢复
      // 但更关键的是避免 "20240000214.0" 变成 "20240000214.0" 留小数位
      const n = rawCardNo;
      cardNo = Number.isInteger(n) ? String(n) : String(Math.round(n));
    } else {
      cardNo = String(rawCardNo).trim();
    }
    // 二次清洗：去掉可能残留的 .0
    cardNo = cardNo.replace(/\.0+$/, '');
    if (!cardNo || dup.has(cardNo)) continue;
    dup.add(cardNo);
    items.push({
      card_no: cardNo,
      product_code: idx.code >= 0 ? String(row[idx.code] || '').trim() : '',
      product_name: idx.name >= 0 ? String(row[idx.name] || '').trim() : '',
    });
  }
  return items;
}

// ---------- 分配卡号 ----------
function assignCards(db, orderIds) {
  let totalAssigned = 0;
  let insufficient = 0;
  const details = [];

  for (const orderId of orderIds) {
    const order = db.prepare('SELECT * FROM crab_card_orders WHERE id=?').get(orderId);
    if (!order || order.archived) continue;
    const need = order.expected_qty - order.assigned_qty;
    if (need <= 0) continue;

    // ★ 修复：状态字面量必须用单引号；双引号会被 SQLite 当作列名，导致 "no such column: available"
    const available = db.prepare(
      "SELECT * FROM crab_card_inventory WHERE status='available' AND product_code=? ORDER BY id ASC LIMIT ?"
    ).all(order.product_code, need);

    if (available.length < need) insufficient++;

    const insOC = db.prepare(
      'INSERT INTO crab_card_order_cards (order_id, inventory_id, card_no, sort_idx) VALUES (?,?,?,?)'
    );
    const updInv = db.prepare(
      "UPDATE crab_card_inventory SET status='assigned', assigned_to=? WHERE id=?"
    );
    const updOrd = db.prepare(
      'UPDATE crab_card_orders SET assigned_qty=assigned_qty+? WHERE id=?'
    );

    for (let k = 0; k < available.length; k++) {
      const inv = available[k];
      const r = insOC.run(orderId, inv.id, inv.card_no, order.assigned_qty + k);
      updInv.run(r.lastInsertRowid, inv.id);
    }
    updOrd.run(available.length, orderId);
    totalAssigned += available.length;

    details.push({
      order_id: orderId,
      so_no: order.so_no,
      need,
      got: available.length,
      short: need - available.length,
    });
  }
  return { totalAssigned, insufficient, details };
}

// ---------- WMS 模板 buffer ----------
// ★ 每个 SO 一行，内部备注多个卡号用英文逗号 , 分隔
// ★ 2026-11-30 v=280：改用「用户提供的 WMS 标准模板」为底，只填数据行——
//   标准模板表头 A1=*SO单号 B1=*承运商 C1=面单产品类型(承运商服务) D1=运单号 E1=运单号4 F1=内部备注，
//   sheet 名=Sheet0。WMS 系统按精确表头名匹配，之前自造表头（SO单号/快递商代码/发运面单号）导致导入失败。
//   直接以模板文件加载，100% 保留表头/sheet名/列宽/样式，仅在数据行追加内容。
const path = require('path');
const WMS_TEMPLATE_PATH = path.join(__dirname, '..', 'templates', 'wms_template.xlsx');
async function buildWmsBuffer(db, archiveId) {
  const rows = db.prepare(
    `SELECT o.so_no, o.carrier, o.tracking_no,
            GROUP_CONCAT(oc.card_no, ',' ORDER BY oc.sort_idx) AS card_nos_str
     FROM crab_card_orders o
     JOIN crab_card_order_cards oc ON oc.order_id = o.id
     WHERE o.archive_id = ?
     GROUP BY o.id
     ORDER BY o.id ASC`
  ).all(archiveId);

  // 字段顺序严格对齐模板列：A=SO单号 B=承运商 C=面单产品类型 D=运单号 E=运单号4 F=内部备注
  // ★ 每个单元格强制 String + numFmt='@'，锁文本防 247/单号/卡号被 Excel 转数字或科学计数法
  const body = rows.map((r) => [
    r.so_no,
    r.carrier,
    r.carrier === 'SF' ? '247' : '',
    r.tracking_no,
    '',
    r.card_nos_str || '',
  ]);
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(WMS_TEMPLATE_PATH);
  const ws = wb.getWorksheet('Sheet0') || wb.worksheets[0];
  // 从第 2 行开始追加数据（第 1 行是模板自带表头，保持原样不动）
  for (const values of body) {
    const row = ws.addRow(values.map(v => v == null ? '' : String(v)));
    row.eachCell((cell) => { cell.numFmt = '@'; });
  }
  return Buffer.from(await wb.xlsx.writeBuffer());
}

// ---------- 回传模板 buffer ----------
async function buildReturnBuffer(db, archiveIds) {
  const header = ['SO单号', '承运商', '运单号', '货物代码', '货物名称', '卡号'];
  const rows = [];
  for (const aid of archiveIds) {
    const list = db.prepare(
      `SELECT o.so_no, o.carrier, o.tracking_no, o.product_code, o.product_name, oc.card_no
       FROM crab_card_order_cards oc
       JOIN crab_card_orders o ON o.id = oc.order_id
       WHERE oc.archive_id = ?
       ORDER BY o.id ASC, oc.sort_idx ASC`
    ).all(aid);
    for (const r of list) {
      rows.push([r.so_no, r.carrier, r.tracking_no, r.product_code, r.product_name, r.card_no]);
    }
  }
  const wb = new ExcelJS.Workbook();
  const ws = addTextSheet(wb, '回传', header, rows);
  ws.columns = [{ width: 22 }, { width: 13 }, { width: 22 }, { width: 16 }, { width: 42 }, { width: 22 }];
  return Buffer.from(await wb.xlsx.writeBuffer());
}

// ---------- 回传数据：按平台拆双 Sheet 导出（2026-11-30）----------
// 表头严格 7 列：发货日期、货物名称、SO单号、快递商代码、卡号、发运面单号、客户单号
// 平台从货物名称后缀提取（兼容 -抖音 / —抖音 全角破折号）；仅抖音/快手，其他平台不导出。
const RETURN_DATA_HEADER = ['发货日期', '货物名称', 'SO单号', '快递商代码', '卡号', '发运面单号', '客户单号'];
function detectPlatform(productName) {
  const s = String(productName || '');
  if (/抖音\s*$/.test(s)) return '抖音';
  if (/快手\s*$/.test(s)) return '快手';
  return '';
}

async function buildReturnDataBuffer(db, archiveIds) {
  const buckets = { 抖音: [], 快手: [] };
  for (const aid of archiveIds) {
    // 每卡一行：同一 SO 的 发货日期/货物名称/SO单号/面单号/客户单号 重复，卡号各不相同
    const list = db.prepare(
      `SELECT o.ship_date, o.product_name, o.so_no, o.carrier, o.tracking_no, o.customer_no, o.created_at, oc.card_no
       FROM crab_card_order_cards oc
       JOIN crab_card_orders o ON o.id = oc.order_id
       WHERE oc.archive_id = ?
       ORDER BY o.id ASC, oc.sort_idx ASC`
    ).all(aid);
    for (const r of list) {
      const platform = detectPlatform(r.product_name);
      if (!platform) continue; // 严格双 Sheet：非抖音/快手不导出
      // 发货日期兜底（2026-11-30 v=279）：
      // ship_date 空 / '-' / '--' / 'N/A' / '无' 等占位符时，一律用订单 created_at（导入时间）的日期部分兜底，
      // 绝不把占位符或空白写进 Excel。created_at 已是本地时间字符串 YYYY-MM-DD HH:mm:ss，取前 10 位即日期。
      let shipDate = String(r.ship_date || '').trim();
      if (!isValidShipDate(shipDate) && r.created_at) shipDate = String(r.created_at).slice(0, 10);
      if (!isValidShipDate(shipDate)) shipDate = '';
      buckets[platform].push([
        shipDate, r.product_name, r.so_no, r.carrier, r.card_no, r.tracking_no, r.customer_no || '',
      ]);
    }
  }
  const wb = new ExcelJS.Workbook();
  for (const platform of ['抖音', '快手']) {
    // 无数据也建 Sheet（仅表头）；每个单元格 numFmt='@' + String(value)
    const ws = addTextSheet(wb, platform, RETURN_DATA_HEADER, buckets[platform]);
    ws.columns = [{ width: 13 }, { width: 42 }, { width: 20 }, { width: 13 }, { width: 22 }, { width: 22 }, { width: 20 }];
  }
  return Buffer.from(await wb.xlsx.writeBuffer());
}

// 通用：单 Sheet 全文本导出（供库存明细等路由使用）
async function buildTextSheetBuffer(sheetName, header, rows) {
  const wb = new ExcelJS.Workbook();
  const ws = addTextSheet(wb, sheetName, header, rows);
  return Buffer.from(await wb.xlsx.writeBuffer());
}

module.exports = {
  HEADER_ALIASES,
  parseOrderExcel,
  parseInventoryExcel,
  assignCards,
  buildWmsBuffer,
  buildReturnBuffer,
  buildReturnDataBuffer,
  buildTextSheetBuffer,
  detectPlatform,
  isValidShipDate,
  normDate,
};
