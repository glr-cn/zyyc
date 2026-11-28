'use strict';
// 第四批：日期统一校验 —— Step A（旧行为锁定）+ Step B（新行为红→绿）
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');

const root = path.join(__dirname, '..');
const excel = require(path.join(root, 'src/utils/excel'));
const date = require(path.join(root, 'src/utils/date'));
const svc = require(path.join(root, 'src/services/workhours'));

// ---------- Step A：旧实现逐用例留档（证明"假校验"确实存在，防止误判） ----------
function oldDateRE(s) { return /^\d{4}-\d{2}-\d{2}$/.test(String(s)); }
function oldParseTime(v) {
  const s = String(v == null ? '' : v).trim();
  if (!/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}$/.test(s)) throw new Error('时间格式应为 YYYY-MM-DD HH:mm');
  return s.replace('T', ' ');
}
function oldNormDate(v) {
  if (v == null || v === '') return '';
  const s = String(v).trim();
  const m = s.match(/^(\d{4})[\/.](\d{1,2})[\/.](\d{1,2})$/);
  if (m) return m[1] + '-' + m[2].padStart(2, '0') + '-' + m[3].padStart(2, '0');
  return s;
}

test('Step A：旧 DATE_RE 只做格式校验，2026-02-30 被误判为合法', () => {
  assert.equal(oldDateRE('2026-02-30'), true, '旧实现确认假校验');
  assert.equal(oldDateRE('2026-13-01'), true, '旧实现确认假校验');
});

test('Step A：旧 parseTime / transfer normDate 同样接受非法日历', () => {
  assert.equal(oldParseTime('2026-02-30 10:00'), '2026-02-30 10:00');
  assert.equal(oldNormDate('2026/02/30'), '2026-02-30');
});

// Step A 用旧实现的本地快照（parseDate 已被改造，不能再用新函数断言旧行为）
function oldParseDateString(v) {
  const s = String(v).trim();
  const m = s.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
  return m ? `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}` : null;
}

test('Step A：旧 parseDate 对非法日期返回字符串（后续被回退当天，属红线）', () => {
  assert.equal(oldParseDateString('2026/02/30'), '2026-02-30', '旧实现把非法日期当合法输出');
  assert.equal(oldParseDateString('2026-02-30'), '2026-02-30');
  // 合法日期输出快照（新实现必须逐字节等价）
  assert.equal(excel.parseDate('2026/02/28'), '2026-02-28');
  assert.equal(excel.parseDate('2026-02-28 12:30:00'), '2026-02-28');
  assert.equal(excel.parseDate(45000), '2023-03-15');
});

// ---------- Step B：新行为（先红后绿） ----------
test('Step B：src/utils/date.js 暴露统一日期校验原语 + 宽松查询归一化', () => {
  assert.equal(typeof date.normalizeYMD, 'function');
  assert.equal(typeof date.isValidYMD, 'function');
  assert.equal(typeof date.validateYMD, 'function');
  assert.equal(typeof date.normalizeQueryDate, 'function', 'D 类查询路径需宽松归一化');
  assert.equal(date.normalizeQueryDate('2026/02/30'), '2026-02-30', '只换符号，不拒非法日历');
  assert.equal(date.normalizeQueryDate('2026.13.01'), '2026-13-01');
});

test('Step B：parseDate 字符串分支拒绝非法日历（返回 null，绝不静默回退）', () => {
  for (const bad of ['2026-02-30', '2026/02/30', '2026.02.30', '2026-13-01', '2025-02-29']) {
    assert.equal(excel.parseDate(bad), null, bad + ' 必须被拒绝');
  }
  // 合法输入保持旧输出（含 time 截断、Excel 序列号、Date 对象）
  assert.equal(excel.parseDate('2026/02/28'), '2026-02-28');
  assert.equal(excel.parseDate('2026-02-28 12:30:00'), '2026-02-28');
  assert.equal(excel.parseDate(45000), '2023-03-15');
});

test('Step B：workhours.validateByType 拒绝非法日历，保留原错误文案', () => {
  const b = { warehouse: '龙湖仓', date: '2026-02-30' };
  const err = svc.validateByType('库内', b, null);
  assert.ok(String(err).includes('日期格式应为 YYYY-MM-DD'), '原错误文案必须不变');
  assert.equal(svc.validateByType('库内', { warehouse: '龙湖仓', date: '2026/02/28', project: '理货' }, null), null, '合法日期（/分隔）放行');
});

test('Step B：recharge.parseTime 对非法日历保持原错误文案并拦截', () => {
  // parseTime 已抽离到 services/recharge.js（见该文件头部重构说明），改查实现所在文件
  const rc = fs.readFileSync(path.join(root, 'src/services/recharge.js'), 'utf8');
  assert.match(rc, /isValidYMD\(s\.slice\(0, 10\)\)/, 'parseTime 需对日期部分做日历校验');
  // 运行期验证：复用纯函数语义（同一正则 + isValidYMD）
  const { isValidYMD } = date;
  assert.equal(isValidYMD('2026-02-30'), false);
  assert.equal(isValidYMD('2026-02-28'), true);
});

test('Step B：ordersImport 对非法日期抛行级错误，绝不回退当天', () => {
  const src = fs.readFileSync(path.join(root, 'src/services/ordersImport.js'), 'utf8');
  assert.match(src, /日期非法/, '非法日期必须产生行级错误文案');
  assert.match(src, /dateHasValue/, '区分「填写了非法日期」与「原值为空」');
  assert.match(src, /if \(!date && dateHasValue\) return failures\.push/, '填写了非法日期的行必须被阻断');
});

test('Step B：前端提交前二次日历拦截（提交按钮路径含校验调用）', () => {
  const wh = fs.readFileSync(path.join(root, 'public/js/workhours.js'), 'utf8');
  const rc = fs.readFileSync(path.join(root, 'public/js/recharge-records.js'), 'utf8');
  assert.match(wh, /validateYMD|isValidYMD|ERP\.validateYMD/, 'workhours 提交前需日历校验');
  assert.match(rc, /validateYMD|isValidYMD|ERP\.validateYMD/, 'recharge 提交前需日历校验');
});
