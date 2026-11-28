'use strict';
// 盘点报告服务：差异=实盘-可用、汇总按 代码+条码+名称+生产日期+失效日期 合并、
// Excel 三 sheet（货品汇总/数量汇总/盘点明细）、差异行黄色、未录入(实盘空)显示「未录入/数据不全」、数量列写数字类型。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const svc = require('../src/services/stocktakeReport');

const rows = [
  { location: 'JX-01', goods_code: 'A001', goods_barcode: '690001', goods_name: '矿泉水', purpose: '拣选库位', prod_date: '2026-01-01', expire_date: '2027-01-01', stock_qty: 100, avail_qty: 90, actual_qty: 95 },
  { location: 'JX-02', goods_code: 'A001', goods_barcode: '690001', goods_name: '矿泉水', purpose: '拣选库位', prod_date: '2026-01-01', expire_date: '2027-01-01', stock_qty: 50, avail_qty: 40, actual_qty: 40 },
  { location: 'CC-01', goods_code: 'B002', goods_barcode: '690002', goods_name: '方便面', purpose: '存储库位', prod_date: '', expire_date: '', stock_qty: 30, avail_qty: 30, actual_qty: 25 },
];

test('diffOf 差异=实盘-可用；未录入返回 null', () => {
  assert.equal(svc.diffOf({ actual_qty: 95, avail_qty: 90 }), 5);
  assert.equal(svc.diffOf({ actual_qty: 25, avail_qty: 30 }), -5);
  assert.equal(svc.diffOf({ actual_qty: '1,200', avail_qty: 1000 }), 200);
  // ★ 未录入不再按 0 算（旧口径 -30）
  assert.equal(svc.diffOf({ actual_qty: '', avail_qty: 30 }), null);
  assert.equal(svc.diffOf({ actual_qty: null, avail_qty: 30 }), null);
});

test('withDiff 未录入保持空并标记 missing（不再回退可用数量）', () => {
  const r = svc.withDiff([{ avail_qty: 50, actual_qty: '' }]);
  assert.equal(r[0].actual_qty, '', '实盘保持空');
  assert.equal(r[0].missing, true, '标记未录入');
  assert.equal(r[0].diff, null, '差异无意义');
  const ok = svc.withDiff([{ avail_qty: 50, actual_qty: 48 }]);
  assert.equal(ok[0].missing, false);
  assert.equal(ok[0].diff, -2);
});

test('summarize 忽略库位，按 代码+条码+名称+生产日期+失效日期 合并', () => {
  const s = svc.summarize(svc.withDiff(rows));
  assert.equal(s.length, 2, '两个货物代码');
  const a = s.find((x) => x.goods_code === 'A001');
  assert.equal(a.goods_name, '矿泉水');
  assert.equal(a.goods_barcode, '690001');
  assert.equal(a.prod_date, '2026-01-01');
  assert.equal(a.expire_date, '2027-01-01');
  assert.equal(a.stock_qty, 150);
  assert.equal(a.avail_qty, 130);
  assert.equal(a.actual_qty, 135);
  assert.equal(a.diff, 5);
  assert.equal(a.missing, false);
});

test('summarize 组内任一行未录入 → 该组标记数据不全', () => {
  const list = [
    { goods_code: 'A1', goods_barcode: '', goods_name: '水', stock_qty: 10, avail_qty: 10, actual_qty: 9 },
    { goods_code: 'A1', goods_barcode: '', goods_name: '水', stock_qty: 5, avail_qty: 5, actual_qty: '' },
  ];
  const s = svc.summarize(svc.withDiff(list));
  assert.equal(s.length, 1);
  assert.equal(s[0].missing, true, '组内有一行未录入即数据不全');
});

test('相同代码+名称但生产日期不同 → 不合并（新增汇总维度）', () => {
  const list = [
    { goods_code: 'A1', goods_barcode: 'B', goods_name: '水', prod_date: '2026-01-01', expire_date: '2027-01-01', stock_qty: 10, avail_qty: 10, actual_qty: 10 },
    { goods_code: 'A1', goods_barcode: 'B', goods_name: '水', prod_date: '2026-06-01', expire_date: '2027-06-01', stock_qty: 8, avail_qty: 8, actual_qty: 8 },
  ];
  const s = svc.summarize(svc.withDiff(list));
  assert.equal(s.length, 2, '生产日期不同不合并');
});

test('buildReportWorkbook 生成三 sheet（货品汇总/数量汇总/盘点明细），汇总含9列、未录入显示未录入/数据不全、数量为数字', async () => {
  const ExcelJS = require('exceljs');
  const mixed = rows.concat([
    { location: 'JX-03', goods_code: 'C003', goods_barcode: '690003', goods_name: '饼干', prod_date: '2026-02-02', expire_date: '2027-02-02', stock_qty: 20, avail_qty: 20, actual_qty: '' },
    // 同代码+条码+名称、不同日期 → 货品汇总应合并（A001 可用 90+40=130）
    { location: 'CC-02', goods_code: 'A001', goods_barcode: '690001', goods_name: '矿泉水', purpose: '拣选库位', prod_date: '2026-06-01', expire_date: '2027-06-01', stock_qty: 8, avail_qty: 8, actual_qty: 8 },
  ]);
  const buf = await svc.buildReportWorkbook(mixed, '佐雍西玛-2026-11-24');
  assert.ok(Buffer.isBuffer(buf) && buf.length > 1000, '生成了 Excel buffer');
  assert.equal(buf[0], 0x50, 'PK 头');
  assert.equal(buf[1], 0x4b, 'PK 头');

  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buf);
  assert.deepEqual(wb.worksheets.map((w) => w.name), ['货品汇总', '数量汇总', '盘点明细'], '三 sheet');

  // 货品汇总（无日期总汇总）：按 代码+条码+名称 合并，首列新增序号，共 7 列
  const s0 = wb.getWorksheet('货品汇总');
  assert.deepEqual(s0.getRow(1).values.slice(1), ['序号', '货物代码', '货物条码', '货物名称', '可用库存数量', '实盘数量', '差异'], '货品汇总含序号共7列');
  // 三条不同日期的 A001 矿泉水应合并为一行（可用 90+40+8=138、实盘 95+40+8=143）
  let gRow = null;
  s0.eachRow((row, n) => { if (n > 1 && row.getCell(2).value === 'A001') gRow = row; });
  assert.ok(gRow, '货品汇总有 A001');
  assert.equal(typeof gRow.getCell(1).value, 'number', '货品汇总序号为数字');
  assert.equal(gRow.getCell(5).value, 138, '货品汇总可用=138（无日期合并）');
  assert.equal(gRow.getCell(6).value, 143, '货品汇总实盘=143');
  assert.equal(gRow.getCell(7).value, 5, '货品汇总差异=5');

  const s1 = wb.getWorksheet('数量汇总');
  const head = s1.getRow(1).values.slice(1);
  assert.deepEqual(head, ['序号', '货物代码', '货物条码', '货物名称', '生产日期', '失效日期', '库存数量', '可用库存数量', '实盘数量', '差异', '备注'], '汇总含序号共11列（用户口径，末尾备注）');

  // 找未录入那行（C003）
  let missRow = null;
  s1.eachRow((row, n) => { if (n > 1 && row.getCell(2).value === 'C003') missRow = row; });
  assert.ok(missRow, '找到未录入行');
  assert.equal(typeof missRow.getCell(1).value, 'number', '汇总序号为数字');
  assert.equal(missRow.getCell(9).value, svc.INCOMPLETE, '汇总实盘=数据不全');
  assert.equal(missRow.getCell(10).value, svc.INCOMPLETE, '汇总差异=数据不全');
  // 库存/可用仍是数字
  assert.equal(typeof missRow.getCell(7).value, 'number', '库存数量为数字');
  assert.equal(typeof missRow.getCell(8).value, 'number', '可用库存数量为数字');

  // 明细（v122 新序：序号/条码/名称/代码/库位/可用数量/实盘数量/差异/日期/保质期/库位用途）
  // 未录入显示「未录入」，正常行可用数量为数字；库存数量列已取消
  const s2 = wb.getWorksheet('盘点明细');
  let missDetail = null, okDetail = null;
  s2.eachRow((row, n) => {
    if (n === 1) return;
    if (row.getCell(3).value === '饼干') missDetail = row;   // 新序：名称在第3列
    if (row.getCell(3).value === '矿泉水') okDetail = row;
  });
  assert.equal(missDetail.getCell(7).value, svc.NOT_ENTERED, '明细实盘=未录入（新第7列）');
  assert.equal(missDetail.getCell(8).value, svc.NOT_ENTERED, '明细差异=未录入（新第8列）');
  assert.equal(typeof okDetail.getCell(6).value, 'number', '明细可用数量为数字（新第6列）');
  assert.equal(typeof okDetail.getCell(7).value, 'number', '明细实盘为数字');
  assert.equal(typeof okDetail.getCell(8).value, 'number', '明细差异为数字');
  assert.equal(s2.getRow(1).getCell(6).value, '可用数量', '新表头第6列=可用数量');
  assert.ok(!s2.getRow(1).values.slice(1).includes('库存数量'), '库存数量列已取消');
});

test('★ 2026-11-28：date_edits 覆盖原始日期，备注写明原数据（数量汇总/盘点明细）', async () => {
  const ExcelJS = require('exceljs');
  const list = [
    { goods_code: 'A1', goods_barcode: 'B1', goods_name: '水', location: 'JX-1', purpose: '拣选库位',
      prod_date: '2026-01-01', expire_date: '2027-01-01', shelf_life: '10', shelf_unit: '月',
      stock_qty: 10, avail_qty: 9, actual_qty: 9,
      date_edits: { prod_date: '2026-02-02', expire_date: '2027-02-02', shelf: '12月' } },
    { goods_code: 'B2', goods_barcode: 'B2', goods_name: '面', location: 'JX-2', purpose: '存储库位',
      prod_date: '', expire_date: '', shelf_life: '', shelf_unit: '',
      stock_qty: 5, avail_qty: 5, actual_qty: 5 },
  ];
  // 纯函数
  assert.equal(svc.effOf(list[0], 'prod_date', list[0].prod_date), '2026-02-02');
  assert.equal(svc.effOf(list[0], 'expire_date', list[0].expire_date), '2027-02-02');
  assert.equal(svc.effShelf(list[0]), '12月');
  assert.equal(svc.effShelf(list[1]), '');
  const note = svc.dateEditRemark(list[0]);
  assert.ok(note.includes('原生产日期：2026-01-01'), '备注含原生产日期');
  assert.ok(note.includes('原失效日期：2027-01-01'), '备注含原失效日期');
  assert.ok(note.includes('原保质期：10月'), '备注含原保质期');
  assert.equal(svc.dateEditRemark(list[1]), '', '无修改无备注');

  const buf = await svc.buildReportWorkbook(list, 't');
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buf);

  // 数量汇总：末尾有备注列，日期为修改后；货品汇总无日期无备注
  const s1 = wb.getWorksheet('数量汇总');
  assert.equal(s1.getRow(1).getCell(11).value, '备注', '数量汇总含备注列');
  let s1row = null;
  s1.eachRow((row, n) => { if (n > 1 && row.getCell(2).value === 'A1') s1row = row; });
  assert.equal(s1row.getCell(5).value, '2026-02-02', '数量汇总生产日期=修改后');
  assert.equal(s1row.getCell(6).value, '2027-02-02', '数量汇总失效日期=修改后');
  assert.ok(String(s1row.getCell(11).value).includes('原生产日期：2026-01-01'), '数量汇总备注=原数据');

  // 盘点明细：末尾有备注列，日期为修改后，备注写明原数据
  const s2 = wb.getWorksheet('盘点明细');
  assert.equal(s2.getRow(1).getCell(13).value, '备注', '盘点明细含备注列');
  let s2row = null;
  s2.eachRow((row, n) => { if (n > 1 && row.getCell(2).value === 'B1') s2row = row; });
  assert.equal(s2row.getCell(9).value, '2026-02-02', '明细生产日期=修改后');
  assert.equal(s2row.getCell(10).value, '2027-02-02', '明细失效日期=修改后');
  assert.equal(s2row.getCell(11).value, '12月', '明细保质期=修改后');
  assert.ok(String(s2row.getCell(13).value).includes('原保质期：10月'), '明细备注=原数据');

  // 货品汇总：无日期、无备注列
  const s0 = wb.getWorksheet('货品汇总');
  const h0 = s0.getRow(1).values.slice(1);
  assert.ok(!h0.includes('备注') && !h0.includes('生产日期'), '货品汇总无日期、无备注');
});

test('★ 2026-11-28（修订）：盘盈行备注默认空，不自动生成「盘盈及数量」；仅显示手动录入', () => {
  const manual = { goods_code: 'NEW', goods_barcode: 'B9', goods_name: '盘盈货', location: 'JX-9',
    stock_qty: 0, avail_qty: 0, actual_qty: 5, is_manual: true };
  assert.equal(svc.rowRemark(manual), '', '盘盈行无手动备注 → 空（不再自动写盘盈及数量）');
  // 即使有日期修改，盘盈行也不自动写日期修改说明（保持备注为空，靠库位用途标识）
  const manualEdited = { ...manual, prod_date: '2026-01-01', date_edits: { prod_date: '2026-02-02' } };
  assert.equal(svc.rowRemark(manualEdited), '', '盘盈行有日期修改也不自动生成备注');
  // 用户手动录入备注 → 显示
  assert.equal(svc.rowRemark({ ...manual, remark: '用户手填' }), '用户手填', '手动备注原样显示');
  // 普通行：保持原逻辑（日期修改说明）
  assert.equal(svc.rowRemark({ goods_code: 'A' }), '', '普通行无日期修改 → 空');
  assert.ok(svc.rowRemark({ goods_code: 'A', prod_date: '2026-01-01', date_edits: { prod_date: '2026-02-02' } })
    .includes('原生产日期'), '普通行仍写日期修改说明');
});

test('整数数量用「0」格式（不显示小数点），小数才用 0.##', async () => {
  const ExcelJS = require('exceljs');
  const list = [
    { location: 'A1', goods_code: 'C1', goods_barcode: 'B1', goods_name: '水', prod_date: '', expire_date: '', stock_qty: '3', avail_qty: '3', actual_qty: '3' },
    { location: 'A2', goods_code: 'C2', goods_barcode: 'B2', goods_name: '面', prod_date: '', expire_date: '', stock_qty: '10.5', avail_qty: '10.5', actual_qty: '10.5' },
  ];
  const buf = await svc.buildReportWorkbook(list, 't');
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buf);
  const s2 = wb.getWorksheet('盘点明细');
  const fmts = [];
  s2.eachRow((row, n) => {
    if (n === 1) return;
    fmts.push({ stock: row.getCell(6).numFmt, val: row.getCell(6).value, type: typeof row.getCell(6).value }); // 新序：可用数量在第6列
  });
  assert.equal(fmts[0].val, 3);
  assert.equal(fmts[0].type, 'number');
  assert.equal(fmts[0].stock, '0', '整数用 0 格式（避免显示 3.）');
  assert.equal(fmts[1].stock, '0.##', '小数保留按需小数位');
  // 不能出现旧格式 0.###（尾部点会被当字面字符显示）
  const allFmt = [];
  s2.eachRow((row) => row.eachCell((c) => { if (c.numFmt) allFmt.push(c.numFmt); }));
  assert.ok(!allFmt.includes('0.###'), '不得使用 0.### 格式');
});
