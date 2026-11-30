// 看板导出 Excel（exceljs）回归：
//  · 汇总结构逐列等价旧前端导出（4/5 sheet + 表头 + 数值格式）
//  · 环比列红降绿升、0/null 默认色
//  · 详情按天拆分：最左侧「日期」列、逐日升序、每天各客户明细
const { test } = require('node:test');
const assert = require('node:assert/strict');
const ExcelJS = require('exceljs');
const svc = require('../src/services/dashboardExport');
const { _internals: I } = svc;

async function readWorkbook(buf) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buf);
  return wb;
}
const sampleLists = () => ({
  shippingList: [
    { customer_name: '货主A', cur_ship_qty: 120, prev_ship_qty: 100, ship_qty_wow: 20,
      cur_main_hours: 8, prev_main_hours: 10, main_hours_wow: -20,
      cur_efficiency: 15, prev_efficiency: 10, efficiency_wow: 50,
      cur_other_hours: 1, cur_shared_internal: 2, cur_shared_receiving: 3, cur_shared_logistics: 4,
      cur_unit_cost: 0.512 },
    { customer_name: '货主B', cur_ship_qty: 50, prev_ship_qty: 50, ship_qty_wow: 0,
      cur_main_hours: 5, prev_main_hours: 5, main_hours_wow: 0,
      cur_efficiency: 10, prev_efficiency: 10, efficiency_wow: null,
      cur_other_hours: 0, cur_shared_internal: 0, cur_shared_receiving: 0, cur_shared_logistics: 0,
      cur_unit_cost: 0.4 },
  ],
  receivingList: [], internalList: [], returnList: [], logisticsList: [],
});

test('wowStr / wowColor：展示与颜色口径', () => {
  assert.equal(I.wowStr(null), '-');
  assert.equal(I.wowStr(0), '0.00%');
  assert.equal(I.wowStr(20), '↑ 20.00%');
  assert.equal(I.wowStr(-20), '↓ 20.00%');
  assert.equal(I.wowColor(20), I.COLOR_UP, '正→绿');
  assert.equal(I.wowColor(-20), I.COLOR_DOWN, '负→红');
  assert.equal(I.wowColor(0), null, '0→默认色');
  assert.equal(I.wowColor(null), null, 'null→默认色');
});

test('汇总 workbook：sheet 名/列头/行数与旧导出一致', async () => {
  const buf = await svc.buildSummaryWorkbook({ warehouse: '龙湖仓', periodText: '2026-11-30', lists: sampleLists(), isReturnWarehouse: false });
  const wb = await readWorkbook(buf);
  assert.deepEqual(wb.worksheets.map((s) => s.name), ['发货组', '收货组', '库内组', '后勤组']);
  const ship = wb.getWorksheet('发货组');
  assert.equal(ship.getCell('A1').value, '佐雍云仓数据中心 · 经营看板（龙湖仓 · 2026-11-30）');
  assert.equal(ship.getCell('A2').value, '序号');
  assert.equal(ship.getCell('B2').value, '客户名称');
  assert.equal(ship.getCell('E2').value, '单量环比');
  assert.equal(ship.getCell('P2').value, '单均成本(元)');
  assert.equal(ship.getCell('A3').value, 1);
  assert.equal(ship.getCell('B3').value, '货主A');
  assert.equal(ship.getCell('C3').value, '120'); // num0 → 字符串
  assert.equal(ship.getCell('E3').value, '↑ 20.00%');
  assert.equal(ship.getCell('F3').value, '8.00');
  assert.equal(ship.getCell('P3').value, '0.512');
});

test('汇总 workbook：环比列字体色 红降/绿升/0与null默认', async () => {
  const buf = await svc.buildSummaryWorkbook({ warehouse: '龙湖仓', periodText: 'p', lists: sampleLists(), isReturnWarehouse: false });
  const wb = await readWorkbook(buf);
  const ship = wb.getWorksheet('发货组');
  // 货主A：单量环比 +20 → 绿；工时环比 -20 → 红；时效环比 +50 → 绿
  assert.equal(ship.getCell('E3').font.color.argb, I.COLOR_UP);
  assert.equal(ship.getCell('H3').font.color.argb, I.COLOR_DOWN);
  assert.equal(ship.getCell('K3').font.color.argb, I.COLOR_UP);
  // 货主B：单量环比 0、工时环比 0、时效环比 null → 默认（不设 font.color）
  assert.equal(ship.getCell('E4').font?.color, undefined);
  assert.equal(ship.getCell('H4').font?.color, undefined);
  assert.equal(ship.getCell('K4').font?.color, undefined);
  // 非环比列不设色
  assert.equal(ship.getCell('C3').font?.color, undefined);
});

test('退货仓汇总 workbook：仅退货组一张 sheet', async () => {
  const buf = await svc.buildSummaryWorkbook({ warehouse: '退货仓', periodText: 'p', lists: { returnList: [{ project: '退A', cur_qty: 10 }] }, isReturnWarehouse: true });
  const wb = await readWorkbook(buf);
  assert.deepEqual(wb.worksheets.map((s) => s.name), ['退货组']);
  assert.equal(wb.getWorksheet('退货组').getCell('B3').value, '退A');
});

test('详情 workbook：按天拆分、最左侧日期列、逐日升序', async () => {
  const lists = sampleLists();
  const dayLists = [
    { date: '2026-11-26', lists },
    { date: '2026-11-27', lists },
    { date: '2026-11-28', lists },
  ];
  const buf = await svc.buildDetailWorkbook({ warehouse: '龙湖仓', periodText: '2026-11-26 ~ 2026-11-28', dayLists, isReturnWarehouse: false });
  const wb = await readWorkbook(buf);
  const ship = wb.getWorksheet('发货组');
  // 列头：日期在最左，原列头右移一列
  assert.equal(ship.getCell('A2').value, '日期');
  assert.equal(ship.getCell('B2').value, '序号');
  assert.equal(ship.getCell('C2').value, '客户名称');
  assert.equal(ship.getCell('F2').value, '单量环比');
  // 第 1 天两行（货主A/B），第 2 天两行，中间空行分隔
  assert.equal(ship.getCell('A3').value, '2026-11-26');
  assert.equal(ship.getCell('C3').value, '货主A');
  assert.equal(ship.getCell('A4').value, '2026-11-26');
  assert.equal(ship.getCell('C4').value, '货主B');
  assert.equal(ship.getCell('A5').value, '', '空行分隔');
  assert.equal(ship.getCell('A6').value, '2026-11-27');
  assert.equal(ship.getCell('A9').value, '2026-11-28');
  // 环比列右移后仍着色（F=单量环比、I=工时环比、L=时效环比）
  assert.equal(ship.getCell('F3').font.color.argb, I.COLOR_UP);
  assert.equal(ship.getCell('I3').font.color.argb, I.COLOR_DOWN);
  assert.equal(ship.getCell('L3').font.color.argb, I.COLOR_UP);
});
