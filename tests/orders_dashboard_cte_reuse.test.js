// 代码优化回归：地区看板三处查询统一复用 effectiveSQL，不再各写一份 effective CTE + 4 LEFT JOIN。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'routes', 'orders.js'), 'utf8');

test('地区看板：effectiveSQL 只定义一次', () => {
  const hits = src.match(/const effectiveSQL\s*=/g) || [];
  assert.equal(hits.length, 1, `effectiveSQL 定义 ${hits.length} 次`);
});

test('地区看板：agg / provinceAgg / details 三处都复用 ${effectiveSQL}', () => {
  const seg = src.slice(src.indexOf("router.get('/dashboard'"), src.indexOf('module.exports'));
  const uses = seg.match(/\$\{effectiveSQL\}/g) || [];
  assert.equal(uses.length, 3, `复用 effectiveSQL 次数 ${uses.length}（应为 agg/provinceAgg/details 各一次）`);
});

test('地区看板：不再重复 shentong_region_class LEFT JOIN 三次', () => {
  const seg = src.slice(src.indexOf("router.get('/dashboard'"), src.indexOf('module.exports'));
  const hits = seg.match(/LEFT JOIN shentong_region_class/g) || [];
  // 仅 effectiveSQL 定义处保留 1 次（st_exact + st_prov 两条），不再是三处查询各两条共 6 条
  assert.ok(hits.length <= 2, `shentong_region_class JOIN 出现 ${hits.length} 次（应只在 effectiveSQL 内）`);
});

test('地区看板：details 的 customer_name 由外层 LEFT JOIN customers 提供', () => {
  const seg = src.slice(src.indexOf("router.get('/dashboard'"), src.indexOf('module.exports'));
  assert.match(seg, /LEFT JOIN customers c ON e\.customer_id = c\.customer_id/);
});
