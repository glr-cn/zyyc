// 订单导入(新)·快递单号占位值跳过 回归（2026-11-24）
//   导入时 waybill 为空 / NA / #N/A / #NA / 合计: 等占位值应跳过，不入库。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const hub = require('../src/services/orderImportHub');

test('isPlaceholderWaybill：空/NA/#N/A/#NA/合计: 判为占位，真实单号放行', () => {
  const placeholders = ['', '   ', 'NA', 'na', '#N/A', '#n/a', '#NA', 'N/A', 'NULL', 'null', '-', '#', '合计:', '合计'];
  for (const v of placeholders) {
    assert.equal(hub.isPlaceholderWaybill(v), true, `「${v}」应判为占位值`);
  }
  assert.equal(hub.isPlaceholderWaybill(null), true);
  assert.equal(hub.isPlaceholderWaybill(undefined), true);
  // 真实单号放行
  for (const v of ['777458678638724', '770356071673245', 'SF1234567890', 'YT9876543210']) {
    assert.equal(hub.isPlaceholderWaybill(v), false, `「${v}」是真实单号，应放行`);
  }
  // 注意：以 # 开头但不等于已知错误值的不误杀
  assert.equal(hub.isPlaceholderWaybill('#私人单号'), false);
});
