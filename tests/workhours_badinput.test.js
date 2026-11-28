// 第四批漏网修复回归：workhours.js 前端对 input[type=date] 的 badInput 防护
'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const wh = fs.readFileSync(path.join(root, 'public/js/workhours.js'), 'utf8');

test('workhours.js：行内 persist 检查 validity.badInput（键入 2026-02-30 被浏览器置空时拦截）', () => {
  assert.match(wh, /dateEl0\.validity && dateEl0\.validity\.badInput/, 'persist 必须检查 badInput');
  assert.match(wh, /st-qty-invalid/, '非法日期需标红');
});

test('workhours.js：日期输入框 blur 时实时检查 badInput 并标红', () => {
  assert.match(wh, /e\.dataset\.if === 'date'/, '日期输入框需单独绑定校验');
  assert.match(wh, /e\.validity && e\.validity\.badInput/, 'blur 校验需读 badInput');
  assert.match(wh, /skipBlurSave/, '非法日期需阻止失焦自动保存');
});

test('workhours.js：弹窗保存检查 f_date 的 badInput', () => {
  assert.match(wh, /fDateEl\.validity && fDateEl\.validity\.badInput/, '弹窗保存必须检查 badInput');
});
