// ============================================================================
// 高危删除/清空二次验证（操作口令）回归测试
// ----------------------------------------------------------------------------
// 范围（用户 2026-11-26 确认「高危批量清空/删除类」）：
//   1) admin.js 三个超管批量清空（business-data / imported-orders / backups）
//   2) order-import-hub.js 删批次 / 清空全部
//   3) workhours.js 批量删 / 永久删
//   4) ocean-crab.js 批量删卡号 / 删单卡（清空订单、删归档已改随机4位，不在口令保护列）
// 策略：源码静态断言（后端每个 handler 必须 checkOpPasscode + 403；前端必须
//       弹 ERP.promptPassword 并把 opPassword 传给后端），避免改动生产库/端口。
// 注：盘点/西玛/蟹卡归档删除、店铺删除，以及盘点/西玛/蟹卡「清空未归档数据」按用户
//     要求改用「随机4位数字验证」（前端防误触，无后端口令）。
// 动态部分：复用 batch_delete.test.js 已覆盖 workhours/batch 的 403/200 行为。
// ============================================================================
'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

// 取某个路由 handler 的源码片段：从 router.<method>('<path>' 起，到下一个 router./模块尾为止
function routeSeg(src, method, routePath) {
  const marker = `router.${method}('${routePath}'`;
  const i = src.indexOf(marker);
  assert.ok(i >= 0, `未找到路由 ${method} ${routePath}`);
  // 从 marker 往后取 900 字符，足以覆盖 handler 头部的口令校验
  return src.slice(i, i + 900);
}

function assertGuarded(seg, label) {
  assert.match(seg, /checkOpPasscode\(/, `${label}: 后端必须校验操作口令`);
  assert.match(seg, /status\(403\)/, `${label}: 口令错误必须 403`);
  assert.match(seg, /opPassword/, `${label}: 必须从 body.opPassword 取口令`);
}

// ---------- 后端：每个受保护端点必须有口令校验且 403 ----------
test('admin.js 三个超管批量清空端点均强校验口令', () => {
  const src = read('src/routes/admin.js');
  assert.ok(src.includes("require('../services/opPasscode')"), 'admin.js 必须引入口令服务');
  assertGuarded(routeSeg(src, 'delete', '/business-data'), 'DELETE /admin/business-data');
  assertGuarded(routeSeg(src, 'delete', '/imported-orders'), 'DELETE /admin/imported-orders');
  assertGuarded(routeSeg(src, 'delete', '/backups'), 'DELETE /admin/backups');
});

test('order-import-hub.js 删批次/清空全部端点均强校验口令', () => {
  const src = read('src/routes/order-import-hub.js');
  assert.ok(src.includes("require('../services/opPasscode')"));
  assertGuarded(routeSeg(src, 'delete', '/batch/:id'), 'DELETE /order-import-hub/batch/:id');
  assertGuarded(routeSeg(src, 'delete', '/all'), 'DELETE /order-import-hub/all');
});

test('workhours.js 批量删/永久删端点均强校验口令', () => {
  const src = read('src/routes/workhours.js');
  assert.ok(src.includes("require('../services/opPasscode')"));
  assertGuarded(routeSeg(src, 'delete', '/batch'), 'DELETE /workhours/batch');
  assertGuarded(routeSeg(src, 'delete', '/:id/force'), 'DELETE /workhours/:id/force');
});

test('ocean-crab.js 删卡号/删单卡端点强校验口令（清空订单、归档删除除外）', () => {
  const src = read('src/routes/ocean-crab.js');
  assert.ok(src.includes("require('../services/opPasscode')"));
  assertGuarded(routeSeg(src, 'post', '/inventory/batch-delete'), 'POST /ocean-crab/inventory/batch-delete');
  assertGuarded(routeSeg(src, 'delete', '/inventory/:id'), 'DELETE /ocean-crab/inventory/:id');
  // ★ 清空订单、归档删除已改为前端随机4位数字验证（防误触），后端不再有口令强校验
  const ordersSeg = routeSeg(src, 'delete', '/orders');
  assert.doesNotMatch(ordersSeg, /checkOpPasscode/, '清空订单后端不再做口令强校验');
  const arcSeg = routeSeg(src, 'delete', '/archives/:id');
  assert.doesNotMatch(arcSeg, /checkOpPasscode/, '归档删除后端不再做口令强校验');
});

// ---------- 前端：删除交互必须弹口令窗并把 opPassword 传给后端 ----------
test('前端：口令弹窗 + 提交 opPassword 已接入所有高危删除交互', () => {
  const clean = (s) => s.replace(/\/\/[^\n]*/g, '');

  const wh = clean(read('public/js/workhours.js'));
  assert.match(wh, /ERP\.promptPassword\('批量删除工时 · 口令确认'\)/, '批量删工时应弹口令窗');
  assert.match(wh, /API\.del\('\/workhours\/batch', \{ ids, warehouse: state\.warehouse, opPassword: pwd \}\)/, '批量删应提交 opPassword');
  assert.match(wh, /ERP\.promptPassword\('永久删除工时 · 口令确认'\)/, '永久删工时应弹口令窗');
  assert.match(wh, /API\.req\('DELETE', '\/workhours\/' \+ id \+ '\/force', \{ opPassword: pwd \}\)/, '永久删应提交 opPassword');
  assert.match(wh, /async function onBodyClick\(e\)/, 'onBodyClick 必须是 async（含 await 口令弹窗）');

  const oih = clean(read('public/js/order-import-hub.js'));
  assert.match(oih, /function askOpPwd\(title\)/, '订单导入模块应有统一口令弹窗 helper');
  assert.match(oih, /askOpPwd\('删除导入批次 · 口令确认'\)/, '删批次应弹口令窗');
  assert.match(oih, /\/batch\/' \+ btn\.dataset\.id, \{ opPassword: pwd \}/, '删批次应提交 opPassword');
  assert.match(oih, /askOpPwd\('清空全部导入数据 · 口令确认'\)/, '清空全部应弹口令窗');
  assert.match(oih, /API\.del\(API_BASE \+ '\/all', \{ opPassword: pwd \}\)/, '清空全部应提交 opPassword');

  const oc = clean(read('public/js/ocean-crab.js'));
  assert.match(oc, /function askOpPwd\(title\)/, '蟹卡模块应有统一口令弹窗 helper');
  assert.match(oc, /askOpPwd\('删除卡号 · 口令确认'\)/, '删卡号应弹口令窗');
  assert.match(oc, /\/inventory\/batch-delete', \{ ids, opPassword: pwd \}/, '删卡号应提交 opPassword');
  // ★ 清空订单、归档删除改为前端随机4位数字验证，不再用口令
  assert.match(oc, /ERP\.promptNumericCode\('清空未归档订单 · 随机数字验证'/, '清空订单应弹随机4位验证');
  assert.match(oc, /window\.API\.del\('\/ocean-crab\/orders', \{ scope: 'pending' \}\)/, '清空订单不再提交 opPassword');
  assert.match(oc, /ERP\.promptNumericCode\('删除归档 · 随机数字验证'/, '删归档应弹随机4位验证');
  assert.match(oc, /window\.API\.del\('\/ocean-crab\/archives\/' \+ id\)/, '删归档不再提交 opPassword');
});

test('前端：指定功能统一用随机4位数字验证（4 个删除 + 3 个清空）', () => {
  const clean = (s) => s.replace(/\/\/[^\n]*/g, '');
  // core.js 提供统一组件
  const core = clean(read('public/js/core.js'));
  assert.match(core, /function promptNumericCode\(title, desc\)/, 'core.js 提供随机4位验证组件');
  assert.match(core, /Math\.floor\(1000 \+ Math\.random\(\) \* 9000\)/, '生成 1000~9999 随机码');
  assert.match(core, /root\.ERP\.promptNumericCode = promptNumericCode/, '导出到 ERP');
  // 4 个删除功能
  const shops = clean(read('public/js/shops.js'));
  assert.match(shops, /ERP\.promptNumericCode\('删除店铺 · 随机数字验证'/, '店铺管理删除');
  const sima = clean(read('public/js/sima-jd.js'));
  assert.match(sima, /ERP\.promptNumericCode\('删除归档 · 随机数字验证'/, '西玛京东归档删除');
  const st = clean(read('public/js/stocktake.js'));
  assert.match(st, /ERP\.promptNumericCode\('删除归档 · 随机数字验证'/, '盘点单归档删除');
  const oc = clean(read('public/js/ocean-crab.js'));
  assert.match(oc, /ERP\.promptNumericCode\('删除归档 · 随机数字验证'/, '蟹卡归档删除');
  // 2 个「清空未归档数据」功能（盘点单清空按 2026-11-26 最新口径：未打印=仅 confirm；已打印=强制归档+confirm；不再走 promptNumericCode）
  assert.match(sima, /ERP\.promptNumericCode\('清空当前数据 · 随机数字验证'/, '西玛京东清空');
  assert.match(oc, /ERP\.promptNumericCode\('清空未归档订单 · 随机数字验证'/, '蟹卡清空未归档订单');
});

test('口令服务单一来源仍回退 BEST，且口令不写入审计/日志', () => {
  const svc = read('src/services/opPasscode.js');
  // ★ 2026-11-28 第三批：改为「显式配置优先、非生产回退 BEST、生产缺失即 FATAL」。
  //   这里断言常量仍以 BEST 作为非生产回退值（不直接匹配 `process.env.X || 'BEST'` 字面量）。
  assert.match(svc, /CONFIGURED \|\| 'BEST'/, '非生产环境仍回退 BEST');
  assert.match(svc, /ERP_OP_PASSCODE/, '必须从环境变量读取口令');
  assert.match(svc, /isProduction\(\)/, '生产环境必须显式配置口令（缺失即 FATAL）');
  assert.match(svc, /不记录进审计日志/);
});
