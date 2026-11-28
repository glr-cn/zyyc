'use strict';
// ★ 2026-11-27 盘点单（旺店通WMS）专属口径回归：
//   库位→货位 / 代码→商家编码 / 库存数量→库存 / 可用库存数量→可发库存 / 库位用途→货区类型；
//   拣货区→拣货库位，存储区/暂存区→存储库位，空→未知；新增「是否正品」。
//   百世WMS（默认 profile）行为任何一项都不得改变。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const S = require('../public/js/stocktake.js');
const WDT = S.PROFILE_WDT;

// ---------- 1. 列识别：旺店通字段名 ----------
test('WDT locateColumns：货位/商家编码/库存/可发库存/货区类型/是否正品 全部识别', () => {
  const map = S.locateColumns(['货主名称', '商家编码', '货物条码', '货物名称', '货位', '货区类型', '库存', '可发库存', '是否正品', '生产日期', '失效日期'], WDT);
  assert.equal(map.owner, 0);
  assert.equal(map.goods_code, 1, '商家编码→goods_code');
  assert.equal(map.goods_barcode, 2);
  assert.equal(map.location, 4, '货位→location');
  assert.equal(map.purpose, 5, '货区类型→purpose');
  assert.equal(map.stock_qty, 6, '库存→stock_qty');
  assert.equal(map.avail_qty, 7, '可发库存→avail_qty');
  assert.equal(map.is_genuine, 8, '是否正品→is_genuine');
});

test('WDT 同时兼容百世旧列名（别名保留）+ 不影响百世默认识别', () => {
  // 旺店通列：WDT 别名优先；百世原别名仍可用
  const mapW = S.locateColumns(['货主名称', '货物代码', '货物条码', '货物名称', '库位', '库位用途', '库存数量', '可用包装数量'], WDT);
  assert.equal(mapW.goods_code, 1);
  assert.equal(mapW.location, 4);
  assert.equal(mapW.stock_qty, 6);
  assert.equal(mapW.avail_qty, 7);
  // 百世默认：完全不受影响
  const mapB = S.locateColumns(['货主名称', '货物代码', '货物条码', '货物名称', '库位', '库位用途', '库存数量', '可用包装数量']);
  assert.equal(mapB.goods_code, 1);
  assert.equal(mapB.location, 4);
  assert.equal(mapB.stock_qty, 6);
  assert.equal(mapB.avail_qty, 7);
  assert.equal(mapB.is_genuine, undefined, '百世不识别是否正品');
});

test('WDT cleanRows：识别 WDT 表头并保留 is_genuine 值', () => {
  const aoa = [
    ['货主名称', '商家编码', '货物条码', '货物名称', '货位', '货区类型', '库存', '可发库存', '是否正品', '生产日期', '失效日期'],
    ['旺店通客户', 'SPU001', '690001', '矿泉水', 'G01-01-01-11', '拣货区', 100, 90, '是', '2026-01-01', '2027-01-01'],
    ['旺店通客户', 'SPU002', '690002', '方便面', 'G02-02-01-21', '暂存区', 50, 50, '否', '', ''],
  ];
  const res = S.cleanRows(aoa, S.MODE_LOCATION, WDT);
  assert.equal(res.rows.length, 2);
  assert.equal(res.rows[0].goods_code, 'SPU001');
  assert.equal(res.rows[0].location, 'G01-01-01-11');
  assert.equal(res.rows[0].stock_qty, '100');
  assert.equal(res.rows[0].avail_qty, '90');
  assert.equal(res.rows[0].purpose, '拣货区');
  assert.equal(res.rows[0].is_genuine, '是', '是否正品被保留');
  assert.equal(res.warnings.length, 0, 'WDT 表头不产生未识别列警告');
});

// ---------- 2. 库位用途 → 三大类型 ----------
test('WDT classifyType：拣货区→拣货库位，存储区/暂存区→存储库位，空→未知', () => {
  assert.equal(S.classifyType('拣货区', WDT), S.TYPE_PICK_WDT);
  assert.equal(S.classifyType('拣货库位', WDT), S.TYPE_PICK_WDT);
  assert.equal(S.classifyType('存储区', WDT), S.TYPE_STORE);
  assert.equal(S.classifyType('暂存区', WDT), S.TYPE_STORE);
  assert.equal(S.classifyType('储存区', WDT), S.TYPE_STORE);
  assert.equal(S.classifyType('', WDT), S.TYPE_UNKNOWN_WDT, '空值→未知');
  assert.equal(S.classifyType(null, WDT), S.TYPE_UNKNOWN_WDT);
  assert.equal(S.classifyType('别的', WDT), S.TYPE_UNKNOWN_WDT);
  assert.deepEqual(S.typesOf(WDT), ['拣货库位', '存储库位', '未知']);
  // 百世默认不变
  assert.equal(S.classifyType('拣选库位'), S.TYPE_PICK);
  assert.equal(S.classifyType('存储库位'), S.TYPE_STORE);
  assert.equal(S.classifyType('集合点'), S.TYPE_OTHER);
});

// ---------- 3. 打印模板 ----------
test('WDT buildPrintHtml：WDT 表头 + 是否正品列 + 未知归类页眉', () => {
  const rows = [
    { location: 'G01-01-01-11', goods_code: 'SPU001', goods_barcode: '690001', goods_name: '水', purpose: '拣货区', stock_qty: 10, avail_qty: 8, is_genuine: '是' },
    { location: 'G02-02-01-21', goods_code: 'SPU002', goods_barcode: '690002', goods_name: '面', purpose: '', stock_qty: 5, avail_qty: 5, is_genuine: '否' },
  ];
  const html = S.buildPrintHtml([rows], '客户', 't', null, '', '', S.MODE_LOCATION, WDT);
  for (const h of ['商家编码', '货位', '可发库存', '是否正品']) {
    assert.ok(html.includes('<th>' + h + '</th>'), 'WDT 表头含 ' + h);
  }
  assert.ok(html.includes('拣货库位') && html.includes('未知'), '页眉按 WDT 类型归类（含空→未知）');
  assert.ok(html.includes('<td>是</td>') && html.includes('<td>否</td>'), '是否正品值在打印行中');
  // 百世默认：仍是旧表头
  const htmlB = S.buildPrintHtml([rows], '客户', 't', null, '', '', S.MODE_LOCATION);
  assert.ok(htmlB.includes('<th>库位</th>') && htmlB.includes('<th>可用数量</th>'), '百世表头不变');
  assert.ok(!htmlB.includes('<th>是否正品</th>'), '百世打印不含是否正品');
});

// ---------- 4. 筛选：WDT 类型筛选走货区类型归类 ----------
test('WDT filterAndSort：按拣货库位/存储库位/未知筛选（空货区类型归未知）', () => {
  const rows = [
    { location: 'G01-01-01-11', goods_name: '水', purpose: '拣货区' },
    { location: 'G02-02-01-21', goods_name: '面', purpose: '暂存区' },
    { location: 'G03-03-01-31', goods_name: '油', purpose: '' },
  ];
  assert.equal(S.filterAndSort(rows, [S.TYPE_PICK_WDT], undefined, S.MODE_LOCATION, WDT).length, 1);
  assert.equal(S.filterAndSort(rows, [S.TYPE_STORE], undefined, S.MODE_LOCATION, WDT).length, 1);
  assert.equal(S.filterAndSort(rows, [S.TYPE_UNKNOWN_WDT], undefined, S.MODE_LOCATION, WDT).length, 1, '空货区类型→未知');
});

// ---------- 5. 指纹：WDT 是否正品参与内容哈希 ----------
test('WDT contentHash：是否正品变化产生不同指纹（百世不受影响）', () => {
  const rows = [{ location: 'A', goods_code: 'C', goods_name: 'N', avail_qty: '1', is_genuine: '是' }];
  const h1 = S.contentHash('X', rows, S.MODE_LOCATION, WDT);
  const h2 = S.contentHash('X', [{ ...rows[0], is_genuine: '否' }], S.MODE_LOCATION, WDT);
  assert.notEqual(h1, h2, 'WDT 是否正品变化→指纹不同');
  const b1 = S.contentHash('X', rows, S.MODE_LOCATION);
  const b2 = S.contentHash('X', [{ ...rows[0], is_genuine: '否' }], S.MODE_LOCATION);
  assert.equal(b1, b2, '百世是否正品不参与指纹');
});

// ---------- 6. 后端报告导出 WDT 口径 ----------
test('后端 buildReportWorkbook(source=wdt)：表头用 WDT 名称并含是否正品列', async () => {
  const ExcelJS = require('exceljs');
  const svc = require('../src/services/stocktakeReport');
  const rows = [{ location: 'G01', goods_code: 'SPU', goods_barcode: 'B', goods_name: '水', purpose: '拣货区', stock_qty: 10, avail_qty: 8, actual_qty: 8, is_genuine: '是' }];
  const buf = await svc.buildReportWorkbook(rows, 't', { source: 'wdt' });
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buf);
  const s0 = wb.getWorksheet('货品汇总').getRow(1).values.slice(1);
  assert.ok(s0.includes('商家编码') && s0.includes('可发库存'), '货品汇总 WDT 表头');
  const s1 = wb.getWorksheet('数量汇总').getRow(1).values.slice(1);
  assert.ok(s1.includes('库存') && s1.includes('可发库存'), '数量汇总 WDT 表头');
  const s2 = wb.getWorksheet('盘点明细').getRow(1).values.slice(1);
  assert.ok(s2.includes('商家编码') && s2.includes('货位') && s2.includes('可发库存') && s2.includes('货区类型') && s2.includes('是否正品'), '盘点明细 WDT 表头');
  // 明细数据行含是否正品值
  const detailRow = wb.getWorksheet('盘点明细').getRow(2);
  assert.equal(detailRow.getCell(s2.indexOf('是否正品') + 1).value, '是');
  // 百世默认完全不变
  const bufB = await svc.buildReportWorkbook(rows, 't');
  const wbB = new ExcelJS.Workbook();
  await wbB.xlsx.load(bufB);
  const s2B = wbB.getWorksheet('盘点明细').getRow(1).values.slice(1);
  assert.ok(s2B.includes('库位') && s2B.includes('可用数量') && !s2B.includes('是否正品'), '百世导出不变');
});

// ---------- 6b. 无效零日期 0000-00-00 不打印（旺店通专属） ----------
test('WDT 零日期：dateCellText/computeOptional 把 0000-00-00 视为无日期', () => {
  assert.equal(S.dateCellText('0000-00-00', WDT), '', 'WDT 生产日期零值→空');
  assert.equal(S.dateCellText('0000/0/0', WDT), '', 'WDT 斜杠零日期→空');
  assert.equal(S.dateCellText('0000-00-00'), '0000-00-00', '百世保持原样');
  assert.equal(S.dateCellText('2026-01-01', WDT), '2026-01-01', '真实日期照常');
  // 两列都为 0000-00-00 → 三列都不展示
  const opt = S.computeOptional([
    { prod_date: '0000-00-00', expire_date: '0000-00-00', shelf_life: '10', shelf_unit: '月' },
  ], WDT);
  assert.equal(opt.prod_date, false, '生产日期不打印');
  assert.equal(opt.expire_date, false, '失效日期不打印');
  assert.equal(opt.shelf_life, false, '保质期也不打印');
  // 单列无效：有效列照常，保质期仍按有效日期判断
  const opt2 = S.computeOptional([
    { prod_date: '0000-00-00', expire_date: '2027-01-01', shelf_life: '10', shelf_unit: '月' },
  ], WDT);
  assert.equal(opt2.prod_date, false, '无效的生产日期不打印');
  assert.equal(opt2.expire_date, true, '有效的失效日期打印');
  assert.equal(opt2.shelf_life, true, '保质期仍打印');
  // 百世：零日期仍视为有数据（行为不变）
  const optB = S.computeOptional([{ prod_date: '0000-00-00', expire_date: '0000-00-00' }]);
  assert.equal(optB.prod_date, true, '百世零日期仍打印');
});

test('WDT buildPrintHtml：两列均 0000-00-00 时打印模板不含生产/失效/保质期三列', () => {
  const rows = [{ location: 'G01', goods_code: 'SPU', goods_barcode: 'B', goods_name: '水', purpose: '拣货区', stock_qty: 10, avail_qty: 8,
    prod_date: '0000-00-00', expire_date: '0000-00-00', shelf_life: '10', shelf_unit: '月', is_genuine: '是' }];
  const opt = S.computeOptional(rows, WDT);
  const html = S.buildPrintHtml([rows], '客户', 't', opt, '', '', S.MODE_LOCATION, WDT);
  assert.ok(!html.includes('<th>生产日期</th>'), '生产日期列不打印');
  assert.ok(!html.includes('<th>失效日期</th>'), '失效日期列不打印');
  assert.ok(!html.includes('<th>保质期</th>'), '保质期列不打印');
  assert.ok(html.includes('<th>是否正品</th>'), '是否正品列仍在');
  // 百世：即使传默认 opt，零日期也是普通数据（不受影响）
  const htmlB = S.buildPrintHtml([rows], '客户', 't', null, '', '', S.MODE_LOCATION);
  assert.ok(htmlB.includes('<th>生产日期</th>') && htmlB.includes('0000-00-00'), '百世零日期照常打印');
});

test('WDT cleanRows：导入时把 0000-00-00 清洗为空', () => {
  const aoa = [
    ['货主名称', '商家编码', '货物条码', '货物名称', '货位', '货区类型', '库存', '可发库存', '是否正品', '生产日期', '失效日期'],
    ['客户', 'SPU', 'B', '水', 'G01', '拣货区', 10, 8, '是', '0000-00-00', '0000-00-00'],
  ];
  const res = S.cleanRows(aoa, S.MODE_LOCATION, WDT);
  assert.equal(res.rows[0].prod_date, '', '生产日期零值被清洗为空');
  assert.equal(res.rows[0].expire_date, '', '失效日期零值被清洗为空');
  assert.equal(res.presentOptional.prod_date, false);
  assert.equal(res.presentOptional.shelf_life, false);
});

// ---------- 6c. Excel 错误值 #N/A 清洗（旺店通专属） ----------
test('WDT 错误值清洗：#N/A / #NA 等在所有字段抹成空，百世保持不变', () => {
  for (const v of ['#N/A', '#NA', '#REF!', '#VALUE!', '#DIV/0!', '#N/A ', '#n/a']) {
    assert.equal(S.cleanCellText(v, WDT), '', 'WDT 错误值 ' + v + ' → 空');
  }
  assert.equal(S.cleanCellText('#N/A'), '#N/A', '百世错误值保持原样');
  assert.equal(S.cleanCellText('正常值', WDT), '正常值', '正常文本不受影响');
});

test('WDT cleanRows：导入时把 #N/A 错误值清洗掉（含日期/文本/数量列）', () => {
  const aoa = [
    ['货主名称', '商家编码', '货物条码', '货物名称', '货位', '货区类型', '库存', '可发库存', '是否正品', '生产日期', '失效日期', '保质期'],
    ['客户', 'SPU', 'B', '水', 'G01', '拣货区', 10, 8, '是', '#N/A', '#N/A', '#N/A'],
  ];
  const res = S.cleanRows(aoa, S.MODE_LOCATION, WDT);
  assert.equal(res.rows.length, 1);
  assert.equal(res.rows[0].prod_date, '', '生产日期 #N/A → 空');
  assert.equal(res.rows[0].expire_date, '', '失效日期 #N/A → 空');
  assert.equal(res.rows[0].shelf_life, '', '保质期 #N/A → 空');
  assert.equal(res.rows[0].is_genuine, '是', '正常的是否正品不受影响');
  assert.equal(res.presentOptional.prod_date, false);
  assert.equal(res.presentOptional.expire_date, false);
  assert.equal(res.presentOptional.shelf_life, false, '三列都不展示');
});

test('WDT buildPrintHtml：日期全空（含 #N/A）时即使传入 stale opt 也不打印三列', () => {
  const rows = [{ location: 'G01', goods_code: 'SPU', goods_barcode: 'B', goods_name: '水', purpose: '拣货区',
    stock_qty: 10, avail_qty: 8, prod_date: '', expire_date: '', shelf_life: '10', shelf_unit: '月', is_genuine: '是' }];
  // 故意传入「全 true」stale opt（模拟旧草稿/旧归档遗留值），WDT 应以实际数据为准
  const stale = { prod_date: true, expire_date: true, shelf_life: true };
  const html = S.buildPrintHtml([rows], '客户', 't', stale, '', '', S.MODE_LOCATION, WDT);
  assert.ok(!html.includes('<th>生产日期</th>'), '生产日期列不打印');
  assert.ok(!html.includes('<th>失效日期</th>'), '失效日期列不打印');
  assert.ok(!html.includes('<th>保质期</th>'), '保质期列不打印');
  // 百世：stale opt 仍被尊重（行为不变）
  const htmlB = S.buildPrintHtml([rows], '客户', 't', stale, '', '', S.MODE_LOCATION);
  assert.ok(htmlB.includes('<th>生产日期</th>'), '百世沿用传入 opt');
});

// ---------- 7. 版本 ----------
test('BUILD_VERSION 升级到 >= v206（含旺店通口径调整）', () => {
  const loader = fs.readFileSync(path.join(__dirname, '..', 'public/js/_page_loader.js'), 'utf8');
  const bv = Number((loader.match(/BUILD_VERSION = 'v=(\d+)'/) || [])[1] || 0);
  assert.ok(bv >= 206, 'BUILD >= v206（旺店通字段口径）');
});
