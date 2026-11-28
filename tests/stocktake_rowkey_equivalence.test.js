// 第三批前置等价测试：证明行指纹 rowFp / rowKey 新旧实现 100% 等价
//   [Step A] 抽离前即可全绿：旧 route.rowFp（本地冻结副本） === 旧 service.rowKey（本地冻结副本）
//   [Step B] 抽离前预期红：新 src/utils/stocktake.js 尚不存在；抽离后必须全绿
// 说明：两个旧实现均为本地字面量副本，抽离后仍作为永久对照，不随生产代码变化。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');

// ---- 冻结副本 A：src/routes/stocktakes.js:38-42 ----
function oldRowFp(r) {
  return ['location', 'goods_code', 'goods_barcode', 'goods_name', 'prod_date', 'expire_date', 'stock_qty', 'avail_qty']
    .map((k) => String(r && r[k] != null ? r[k] : '').trim())
    .join('\u0001');
}

// ---- 冻结副本 B：src/services/stocktakeEntry.js:8-14 ----
const IDENTITY_FIELDS = ['location', 'goods_code', 'goods_barcode', 'goods_name', 'prod_date', 'expire_date', 'stock_qty', 'avail_qty'];
function oldRowKey(r) {
  return IDENTITY_FIELDS
    .map((k) => String(r && r[k] != null ? r[k] : '').trim())
    .join('\u0001');
}

const fixtures = [
  { name: '空对象 {}', value: {} },
  { name: '整行 null', value: null },
  { name: '整行 undefined', value: undefined },
  { name: '字段 null/undefined/空串', value: { location: '', goods_code: null, goods_name: undefined } },
  { name: '数字 0 与 false', value: { stock_qty: 0, avail_qty: false } },
  { name: 'NaN', value: { stock_qty: NaN } },
  { name: 'BigInt', value: { stock_qty: 10n } },
  { name: '首尾空格 trim', value: { goods_name: '  苹果  ', location: '  A1  ' } },
  { name: '全角空格 U+3000', value: { goods_name: '\u3000苹果\u3000' } },
  { name: '特殊字符 &<>"\'', value: { goods_name: '&<>"\'', location: 'A&B<C>"D\'E' } },
  { name: '多字节/emoji', value: { goods_name: '库位🅰️', goods_code: '中文编码' } },
  { name: '分隔符注入 \\u0001', value: { goods_name: 'a\u0001b' } },
  { name: '继承属性（原型链）', value: Object.create({ location: 'A', goods_code: 'INHERIT' }) },
  { name: '非法日历日期字符串（原样进 key）', value: { prod_date: '2026-02-30', expire_date: '2024-02-29' } },
  { name: '全字段齐备', value: {
    location: 'A-01', goods_code: 'G001', goods_barcode: '6901234567890',
    goods_name: '测试商品', prod_date: '2026-01-01', expire_date: '2027-01-01',
    stock_qty: 12, avail_qty: 10,
  } },
];

// ============ Step A：抽离前必须全绿 ============
test('[Step A] 旧 route.rowFp 与旧 service.rowKey 逐用例完全等价', () => {
  for (const f of fixtures) {
    assert.strictEqual(oldRowFp(f.value), oldRowKey(f.value), f.name);
  }
});

test('[Step A] 不同属性顺序 → 同一指纹（固定字段序生效）', () => {
  const a = { location: 'A', goods_code: 'G', goods_name: 'N' };
  const b = { goods_name: 'N', goods_code: 'G', location: 'A' };
  assert.strictEqual(oldRowFp(a), oldRowFp(b));
  assert.strictEqual(oldRowKey(a), oldRowKey(b));
});

test('[Step A] 数字 0 与字符串 "0" 同指纹；trim 前后同指纹', () => {
  assert.strictEqual(oldRowFp({ stock_qty: 0 }), oldRowFp({ stock_qty: '0' }));
  assert.strictEqual(oldRowFp({ goods_name: '  苹果  ' }), oldRowFp({ goods_name: '苹果' }));
  assert.strictEqual(oldRowKey({ goods_name: '  苹果  ' }), oldRowKey({ goods_name: '苹果' }));
});

test('[Step A] 当前 service 导出的 IDENTITY_FIELDS 与冻结副本一致', () => {
  const svc = require('../src/services/stocktakeEntry');
  assert.deepEqual(svc.IDENTITY_FIELDS, IDENTITY_FIELDS);
});

test('[Step A] buildIndex 对重复行按出现顺序入队（既有行为基线）', () => {
  const svc = require('../src/services/stocktakeEntry');
  const row = { location: 'A', goods_code: 'G' };
  const idx = svc.buildIndex([row, { ...row }, { goods_code: 'OTHER' }, { ...row }]);
  assert.equal(idx.get(oldRowKey(row)).length, 3);
  assert.deepEqual(idx.get(oldRowKey(row)).sort((a, b) => a - b), [0, 1, 3]);
});

// ============ Step B：抽离前预期红，抽离后必须全绿 ============
test('[Step B] 新 utils.rowKey 与两个冻结旧实现逐用例完全等价', () => {
  let core;
  try {
    core = require('../src/utils/stocktake');
  } catch (e) {
    assert.fail('src/utils/stocktake.js 尚不存在或不可加载（预期红）: ' + e.message);
  }
  assert.equal(typeof core.rowKey, 'function', 'utils 应导出 rowKey');
  assert.deepEqual(core.IDENTITY_FIELDS, IDENTITY_FIELDS, 'utils 应导出同值 IDENTITY_FIELDS');
  for (const f of fixtures) {
    assert.strictEqual(core.rowKey(f.value), oldRowKey(f.value), 'vs service 旧实现: ' + f.name);
    assert.strictEqual(core.rowKey(f.value), oldRowFp(f.value), 'vs route 旧实现: ' + f.name);
  }
});

test('[Step B] 新 utils.buildIndex 与当前 service.buildIndex 行为等价', () => {
  let core;
  try { core = require('../src/utils/stocktake'); }
  catch (e) { assert.fail('src/utils/stocktake.js 尚不存在（预期红）: ' + e.message); }
  const svc = require('../src/services/stocktakeEntry');
  const rows = [{ location: 'A' }, {}, null, { location: 'A' }, { goods_code: 'G' }];
  const a = core.buildIndex(rows);
  const b = svc.buildIndex(rows);
  assert.deepEqual([...a.keys()], [...b.keys()]);
  for (const k of a.keys()) assert.deepEqual(a.get(k), b.get(k));
});

test('[Step B] route.rowFp 已改为薄包装调用 utils.rowKey', () => {
  const src = fs.readFileSync(path.join(root, 'src/routes/stocktakes.js'), 'utf8');
  assert.match(src, /require\(['"]\.\.\/utils\/stocktake['"]\)/, 'route 应引用公共 utils');
  assert.match(src, /function rowFp\(r\)\s*\{\s*return rowKey\(r\);?\s*\}/, 'rowFp 应为薄包装');
});

test('[Step B] service.rowKey / buildIndex 已改为薄包装且导出结构不变', () => {
  const src = fs.readFileSync(path.join(root, 'src/services/stocktakeEntry.js'), 'utf8');
  assert.match(src, /require\(['"]\.\.\/utils\/stocktake['"]\)/, 'service 应引用公共 utils');
  const svc = require('../src/services/stocktakeEntry');
  for (const k of ['IDENTITY_FIELDS', 'rowKey', 'buildIndex', 'mergeSubmission', 'unprintedRows', 'assignRowsToLastBatch']) {
    assert.ok(svc[k] !== undefined, '导出符号必须保留: ' + k);
  }
});
