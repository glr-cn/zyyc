'use strict';
// 2026-11-25 盘点单三项新需求：
//   1) 多次打印全记录批次 + 录入时同一行只归最后打印它的批次
//   2) 归档记录按日期/客户名称筛选
//   3) 归档备注字段 + 保存端点 + 分配列
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const root = path.join(__dirname, '..');
const entry = require('../src/services/stocktakeEntry');

const row = (code) => ({
  location: 'JX-01', goods_code: code, goods_barcode: 'B' + code, goods_name: '货' + code,
  purpose: '拣选库位', stock_qty: 5, avail_qty: 5, prod_date: '2026-01-01', expire_date: '2027-01-01',
});

// ---------- 1. assignRowsToLastBatch ----------
test('assignRowsToLastBatch：同一行出现在多个批次 → 只保留在最后的批次', () => {
  const batches = [
    { batch_id: 1, rows: [row('A'), row('B')] },
    { batch_id: 2, rows: [row('B'), row('C')] },
    { batch_id: 3, rows: [row('C')] },
  ];
  const out = entry.assignRowsToLastBatch(batches);
  assert.deepEqual(out.map((b) => b.rows.map((r) => r.goods_code)), [['A'], ['B'], ['C']],
    'A 只在批次1、B 归最后批次2、C 归最后批次3');
});

test('assignRowsToLastBatch：同批内重复身份行用出现序号区分，各自独立归属', () => {
  const batches = [
    { batch_id: 1, rows: [row('X'), row('X')] },  // 两条完全相同的行
    { batch_id: 2, rows: [row('X')] },            // 后来只打印了一条
  ];
  const out = entry.assignRowsToLastBatch(batches);
  assert.equal(out[0].rows.length, 1, '批次1 只剩 1 条（第2条被批次2的覆盖）');
  assert.equal(out[1].rows.length, 1, '批次2 有 1 条');
});

test('assignRowsToLastBatch：没有重复行 → 各批次原样保留', () => {
  const batches = [
    { batch_id: 1, rows: [row('A')] },
    { batch_id: 2, rows: [row('B')] },
  ];
  const out = entry.assignRowsToLastBatch(batches);
  assert.deepEqual(out.map((b) => b.rows.map((r) => r.goods_code)), [['A'], ['B']]);
});

// ---------- 2/3. 静态断言：路由/迁移/前端具备新能力 ----------
test('路由：批次 POST 不再按内容去重（每次都 INSERT），且新批次可带 archive_id', () => {
  const src = require('node:fs').readFileSync(path.join(root, 'src/routes/stocktakes.js'), 'utf8');
  assert.ok(!/WHERE content_hash=\?[\s\S]{0,200}?UPDATE/.test(src), '不再按 content_hash 查重后 UPDATE 覆盖');
  assert.ok(src.includes('archive_id, created_by, created_by_id'), '批次 INSERT 带 archive_id');
});

test('路由：归档列表按 date/owner_name 筛选 + remark 保存端点', () => {
  const src = require('node:fs').readFileSync(path.join(root, 'src/routes/stocktakes.js'), 'utf8');
  assert.ok(/req\.query\.date/.test(src), '支持日期筛选参数');
  assert.ok(/substr\(created_at,1,10\)=\?/.test(src), '按归档日期前缀过滤');
  assert.ok(/owner_name LIKE \? ESCAPE char\(92\)/.test(src), '客户名称模糊匹配（带 LIKE 转义）');
  assert.ok(src.includes("router.put('/:id/remark'"), '备注保存端点');
});

test('迁移：归档表含 remark/remark_by/remark_time 列（建表 + ALTER）', () => {
  const fs = require('node:fs');
  const mig = fs.readFileSync(path.join(root, 'src/db/migrateStocktakes.js'), 'utf8');
  const schema = fs.readFileSync(path.join(root, 'src/db/schema.sql'), 'utf8');
  for (const s of [mig, schema]) {
    assert.ok(/remark\s+TEXT/.test(s), '含 remark 列');
    assert.ok(/remark_by\s+TEXT/.test(s), '含 remark_by 列');
    assert.ok(/remark_time\s+TEXT/.test(s), '含 remark_time 列');
  }
});

test('前端：归档筛选栏 + 备注按钮 + 保存调用', () => {
  const fs = require('node:fs');
  const src = fs.readFileSync(path.join(root, 'public/js/stocktake.js'), 'utf8');
  assert.ok(src.includes('stArchDate') && src.includes('stArchOwner'), '归档筛选控件');
  assert.ok(src.includes('stArchFilterBtn'), '筛选按钮');
  assert.ok(src.includes('st-remark'), '备注按钮');
  assert.ok(src.includes("/remark', { remark:"), '备注保存调用');
  assert.ok(src.includes('sessionBatchIds'), '本次会话批次 ID 集合');
});
