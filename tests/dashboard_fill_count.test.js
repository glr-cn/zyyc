// 工时汇总新增列回归：填写次数 + 平均成本(元/次)
// 口径：填写次数 = 本周期该客户工时记录条数；平均成本 = 总成本 ÷ 填写次数（除零 null）
// 费率统一来源 src/utils/workhourRate.js（dashboard.js 与 analytics 共用）
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');

test('workhourRate：费率唯一来源，后勤管理人员 60 其余 17', () => {
  const rate = require('../src/utils/workhourRate');
  assert.equal(rate.RATE_MANAGER, 60);
  assert.equal(rate.RATE_NORMAL, 17);
  assert.equal(rate.calcRate('后勤', '管理人员'), 60, '后勤-管理人员 60 元/小时');
  assert.equal(rate.calcRate('后勤', '制单人员'), 17, '后勤-制单人员 17 元/小时');
  assert.equal(rate.calcRate('发货', '管理人员'), 17, '非后勤一律 17');
  assert.equal(rate.calcRate('收货', ''), 17);
  assert.equal(rate.calcRate('库内', ''), 17);
});

test('费率抽离：dashboard.js 从 utils 引用，不再本地重复定义常量', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src/routes/dashboard.js'), 'utf8');
  assert.match(src, /require\('\.\.\/utils\/workhourRate'\)/, 'dashboard 引用统一费率 util');
  assert.ok(!/const RATE_NORMAL\s*=\s*17/.test(src), 'dashboard 不再本地定义 RATE_NORMAL');
  assert.ok(!/function calcRate\(/.test(src), 'dashboard 不再本地定义 calcRate');
});

test('后端 dashboard：aggregateByCustomer 统计条数 cnt（填写次数）', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src/routes/dashboard.js'), 'utf8');
  const fn = src.slice(src.indexOf('function aggregateByCustomer'), src.indexOf('// ========== 聚合：按 project'));
  assert.match(fn, /cnt:\s*0/, '聚合对象初始化 cnt=0');
  assert.match(fn, /o\.cnt\s*\+=\s*1/, '每条 work_hours 记录 cnt+1');
});

test('后端 dashboard：发货组输出 cur_fill_count / cur_avg_cost，除零 null', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src/routes/dashboard.js'), 'utf8');
  assert.match(src, /const curFillCount\s*=\s*cur\.cnt\s*\|\|\s*0/, '填写次数取 cnt');
  assert.match(src, /const curAvgCost\s*=\s*curFillCount\s*>\s*0\s*\?\s*round3\(curCost\s*\/\s*curFillCount\)\s*:\s*null/, '平均成本=总成本÷次数，除零 null');
  assert.match(src, /cur_fill_count:\s*curFillCount/, '输出 cur_fill_count');
  assert.match(src, /cur_avg_cost:\s*curAvgCost/, '输出 cur_avg_cost');
  // 公摊重算后同步刷新 avg_cost（口径与展示的单均成本一致）
  assert.match(src, /o\.cur_avg_cost\s*=\s*o\.cur_fill_count\s*>\s*0\s*\?\s*round3\(o\.cur_cost\s*\/\s*o\.cur_fill_count\)\s*:\s*null/,
    '公摊重算后基于最终 cur_cost 刷新 avg_cost');
});

test('平均成本口径：总成本 = Σ(工时×费率)，不是单均成本×次数/次数', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src/routes/dashboard.js'), 'utf8');
  // 成本来自 cur_cost = 总工时 × RATE_NORMAL（既有口径）；avg = cur_cost / 次数
  assert.match(src, /const curCost\s*=\s*round3\(curTotal\s*\*\s*COST_RATE\)/, '总成本 = 总工时 × 费率');
  assert.match(src, /round3\(curCost\s*\/\s*curFillCount\)/, '平均成本 = 总成本 ÷ 填写次数');
  assert.ok(!/cur_unit_cost\s*\*\s*curFillCount/.test(src), '不得用单均成本×次数倒推');
});

test('前端 dashboard：发货组表头追加填写次数/平均成本(元/次)含 Tooltip', () => {
  const src = fs.readFileSync(path.join(ROOT, 'public/js/dashboard.js'), 'utf8');
  assert.match(src, /label:\s*'单均成本\(元\)'/, '保留原单均成本(元)列');
  assert.match(src, /label:\s*'填写次数'/, '新增填写次数列');
  assert.match(src, /label:\s*'平均成本\(元\/次\)'\s*,\s*cls:\s*'num'\s*,\s*tip:\s*'总成本 ÷ 填写次数'/, '平均成本列带 Tooltip');
  assert.match(src, /c\.tip\s*\?\s*` title="\$\{escapeHtml\(c\.tip\)\}"`/, '表头 helper 输出 title 属性');
});

test('前端 dashboard：行渲染与汇总行除零显示 —', () => {
  const src = fs.readFileSync(path.join(ROOT, 'public/js/dashboard.js'), 'utf8');
  assert.match(src, /o\.cur_fill_count == null \? '<span class="muted">-<\/span>' : num0\(o\.cur_fill_count\)/, '行填写次数');
  assert.match(src, /o\.cur_avg_cost == null \? '<span class="muted">—<\/span>' : num3\(o\.cur_avg_cost\)/, '行平均成本除零显示 —');
  assert.match(src, /sumBy\(list, 'cur_cost'\) \/ sumBy\(list, 'cur_fill_count'\)/, '汇总平均成本=总成本÷总次数（非各行平均）');
});
