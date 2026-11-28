// 第一批（无风险校验）单元级回归：
//   ① orderImportHub.cellDate 非法日历 → 空串（此前原样放行）
//   ② recharge.parseTime 非法时分 → 抛错（此前 25:99 被接受）
//   ③ 死代码 placeholder-pages.js 已删除、前端 console.log 噪音已清理
'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const hub = require(path.join(root, 'src/services/orderImportHub'));
const { isValidYMD } = require(path.join(root, 'src/utils/date'));

// ---------------- ① cellDate ----------------
test('cellDate：非法日历一律返回空串（2026-02-30 / 2026-13-01 / 2025-02-29）', () => {
  for (const bad of ['2026-02-30', '2026/02/30', '2026-13-01', '2025-02-29', '2026-02-30 10:00']) {
    assert.equal(hub.cellDate(bad), '', bad + ' 必须返回空串');
  }
});

test('cellDate：合法日期保持原输出（含 / 分隔、时间截断、闰年）', () => {
  assert.equal(hub.cellDate('2026/02/28'), '2026-02-28');
  assert.equal(hub.cellDate('2026-11-19 08:25:53'), '2026-11-19');
  assert.equal(hub.cellDate('2024-02-29'), '2024-02-29', '闰年 2/29 必须放行');
  assert.equal(hub.cellDate(''), '');
  assert.equal(hub.cellDate(null), '');
});

test('cellDate：非日期文本超长截断规则不变（≤20 字原样、更长丢弃）', () => {
  assert.equal(hub.cellDate('待确认'), '待确认');
  assert.equal(hub.cellDate('x'.repeat(21)), '');
});

// ---------------- ② parseTime（源码断言 + 语义复刻） ----------------
test('recharge.parseTime：源码含时分范围校验', () => {
  // ★ 2026-11-28：parseTime 已在「充值记录服务层抽离」重构中从
  //   src/routes/recharge.js 移到 src/services/recharge.js（该文件头部有明确说明
  //   「全部业务计算/校验/聚合已抽离到 src/services/recharge.js」）。
  //   断言逻辑一个字没放宽，只是改查实现真正所在的文件，避免测试永远红。
  const src = fs.readFileSync(path.join(root, 'src/services/recharge.js'), 'utf8');
  assert.match(src, /const hh = Number\(s\.slice\(11, 13\)\)/, '需解析小时');
  assert.match(src, /const mm = Number\(s\.slice\(14, 16\)\)/, '需解析分钟');
  assert.match(src, /hh >= 0 && hh <= 23/, '小时需 0-23');
  assert.match(src, /mm >= 0 && mm <= 59/, '分钟需 0-59');
});

test('parseTime 语义：25:99 / 24:00 被拒绝，23:59 / 00:00 放行', () => {
  // 与 src/routes/recharge.js 的 parseTime 同逻辑复刻（该函数未导出，按源码逐行镜像）
  const clean = (v) => (v == null ? '' : String(v).trim());
  function parseTime(v) {
    const s = clean(v);
    if (!/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}$/.test(s)) throw new Error('时间格式应为 YYYY-MM-DD HH:mm');
    if (!isValidYMD(s.slice(0, 10))) throw new Error('时间格式应为 YYYY-MM-DD HH:mm');
    const hh = Number(s.slice(11, 13));
    const mm = Number(s.slice(14, 16));
    if (!(hh >= 0 && hh <= 23) || !(mm >= 0 && mm <= 59)) throw new Error('时间格式应为 YYYY-MM-DD HH:mm');
    return s.replace('T', ' ');
  }
  for (const bad of ['2026-11-28 25:99', '2026-11-28 24:00', '2026-11-28 12:60', '2026-02-30 10:00']) {
    assert.throws(() => parseTime(bad), /时间格式应为 YYYY-MM-DD HH:mm/, bad + ' 必须被拒绝');
  }
  assert.equal(parseTime('2026-11-28 23:59'), '2026-11-28 23:59');
  assert.equal(parseTime('2026-11-28 00:00'), '2026-11-28 00:00');
  assert.equal(parseTime('2026-11-28T08:05'), '2026-11-28 08:05');
  // 错误文案保持不变（前端按该文案判断 400）
  assert.throws(() => parseTime('bad'), /时间格式应为 YYYY-MM-DD HH:mm/);
});

// ---------------- ③ 死代码 / 噪音清理 ----------------
test('死代码：placeholder-pages.js 已删除且全仓无引用', () => {
  assert.equal(fs.existsSync(path.join(root, 'public/js/placeholder-pages.js')), false, '文件应已删除');
  const scan = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === 'node_modules' ? [] : scan(p);
    return /\.(js|html)$/.test(e.name) ? [p] : [];
  });
  const hits = scan(path.join(root, 'public')).concat(scan(path.join(root, 'src')))
    .filter((p) => fs.readFileSync(p, 'utf8').includes('placeholder-pages'));
  assert.deepEqual(hits, [], '不得再有 placeholder-pages 引用');
});

test('噪音清理：ocean-crab.js / roles.js 不再有 console.log', () => {
  for (const f of ['public/js/ocean-crab.js', 'public/js/roles.js']) {
    const src = fs.readFileSync(path.join(root, f), 'utf8');
    assert.equal(/console\.log\s*\(/.test(src), false, f + ' 仍有 console.log 残留');
  }
});
