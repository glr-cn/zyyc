/* 运行时测试：直接执行 sima-jd.js 真实函数，验证打印标题地址后缀肉眼可见。
   运行：node tests/sima_jd_print_title_runtime.test.js
   （node --test 在 Windows 沙箱 spawn EPERM，故直接执行） */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SRC = path.join(__dirname, '..', 'public', 'js', 'sima-jd.js');
let code = fs.readFileSync(SRC, 'utf8').replace(/^\uFEFF/, '');

// 在 IIFE 结束前注入探针，暴露闭包内真实函数与数据设置器
const hook = `
  if (typeof globalThis.__SIMA_TEST_HOOK__ === 'function') {
    globalThis.__SIMA_TEST_HOOK__({
      buildPrintHtml: buildPrintHtml,
      titleAddressSuffix: titleAddressSuffix,
      setData: function (raw, cleaned, prov) {
        rawRows = raw || []; cleanedRows = cleaned || []; province = prov || '';
      },
      getFiltered: function () { return filteredRows(); },
      setFilter: function (t) { filterType = t; }
    });
  }
`;
const idx = code.lastIndexOf('})();');
if (idx === -1) throw new Error('cannot find IIFE end');
code = code.slice(0, idx) + hook + code.slice(idx);

let passed = 0, failed = 0;
function assert(cond, msg) {
  if (cond) { passed++; console.log('  PASS ' + msg); }
  else { failed++; console.log('  FAIL ' + msg); }
}

// --- mock 浏览器环境 ---
const logs = [];
const sandbox = {
  console: { log: (...a) => logs.push(a.join(' ')), warn: () => {}, error: () => {} },
  sessionStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
  setTimeout: (fn) => fn(),
  Date: Date,
};
sandbox.window = {
  API: { get: async () => ({ data: [] }), post: async () => ({}), del: async () => ({}), upload: async () => ({}) },
  ERP: {
    esc: (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])),
    toast: () => {}, ensureXlsx: async () => {},
  },
  ERP_PAGES: {},
};
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
vm.runInContext(code, sandbox);

let api;
sandbox.__SIMA_TEST_HOOK__ = (h) => { api = h; };
// 重新执行以触发 hook（hook 在 IIFE 内读取 globalThis.__SIMA_TEST_HOOK__）
vm.runInContext(code, sandbox);
if (!api) { console.error('probe hook not installed'); process.exit(1); }

const baseRow = (over) => Object.assign({
  location: 'A-01', goods_code: 'SKU001', goods_name: '测试货品',
  allocated: 26, box_qty: 10, whole_boxes: 2, partial_qty: 6,
  city: '', receiver_address: '', raw_province: '',
}, over || {});

console.log('\n[测试1] 数据源 rows 里带 city=成都市 → 标题必须含「整箱拣货单（成都市）」');
api.setData([], [{ ...baseRow({ city: '成都市' }) }], '');
let html = api.buildPrintHtml([{ ...baseRow({ city: '成都市' }) }], 'whole', '整箱拣货单', 'B-001', '2026-12-01 12:00');
assert(/整箱拣货单（成都市）/.test(html), '整箱标题含后缀（成都市）');

console.log('\n[测试2] 无 city 但有 raw_province=四川省 成都市 → slice(-3) 现场截取');
api.setData([{ ...baseRow({ raw_province: '四川省 成都市' }) }], [], '');
html = api.buildPrintHtml([{ ...baseRow() }], 'whole', '整箱拣货单', 'B-002', '2026-12-01 12:00');
assert(/整箱拣货单（成都市）/.test(html), 'raw_province 现场 slice(-3) → 成都市');

console.log('\n[测试3] rows/cleaned/raw 全空，仅 provinceLabel=西安市 → 兜底生效');
api.setData([], [], '');
html = api.buildPrintHtml([{ ...baseRow() }], 'partial', '西安市', 'B-003', '2026-12-01 12:00');
assert(/拆零拣货单（西安市）/.test(html), 'provinceLabel 兜底 → 西安市');

console.log('\n[测试4] 打印数据第一行日志确实打印了');
assert(logs.some((l) => l.indexOf('打印数据第一行') !== -1), 'console.log 第一行日志存在');
assert(logs.some((l) => l.indexOf('后缀返回值') !== -1), 'console.log 后缀返回值日志存在');

console.log('\n[测试5] slice(-3) 语义：山东省德州市 → 德州市');
api.setData([{ ...baseRow({ raw_province: '山东省德州市' }) }], [], '');
assert(api.titleAddressSuffix([]) === '德州市', 'slice(-3) 返回德州市');

console.log('\n结果: ' + passed + ' PASS / ' + failed + ' FAIL');
process.exit(failed ? 1 : 0);
