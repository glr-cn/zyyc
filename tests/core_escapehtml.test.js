// 第三批前端前置测试：ERP.escapeHtml 纯别名 + 3 个内联文件委托改造
//   [Step A] core.js 尚未加别名 → 预期红；[Step B] 改造后全绿
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const coreCode = fs.readFileSync(path.join(root, 'public', 'js', 'core.js'), 'utf8');

function loadCore() {
  const win = {
    navigator: { clipboard: { write: async () => {} } },
    ClipboardItem: class {},
    URL: { createObjectURL: () => 'blob:stub', revokeObjectURL: () => {} },
    document: { createElement: () => ({ click() {}, remove() {}, style: {} }), body: { appendChild() {} } },
  };
  vm.runInNewContext(coreCode, { window: win, globalThis: win, URL: win.URL, document: win.document, setTimeout });
  return win;
}

// 冻结副本：3 个文件改造前的纯内联实现（彼此逐字等价）
function oldInlineEscape(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}

const cases = [
  null, undefined, '', 0, false, NaN,
  '  苹果  ', '\u3000苹果\u3000', '&<>"\'', '库位🅰️',
  'a\nb\tc', '<script>alert(1)</script>',
];

test('[Step B] core.js 暴露 ERP.escapeHtml 且与 ERP.esc 为同一函数', () => {
  const w = loadCore();
  assert.equal(typeof w.ERP.escapeHtml, 'function', 'ERP.escapeHtml 尚不存在（预期红）');
  assert.strictEqual(w.ERP.escapeHtml, w.ERP.esc, 'escapeHtml 必须是 esc 的纯别名');
});

test('[Step B] ERP.escapeHtml 与旧内联实现逐用例完全等价', () => {
  const w = loadCore();
  assert.equal(typeof w.ERP.escapeHtml, 'function', 'ERP.escapeHtml 尚不存在（预期红）');
  for (const c of cases) {
    assert.strictEqual(w.ERP.escapeHtml(c), oldInlineEscape(c), '输入: ' + String(c));
  }
});

const targets = [
  'public/js/ocean-crab.js',
  'public/js/stocktake-archive.js',
  'public/js/tools-split-no.js',
];

test('[Step B] 3 个文件已委托 window.ERP.escapeHtml 且保留等价 fallback', () => {
  for (const rel of targets) {
    const src = fs.readFileSync(path.join(root, rel), 'utf8');
    assert.match(src, /window\.ERP\.escapeHtml/, rel + ' 应委托 window.ERP.escapeHtml');
    assert.match(src, /String\(s == null \? '' : s\)\.replace\(\/\[&<>"'\]\/g/, rel + ' 应保留等价 fallback');
  }
});

test('[Step B] 独立页面 label-designer/index.html 保持原样（不被误改）', () => {
  const src = fs.readFileSync(path.join(root, 'public/label-designer/index.html'), 'utf8');
  assert.doesNotMatch(src, /ERP\.escapeHtml|ERP\.esc/, '独立页面不应引入 core 依赖');
});

test('[Step B] app.html 与 _page_loader.js 版本号已升级', () => {
  const html = fs.readFileSync(path.join(root, 'public/app.html'), 'utf8');
  // ★ 2026-11-28：版本号是单调递增的「下限」而非精确值——后续迭代会把
  //   core.js 升到 v=18、_page_loader.js 升到 v=40（当前实际值）。
  //   原断言写死 v=38 导致升级后误报，改为解析数字并要求 >= 下限，语义不变。
  const coreV = Number((html.match(/js\/core\.js\?v=(\d+)/) || [])[1] || 0);
  const loaderV = Number((html.match(/js\/_page_loader\.js\?v=(\d+)/) || [])[1] || 0);
  assert.ok(coreV >= 18, 'core.js 应 >= v=18，当前 v=' + coreV);
  assert.ok(loaderV >= 38, '_page_loader.js 应 >= v=38，当前 v=' + loaderV);
  const loader = fs.readFileSync(path.join(root, 'public/js/_page_loader.js'), 'utf8');
  const bv = Number((loader.match(/BUILD_VERSION = 'v=(\d+)'/) || [])[1] || 0);
  assert.ok(bv >= 210, 'BUILD_VERSION 应 >= v=210，当前 v=' + bv);
});
