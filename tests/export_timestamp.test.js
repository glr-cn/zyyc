'use strict';
// 所有导出文件名加时间戳 YYMMDDHHMMSS（12位，精确到秒）：
//   1) core.js 提供 stamp() / stampedName()，格式与幂等性；
//   2) API.download 统一给文件名加时间戳（覆盖前后端两种命名来源）；
//   3) 不经 API.download 的导出点（dashboard XLSX.writeFile、orders-module 地区看板、
//      core.downloadBlob、dashboard/order-import-hub 图片）均加时间戳。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');

test('core.js stamp() 生成 12 位 YYMMDDHHMMSS，stampedName 插在扩展名前且幂等', () => {
  const sandbox = { window: {}, document: {}, navigator: {}, setTimeout, clearTimeout };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(path.join(root, 'public/js/core.js'), 'utf8'), sandbox);
  const ERP = sandbox.window.ERP;
  assert.equal(typeof ERP.stamp, 'function', '应有 stamp()');
  assert.equal(typeof ERP.stampedName, 'function', '应有 stampedName()');
  assert.match(ERP.stamp(), /^\d{12}$/, '时间戳应为 12 位');
  assert.match(ERP.stampedName('订单查询.xlsx'), /^订单查询_\d{12}\.xlsx$/, '时间戳应在扩展名前');
  assert.match(ERP.stampedName('a.b.xlsx'), /^a\.b_\d{12}\.xlsx$/, '多扩展名只在最后插入');
  // 幂等：名字里已有 12 位数字不再重复
  assert.equal(ERP.stampedName('订单_261124162645.xlsx'), '订单_261124162645.xlsx');
});

test('API.download 统一调用 ERP.stampedName 给所有导出加时间戳', () => {
  const api = fs.readFileSync(path.join(root, 'public/js/api.js'), 'utf8');
  assert.ok(api.includes('ERP.stampedName(name)'), 'API.download 应统一加时间戳');
  assert.ok(api.includes('stampedName 幂等'), '应说明幂等语义');
});

test('不经 API.download 的导出点均加时间戳', () => {
  const dash = fs.readFileSync(path.join(root, 'public/js/dashboard.js'), 'utf8');
  assert.ok(dash.includes("ERP.stamp()"), '看板 XLSX.writeFile 应加时间戳');
  assert.ok(dash.includes('ERP.stampedName'), '看板图片导出应加时间戳');
  const om = fs.readFileSync(path.join(root, 'public/js/orders-module.js'), 'utf8');
  assert.ok(om.includes('ERP.stampedName'), '地区看板导出应加时间戳');
  const oih = fs.readFileSync(path.join(root, 'public/js/order-import-hub.js'), 'utf8');
  assert.ok(oih.includes('ERP.stampedName'), '订单导入图片导出应加时间戳');
  const core = fs.readFileSync(path.join(root, 'public/js/core.js'), 'utf8');
  assert.ok(core.includes('stampedName(fileName)'), 'downloadBlob 兜底应加时间戳');
});

test('app.html 核心脚本 core.js/api.js 版本已升', () => {
  const html = fs.readFileSync(path.join(root, 'public/app.html'), 'utf8');
  assert.ok(html.includes('js/core.js?v=17'), 'core.js 应升到 v=17');
  assert.ok(html.includes('js/api.js?v=11'), 'api.js 应升到 v=11');
});
