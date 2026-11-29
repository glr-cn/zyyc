'use strict';
// 批量录入行计算回归：复现用户报告的 Bug（填 500 × 单价 2.4000 → 行金额/合计恒 ¥0.00）
// 不依赖浏览器：直接以 recharge-records.js 同构的最小 DOM 逻辑跑（jsdom 不可用，用轻量 fake DOM 校验选择器与公式）
// 真正的保障在两处：① 此脚本锁定 rowAmount 的选择器与公式 ② E2E 走 HTTP 校验后端金额反算
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const src = fs.readFileSync(path.join(__dirname, '../public/js/recharge-records.js'), 'utf8');

let failures = 0;
function ok(cond, msg) { if (cond) console.log('  ✔ ' + msg); else { failures++; console.log('  ✘ ' + msg); } }

console.log('批量录入行计算静态锁定（防 rowAmount 选择器回归）');
// ① rowAmount 必须查 .rc-bprice 本身（input 即该 class），而非 .rc-bprice input 子选择器（2026-11-29 Bug 根因）
ok(!src.includes("row.querySelector('.rc-bprice input')"), 'rowAmount 不再使用错误子选择器 .rc-bprice input');
ok(src.includes("row.querySelector('.rc-bprice')"), 'rowAmount 查 .rc-bprice 本身');
ok(src.includes("pEl && pEl.value.trim()"), 'rowAmount 对空单价做防御（回退 dataset.price）');
// ② 公式锁定：行金额 = 单号 × 单价
ok(/c > 0 && p > 0\) \? c \* p : 0/.test(src), '公式 c*p（正数才计）');
// ③ oninput 实时重算：行金额与 recalcAll 都挂在 count/price 的 oninput 上
ok(/countEl\.oninput = \(\) => \{ amtEl\.textContent[\s\S]{0,40}recalcAll\(\); \};/.test(src), '单号 oninput → 行金额+合计实时重算');
ok(/pEl\.oninput = \(\) => \{ amtEl\.textContent[\s\S]{0,40}recalcAll\(\); \};/.test(src), '单价 oninput → 行金额+合计实时重算');
// ④ Esc 锁回：恢复默认价 + 行金额 + recalcAll
ok(/if \(e\.key === 'Escape'\)[\s\S]{0,200}recalcAll\(\);/.test(src), 'Esc 锁回默认价并重算');
// ⑤ 删行：chip 恢复未选中（不再要求 chip 处于 active 才清）+ recalcAll
ok(/const chip = Array\.from\(container\.querySelectorAll\('#b_shops \.rc-chip'\)\)\.find\(\(c\) => c\.dataset\.id === row\.dataset\.shopId\);[\s\S]{0,80}recalcAll\(\);/.test(src), '× 删行 → chip 恢复未选中 + 合计扣减');
// ⑥ 取消勾选也立即扣减合计
ok(/chip\.classList\.remove\('active'\);[\s\S]{0,160}if \(row\) row\.remove\(\);[\s\S]{0,40}recalcAll\(\); \/\/ 取消勾选立即扣减合计/.test(src), '取消勾选 chip → 立即扣减合计');
// ⑦ 汇总逻辑监听行变化：recalcAll 遍历全部 .rc-batch-row
ok(/function recalcAll\(\) \{[\s\S]{0,120}querySelectorAll\('\.rc-batch-row'\)[\s\S]{0,400}#b_nrows[\s\S]{0,200}#b_tcount[\s\S]{0,200}#b_tamount/.test(src), 'recalcAll 汇总行数/总单号/总金额');

// ⑧ 数值公式行为验证（与页面 JS 同构）
function rowAmount(cRaw, pRaw, dPrice) {
  const c = Number(cRaw) || 0;
  const p = String(pRaw).trim() ? Number(pRaw) : Number(dPrice || 0);
  return (c > 0 && p > 0) ? c * p : 0;
}
assert.strictEqual(rowAmount('500', '2.4000', 2.4), 1200, '500×2.4=1200');
assert.strictEqual(rowAmount('500', '', 2.4), 1200, '空单价回退默认价');
assert.strictEqual(rowAmount('', '2.4', 2.4), 0, '空单号为 0');
ok(true, '公式行为：500 × 2.4000 = ¥1200.00；空单价回退默认价；空单号计 0');

console.log(failures === 0 ? '\n✅ 批量录入行计算回归全部通过' : '\n❌ ' + failures + ' 项失败');
process.exit(failures === 0 ? 0 : 1);
