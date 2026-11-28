// 盘点录入服务单测：行指纹匹配 / 批次合并 / 未打印数据抵消
const test = require('node:test');
const assert = require('node:assert/strict');
const svc = require('../src/services/stocktakeEntry');

const row = (loc, code, avail, actual) => ({
  location: loc, goods_code: code, goods_barcode: '', goods_name: '货',
  prod_date: '', expire_date: '2027-01-01', stock_qty: 100, avail_qty: avail,
  actual_qty: actual,
});

test('rowKey 用身份字段（不含实盘数）生成稳定指纹', () => {
  const a = row('JX-01', 'A1', 10, 8);
  const b = row('JX-01', 'A1', 10, 99); // 实盘不同，身份一致
  assert.equal(svc.rowKey(a), svc.rowKey(b));
  const c = row('JX-02', 'A1', 10, 8); // 库位不同
  assert.notEqual(svc.rowKey(a), svc.rowKey(c));
});

test('mergeSubmission 按行指纹写回实盘数（不按数组下标，防串位）', () => {
  const base = [row('JX-01', 'A1', 10, ''), row('CC-02', 'B1', 20, ''), row('JX-03', 'C1', 30, '')];
  // 只提交第2、3行的实盘（乱序提交也能正确落位）
  const submitted = [row('JX-03', 'C1', 30, 28), row('CC-02', 'B1', 20, 18)];
  const merged = svc.mergeSubmission(base, submitted);
  assert.equal(merged[0].actual_qty, '', '未提交行保持空');
  assert.equal(merged[1].actual_qty, 18, 'B1 落到正确行');
  assert.equal(merged[2].actual_qty, 28, 'C1 落到正确行');
});

test('mergeSubmission 重复行按出现顺序抵消（不串位）', () => {
  const base = [row('JX-01', 'A1', 10, ''), row('JX-01', 'A1', 10, '')];
  const submitted = [row('JX-01', 'A1', 10, 7)]; // 只填第一行
  const merged = svc.mergeSubmission(base, submitted);
  assert.equal(merged[0].actual_qty, 7);
  assert.equal(merged[1].actual_qty, '');
});

test('★ 2026-11-28：mergeSubmission 持久化 date_edits（日期修改随录入保存）', () => {
  const base = [row('JX-01', 'A1', 10, ''), row('CC-02', 'B1', 20, '')];
  const submitted = [
    { ...row('JX-01', 'A1', 10, 9), date_edits: { prod_date: '2026-05-05', shelf: '12月' } },
  ];
  const merged = svc.mergeSubmission(base, submitted);
  assert.equal(merged[0].actual_qty, 9);
  assert.deepEqual(merged[0].date_edits, { prod_date: '2026-05-05', shelf: '12月' }, '日期修改被保存');
  assert.equal(merged[0].prod_date, base[0].prod_date, '原始身份字段不变（行指纹仍按原值匹配）');
  assert.equal(merged[1].date_edits, undefined, '未提交行无 date_edits');
  // 用户清空修改 → date_edits 被删除，恢复原始日期
  const submitted2 = [{ ...row('JX-01', 'A1', 10, 9), date_edits: {} }];
  const merged2 = svc.mergeSubmission(base, submitted2);
  assert.equal(merged2[0].date_edits, undefined, '空 date_edits 被清除');
});

test('★ 2026-11-28：mergeSubmission 手工补录行按 manual_id 更新且置顶', () => {
  const base = [row('JX-01', 'A1', 10, '')];
  const submitted = [
    { ...row('JX-01', 'A1', 10, 9) },
    { is_manual: true, manual_id: 'manual_1', goods_code: 'NEW1', goods_name: '盘盈货', avail_qty: 0, actual_qty: 5 },
  ];
  const merged = svc.mergeSubmission(base, submitted);
  assert.equal(merged.length, 2);
  assert.equal(merged[0].is_manual, true, '手工行置顶');
  assert.equal(merged[0].goods_code, 'NEW1');
  assert.equal(merged[1].goods_code, 'A1', '普通行在后');
  // 再次提交同一 manual_id → 更新不重复
  const submitted2 = [{ is_manual: true, manual_id: 'manual_1', goods_code: 'NEW1',
    goods_name: '盘盈货改', avail_qty: 0, actual_qty: 6 }];
  const merged2 = svc.mergeSubmission(merged, submitted2);
  assert.equal(merged2.length, 2, '不重复添加');
  assert.equal(merged2[0].goods_name, '盘盈货改', '原行更新');
  assert.equal(merged2[0].actual_qty, 6);
});

test('unprintedRows 抵消被批次覆盖的行，剩余为未打印数据', () => {
  const arc = [row('JX-01', 'A1', 10), row('CC-02', 'B1', 20), row('JX-03', 'C1', 30)];
  const batch1 = [row('JX-01', 'A1', 10)];
  const batch2 = [row('CC-02', 'B1', 20)];
  const left = svc.unprintedRows(arc, [batch1, batch2]);
  assert.equal(left.length, 1);
  assert.equal(left[0].goods_code, 'C1');
});
