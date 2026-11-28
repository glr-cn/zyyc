// 盘点报告服务：基于「录入盘点」提交的实盘数据生成报告 Excel。
//   Sheet1 货品汇总：按 货物代码+货物条码+货物名称 合并（无日期，做总汇总），统计可用/实盘/差异。
//   Sheet2 数量汇总：忽略库位，按 货物代码+货物条码+货物名称+生产日期+失效日期 合并，汇总库存/可用/实盘/差异。
//   Sheet3 明细：与盘点表一致的行数据，差异 != 0 的整行黄色标注。
//   ★ 差异 = 实盘数量 - 可用数量（用户口径）。
//   ★ 2026-11-24：未录入（实盘为空）不再按 0 计算 —— 明细显示「未录入」，汇总显示「数据不全」；
//     所有数量列一律写数字类型（不是文本），便于 Excel 直接求和。
const ExcelJS = require('exceljs');

const NOT_ENTERED = '未录入';
const INCOMPLETE = '数据不全';

function num(v) {
  const n = Number(String(v == null ? '' : v).replace(/,/g, '').trim());
  return isFinite(n) ? n : 0;
}

// 实盘数是否「未录入」（空 / 全空白）
function isMissing(v) {
  return v == null || String(v).trim() === '';
}

// ★ 2026-11-28：录入时可修改「生产日期/失效日期/保质期」。
//   行上保留原始身份字段（prod_date/expire_date 等，用于行指纹匹配），
//   修改后的值记在 r.date_edits = { prod_date, expire_date, shelf }。
//   导出时「修改过的数据覆盖原始列」，并在备注里写明原数据是什么。
function effOf(r, field, def) {
  const e = r && r.date_edits;
  if (e && Object.prototype.hasOwnProperty.call(e, field) && e[field] != null) return e[field];
  return def;
}
function shelfText(r) {
  const v = String(r && r.shelf_life != null ? r.shelf_life : '').trim();
  const u = String(r && r.shelf_unit != null ? r.shelf_unit : '').trim();
  return (v && u) ? v + u : (v || u);
}
function effShelf(r) {
  const e = r && r.date_edits;
  if (e && Object.prototype.hasOwnProperty.call(e, 'shelf') && e.shelf != null) return String(e.shelf);
  return shelfText(r);
}
// 备注：列出被修改字段的「原数据」
function dateEditRemark(r) {
  const e = (r && r.date_edits) || {};
  const parts = [];
  const add = (label, orig, now) => {
    const o = String(orig == null ? '' : orig).trim();
    const n = String(now == null ? '' : now).trim();
    if (n && n !== o) parts.push('原' + label + '：' + (o || '空'));
  };
  add('生产日期', r && r.prod_date, e.prod_date);
  add('失效日期', r && r.expire_date, e.expire_date);
  add('保质期', shelfText(r), e.shelf);
  return parts.join('；');
}

// ★ 2026-11-28（已修订）：报告备注不再自动生成「盘盈及数量」。
//   盘盈行标识靠「库位用途」列（显示「盘盈」）；备注默认空，只展示用户手动录入的 remark。
//   普通行备注仍为日期修改说明（保持原有逻辑）。
const MANUAL_REMARK = '盘盈及数量'; // 保留常量供历史兼容/测试引用，但不再自动写入
function rowRemark(r) {
  // 盘盈行：只显示用户手动录入的备注（默认空）；不再自动生成「盘盈及数量」，也不自动写日期修改说明
  if (r && r.is_manual) return r.remark ? String(r.remark).trim() : '';
  // 普通行：保持原逻辑（日期修改说明）
  return dateEditRemark(r);
}

// 差异计算（对外暴露便于单测）：实盘 - 可用；未录入返回 null
function diffOf(row) {
  if (isMissing(row.actual_qty)) return null;
  return num(row.actual_qty) - num(row.avail_qty);
}

// 补齐每行 actual_qty / diff；未录入的行 actual_qty 保持空并标记 missing
function withDiff(rows) {
  return (Array.isArray(rows) ? rows : []).map((r) => {
    const missing = isMissing(r.actual_qty);
    const actual = missing ? '' : r.actual_qty;
    return {
      ...r,
      actual_qty: actual,
      missing,
      // 未录入 → 差异无意义，返回 null（展示为「未录入」）
      diff: missing ? null : num(actual) - num(r.avail_qty),
    };
  });
}

// Sheet1 汇总：忽略库位，按 货物代码+货物条码+货物名称+生产日期+失效日期 合并
// ★ 2026-11-28：合并/展示用「修改后的有效日期」（date_edits），备注汇总原数据。
function summarize(rows) {
  const map = new Map();
  for (const r of rows) {
    const pDate = String(effOf(r, 'prod_date', r.prod_date) || '');
    const eDate = String(effOf(r, 'expire_date', r.expire_date) || '');
    const key = [
      String(r.goods_code || ''), String(r.goods_barcode || ''), String(r.goods_name || ''),
      pDate, eDate,
    ].join('\u0000');
    if (!map.has(key)) {
      map.set(key, {
        goods_code: r.goods_code || '', goods_barcode: r.goods_barcode || '', goods_name: r.goods_name || '',
        prod_date: pDate, expire_date: eDate,
        stock_qty: 0, avail_qty: 0, actual_qty: 0, diff: 0,
        missing: false, // 组内只要有一行未录入 → 整组「数据不全」
        remarks: [],
      });
    }
    const s = map.get(key);
    s.stock_qty += num(r.stock_qty);
    s.avail_qty += num(r.avail_qty);
    const rmk = rowRemark(r);
    if (rmk && s.remarks.indexOf(rmk) < 0) s.remarks.push(rmk);
    if (r.missing || isMissing(r.actual_qty)) {
      s.missing = true;
    } else {
      s.actual_qty += num(r.actual_qty);
      s.diff += (num(r.actual_qty) - num(r.avail_qty));
    }
  }
  return Array.from(map.values());
}

// ★ 旺店通WMS 口径（source='wdt'）：字段显示名与前端一致，明细末尾加「是否正品」列。
//   百世（默认，不传 opts）保持原样，向后兼容既有测试/归档。
const WDT_REPORT_LABELS = {
  goods_code: '商家编码', stock_qty: '库存', avail_qty: '可发库存', location: '货位', purpose: '货区类型',
};

// 生成 Excel Buffer
// opts.source: 'wdt' 时启用旺店通字段口径（默认 bests 完全不变）
async function buildReportWorkbook(rows, reportName, opts) {
  const wdt = !!(opts && opts.source === 'wdt');
  // 注意：明细表头「可用数量」沿用旧口径（非「可用库存数量」），保持既有导出格式不变
  const L = wdt ? WDT_REPORT_LABELS : { goods_code: '货物代码', stock_qty: '库存数量', avail_qty: '可用库存数量', detail_avail: '可用数量', location: '库位', purpose: '库位用途' };
  // ★ 旺店通口径：0000-00-00 属无效零日期，导出视为空（与前端打印一致）
  const zeroDate = (v) => wdt && /^0{4}[-/]0{1,2}[-/]0{1,2}$/.test(String(v == null ? '' : v).trim());
  // ★ 旺店通口径：Excel 错误值（#N/A 等）在导出时统一抹成空（历史归档数据兜底）
  const ERR_RE = /^#(n\/a|na|ref|value|div\/0|name|num|null|spill|calc|getting\.data)(!|\?)?$/i;
  const isErr = (v) => wdt && ERR_RE.test(String(v == null ? '' : v).trim());
  const dv = (v) => (zeroDate(v) || isErr(v) ? '' : (v || ''));
  // 旺店通：对所有文本字段统一清洗错误值，避免报告里出现 #N/A
  const TEXT_FIELDS = ['goods_code', 'goods_barcode', 'goods_name', 'location', 'purpose', 'prod_date', 'expire_date', 'shelf_life', 'shelf_unit', 'is_genuine'];
  const full = withDiff(rows).map((r) => {
    if (!wdt) return r;
    const x = { ...r, prod_date: dv(r.prod_date), expire_date: dv(r.expire_date) };
    TEXT_FIELDS.forEach((k) => { if (isErr(x[k])) x[k] = ''; });
    return x;
  });
  const wb = new ExcelJS.Workbook();
  wb.creator = '佐雍云仓数据中心';
  wb.created = new Date();

  const headerFill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD9E1F2' } };
  const diffFill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFFF00' } }; // 黄色
  const missFill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFC7CE' } }; // 浅红：未录入/数据不全
  const thin = { style: 'thin', color: { argb: 'FF000000' } };
  const border = { top: thin, left: thin, bottom: thin, right: thin };
  const center = { vertical: 'middle', horizontal: 'center' };
  // 数量列统一按「数值」显示：
  //   整数 → 格式 '0'（不显示小数点）
  //   有小数 → '0.##'（仅在真有小数时出现小数点）
  // ★ 不能用 '0.###' —— 该格式把小数点当字面字符，会让 3 显示成「3.」
  function applyNumFmt(cell) {
    if (typeof cell.value !== 'number') return; // 文本（未录入/数据不全）跳过
    cell.numFmt = Number.isInteger(cell.value) ? '0' : '0.##';
  }

  // ---- Sheet1 货品汇总（无日期总汇总）----
  // ★ 2026-11-25 需求3：按 货物代码+货物条码+货物名称 合并（忽略日期/库位），做总汇总
  //   列：货物代码/货物条码/货物名称/可用库存数量/实盘数量/差异
  function summarizeAll(list) {
    const map = new Map();
    for (const r of list) {
      const key = [String(r.goods_code || ''), String(r.goods_barcode || ''), String(r.goods_name || '')].join('\u0000');
      if (!map.has(key)) {
        map.set(key, { goods_code: r.goods_code || '', goods_barcode: r.goods_barcode || '', goods_name: r.goods_name || '',
          avail_qty: 0, actual_qty: 0, diff: 0, missing: false });
      }
      const s = map.get(key);
      s.avail_qty += num(r.avail_qty);
      if (r.missing || isMissing(r.actual_qty)) {
        s.missing = true;
      } else {
        const a = num(r.actual_qty);
        s.actual_qty += a;
        s.diff += a - num(r.avail_qty);
      }
    }
    return Array.from(map.values());
  }
  const s0 = wb.addWorksheet('货品汇总');
  const s0Head = ['序号', L.goods_code, '货物条码', '货物名称', L.avail_qty, '实盘数量', '差异'];
  s0.addRow(s0Head);
  s0.getRow(1).eachCell((c) => { c.fill = headerFill; c.font = { bold: true }; c.border = border; c.alignment = center; });
  summarizeAll(full).forEach((g, i) => {
    const row = s0.addRow([
      i + 1,
      g.goods_code, g.goods_barcode, g.goods_name, g.avail_qty,
      g.missing ? INCOMPLETE : g.actual_qty,
      g.missing ? INCOMPLETE : g.diff,
    ]);
    row.eachCell((c) => { c.border = border; c.alignment = center; });
    [5, 6, 7].forEach((ci) => applyNumFmt(row.getCell(ci)));
    if (g.missing) {
      row.getCell(6).fill = missFill; row.getCell(7).fill = missFill;
    } else if (g.diff !== 0) {
      row.eachCell((c) => { c.fill = diffFill; });
    }
  });
  s0.columns = [{ width: 6 }, { width: 18 }, { width: 18 }, { width: 28 }, { width: 14 }, { width: 11 }, { width: 10 }];

  // ---- Sheet2 汇总 ----
  // ★ 用户口径：汇总列为 货物代码/货物条码/货物名称/生产日期/失效日期/库存数量/可用库存数量/实盘数量/差异
  // ★ 2026-11-28：末尾新增「备注」列——录入时改过日期/保质期的，写明修改前的原数据。
  const s1 = wb.addWorksheet('数量汇总');
  const s1Head = ['序号', L.goods_code, '货物条码', '货物名称', '生产日期', '失效日期', L.stock_qty, L.avail_qty, '实盘数量', '差异', '备注'];
  s1.addRow(s1Head);
  s1.getRow(1).eachCell((c) => { c.fill = headerFill; c.font = { bold: true }; c.border = border; c.alignment = center; });
  summarize(full).forEach((r, i) => {
    // 未录入 → 实盘/差异显示「数据不全」；其余数量列始终是数字
    const row = s1.addRow([
      i + 1,
      r.goods_code, r.goods_barcode, r.goods_name, r.prod_date, r.expire_date,
      r.stock_qty, r.avail_qty,
      r.missing ? INCOMPLETE : r.actual_qty,
      r.missing ? INCOMPLETE : r.diff,
      (r.remarks || []).join('；'),
    ]);
    row.eachCell((c) => { c.border = border; c.alignment = center; });
    row.getCell(11).alignment = { vertical: 'middle', horizontal: 'left', wrapText: true };
    // 数量列设数字格式（文本单元格会被忽略，不会把「数据不全」变成 0）
    [7, 8, 9, 10].forEach((ci) => applyNumFmt(row.getCell(ci)));
    if (r.missing) {
      row.getCell(9).fill = missFill; row.getCell(10).fill = missFill;
    } else if (r.diff !== 0) {
      row.eachCell((c) => { c.fill = diffFill; }); // 差异行黄色
    }
  });
  s1.columns = [{ width: 6 }, { width: 18 }, { width: 18 }, { width: 28 }, { width: 13 }, { width: 13 }, { width: 12 }, { width: 14 }, { width: 12 }, { width: 10 }, { width: 30 }];

  // ---- Sheet3 明细（盘点表原样） ----
  // ★ 2026-11-25 新序（与打印模板一致）：序号/条码/名称/代码/库位/可用数量/实盘数量/差异/生产日期/失效日期/保质期 + 库位用途
  //   取消「库存数量」；保质期 = 保质期数值 + 单位合并单元格（如「10月」）。
  const shelf = (r) => {
    const v = String(r.shelf_life == null ? '' : r.shelf_life).trim();
    const u = String(r.shelf_unit == null ? '' : r.shelf_unit).trim();
    return (v && u) ? v + u : (v || u);
  };
  const s2 = wb.addWorksheet('盘点明细');
  // ★ 2026-11-28：生产/失效/保质期用修改后的有效值；末尾新增「备注」列写明原数据。
  const s2Head = ['序号', '条码', '名称', L.goods_code, L.location, L.detail_avail || L.avail_qty, '实盘数量', '差异', '生产日期', '失效日期', '保质期', L.purpose]
    .concat(wdt ? ['是否正品'] : []).concat(['备注']);
  s2.addRow(s2Head);
  s2.getRow(1).eachCell((c) => { c.fill = headerFill; c.font = { bold: true }; c.border = border; c.alignment = center; });
  full.forEach((r, i) => {
    const rmk = rowRemark(r);
    const cells = [
      i + 1, r.goods_barcode || '', r.goods_name || '', r.goods_code || '', r.location || '',
      num(r.avail_qty),
      r.missing ? NOT_ENTERED : num(r.actual_qty),
      r.missing ? NOT_ENTERED : (r.diff == null ? NOT_ENTERED : r.diff),
      String(effOf(r, 'prod_date', r.prod_date) || ''),
      String(effOf(r, 'expire_date', r.expire_date) || ''),
      effShelf(r), r.purpose || '',
    ];
    if (wdt) cells.push(String(r.is_genuine == null ? '' : r.is_genuine));
    cells.push(rmk);
    const row = s2.addRow(cells);
    row.eachCell((c) => { c.border = border; c.alignment = center; });
    row.getCell(row.cellCount).alignment = { vertical: 'middle', horizontal: 'left', wrapText: true };
    [6, 7, 8].forEach((ci) => applyNumFmt(row.getCell(ci)));
    if (r.missing) {
      row.getCell(7).fill = missFill; row.getCell(8).fill = missFill;
    } else if (r.diff !== 0) {
      row.eachCell((c) => { c.fill = diffFill; }); // 差异整行黄色
    }
  });
  s2.columns = [{ width: 6 }, { width: 18 }, { width: 26 }, { width: 16 }, { width: 12 }, { width: 13 }, { width: 11 }, { width: 9 }, { width: 13 }, { width: 13 }, { width: 10 }, { width: 12 }]
    .concat(wdt ? [{ width: 12 }] : []).concat([{ width: 30 }]);

  const buf = await wb.xlsx.writeBuffer();
  return Buffer.from(buf);
}

module.exports = { num, isMissing, diffOf, withDiff, summarize, buildReportWorkbook, effOf, effShelf, dateEditRemark, rowRemark, MANUAL_REMARK, NOT_ENTERED, INCOMPLETE, WDT_REPORT_LABELS };
