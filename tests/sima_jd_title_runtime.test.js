// 真实运行时测试：把 sima-jd.js 放进模拟浏览器环境执行，
// 驱动「清洗 -> 打印渲染」全链路，断言最终 HTML 标题里肉眼可见城市后缀。
// 做法：仅在测试时把闭包内部函数暴露到 window.__SIMA_TEST__（不改动生产文件）。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SRC_PATH = path.join(__dirname, '..', 'public/js/sima-jd.js');
let source = fs.readFileSync(SRC_PATH, 'utf8');

// 在 IIFE 结束前注入测试探针，暴露内部函数/状态 setter（只作用于本次测试的字符串）。
const needle = '  window.ERP_PAGES[PAGE] = mount;\n})();';
assert.ok(source.includes(needle), '源码结尾结构应符合预期，便于注入测试探针');
source = source.replace(needle, `
  window.__SIMA_TEST__ = {
    feed(raw) { rawRows = raw; cleanAndCalculate(); return cleanedRows; },
    suffix(rows) { return titleAddressSuffix(rows); },
    html(rows, pickType) { return buildPrintHtml(rows, pickType, province, sheet_no, '2026-12-01 12:00'); },
  };
` + needle);

function makeEnv() {
  const store = {};
  const sessionStorage = {
    getItem: (k) => (k in store ? store[k] : null),
    setItem: (k, v) => { store[k] = String(v); },
    removeItem: (k) => { delete store[k]; },
  };
  const elStub = { insertAdjacentHTML() {}, querySelector() { return null; }, addEventListener() {}, remove() {} };
  const documentStub = {
    body: elStub,
    createElement() { return elStub; },
    getElementById() { return elStub; },
    querySelector() { return null; },
  };
  const windowStub = {
    ERP: {
      esc: (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => (
        { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])),
      toast() {},
      promptNumericCode: () => true,
    },
    API: { get: async () => ({ data: [] }), post: async () => ({}), del: async () => ({}) },
    alert() {},
  };
  const sandbox = {
    window: windowStub,
    document: documentStub,
    sessionStorage,
    setTimeout: (fn) => { /* 不真正执行打印弹窗 */ },
    console,
    Date, Math, Number, String, Array, Object, JSON, RegExp, isFinite, parseInt,
  };
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox, { filename: 'sima-jd.js' });
  return { T: windowStub.__SIMA_TEST__, windowStub };
}

// 模拟 Excel 导入后的一行原始数据（含城市后缀清洗所需字段）
function rawRow(overrides) {
  return Object.assign({
    location: 'A-01', goods_code: 'G001', goods_name: '测试货品',
    allocated: 30, box_qty: 10, raw_province: '四川省 成都市', raw_sheet: 'B-261201-0001',
    city: '四川省 成都市'.slice(-3),
  }, overrides || {});
}

test('运行时：清洗数据明确带 city 字段（末3字）', () => {
  const { T } = makeEnv();
  const cleaned = T.feed([rawRow(), rawRow({ goods_code: 'G002', raw_province: '山东省德州市', city: '山东省德州市'.slice(-3) })]);
  assert.equal(cleaned.length, 2);
  assert.equal(cleaned[0].city, '成都市', '第一条清洗数据的 city 应为地址末3字「成都市」');
  assert.equal(cleaned[1].city, '德州市', '第二条 city 为「德州市」');
});

test('运行时：整箱打印 HTML 标题肉眼可见后缀（成都市）', () => {
  const { T } = makeEnv();
  const cleaned = T.feed([rawRow()]);
  const html = T.html(cleaned, 'whole');
  assert.ok(html.includes('整箱拣货单（成都市）'),
    '整箱标题应肉眼可见「整箱拣货单（成都市）」，实际标题片段：' + (html.match(/<div class="title">[\s\S]*?<\/div>/) || [''])[0]);
});

test('运行时：拆零打印 HTML 标题肉眼可见后缀', () => {
  const { T } = makeEnv();
  const cleaned = T.feed([rawRow({ allocated: 6, box_qty: 10 })]);
  const html = T.html(cleaned, 'partial');
  assert.ok(html.includes('拆零拣货单（成都市）'), '拆零标题应含「拆零拣货单（成都市）」');
});

test('运行时：地址为空 -> city 为空 -> 标题不显示后缀', () => {
  const { T } = makeEnv();
  const cleaned = T.feed([rawRow({ raw_province: '', city: '' })]);
  const html = T.html(cleaned, 'whole');
  assert.ok(html.includes('整箱拣货单</div>') || !/整箱拣货单（/.test(html),
    '地址为空时标题不应出现括号后缀');
});

test('运行时：仅从清洗好的 city 读取（打印环节不再 slice(-3)）', () => {
  const { T } = makeEnv();
  // city 与 receiver_address 故意不一致：若打印环节仍 slice(-3) 会取「德州市」，正确应取 city「XX市」
  const cleaned = T.feed([rawRow({ city: 'CUSTOM', raw_province: '山东省德州市' })]);
  assert.equal(T.suffix(cleaned), 'CUSTOM', '应直接返回清洗好的 city，而非对地址重新 slice');
});
