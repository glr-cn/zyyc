// core.js 跨浏览器图片剪贴板工具（Mac Safari 手势兼容）单元测试
// 用 vm 加载 core.js，注入 window/navigator/ClipboardItem 桩
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const code = fs.readFileSync(path.join(root, 'public', 'js', 'core.js'), 'utf8');

function loadCore({ writeImpl } = {}) {
  const win = {
    navigator: {
      clipboard: {
        write: writeImpl || (async () => {}),
      },
    },
    ClipboardItem: class ClipboardItem {
      constructor(items) { this.items = items; }
    },
    URL: { createObjectURL: () => 'blob:stub', revokeObjectURL: () => {} },
    document: { createElement: () => ({ click() {}, remove() {}, style: {} }), body: { appendChild() {} } },
  };
  vm.runInNewContext(code, {
    window: win, globalThis: win, URL: win.URL, document: win.document, setTimeout,
  });
  return win;
}
const png = { type: 'image/png', size: 123 };

test('core.js：基础工具 esc/fmt/today 仍正常（无回归）', () => {
  const w = loadCore();
  assert.equal(w.ERP.esc('<a href="x">&\''), '&lt;a href=&quot;x&quot;&gt;&amp;&#39;');
  assert.equal(w.ERP.fmt(1.23456), '1.235');
  assert.equal(w.ERP.fmt(2, 1), '2.0');
  assert.match(w.ERP.today(), /^\d{4}-\d{2}-\d{2}$/);
});

test('writeImageToClipboard：成功返回 ok', async () => {
  let received;
  const w = loadCore({ writeImpl: async (items) => { received = items; } });
  const r = await w.ERP.writeImageToClipboard(png);
  assert.equal(r.ok, true);
  assert.equal(r.reason, 'ok');
  assert.equal(received.length, 1);
  assert.equal(received[0].items['image/png'], png);
});

test('writeImageToClipboard：NotAllowedError 识别为 not-allowed（Mac 手势失效）', async () => {
  const err = new Error('denied'); err.name = 'NotAllowedError';
  const w = loadCore({ writeImpl: async () => { throw err; } });
  const r = await w.ERP.writeImageToClipboard(png);
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'not-allowed');
});

test('writeImageToClipboard：API 不存在返回 unsupported（触发降级下载）', async () => {
  const w = loadCore();
  w.navigator.clipboard = null;
  const r = await w.ERP.writeImageToClipboard(png);
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'unsupported');
});

test('writeImageInGesture：同步发出 clipboard.write（第二次点击用）', async () => {
  let calls = 0;
  const w = loadCore({ writeImpl: async () => { calls++; } });
  const p = w.ERP.writeImageInGesture(png);
  assert.equal(calls, 1, '必须在调用瞬间即发出，不能延迟到 await 之后');
  await p;
});

test('downloadBlob：创建 a[download] 并触发 click', () => {
  let clicked = false, downloaded = null;
  const w = loadCore();
  w.document.createElement = () => ({
    set download(v) { downloaded = v; },
    click() { clicked = true; },
    remove() {},
    style: {},
  });
  w.ERP.downloadBlob(png, 'test.png');
  assert.equal(clicked, true);
  // ★ 2026-11-24：所有导出（含 downloadBlob）文件名统一带时间戳 YYMMDDHHMMSS
  assert.match(downloaded, /^test_\d{12}\.png$/, '下载文件名应带 12 位时间戳');
});
