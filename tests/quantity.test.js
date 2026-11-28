'use strict';
// 统一数量校验：非负整数（不能负数/小数/1.0），空按选项放行
const { test } = require('node:test');
const assert = require('node:assert/strict');
const q = require('../src/utils/quantity');

test('isNonNegInt：合法非负整数（数字/字符串）', () => {
  assert.equal(q.isNonNegInt(0), true);
  assert.equal(q.isNonNegInt(5), true);
  assert.equal(q.isNonNegInt('0'), true);
  assert.equal(q.isNonNegInt('123'), true);
  assert.equal(q.isNonNegInt(' 7 '), true);
});

test('isNonNegInt：拒绝负数/小数/1.0/千分位/科学计数/空', () => {
  assert.equal(q.isNonNegInt(-1), false, '负数');
  assert.equal(q.isNonNegInt('-1'), false, '负数字符串');
  assert.equal(q.isNonNegInt(1.5), false, '小数');
  assert.equal(q.isNonNegInt('1.5'), false, '小数字符串');
  assert.equal(q.isNonNegInt('1.0'), false, '1.0 也不允许');
  assert.equal(q.isNonNegInt('1,234'), false, '千分位');
  assert.equal(q.isNonNegInt('1e3'), false, '科学计数');
  assert.equal(q.isNonNegInt(''), false, '空');
  assert.equal(q.isNonNegInt(null), false, 'null');
});

test('validateQuantity：错误信息明确，allowBlank 控制空值', () => {
  assert.equal(q.validateQuantity('abc', '实盘数量'), '实盘数量必须为非负整数（不能为负数，不能有小数点）');
  assert.equal(q.validateQuantity('-3', '实盘数量'), '实盘数量必须为非负整数（不能为负数，不能有小数点）');
  assert.equal(q.validateQuantity('2.5', '实盘数量'), '实盘数量必须为非负整数（不能为负数，不能有小数点）');
  assert.equal(q.validateQuantity('', '实盘数量'), '实盘数量不能为空', '默认空报错');
  assert.equal(q.validateQuantity('', '实盘数量', { allowBlank: true }), '', 'allowBlank 空放行');
  assert.equal(q.validateQuantity('8', '实盘数量'), '');
});
