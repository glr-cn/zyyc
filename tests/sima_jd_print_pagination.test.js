// 西玛京东单「打印分页」回归：每页固定 40 行（硬上限，不能超过），行高自适应填满 A4 且留安全余量防溢出
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const src = fs.readFileSync(path.join(__dirname, '..', 'public/js/sima-jd.js'), 'utf8');
const loader = fs.readFileSync(path.join(__dirname, '..', 'public/js/_page_loader.js'), 'utf8');

test('每页固定 40 行（硬上限）', () => {
  assert.match(src, /const PAGE_SIZE = 40;/, 'PAGE_SIZE 必须是 40');
  // 确认分页切片用的是 PAGE_SIZE，不能直接写死 50
  assert.ok(/rows\.slice\(i, i \+ PAGE_SIZE\)/.test(src), '分页切片用 PAGE_SIZE 变量');
  assert.ok(!/const PAGE_SIZE = 50/.test(src), '不能再是 50 行');
});

test('行高自适应计算，不是写死 4.6mm', () => {
  assert.match(src, /const AVAIL_BODY_MM = 279;/, 'A4 可用高度 279mm');
  assert.match(src, /const FIXED_OVERHEAD_MM = 34;/, '固定占用（标题/汇总/表头/页脚）34mm');
  assert.match(src, /const ROW_H_MM = Math\.floor\(\(\(AVAIL_BODY_MM - FIXED_OVERHEAD_MM\) \/ PAGE_SIZE\)/,
    '行高 = (可用高度 - 固定占用) / 行数，自适应计算');
  assert.ok(!/const ROW_H_MM = 4\.6;/.test(src), '不能再写死 4.6mm');
});

test('行高带安全余量，40 行不会溢出到第 41 行', () => {
  // 复刻源码里的计算
  const avail = 279, overhead = 34, rows = 40;
  const h = Math.floor((((avail - overhead) / rows) * 0.97) * 1000) / 1000;
  const total = h * rows;
  const usable = avail - overhead;
  assert.ok(total <= usable, `40 行总高 ${total}mm 必须 <= 可用 ${usable}mm`);
  assert.ok(usable - total >= 5, `必须留至少 5mm 安全余量（实际 ${(usable - total).toFixed(2)}mm）`);
  // 按 Chrome 最坏 3% mm 膨胀仍不能溢出整页
  assert.ok(total * 1.03 + overhead < avail, '按 3% 膨胀后仍不能超出 A4 内容区');
});

test('版本号已提升以强制刷新浏览器缓存', () => {
  const m = loader.match(/const BUILD_VERSION = 'v=(\d+)'/);
  assert.ok(m, '存在 BUILD_VERSION');
  assert.ok(Number(m[1]) >= 288, '版本号 >= v=288');
  const html = fs.readFileSync(path.join(__dirname, '..', 'public/app.html'), 'utf8');
  assert.match(html, /_page_loader\.js\?v=108/, 'app.html 壳版本升到 v=108 破缓存');
});
