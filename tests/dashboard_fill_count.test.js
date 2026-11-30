// 工时汇总：填写次数 + 平均成本(元/次)
// ★ m07709 最终口径：平均成本 = Σ(每条记录单均成本) ÷ 有效填写次数；
//   单条单均成本 = (该条主+其他+按单量占比分摊的公摊工时)×费率 ÷ 该条单量；单量=0 不计入。
//   公摊为客户级算出后分摊回每条记录 —— fill_count=1 时 avg 严格等于单均成本。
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
});

test('费率抽离：dashboard.js 从 utils 引用，不再本地重复定义常量', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src/routes/dashboard.js'), 'utf8');
  assert.match(src, /require\('\.\.\/utils\/workhourRate'\)/, 'dashboard 引用统一费率 util');
  assert.ok(!/const RATE_NORMAL\s*=\s*17/.test(src), 'dashboard 不再本地定义 RATE_NORMAL');
});

test('aggregateByCustomer：只统计 cnt(记录条数)，不再逐条算单均成本', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src/routes/dashboard.js'), 'utf8');
  const fn = src.slice(src.indexOf('function aggregateByCustomer'), src.indexOf('// ========== 聚合：按 project'));
  assert.match(fn, /cnt:\s*0/, '聚合对象初始化 cnt=0');
  assert.match(fn, /o\.cnt\s*\+=\s*1/, '每条 work_hours 记录 cnt+1');
  assert.ok(!/unitCostSum/.test(fn), 'aggregateByCustomer 不再算单均成本（公摊尚未算出）');
});

test('后端：按客户ID收集原始记录 curRowsByCustId', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src/routes/dashboard.js'), 'utf8');
  assert.match(src, /curRowsByCustId/, '按客户ID收集本期原始记录');
  assert.match(src, /curRowsByCustId\.get\(/, '公摊重算时按客户ID取回记录');
});

test('后端公摊重算块：按单量占比分摊公摊 + 逐条算单均成本 + avg=Σ/有效次数', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src/routes/dashboard.js'), 'utf8');
  const block = src.slice(src.indexOf('库内公摊工时'), src.indexOf('return out;'));
  assert.match(block, /allocShared\s*=\s*sumShip > 0 \? curSharedNew \* \(ship \/ sumShip\) : 0/, '公摊按单量占比分摊');
  assert.match(block, /unitCostSum \+=\s*\(\(ownHrs \+ allocShared\) \* RATE_NORMAL\) \/ ship/, '单条单均成本含分摊公摊');
  assert.match(block, /if \(!\(ship > 0\)\) continue/, '单量=0 不计入');
  assert.match(block, /o\.cur_avg_cost\s*=\s*validCnt > 0 \? round3\(unitCostSum \/ validCnt\) : null/, 'avg=Σ单条单均成本/有效次数');
  assert.match(block, /o\.cur_valid_cnt\s*=\s*validCnt/, '输出有效次数');
  assert.match(block, /o\.cur_unit_cost_sum\s*=\s*round3\(unitCostSum\)/, '输出Σ单条单均成本供汇总');
});

test('前端汇总行：Σ单条单均成本÷Σ有效次数；Tooltip 说明单量=0不计入', () => {
  const src = fs.readFileSync(path.join(ROOT, 'public/js/dashboard.js'), 'utf8');
  assert.match(src, /label:\s*'平均成本\(元\/次\)'\s*,\s*cls:\s*'num'\s*,\s*tip:\s*'各条记录单均成本的平均值/, '表头 Tooltip');
  assert.match(src, /sumBy\(list, 'cur_unit_cost_sum'\) \/ sumBy\(list, 'cur_valid_cnt'\)/, '汇总行口径');
  assert.match(src, /o\.cur_avg_cost == null \? '<span class="muted">—<\/span>' : num3\(o\.cur_avg_cost\)/, '行除零显示 —');
});
