// 前端下拉交互静态回归：导出按钮 → 下拉「导出汇总 / 导出详情」
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const js = fs.readFileSync(path.join(__dirname, '..', 'public/js/dashboard.js'), 'utf8');
const css = fs.readFileSync(path.join(__dirname, '..', 'public/css/style.css'), 'utf8');

test('下拉 DOM：触发按钮 + 两个菜单项（summary/detail），含 hidden 面板', () => {
  assert.match(js, /id="dbExportWrap"/);
  assert.match(js, /id="dbExportMenu"[^>]*hidden/);
  assert.match(js, /data-exp="summary">导出汇总</);
  assert.match(js, /data-exp="detail">导出详情（按天拆分）</);
});

test('下拉交互：toggle + 菜单项分派 + 外部点击/Esc 关闭', () => {
  assert.match(js, /dbExportXlsx'\)\.addEventListener\('click'/);
  assert.match(js, /menu\.hidden = !menu\.hidden/);
  assert.match(js, /dataset\.exp === 'detail'\) exportExcelDetail\(\);\s*else exportExcel\(\)/);
  assert.match(js, /document\.addEventListener\('mousedown', _expOutside\)/);
  assert.match(js, /ev\.key === 'Escape'\)\s*\$\('dbExportMenu'\)\.hidden = true/);
});

test('导出走后端 /dashboard/export，透传 type/warehouse/periodType/日期', () => {
  assert.match(js, /return '\/dashboard\/export' \+ q/);
  assert.match(js, /\?type=' \+ encodeURIComponent\(type\)/);
  assert.match(js, /'&warehouse=' \+ encodeURIComponent\(state\.warehouse\)/);
  assert.match(js, /'&periodType=' \+ encodeURIComponent\(state\.periodType\)/);
  assert.match(js, /'&startDate=' \+ encodeURIComponent\(state\.startDate\)/);
  assert.match(js, /'&endDate=' \+ encodeURIComponent\(state\.endDate\)/);
  assert.match(js, /API\.download\(exportQuery\(type\)/);
  assert.match(js, /async function exportExcelDetail\(\)/);
});

test('CSS：下拉面板样式存在（绝对定位 + hidden 不显示）', () => {
  assert.match(css, /\.db-export-wrap \{[^}]*position:relative/);
  assert.match(css, /\.db-export-menu \{[^}]*position:absolute/);
  assert.match(css, /\.db-export-menu\[hidden\] \{ display:none; \}/);
});
