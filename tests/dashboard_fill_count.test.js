// 工时汇总：填写次数 + 平均成本(元/次)
// ★ m07594 口径纠正：平均成本(元/次) = 各条记录「单条单均成本」的平均值，
//   单条单均成本 = 该条(主+其他+公摊工时)×费率 ÷ 该条单量；单量=0 的记录不计入。
// 费率统一来源 src/utils/workhourRate.js（dashboard.js 引用）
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

test('aggregateByCustomer：统计 cnt(全部条数) + validCnt(单量>0) + unitCostSum(Σ单条单均成本)', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src/routes/dashboard.js'), 'utf8');
  const fn = src.slice(src.indexOf('function aggregateByCustomer'), src.indexOf('// ========== 聚合：按 project'));
  assert.match(fn, /cnt:\s*0/, '聚合对象初始化 cnt=0');
  assert.match(fn, /o\.cnt\s*\+=\s*1/, '每条 work_hours 记录 cnt+1');
  assert.match(fn, /validCnt:\s*0/, '初始化 validCnt=0');
  assert.match(fn, /unitCostSum:\s*0/, '初始化 unitCostSum=0');
  assert.match(fn, /if \(ship > 0\)/, '单量>0 才计入');
  assert.match(fn, /o\.unitCostSum\s*\+=\s*\(hrs \* RATE_NORMAL\) \/ ship/, '单条单均成本 = (主+其他+公摊工时)×费率 ÷ 单量');
  assert.match(fn, /o\.validCnt\s*\+=\s*1/, '有效次数+1');
});

test('后端 cur_avg_cost = Σ单条单均成本 / 有效次数（除零 null），非总成本÷次数', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src/routes/dashboard.js'), 'utf8');
  assert.match(src, /const curFillCount\s*=\s*cur\.cnt\s*\|\|\s*0/, '填写次数取 cnt');
  assert.match(src, /const curValidCnt\s*=\s*cur\.validCnt\s*\|\|\s*0/, '有效次数取 validCnt');
  assert.match(src, /const curAvgCost\s*=\s*curValidCnt\s*>\s*0\s*\?\s*round3\(cur\.unitCostSum \/ curValidCnt\)\s*:\s*null/,
    '平均成本 = Σ单条单均成本 ÷ 有效次数（除零 null）');
  assert.ok(!/curCost\s*\/\s*curFillCount/.test(src), '不得用「总成本÷填写次数」旧口径');
  assert.match(src, /cur_fill_count:\s*curFillCount/, '输出 cur_fill_count');
  assert.match(src, /cur_valid_cnt:\s*curValidCnt/, '输出 cur_valid_cnt');
  assert.match(src, /cur_avg_cost:\s*curAvgCost/, '输出 cur_avg_cost');
  // 公摊重算块不再覆盖 avg_cost
  const pubBlock = src.slice(src.indexOf('库内公摊工时'), src.indexOf('return out;'));
  assert.ok(!/cur_avg_cost\s*=/.test(pubBlock), '公摊重算块不覆盖 cur_avg_cost');
});

test('前端 dashboard：平均成本列 Tooltip/行渲染/汇总行口径均为「单条单均成本平均」', () => {
  const src = fs.readFileSync(path.join(ROOT, 'public/js/dashboard.js'), 'utf8');
  assert.match(src, /label:\s*'平均成本\(元\/次\)'\s*,\s*cls:\s*'num'\s*,\s*tip:\s*'各条记录单均成本的平均值/, '表头 Tooltip 口径纠正');
  assert.match(src, /o\.cur_fill_count == null \? '<span class="muted">-<\/span>' : num0\(o\.cur_fill_count\)/, '行填写次数');
  assert.match(src, /o\.cur_avg_cost == null \? '<span class="muted">—<\/span>' : num3\(o\.cur_avg_cost\)/, '行平均成本除零显示 —');
  assert.match(src, /sumBy\(list, 'cur_unit_cost_sum'\) \/ sumBy\(list, 'cur_valid_cnt'\)/, '汇总平均成本=Σ单条单均成本÷Σ有效次数');
  assert.ok(!/sumBy\(list, 'cur_cost'\) \/ sumBy\(list, 'cur_fill_count'\)/.test(src), '汇总不得用总成本÷总次数旧口径');
});
