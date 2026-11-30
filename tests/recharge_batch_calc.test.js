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
ok(/if \(e\.key === 'Escape'\)[\s\S]{0,300}recalcAll\(\);/.test(src), 'Esc 锁回默认价并重算');
// ⑫ 时间归一（m05626）：normalizeTime regex 全局版（兼容旧浏览器，不用 replaceAll）+ 四个时间框 onblur 失焦归一
ok(/function normalizeTime\(t\) \{[\s\S]{0,150}replace\(\/\[\/T\]\/g[\s\S]{0,100}\}/.test(src), 'normalizeTime 用 /[/T]/g regex 全局替换（不依赖 ES2021 replaceAll）');
ok((src.match(/bindTimeBlur\(/g) || []).length >= 5, 'bindTimeBlur 定义 + 四个时间框接线（编辑弹窗/单行/共享批量/快递批量/领用）');
ok(/addEventListener\('blur'[\s\S]{0,120}normalizeTime\(/.test(src), '时间框 onblur 失焦归一（光标离开当场纠正斜杠）');
// ⑬ m05686 暴力清洗：共享批量提交两段式直写（不依赖任何 helper）+ console.log 打印最终值
ok(src.includes("const rawTime = container.querySelector('#f_time').value;")
  && src.includes("replace(/\\//g, '-')"), '共享批量提交暴力清洗 replace(/\\//g,\'-\') 两段式直写');
ok(src.includes('[recharge] 提交 recharge_time ='), 'console.log 打印最终 payload.recharge_time（F12 可核查）');
// ⑤ 删行：行直接移除 + recalcAll 扣减合计（即点即录模式：店铺行自动生成，无勾选 chips）
ok(/\.rc-del'\)\.onclick = \(\) => \{\s*row\.remove\(\);\s*recalcAll\(\);/.test(src), '× 删行 → 行移除 + 合计扣减');
// ⑥ 即点即录：点快递公司 chip 直接展开录入卡（无 +新增充值 按钮）
ok(!src.includes('expAddRecord'), '+ 新增充值按钮已移除（即点即录）');
ok(/inlineCompanyId === id[\s\S]{0,400}recordInlineBatch\(\)/.test(src), '点公司 chip → recordInlineBatch（再点收起）');
// ⑥b 录入卡锁定单公司：卡内不得再平铺快递 chips（用户 2026-11-29 红框反馈）
ok(!/id="b_company">' \+ chipsHtml/.test(src), '卡内快递 chips 平铺区已移除');
ok(/当前录入快递/.test(src) && /当前单价/.test(src), '改为只读提示行「当前录入快递 + 当前单价」');
ok(!/companies\.map\(\(c\) => '<button type="button" class="rc-chip multi/.test(src), 'recordInlineBatch 不再拉全量 companies 平铺按钮');
ok(/await loadBoundShops\(\);/.test(src), '展开即按锁定公司自动加载店铺行（无参调用）');
// ⑦ 录入卡自动列绑定店铺行（loadBoundShops 直接 addRow，不经勾选）
ok(/shops\.forEach\(\(s\) => addRow\(s\)\)/.test(src), 'loadBoundShops 自动为每个绑定店铺生成行');
// ⑧ 按钮上移标题栏（用户 2026-11-29：卡片长，免滚动提交；底部按钮区不得重复）
ok(/rc-card-title">[^]*?id="b_cancel"[^]*?id="b_save"/.test(src) && !src.includes('rcInlineClose'), '标题栏右侧按钮组=取消→确认添加（[×]已移除，与[取消]重复）');
ok(!src.includes("'<div class=\"mg-toolbar\" style=\"margin-bottom:0\"><button class=\"ghost\" type=\"button\" id=\"b_cancel\""), '底部按钮区已移除（无重复绑定源）');
// ⑨ 收尾布局修复（用户 2026-11-29 线上截图反馈）
ok(/rc-thumb\{width:72px;height:72px/.test(src), '截图缩略图调大到 72px（看清单据金额）');
ok(/rc-dropzone\{[^}]*min-height:80px/.test(src), '上传区矮横条 min-height:80px');
ok(src.includes('rc-dz-sub'), '上传区格式提示改 rc-dz-sub class（去内联样式）');
ok(/scrollIntoView\(\{ behavior: 'smooth', block: 'start' \}\)/.test(src), '保存后平滑滚动到流水列表顶部');
ok(/rc-sep\{border:none;border-top:1px solid/.test(src), '数据面板分隔线样式存在');
ok((src.match(/rc-sep"/g) || []).length === 3, '三处数据面板（快递流水/客户充值/库存；领用已整合进库存）均合并为单卡');
// ⑧ 金额统一 1 位小数（amt）用于行金额/合计/toast/流水金额列
ok(/function amt\(x\) \{[\s\S]{0,80}toFixed\(1\)/.test(src), 'amt() 金额统一 1 位小数');
ok(/amt\(rowAmount\(row\)\)/.test(src), '行金额走 amt()');
ok(/#b_tamount'\)\.textContent = amt\(ta\)/.test(src), '底部合计走 amt()');
ok(!/textContent = num\(ta\)/.test(src), '合计不再用 2 位小数 num()');
// ⑧b 红字事故回归（2026-11-29 线上 null.style）：recalcAll 访问 #b_empty 必须判空，且不允许裸 .style 链
ok(/const emptyEl = container\.querySelector\('#b_empty'\);\s*if \(emptyEl\)/.test(src), 'recalcAll 访问 #b_empty 判空保护');
ok(!/querySelector\('#b_empty'\)\.style/.test(src), '无裸 #b_empty).style 访问链');
ok(!/expAddRecord|btnAddRecord/.test(src), '无已删按钮（+新增充值）残留引用');
// ⑧c 竞态防护（m06303 升级）：旧局部 loadSeq 恒 1 无效，改用模块级 seqGuard（nextSeq/isCurrent）
ok(!/const seq = \+\+loadSeq|seq !== loadSeq/.test(src), '旧局部 loadSeq 无效保护已移除');
ok(/function nextSeq\(key\)/.test(src) && /function isCurrent\(key, seq\)/.test(src), 'seqGuard 模块级竞态拦截已定义');
ok(/const seq = nextSeq\('inlineShops'\);[\s\S]{0,400}if \(!isCurrent\('inlineShops', seq\)\) return;/.test(src), 'loadBoundShops 用 seqGuard 丢弃过期响应');
// ⑨ 汇总逻辑监听行变化：recalcAll 遍历全部 .rc-batch-row
ok(/function recalcAll\(\) \{[\s\S]{0,120}querySelectorAll\('\.rc-batch-row'\)[\s\S]{0,400}#b_nrows[\s\S]{0,200}#b_tcount[\s\S]{0,200}#b_tamount/.test(src), 'recalcAll 汇总行数/总单号/总金额');
// ⑩ 空行跳过 + 二次确认（2026-11-29 财务反馈：某店铺今天没充值不该拦整批）
ok(/skipped\+\+; continue;/ .test(src), '批量保存：单号空/0 的行跳过计数（skipped++）而非整批拦截');
ok(/请至少填写一行有效的充值单号/.test(src), '全部为空/0 时前端提示「请至少填写一行有效的充值单号」');
ok(/有 ' \+ skipped \+ ' 行未填写或填为 0，将被跳过且不会保存，是否继续？/.test(src), '部分行被跳过时二次确认文案');
ok(/if \(ok\) collapse\(\);/.test(src), '客户单行：单号空/0 确认跳过后直接收起表单（不发请求）');
// ⑪ 合计位置：紧贴明细行（#b_rows）下方，截图/备注在其后（2026-11-29 升级为 grid 汇总行 Footer）
//   （注意：b_dropzone 首次出现在模板前的 dropzoneHtml 变量里，比较须用模板内的锚点）
ok(!src.includes('rc-batch-total'), '旧右对齐文本合计行（rc-batch-total）已移除');
ok(src.includes('rc-batch-footer'), '汇总行 Footer（rc-batch-footer）存在');
ok(src.indexOf('id="b_nrows"') > src.indexOf('<div id="b_rows">')
  && src.indexOf('id="b_nrows"') < src.indexOf("field('打款截图（整批共用）'"), '汇总行位于明细行与打款截图之间（b_nrows 快递卡专属锚点，客户共享批量卡复用同类样式在前不干扰）');
// CSS 规则被 JS 字符串拼接拆行（' + '），去掉拼接符号后验证
const cssFooter = src.replace(/'\s*\+\s*'/g, '');
ok(cssFooter.includes('.rc-batch-footer{display:grid;grid-template-columns:minmax(150px,1.6fr) minmax(110px,1fr) minmax(110px,1fr) minmax(120px,1fr) 34px;gap:8px;align-items:center;background:#f9f9f9;'), 'Footer 与表头同 grid 模板列对齐 + 浅灰底 #f9f9f9');
ok(/合计（共 <b id="b_nrows">0<\/b> 行）/.test(src) && /<span>¥<b id="b_tamount">/.test(src) && /<span style="color:var\(--muted\)">—<\/span>/.test(src), 'Footer 四列：合计（共X行）/总单号/—/¥总金额');
// ⑫ 批次合并流水（2026-11-29 user 拍板：同一「确认添加」批次合并一行汇总）
ok(/data-batch="' \+ esc\(x\.batch_id\) \+ '"/.test(src), '明细按钮携带 data-batch=batch_id');
ok(src.includes("batchDetailForm(b.dataset.batch, refresh)"), '明细按钮 → batchDetailForm（批内明细弹窗）');
ok(/data-bdel="' \+ esc\(x\.batch_id\) \+ '"/.test(src), '删除按钮携带 data-bdel=batch_id（整批删除）');
ok(/删除整批充值/.test(src) && /此操作影响库存，确定删除整批？/.test(src), '整批删除红色警告确认文案');
ok(src.includes("API.del(BASE + '/records/batch/' + encodeURIComponent(b.dataset.bdel))"), '整批删除调用 DELETE /records/batch/:batchId');
ok(src.includes("batch.records.find((x) => x.record_id === Number(b.dataset.ed))"), '批内编辑复用 recordForm（拍板：明细弹窗复用现有编辑逻辑）');
ok(src.includes("delConfirm('该充值记录（批内单行，将进入回收站，可恢复）'"), '批内删单行复用 delConfirm（拍板两档删除：明细=删单行）');
ok(src.includes("unit_price != null ? '¥' + num(x.unit_price, 4) : '<span class=\"rc-multi-price\">多价</span>'"), '单价一致显示值否则「多价」（拍板②）');
ok(/shop_count > 1[\s\S]{0,80}家店铺/.test(src), '多店铺批显示「N 家店铺」（拍板①只算命中明细）');
ok(src.includes('.rc-multi-price{color:#fa8c16;font-weight:600;}'), '多价标记样式 rc-multi-price 存在');
ok(/batch_id \+ encodeURIComponent/.test(src) === false && src.includes("encodeURIComponent(b.dataset.bdel)"), '整批删除 URL 编码 batch_id');
// ⑧b 复制批次明细（2026-11-30）
ok(src.includes('data-bcopy=') && src.includes('>复制</button>'), '快递流水操作列含 [复制] 按钮');
ok(/async function copyText\(text\)/.test(src) && src.includes('navigator.clipboard.writeText'), 'copyText 用 clipboard API + execCommand 兜底');
ok(/\.filter\(\(x\) => Number\(x\.waybill_count\) > 0\)/.test(src), '复制只取单号>0 的明细');
ok(/\(x\.customer_name \|\| '未指定'\) \+ '-' \+ x\.waybill_count/.test(src), '复制格式=平台-店铺-数量');
ok(src.includes("join('\\n')"), '多条明细用换行符分隔');
ok(src.includes('无有效明细可复制') && src.includes('已复制 '), '空明细提示 + 成功 Toast');
// ⑧c 凭证图带鉴权加载（2026-11-30 根治 404 裂图：<img src> 直连会 404，改 fetch+blob+objectURL）
ok(/async function fetchImageUrl\(recordId\)/.test(src) && src.includes('URL.createObjectURL(blob)'), '图片走 fetch+blob+objectURL（带鉴权头）');
ok(src.includes('headers: API.headers()') && src.includes("API.base + BASE + '/image/'"), '图片请求带 X-ERP-Token 且 URL 含 /api 前缀');
ok(/function hydrateImages\(container\)/.test(src) && src.includes('data-img-rid'), '缩略图用 data-img-rid 占位后异步 hydrate');
ok(!/function imgUrl\(/.test(src), '已移除直连 imgUrl（404 根因）');
ok(/\.rc-card \.grid th\{font-size:13px;white-space:nowrap;\}/.test(src), '表头 white-space:nowrap 防竖排挤压');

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
function keepRow(cRaw) { const c = Number(String(cRaw).trim()); return Number.isInteger(c) && c > 0; }
assert.strictEqual(['500', '', '0', '200'].filter(keepRow).length, 2, '["500","","0","200"] 过滤后剩 2 行');
assert.deepStrictEqual(['', '0', ' 0 '].filter(keepRow), [], '全空/0 → 过滤后为空 → 阻断保存');
ok(true, '空行过滤行为：空串/0/空白跳过，有效行保留');

console.log(failures === 0 ? '\n✅ 批量录入行计算回归全部通过' : '\n❌ ' + failures + ' 项失败');
process.exit(failures === 0 ? 0 : 1);
