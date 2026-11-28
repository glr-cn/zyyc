'use strict';
// 统一日期规范化 + 合法性校验（2026-11-28）
const { test } = require('node:test');
const assert = require('node:assert/strict');
const d = require('../src/utils/date');

test('normalizeYMD：/ . 中文年月日 → -，补零', () => {
  assert.equal(d.normalizeYMD('2025-01-01'), '2025-01-01');
  assert.equal(d.normalizeYMD('2025/01/01'), '2025-01-01');
  assert.equal(d.normalizeYMD('2025.01.01'), '2025-01-01');
  assert.equal(d.normalizeYMD('2025/1/1'), '2025-01-01');
  assert.equal(d.normalizeYMD('2025年1月1日'), '2025-01-01');
});

test('isValidYMD：合法与非法日期', () => {
  assert.equal(d.isValidYMD('2025-01-01'), true);
  assert.equal(d.isValidYMD('2024-02-29'), true, '闰年');
  assert.equal(d.isValidYMD('2025-02-29'), false, '非闰年');
  assert.equal(d.isValidYMD('2025-13-40'), false, '非法月日');
  assert.equal(d.isValidYMD('2025-1-1'), false, '格式必须补齐');
  assert.equal(d.isValidYMD('abc'), false);
});

test('validateYMD：错误信息明确 + allowBlank', () => {
  assert.ok(d.validateYMD('2025/13/40', '生产日期').includes('格式不合法'));
  assert.equal(d.validateYMD('2025.01.01', '生产日期'), '', '合法（含/.) ');
  assert.ok(d.validateYMD('', '生产日期').includes('不能为空'));
  assert.equal(d.validateYMD('', '生产日期', { allowBlank: true }), '');
});
