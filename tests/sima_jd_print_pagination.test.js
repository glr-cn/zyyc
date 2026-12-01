// 西玛京东单「打印分页」回归：每页固定 40 行（硬上限，不能超过），行高自适应填满 A4 且计入页脚预算防溢出
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const src = fs.readFileSync(path.join(__dirname, '..', 'public/js/sima-jd.js'), 'utf8');
const loader = fs.readFileSync(path.join(__dirname, '..', 'public/js/_page_loader.js'), 'utf8');

test('每页固定 40 行（硬上限）', () => {
  assert.match(src, /const PAGE_SIZE = 40;/, 'PAGE_SIZE 必须是 40');
  assert.ok(/rows\.slice\(i, i \+ PAGE_SIZE\)/.test(src), '分页切片用 PAGE_SIZE 变量');
  assert.ok(!/const PAGE_SIZE = 50/.test(src), '不能再是 50 行');
});

test('行高预算计入页脚和每行边框，不是写死 4.6mm', () => {
  assert.match(src, /const FOOTER_MM = 9;/, '页脚预算(含 margin-top)已计入');
  assert.match(src, /const CELL_BORDER_MM = 0\.6;/, '每行 td 上下边框 0.6mm 已计入');
  assert.match(src, /const FIXED_MM = TITLE_MM \+ HEADER_MM \+ THEAD_MM \+ FOOTER_MM;/, '固定占用含页脚');
  assert.match(src, /const rowTotalMm = \(\(AVAIL_BODY_MM - FIXED_MM\) \/ PAGE_SIZE\) \* SAFETY;/, '行高自适应计算');
  assert.match(src, /const ROW_H_MM = Math\.floor\(\(rowTotalMm - CELL_BORDER_MM\)/,
    '行高 = 行总高 - 边框，自适应');
  assert.ok(!/const ROW_H_MM = 4\.6;/.test(src), '不能再写死 4.6mm');
});

test('40 行总高 + 页脚预算不会溢出 A4 内容区', () => {
  // 复刻源码里的计算
  const avail = 279, title = 13, header = 6, thead = 6, footer = 9, border = 0.6, rows = 40, safety = 0.94;
  const fixed = title + header + thead + footer;
  const rowTotal = ((avail - fixed) / rows) * safety;
  const rowH = Math.floor((rowTotal - border) * 1000) / 1000;
  const total = (rowH + border) * rows + fixed;
  assert.ok(total <= avail, `40 行 + 页脚总占高 ${total.toFixed(2)}mm 必须 <= 可用 ${avail}mm`);
  assert.ok(avail - total >= 5, `必须留至少 5mm 安全余量（实际 ${(avail - total).toFixed(2)}mm）`);
});

test('拣货库位/货物代码两列字号加大并加粗', () => {
  assert.ok(/<span class="em">拣货库位<\/span>/.test(src), '表头：拣货库位用 em 类');
  assert.ok(/<span class="em">货物代码<\/span>/.test(src), '表头：货物代码用 em 类');
  assert.ok(/'<span class="em">' \+ esc\(r\.location\)/.test(src), '数据：库位用 em 类');
  assert.ok(/'<span class="em">' \+ esc\(r\.goods_code\)/.test(src), '数据：货物代码用 em 类');
  assert.match(src, /\.print-tbl \.em \{ font-size: 12px; font-weight: 700; \}/, 'em 类：12px 加粗');
});

test('版本号已提升以强制刷新浏览器缓存', () => {
  const m = loader.match(/const BUILD_VERSION = 'v=(\d+)'/);
  assert.ok(m, '存在 BUILD_VERSION');
  assert.ok(Number(m[1]) >= 289, '版本号 >= v=289');
  const html = fs.readFileSync(path.join(__dirname, '..', 'public/app.html'), 'utf8');
  assert.match(html, /_page_loader\.js\?v=109/, 'app.html 壳版本升到 v=109 破缓存');
});
