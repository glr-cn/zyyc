'use strict';
// 盘点单：清洗/分类/筛选排序/分页/打印 HTML 纯逻辑测试 + 路由/迁移/版本静态断言。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const S = require('../public/js/stocktake.js');

// ---------- 1. 表头定位（弹性别名） ----------
test('locateColumns 精确 + 包含匹配（含货物条码 / 可用包装数量）', () => {
  const map = S.locateColumns(['货主名称', '货物代码', '货物条码', '货物名称', '库位', '库位用途', '库存数量', '可用包装数量', '生产日期', '失效日期']);
  assert.equal(map.owner, 0);
  assert.equal(map.goods_code, 1);
  assert.equal(map.goods_barcode, 2);
  assert.equal(map.location, 4);
  assert.equal(map.avail_qty, 7);
  assert.equal(map.expire_date, 9);
});

test('locateColumns 常见别名（可用库存 / 商品编码 / 仓位）', () => {
  const map = S.locateColumns(['货主', '商品编码', '品名', '仓位号', '用途', '库存', '可用库存', '生产日', '有效期至']);
  assert.equal(map.goods_code, 1);
  assert.equal(map.location, 3);
  assert.equal(map.stock_qty, 5);
  assert.equal(map.avail_qty, 6);
  assert.equal(map.expire_date, 8);
});

// ---------- 2. 清洗 ----------
test('cleanRows 从第N行找表头，清洗列，丢弃汇总行', () => {
  const aoa = [
    ['某某仓库库存表'], // 标题行
    [],
    ['货主名称', '货物代码', '货物条码', '货物名称', '库位', '库位用途', '库存数量', '可用包装数量', '生产日期', '失效日期'],
    ['佐雍西玛', 'A001', '6901112223334', '矿泉水', 'JX-01', '拣选库位', 100, 90, '2026-01-01', '2027-01-01'],
    ['佐雍西玛', 'A002', '6901112223335', '方便面', 'CC-02', '存储库位', 50, 40, '', ''],
    ['合计', '', '', '', '', '', 150, 130, '', ''],
  ];
  const res = S.cleanRows(aoa);
  assert.equal(res.rows.length, 2);
  assert.equal(res.ownerName, '佐雍西玛');
  assert.equal(res.rows[0].goods_barcode, '6901112223334');
  assert.equal(res.rows[0].goods_name, '矿泉水');
  assert.equal(res.rows[0].location, 'JX-01');
  assert.equal(res.rows[1].purpose, '存储库位');
  assert.equal(res.warnings.length, 0);
});

test('cleanRows 未识别表头时返回警告', () => {
  const res = S.cleanRows([['无', '关', '列'], ['a', 'b', 'c']]);
  assert.equal(res.rows.length, 0);
  assert.ok(res.warnings.length > 0);
});

// ---------- 3. 类型分类 + 筛选排序 ----------
test('classifyType 三类关键字', () => {
  assert.equal(S.classifyType('拣选库位'), S.TYPE_PICK);
  assert.equal(S.classifyType('拣货区'), S.TYPE_PICK);
  assert.equal(S.classifyType('存储库位'), S.TYPE_STORE);
  assert.equal(S.classifyType('储存区'), S.TYPE_STORE);
  assert.equal(S.classifyType('集合点'), S.TYPE_OTHER);
});

test('filterAndSort 多选合并 + 库位升序（数字自然序）', () => {
  const rows = [
    { location: 'JX-10', purpose: '拣选库位' },
    { location: 'CC-2', purpose: '存储库位' },
    { location: 'JX-2', purpose: '拣选库位' },
    { location: 'OT-1', purpose: '集合点' },
  ];
  const pick = S.filterAndSort(rows, [S.TYPE_PICK]);
  assert.deepEqual(pick.map((r) => r.location), ['JX-2', 'JX-10'], '数字自然序（JX-2 在 JX-10 前）');
  const both = S.filterAndSort(rows, [S.TYPE_PICK, S.TYPE_STORE]);
  assert.equal(both.length, 3, '多选合并');
  assert.equal(S.filterAndSort(rows, []).length, rows.length, '未选类型=全部展现（不筛选）');
});

test('已取消「每页行数」设置，固定 50 行/页', () => {
  const src = fs.readFileSync(path.join(root, 'public/js/stocktake.js'), 'utf8');
  assert.ok(src.includes("const ROWS_PER_PAGE = 50"), '固定 50 行常量');
  assert.ok(!src.includes('stPerPage'), '已移除每页行数输入框');
  assert.ok(!src.includes('每页行数 <input'), '工具栏不再有每页行数设置');
  assert.ok(src.includes('每页固定 '), '摘要显示固定行数');
});

test('paginate 固定 50 行/页（每张 A4=50 行，忽略传入行数）', () => {
  const rows = Array.from({ length: 25 }, (_, i) => ({ location: 'L' + i }));
  let pages = S.paginate(rows, 10);
  assert.equal(pages.length, 1, '25 行按 50 行/页 → 1 页');
  assert.equal(pages[0].length, 25);
  // 超过 50 行自动分页；传入的 perPage 被忽略（固定 50）
  const more = Array.from({ length: 120 }, (_, i) => ({ location: 'L' + i }));
  pages = S.paginate(more, 20);
  assert.equal(pages.length, 3, '120 行 → 3 页（每页 50）');
  assert.equal(pages[0].length, 50);
  assert.equal(pages[1].length, 50);
  assert.equal(pages[2].length, 20);
});

// ---------- 4. A4 打印 HTML ----------
test('buildPrintHtml 每页重复页眉页脚 + 序号 + 边框 + 实盘数/差异留空', () => {
  const page1 = [{ location: 'JX-1', goods_code: 'A1', goods_name: '水', purpose: '拣选库位', prod_date: '2026-01-01', expire_date: '2027-01-01', stock_qty: 10, avail_qty: 8 }];
  const page2 = [{ location: 'JX-2', goods_code: 'A2', goods_name: '面', purpose: '拣选库位', prod_date: '2026-01-01', expire_date: '2027-01-01', stock_qty: 5, avail_qty: 5 }];
  const html = S.buildPrintHtml([page1, page2], '佐雍西玛', '2026/11/24 10:00:00', null, 'PD20261124001', '默认（全部库位）');
  // 每页都有页眉（货主名 + 盘点表）与页脚（第X页共X页）
  const hdrCount = (html.match(/佐雍西玛-盘点表/g) || []).length;
  assert.equal(hdrCount, 2, '每页重复页眉');
  assert.ok(html.includes('第1页，共2页') && html.includes('第2页，共2页'), '每页页码');
  // 序号 + 实盘/差异列（留空）
  assert.ok(html.includes('<th>序号</th>'), '序号列');
  assert.ok(html.includes('实盘数') && html.includes('差异'), '实盘数/差异表头');
  // 表格边框
  // ★ 2026-11-28：打印模板已从 px 迁移到 mm（A4 物理尺寸更精确，见 stocktake.js 的
  //   PRINT_STYLE）。原断言 `th,td{border:1px solid` 属旧模板遗留，改为校验 mm 边框。
  assert.ok(/th,td\{border:0?\.\d+mm solid/.test(html), '边框（mm 单位）');
  // A4 与页边距
  assert.ok(html.includes('@page{size:A4 portrait;margin:5mm;}'), 'A4 纸张');
});

test('buildPrintHtml 可选日期列整列为空时不打印', () => {
  const rows = [{ location: 'JX-1', goods_code: 'A1', goods_name: '水', purpose: '拣选库位', stock_qty: 1, avail_qty: 1 }];
  const html = S.buildPrintHtml([rows], '佐雍西玛', 't', { prod_date: false, expire_date: false }, '', '');
  assert.ok(!html.includes('<th>生产日期</th>'), '生产日期整列空 → 不打印');
  assert.ok(!html.includes('<th>失效日期</th>'), '失效日期整列空 → 不打印');
  const html2 = S.buildPrintHtml([rows], '佐雍西玛', 't', { prod_date: true, expire_date: true }, '', '');
  assert.ok(html2.includes('<th>生产日期</th>') && html2.includes('<th>失效日期</th>'), '有数据则打印');
});

// ---------- 5. v87 打印细节需求 ----------
test('需求1：货物名称左对齐（!important 防覆盖）', () => {
  const rows = [{ location: 'JX-1', goods_code: 'A1', goods_name: '水', purpose: '拣选库位', stock_qty: 1, avail_qty: 1 }];
  const html = S.buildPrintHtml([rows], 'X', 't', null, '', '');
  assert.ok(/td\.nm\{[^}]*text-align:left!important/.test(html), '货物名称左对齐');
});

test('需求2：页眉库位用途=本次打印涉及的类型，其余归为「其他库位」', () => {
  const rows = [
    { location: 'JX-1', purpose: '拣选库位', goods_code: 'A1', goods_name: 'a', stock_qty: 1, avail_qty: 1 },
    { location: 'CC-1', purpose: '存储库位', goods_code: 'B1', goods_name: 'b', stock_qty: 1, avail_qty: 1 },
    { location: 'ZZ-1', purpose: '集合点', goods_code: 'C1', goods_name: 'c', stock_qty: 1, avail_qty: 1 },
  ];
  const html = S.buildPrintHtml([rows], 'X', 't', null, '', '');
  assert.ok(html.includes('拣选库位') && html.includes('存储库位') && html.includes('其他库位'), '三大类型归类');
  assert.ok(!html.includes('集合点'), '原始用途文字不再出现');
});

test('需求3：库存≠可用时可用单元格红底白字', () => {
  const rows = [{ location: 'JX-1', goods_code: 'A1', goods_name: 'a', purpose: '拣选库位', stock_qty: 10, avail_qty: 8 }];
  const html = S.buildPrintHtml([rows], 'X', 't', null, '', '');
  assert.ok(html.includes('class="qty-warn"'), '不一致标红');
  assert.ok(/td\.qty-warn\{background:#ff0000!important;color:#ffffff!important/.test(html), '大红底白字');
  const same = [{ location: 'JX-1', goods_code: 'A1', goods_name: 'a', purpose: '拣选库位', stock_qty: 10, avail_qty: 10 }];
  const html2 = S.buildPrintHtml([same], 'X', 't', null, '', '');
  assert.ok(!html2.includes('class="qty-warn"'), '一致不标红');
});

test('斑马线样式（白/中度灰）+ 打印强制输出背景色', () => {
  const rows = [{ location: 'JX-1', goods_code: 'A1', goods_name: 'a', purpose: '拣选库位', stock_qty: 1, avail_qty: 1 }];
  const html = S.buildPrintHtml([rows], 'X', 't', null, '', '');
  assert.ok(/nth-child\(odd\)\{background:#ffffff/.test(html), '奇数行白');
  assert.ok(/nth-child\(even\)\{background:#d9d9d9/.test(html), '偶数行灰');
  assert.ok(html.includes('print-color-adjust:exact'), '打印强制输出背景色');
});

test('打印：禁止换行 + 货物代码/条码/名称缩小字号填充单元格 + 行高适配 50 行', () => {
  const rows = [{ location: 'JX-1', goods_code: 'CODE-1', goods_barcode: '6901234567890', goods_name: 'a', purpose: '拣选库位', stock_qty: 1, avail_qty: 1 }];
  const html = S.buildPrintHtml([rows], 'X', 't', null, '', '');
  assert.ok(html.includes('white-space:nowrap'), '禁止换行');
  assert.ok(!html.includes('word-break:break-all'), '不用 break-all');
  // ★ 50 行适配：行高 5mm + 内边距 0.5mm 收紧
  //   2026-11-28：模板已由 px 迁移到 mm。原断言 height:18px / padding:0 2px 属旧模板。
  //   换算关系：5mm ≈ 18.9px（96dpi），即行高意图未变；A4 可用高约 272mm，
  //   272 / 5mm ≈ 54 行 > 50 行，所以「每张 A4 装 50 行」的设计目标依然成立。
  assert.ok(/th,td\{[^}]*height:5mm/.test(html), '行高 5mm（≈18.9px，每张 A4 装 50 行）');
  assert.ok(/th,td\{[^}]*padding:0 0\.5mm/.test(html), '内边距收紧到 0.5mm');
  // ★ 货物代码 cd / 货物条码 bc / 货物名称 nm 缩小字号填充单元格（3.2mm ≈ 12px）
  assert.ok(html.includes('td.cd{font-size:3.2mm'), '货物代码缩小字号(3.2mm)填充');
  assert.ok(html.includes('td.bc{font-size:3.2mm'), '货物条码缩小字号(3.2mm)填充');
  assert.ok(html.includes('td.nm{font-size:3.2mm'), '货物名称左对齐+缩小');
  assert.ok(html.includes('class="cd">CODE-1'), '货物代码带 cd 类');
  assert.ok(html.includes('class="bc">6901234567890'), '货物条码带 bc 类');
  // ★ 需求3：内容超出单元格时自动缩小字号的脚本注入
  //   2026-11-28：脚本同样由 px 迁移到 mm —— 选择器改为 cellsCls 数组，
  //   字号用 mm 逐级递减（MAX_FS=4.2 → MIN_FS=1.6，步长 0.1）。
  assert.ok(html.includes('cellsCls=["td.nm","td.cd","td.bc"]'), '自动缩字脚本选中名称/代码/条码单元格');
  assert.ok(html.includes('scrollWidth>c.clientWidth'), '按实际溢出判定缩字');
  assert.ok(html.includes('c.style.fontSize=MAX_FS+"mm"'), '初始字号按 mm 设置');
  assert.ok(html.includes('c.style.fontSize=(cur-STEP)+"mm"'), '按 mm 逐步缩小字号');
});

test('打印页脚：页码下盘点人 / 打印方式下盘点时间 / 批次下复核人', () => {
  const rows = [{ location: 'JX-1', goods_code: 'A1', goods_name: 'a', purpose: '拣选库位', stock_qty: 1, avail_qty: 1 }];
  const html = S.buildPrintHtml([rows], 'X', 't', null, 'PD20261124001', '通道：G01');
  // 三处手写字段
  assert.ok(html.includes('盘点人：'), '页码下面：盘点人');
  assert.ok(html.includes('盘点时间：'), '打印方式下面：盘点时间');
  assert.ok(html.includes('复核人：'), '批次下面：复核人');
  // 结构：每组都有 ftr-l1（上行）与 ftr-l2（下手写行）
  assert.ok(html.includes('ftr-l1') && html.includes('ftr-l2'), '页脚两行结构');
  assert.ok(html.includes('盘点时间：</span></span>'), '盘点时间位于打印方式组内');
  // 位置：左下打印方式 / 中页码 / 右下批次
  assert.ok(html.includes('.ftr-mode{position:absolute;left:0'), '左下');
  assert.ok(html.includes('.ftr-pages{position:absolute;left:50%'), '居中');
  assert.ok(html.includes('.ftr-batch{position:absolute;right:0'), '右下');
  assert.ok(html.includes('.ftr-batch{position:absolute;right:0;top:0;text-align:left;}'), '批次块内部左对齐——复核人与打印批次共享左边缘');
});

test('A4 最小页边距 + 货物代码/名称缩小字体', () => {
  const rows = [{ location: 'JX-1', goods_code: 'A1', goods_name: 'a', purpose: '拣选库位', stock_qty: 1, avail_qty: 1 }];
  const html = S.buildPrintHtml([rows], 'X', 't', null, '', '');
  assert.ok(html.includes('margin:5mm'), '页边距 5mm');
  assert.ok(html.includes('colgroup'), '百分比列宽自适应');
});

test('v122 新表头序：序号/条码/名称/代码/库位/可用数量/实盘数量/差异 + 可选日期列；取消库存数量', () => {
  const rows = [{ location: 'JX-1', goods_code: 'A1', goods_barcode: '6901234567890', goods_name: 'a', purpose: '拣选库位', stock_qty: 1, avail_qty: 1,
    prod_date: '2026-01-01', expire_date: '2027-01-01', shelf_life: '10', shelf_unit: '月' }];
  const html = S.buildPrintHtml([rows], 'X', 't', { prod_date: true, expire_date: true, shelf_life: true }, '', '');
  const heads = ['序号', '条码', '名称', '代码', '库位', '可用数量', '实盘数量', '差异', '生产日期', '失效日期', '保质期'];
  let prev = -1;
  for (const h of heads) {
    const at = html.indexOf('<th>' + h + '</th>');
    assert.ok(at >= 0, '表头含 ' + h);
    assert.ok(at > prev, h + ' 顺序正确');
    prev = at;
  }
  assert.ok(!html.includes('<th>库存数量</th>'), '已取消库存数量列');
  assert.ok(html.includes('>6901234567890</td>'), '条码内容');
  assert.ok(html.includes('>10月</td>'), '保质期=数值+单位合并单元格');
  // 实盘数量/差异留空：相邻两个空 td
  assert.ok(/<td><\/td><td><\/td>/.test(html), '实盘数量/差异留空供手写');
});

// ---------- 6. 日期归一化 ----------
test('dateOnly 严格 YYYY-MM-DD（去时分秒，兼容中文日期/Date 对象）', () => {
  assert.equal(S.dateOnly('2026/1/5'), '2026-01-05');
  assert.equal(S.dateOnly('2026-01-05 13:45:00'), '2026-01-05');
  assert.equal(S.dateOnly('2026年1月5日'), '2026-01-05');
  assert.equal(S.dateOnly(new Date(2026, 0, 5)), '2026-01-05');
  assert.equal(S.dateOnly(''), '');
  assert.equal(S.dateOnly(null), '');
});

test('打印输出日期严格 YYYY-MM-DD（非标准输入被规范化）', () => {
  const rows = [{ location: 'JX-1', goods_code: 'A1', goods_name: 'a', purpose: '拣选库位', stock_qty: 1, avail_qty: 1, prod_date: '2026/1/5', expire_date: '2026年2月6日' }];
  const html = S.buildPrintHtml([rows], 'X', 't', null, '', '');
  assert.ok(html.includes('2026-01-05'), '生产日期规范化');
  assert.ok(html.includes('2026-02-06'), '失效日期规范化');
});

test('cleanRows 日期字段归一化 + presentOptional 整列判定', () => {
  const aoa = [
    ['货主名称', '货物代码', '货物名称', '库位', '库位用途', '库存数量', '可用包装数量', '生产日期', '失效日期'],
    ['佐雍西玛', 'A1', '水', 'JX-1', '拣选库位', 10, 8, '2026/1/5', ''],
    ['佐雍西玛', 'A2', '面', 'JX-2', '拣选库位', 5, 5, '', ''],
  ];
  const res = S.cleanRows(aoa);
  assert.equal(res.rows[0].prod_date, '2026-01-05', '生产日期归一化');
  assert.equal(res.presentOptional.prod_date, true, '生产日期列有数据');
  assert.equal(res.presentOptional.expire_date, false, '失效日期整列空');
});

test('cleanRows 超字段导入（多余列自适应忽略）', () => {
  const aoa = [
    ['货主名称', '货物代码', '货物名称', '库位', '库位用途', '库存数量', '可用包装数量', '生产日期', '失效日期', '多余列A', '多余列B'],
    ['佐雍西玛', 'A1', '水', 'JX-1', '拣选库位', 10, 8, '2026-01-05', '2027-01-05', 'x', 'y'],
  ];
  const res = S.cleanRows(aoa);
  assert.equal(res.rows.length, 1);
  assert.equal(res.rows[0].goods_code, 'A1');
});

test('formatDateTime 本地时间格式', () => {
  const s = S.formatDateTime(new Date(2026, 10, 24, 9, 5, 3));
  assert.equal(s, '2026/11/24 09:05:03');
});

// ---------- 7. 后端迁移/路由/挂载 ----------
test('后端迁移+路由+server 挂载', () => {
  const mig = fs.readFileSync(path.join(root, 'src/db/migrateStocktakes.js'), 'utf8');
  assert.ok(mig.includes('CREATE TABLE IF NOT EXISTS stocktake_archives'), '归档表建表');
  assert.ok(!/DROP\s+TABLE/i.test(mig.replace(/\/\/[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '')), '迁移不得 DROP');
  const route = fs.readFileSync(path.join(root, 'src/routes/stocktakes.js'), 'utf8');
  assert.ok(route.includes("router.use(menuGate('stocktake'))"), '菜单门禁');
  assert.ok(route.includes('readonlyGate'), '只读角色拦截');
  const srv = fs.readFileSync(path.join(root, 'src/server.js'), 'utf8');
  assert.ok(srv.includes("'/api/stocktakes'"), 'server 挂载');
  assert.ok(srv.includes("'stocktake_archives'"), 'health counts 含归档表');
});

test('前端版本 + MAP + CSS', () => {
  const loader = fs.readFileSync(path.join(root, 'public/js/_page_loader.js'), 'utf8');
  assert.ok(loader.includes("stocktake:        'js/stocktake.js'"), 'MAP 指向真实页面脚本');
  const bv = Number((loader.match(/BUILD_VERSION = 'v=(\d+)'/) || [])[1] || 0);
  assert.ok(bv >= 137, 'BUILD >= v137（含盘点单多次打印/归档筛选备注迭代）');
  const html = fs.readFileSync(path.join(root, 'public/app.html'), 'utf8');
  assert.ok(/css\/style\.css\?v=\d+/.test(html), 'CSS 带版本号');
  assert.ok(Number((html.match(/css\/style\.css\?v=(\d+)/) || [])[1] || 0) >= 31, 'CSS >= v31（录入聚焦行高亮）');
  const css = fs.readFileSync(path.join(root, 'public/css/style.css'), 'utf8');
  assert.ok(css.includes('.st-toolbar') && css.includes('.st-table'), '盘点单 CSS');
});

test('★ 页面注册是「函数」（tabs._view 直接 fn(el)，对象会导致空白页）', () => {
  const code = fs.readFileSync(path.join(root, 'public/js/stocktake.js'), 'utf8');
  const window = { ERP: { PERM_LIST: [], PERMS: new Set(), USER: null }, ERP_PAGES: {} };
  const vm = require('node:vm');
  vm.runInNewContext(code, { window, module: { exports: {} }, require, console, Date, Math, JSON, Number, String, Array, Object, Set, Map, isFinite, parseInt, parseFloat });
  assert.equal(typeof window.ERP_PAGES.stocktake, 'function', 'stocktake 注册为渲染函数');
  assert.equal(typeof window.ERP_PAGES.stocktake_detail, 'function', 'stocktake_detail 注册为渲染函数');
  assert.equal(typeof window.ERP_PAGES.stocktake_wdt, 'function', 'stocktake_wdt 注册为渲染函数（旺店通WMS入口）');
  assert.ok(window.ERP_PAGES.stocktake !== window.ERP_PAGES.stocktake_wdt, '两个入口是独立实例（source 各自固定，状态不串）');
});

test('★ 2026-11-27：归档 source 绑定到实例闭包，不依赖全局 __ERP_CURRENT_PAGE__ 时序', () => {
  const src = fs.readFileSync(path.join(root, 'public/js/stocktake.js'), 'utf8');
  assert.ok(/function createPage\(pageId\)/.test(src), 'createPage 接收 pageId 参数');
  assert.ok(/const instanceSource = sourceOf\(resolvedPageId\)/.test(src), 'source 在实例闭包内固定');
  assert.ok(/source: instanceSource,/.test(src), '归档用实例级 source（不再用 currentPageId 全局值）');
  assert.ok(/const mountBests = createPage\(PAGE\)/.test(src), '百世入口显式传 PAGE');
  assert.ok(/const mountWdt = createPage\(PAGE_WDT\)/.test(src), '旺店通入口显式传 PAGE_WDT');
  // 不应再在 mount 里读全局覆盖 currentPageId
  assert.ok(!/currentPageId = \(typeof window !== 'undefined' && window\.__ERP_CURRENT_PAGE__\)/.test(src), 'mount 不再读全局 __ERP_CURRENT_PAGE__');
});

test('备份清单同步 stocktake_archives', () => {
  for (const f of ['src/db/dbPath.js', 'src/db/restoreGuard.js', 'scripts/deploy.js', 'scripts/prepublish-export.js', 'scripts/make-restore-bundle.js']) {
    const c = fs.readFileSync(path.join(root, f), 'utf8');
    assert.ok(c.includes('stocktake_archives'), f + ' 应含 stocktake_archives');
  }
});

// ---------- 8. v93 归档改造 ----------
test('归档=全部库位类型（不看当前筛选）+ 归档确认提示', () => {
  const src = fs.readFileSync(path.join(root, 'public/js/stocktake.js'), 'utf8');
  // ★ 盘点方式切换后，归档在货品盘点时跳过 filterAndSort，库位盘点仍用 TYPES 全量
  assert.ok(/filterAndSort\(rawRows, (TYPES|typesOf\(profile\)),/.test(src), '库位盘点归档用全部类型过滤（不看 selected）');
  assert.ok(/不看当前筛选/.test(src), '提示文案说明不看当前筛选');
  assert.ok(/type_filter: stocktakeMode === MODE_GOODS \? '货品盘点' : '全部库位'/.test(src), '归档标记=全部库位或货品盘点');
});

test('归档列表新列：时间(YYYY-MM-DD HH:MM:SS)/货主/库存数量/可用库存数量 + 四操作', () => {
  const src = fs.readFileSync(path.join(root, 'public/js/stocktake.js'), 'utf8');
  for (const h of ['时间', '货主名称', '库存数量', '可用库存数量', '操作']) {
    assert.ok(src.includes("'" + h + "'"), '表头含 ' + h);
  }
  assert.ok(src.includes('st-arch-export'), '导出按钮');
  assert.ok(src.includes('录入盘点结果'), '录入盘点结果按钮');
  const route = fs.readFileSync(path.join(root, 'src/routes/stocktakes.js'), 'utf8');
  assert.ok(route.includes('archive_date:'), 'DTO 带归档日期');
  assert.ok(route.includes('archive_time:') && route.includes('slice(0, 19)'), 'DTO 带完整归档时间（含时分秒）');
  assert.ok(src.includes('a.archive_time'), '前端使用 archive_time 展示');
  assert.ok(route.includes('stocktotal:') && route.includes('avail_total:'), 'DTO 带库存/可用合计');
});

test('盘点结果录入：日期改为按日范围组件 + 最近7天默认 + 有数据日期标绿', () => {
  const arc = fs.readFileSync(path.join(root, 'public/js/stocktake-archive.js'), 'utf8');
  // 旧的两个 input[type=date] 已移除，改用全局 DateRangePicker（固定按日，只按日查询）
  assert.ok(!arc.includes('id="stArchStart"') && !arc.includes('id="stArchEnd"'), '不再用起止两个日期输入');
  assert.ok(arc.includes("new window.DateRangePicker"), '使用范围选择组件');
  assert.ok(arc.includes("mode: 'day'"), '固定按日维度');
  assert.ok(arc.includes("slot.querySelector('.drp-mode')") && arc.includes("sel.style.display = 'none'"), '隐藏维度下拉，禁止切到按周/按月');
  assert.ok(arc.includes('t.getDate() - 6') && arc.includes('getFullYear()'), '默认最近7天（含今天，按本地日期算避免UTC偏移）');
  assert.ok(arc.includes('coverageProvider') && arc.includes('/archives/day-coverage'), '有数据日期标绿');
  assert.ok(arc.includes('onChange: (v) =>'), '选完日期即按日范围刷新');
  const route = fs.readFileSync(path.join(root, 'src/routes/stocktakes.js'), 'utf8');
  assert.ok(route.includes("router.get('/archives/day-coverage'"), '后端提供归档日期覆盖接口');
});

test('归档列表页导出：先用 archive_id 取报告列表再按 report_id 导出（修复 404）', () => {
  const arc = fs.readFileSync(path.join(root, 'public/js/stocktake-archive.js'), 'utf8');
  // 旧 bug：拼成 /<archiveId>/report/export，段顺序反了且传错 ID → 404
  assert.ok(!arc.includes("API_BASE + '/' + id + '/report/export'"), '不应再用错误的段顺序拼接导出 URL');
  // 新逻辑：先取 /reports 拿 report_id，再走后端真实路由 /report/:reportId/export
  assert.ok(arc.includes("API_BASE + '/' + id + '/reports'"), '应先按 archive_id 取报告列表');
  assert.ok(arc.includes('reports[0].report_id'), '应取最新报告的 report_id');
  assert.ok(arc.includes("API_BASE + '/report/' + rid + '/export'"), '应按 report_id 导出');
  assert.ok(arc.includes('该归档尚未录入盘点'), '无报告时应友好提示而非发错请求');
  // 后端确实存在该路由（防止后端路由名变更导致再次 404）
  const route = fs.readFileSync(path.join(root, 'src/routes/stocktakes.js'), 'utf8');
  assert.ok(route.includes("router.get('/report/:reportId/export'"), '后端导出路由须保持 /report/:reportId/export');
});

test('归档详情跳转独立标签页（stocktake_detail）+ 返回按钮', () => {
  const src = fs.readFileSync(path.join(root, 'public/js/stocktake.js'), 'utf8');
  assert.ok(src.includes("const DETAIL_PAGE = 'stocktake_detail'"), '详情页面 ID');
  assert.ok(src.includes("ERP_PAGES[DETAIL_PAGE] = createDetailPage()"), '注册详情页面');
  assert.ok(src.includes('stBack') && src.includes('返回录入'), '返回按钮文案「返回录入」');
  // ★ 2026-11-28：返回统一跳「盘点结果录入」页（stocktake_archive），携带上下文定位
  assert.ok(src.includes("const ARCHIVE_PAGE = 'stocktake_archive'"), '返回目标=盘点结果录入页');
  assert.ok(/ERP\.tabs\.open\(ARCHIVE_PAGE\)/.test(src), '返回打开 ARCHIVE_PAGE');
  assert.ok(src.includes('__STOCKTAKE_RETURN_FOCUS__'), '携带归档上下文');
  const tabs = fs.readFileSync(path.join(root, 'public/js/tabs.js'), 'utf8');
  assert.ok(tabs.includes("stocktake_detail: { title: '盘点归档详情'"), 'tabs PAGE_META');
  const loader = fs.readFileSync(path.join(root, 'public/js/_page_loader.js'), 'utf8');
  assert.ok(loader.includes("stocktake_detail: 'js/stocktake.js'"), 'loader MAP');
  const app = fs.readFileSync(path.join(root, 'public/js/app.js'), 'utf8');
  assert.ok(app.includes("ERP.PERMS.add('stocktake_detail')"), '权限继承');
});

test('删除归档随机4位数字验证（前端防误触 + 后端级联删报告）', () => {
  const route = fs.readFileSync(path.join(root, 'src/routes/stocktakes.js'), 'utf8');
  assert.ok(route.includes('DELETE FROM ${REPORT_TABLE} WHERE archive_id'), '级联删报告');
  assert.ok(!route.includes('checkOpPasscode'), '后端不再做口令强校验（改为前端随机4位）');
  const src = fs.readFileSync(path.join(root, 'public/js/stocktake.js'), 'utf8');
  assert.ok(src.includes('ERP.promptNumericCode'), '前端弹随机数字验证');
  assert.ok(src.includes('删除归档 · 随机数字验证'), '弹窗标题');
  assert.ok(!src.includes('{ opPassword: pwd }'), '不再提交口令');
});

test('loadArchives 重建 DOM 后重绑归档行按钮（点查看能跳转）', () => {
  const src = fs.readFileSync(path.join(root, 'public/js/stocktake.js'), 'utf8');
  assert.ok(/function bindArchiveRows\(\)/.test(src), '抽出 bindArchiveRows 辅助函数');
  const la = src.slice(src.indexOf('async function loadArchives'));
  const block = la.slice(0, la.indexOf('\n    }'));
  const iHtml = block.indexOf('box.innerHTML = archiveTable()');
  const iBind = block.indexOf('bindArchiveRows()');
  assert.ok(iHtml >= 0 && iBind > iHtml, 'loadArchives 中 innerHTML 之后调用 bindArchiveRows');
  assert.ok(/querySelectorAll\('\.st-view'\).*viewArchive/.test(src), '.st-view 绑定 viewArchive');
});

test('列表查询 SELECT 含 rows_json（否则库存/可用合计恒为 0）', () => {
  const route = fs.readFileSync(path.join(root, 'src/routes/stocktakes.js'), 'utf8');
  const start = route.indexOf("router.get('/',");
  const end = route.indexOf("router.get('/:id'", start);
  const block = route.slice(start, end);
  assert.ok(/SELECT[\s\S]*?rows_json[\s\S]*?FROM \$\{TABLE\}/.test(block), '列表 SELECT 含 rows_json');
  assert.ok(/toDto\(req, r, false\)/.test(block), '列表不返回大 rows（includeRows=false）');
});

// ---------- 9. 内容指纹 / 打印批次 ----------
test('contentHash 同一货主+同一数据稳定，内容不同则不同', () => {
  const rows = [{ location: 'JX-1', goods_code: 'A1', stock_qty: 1, avail_qty: 1 }];
  const h1 = S.contentHash('佐雍西玛', rows);
  const h2 = S.contentHash('佐雍西玛', rows);
  assert.equal(h1, h2, '同内容同哈希');
  const h3 = S.contentHash('佐雍西玛', [{ ...rows[0], avail_qty: 2 }]);
  assert.notEqual(h1, h3, '内容不同哈希不同');
  assert.notEqual(h1, S.contentHash('别的货主', rows), '货主不同哈希不同');
});

test('打印 HTML 页脚右侧显示批次号（打印批次）', () => {
  const rows = [{ location: 'JX-1', goods_code: 'A1', goods_name: 'a', purpose: '拣选库位', stock_qty: 1, avail_qty: 1 }];
  const html = S.buildPrintHtml([rows], 'X', 't', null, 'PD20261124001', '');
  assert.ok(html.includes('ftr-batch'), '批次元素');
  assert.ok(html.includes('打印批次：PD20261124001'), '批次号文本');
  assert.ok(/\.ftr-batch\{position:absolute;right:0/.test(html), '右下角定位');
});

test('打印批次 API + 迁移 + 批次表加入备份清单', () => {
  const route = fs.readFileSync(path.join(root, 'src/routes/stocktakes.js'), 'utf8');
  assert.ok(route.includes("router.get('/batches'"), '批次列表端点');
  assert.ok(route.includes("router.post('/batches'"), '批次创建端点');
  assert.ok(route.includes('content_hash'), '按内容指纹去重');
  assert.ok(/PD.*\d{8}/.test(route) || route.includes("'PD'"), '批次号前缀 PD+日期');
  const mig = fs.readFileSync(path.join(root, 'src/db/migrateStocktakes.js'), 'utf8');
  assert.ok(mig.includes('stocktake_print_batches'), '批次表迁移');
  const dbPath = fs.readFileSync(path.join(root, 'src/db/dbPath.js'), 'utf8');
  assert.ok(dbPath.includes('stocktake_print_batches'), '备份清单含批次表');
});

test('前端：点击打印生成批次 + 归档携带批次 + 归档独立清空展示（归档详情无打印按钮）', () => {
  const src = fs.readFileSync(path.join(root, 'public/js/stocktake.js'), 'utf8');
  assert.ok(src.includes("API.post(API_BASE + '/batches'"), '打印时登记批次');
  assert.ok(/batch_no:\s*batchNo/.test(src), '归档携带批次');
  // ★ 2026-11-25 需求1：归档详情「查看」取消打印按钮及其功能（doPrint 仍供主页面打印使用）
  assert.ok(!/const dp = \$\('stDetailPrint'\)/.test(src), '归档详情无重印事件');
  assert.ok(/batch_ids:\s*sessionBatchIds/.test(src), '归档提交本次所有打印批次 ID');
  // ★ 归档按钮回归主页面 v191
  assert.ok(!/stArchOpen/.test(src), '工具栏不再有「归档记录」跳转按钮');
  assert.ok(/id=.stArchive./.test(src) && /doArchive/.test(src), '主页面保留归档按钮');
  assert.ok(/entry-status/.test(src) && /entrySt\.options/.test(src), '录入时拉本归档的录入状态');
  assert.ok(src.includes('stBatchSel'), '批次筛选下拉');
});

// ---------- 10. v98 重复打印确认 + 未打印归档生成批次 ----------
test('重复打印弹窗按「当前筛选数据指纹」判定（切类型不误报）', () => {
  const src = fs.readFileSync(path.join(root, 'public/js/stocktake.js'), 'utf8');
  assert.ok(/let printedHashes = new Set\(\)/.test(src), '用数据指纹集合记录已打印（非单一布尔）');
  assert.ok(src.includes('已有数据被打印过，是否确认再次打印？'), '重复打印确认文案');
  const dm = src.slice(src.indexOf('async function doPrintMain'));
  const block = dm.slice(0, dm.indexOf('\n    }'));
  // ★ 盘点方式切换后 contentHash 加了第三个参数 mode
  assert.ok(/contentHash\(ownerName, previewRows, stocktakeMode(, profile)?\)/.test(block), '哈希基于当前筛选的 previewRows + 盘点方式');
  assert.ok(/printedHashes\.has\(curHash\)[\s\S]*?confirm\(/.test(block), '仅当前数据打印过才弹窗');
  assert.ok(/printedHashes\.add\(curHash\)/.test(block), '打印成功后记录当前数据指纹');
  assert.ok(/currentBatch = '';[\s\S]{0,180}?printedHashes = new Set\(\)/.test(src), '新导入重置打印指纹');
});

test('未打印却归档 → 归档时生成排序批次；打印过的沿用原批次不重生成', () => {
  const src = fs.readFileSync(path.join(root, 'public/js/stocktake.js'), 'utf8');
  assert.ok(/let batchNo = currentBatch;/.test(src), '沿用已打印批次');
  assert.ok(/if \(!batchNo\) \{[\s\S]{0,300}?API\.post\(API_BASE \+ '\/batches'/.test(src), '未打印时生成批次');
  // ★ 2026-11-26：归档成功后立即清空本地数据，不再记录 currentBatch（归档=保存+清空一步完成）
  assert.ok(/toast\('已归档'.*success[\s\S]{0,500}?rawRows = \[\]; rawRowsLocation = \[\]; rawRowsGoods = \[\]/.test(src), '归档成功后立即清空本地数据');
});

// ---------- 11. v102 多批次累积录入 ----------
test('后端：录入状态/未打印数据端点 + 累积报告 + 导出未录入显示未录入', () => {
  const route = fs.readFileSync(path.join(root, 'src/routes/stocktakes.js'), 'utf8');
  assert.ok(route.includes("router.get('/:id/entry-status'"), '录入状态端点');
  assert.ok(route.includes("router.get('/:id/unprinted'"), '未打印数据端点');
  assert.ok(route.includes('entrySvc.unprintedRows'), '用未打印数据服务');
  assert.ok(route.includes('batch_key'), '提交按 batch_key 标识批次');
  assert.ok(/\['all', 'unprinted'\]\.includes\(batchKey\)/.test(route), 'batch_key 白名单用 includes');
  assert.ok(route.includes('submittedSet.add'), '记录已提交批次');
  assert.ok(route.includes('entrySvc.mergeSubmission'), '按行指纹合并进累积报告');
  assert.ok(route.includes("SELECT * FROM ${REPORT_TABLE} WHERE archive_id=? ORDER BY report_id DESC LIMIT 1"), '一个归档一份累积报告');
  assert.ok(!/rows\.map\(\(x\) => \(\{ \.\.\.x, actual_qty:/.test(route), '不再把未提交实盘改成0');
});

test('前端：录入批次下拉 + 未提交提醒弹窗 + 导出提醒', () => {
  const src = fs.readFileSync(path.join(root, 'public/js/stocktake.js'), 'utf8');
  assert.ok(src.includes('showUnsubmittedDialog'), '未提交批次提醒弹窗');
  assert.ok(src.includes('生成录入'), '提醒弹窗的生成录入跳转按钮');
  assert.ok(src.includes('batch_key: activeOptionKey'), '提交携带当前批次标识');
  assert.ok(/entrySt\.unsubmitted/.test(src), '提交后按未提交情况提醒');
  assert.ok(src.includes('loadOptionRows'), '按批次加载行数据');
  assert.ok(src.includes("'unprinted'") && src.includes("'all'"), '全部/未打印数据选项');
});

test('提交过某批次后「全部」不再作为候选项（避免覆盖已录入批次）', () => {
  const route = fs.readFileSync(path.join(root, 'src/routes/stocktakes.js'), 'utf8');
  assert.ok(route.includes("const partialDone = submitted.some((k) => k !== 'all')"), '识别已提交具体批次');
  assert.ok(route.includes("if (partialDone) options = options.filter((o) => o.key !== 'all')"), '剔除「全部」选项');
  const src = fs.readFileSync(path.join(root, 'public/js/stocktake.js'), 'utf8');
  assert.ok(/activeOptionKey = opts\.some\(\(o\) => o\.key === 'all'\) \? 'all'/.test(src), '默认选中改为取可用选项');
});

// ---------- 12. v105 库位规则 + 打印方式 + 打印次数 ----------
test('parseLocation：9位库位 G01-08-42 = G区/01通道/08组/4层/2位', () => {
  const p = S.parseLocation('G01-08-42');
  assert.equal(p.valid9, true);
  assert.equal(p.zone, 'G');
  assert.equal(p.aisle, 'G01');
  assert.equal(p.group, '08');
  assert.equal(p.groupNo, 8);
  assert.equal(p.level, 4);
  assert.equal(p.slot, 2);
  assert.equal(p.odd, false, '08 为双数');
  assert.equal(S.parseLocation('G01-07-11').odd, true, '07 为单数');
});

test('parseLocation：非9位库位一律按1层，宽松提取通道', () => {
  const p = S.parseLocation('G01');
  assert.equal(p.valid9, false);
  assert.equal(p.level, 1);
  assert.equal(p.aisle, 'G01', '宽松提取通道');
  assert.equal(S.parseLocation('CC-02').level, 1);
  assert.equal(S.parseLocation('').aisle, '');
});

test('filterAndSort：通道打印（多选）+ 层高打印（多选）+ 单双分打（单数在前）', () => {
  const rows = [
    { location: 'G01-08-11', purpose: '拣选库位' },
    { location: 'G01-07-11', purpose: '拣选库位' },
    { location: 'G02-03-21', purpose: '拣选库位' },
  ];
  const byChan = S.filterAndSort(rows, [S.TYPE_PICK], { channel: ['G01'] });
  assert.equal(byChan.length, 2, '通道筛选');
  const byLevel = S.filterAndSort(rows, [S.TYPE_PICK], { level: [2] });
  assert.equal(byLevel.length, 1, '层高筛选');
  const parity = S.filterAndSort(rows, [S.TYPE_PICK], { parity: true });
  assert.equal(parity[0].location, 'G01-07-11', '单数库位组在前');
});

test('层高归并：6/7/8 层统一归入「6层及以上」档', () => {
  // levelOf：≥6 一律归到 6
  assert.equal(S.levelOf('G01-08-61'), 6, '6层 → 6');
  assert.equal(S.levelOf('G01-08-71'), 6, '7层 → 6');
  assert.equal(S.levelOf('G01-08-81'), 6, '8层 → 6');
  assert.equal(S.levelOf('G01-08-51'), 5, '5层保持');
  assert.equal(S.levelOf('G01'), 1, '非9位按1层');
  // 筛选：勾选「6层及以上」(值6) 时，6/7/8 层的库位都应命中
  const rows = [
    { location: 'G01-08-61', purpose: '拣选库位' },
    { location: 'G01-08-71', purpose: '拣选库位' },
    { location: 'G01-08-81', purpose: '拣选库位' },
    { location: 'G01-08-31', purpose: '拣选库位' },
  ];
  const byCap = S.filterAndSort(rows, [S.TYPE_PICK], { level: [6] });
  assert.equal(byCap.length, 3, '6/7/8 层都归入 6 层档，共 3 条');
  assert.ok(!byCap.some((r) => r.location === 'G01-08-31'), '3层不命中');
  // scopeOfTypes 收集到的层高也已归并
  const scope = S.scopeOfTypes(rows, ['拣选库位']);
  assert.ok(scope.levels.has(6) && !scope.levels.has(7) && !scope.levels.has(8), '层高集合含6不含7/8');
});

test('availableAisles：去重列出区+通道（含分析不出前缀的「未知」）', () => {
  const rows = [{ location: 'G01-08-42' }, { location: 'G01-07-11' }, { location: 'G02-03-21' }];
  assert.deepEqual(S.availableAisles(rows), ['G01', 'G02']);
  const withUnknown = [{ location: 'G01-08-42' }, { location: '临时位' }, { location: '' }];
  assert.ok(S.availableAisles(withUnknown).includes('未知'), '含未知选项');
  const aisles = S.availableAisles(withUnknown);
  assert.equal(aisles[aisles.length - 1], '未知', '★「未知」排在最后');
  assert.equal(S.aisleOf('临时位'), '未知');
  assert.equal(S.aisleOf(''), '未知');
  const rows2 = [{ location: '临时位', purpose: '拣选库位' }, { location: 'G01-08-42', purpose: '拣选库位' }];
  const unk2 = S.filterAndSort(rows2, ['拣选库位'], { channel: ['未知'] });
  assert.equal(unk2.length, 1, '未知通道只选中分析不出来的行');
  assert.equal(unk2[0].location, '临时位');
});

test('打印方式文本 printModeText：通道/先单后双/层高组合，默认全部', () => {
  assert.equal(S.printModeText({}), '默认（全部库位）');
  assert.equal(S.printModeText({ channel: ['G01', 'G02'] }), '通道：G01、G02');
  assert.ok(S.printModeText({ parity: true }).includes('先单后双'), '单双分打已更名先单后双');
  assert.ok(!S.printModeText({ parity: true }).includes('单双分打'), '不再出现旧名');
  assert.ok(S.printModeText({ level: [3, 1, 2] }).includes('层高：1层、2层、3层'), '层高按数字升序');
  // ★ 6 层档标签改为「6层及以上」
  assert.ok(S.printModeText({ level: [6] }).includes('层高：6层及以上'), '6层档显示「6层及以上」');
  const all = S.printModeText({ channel: ['G01'], parity: true, level: [2, 5] });
  assert.ok(all.includes('通道：G01') && all.includes('先单后双') && all.includes('层高：2层、5层'), '组合文本');
  assert.ok(all.indexOf('通道') < all.indexOf('先单后双') && all.indexOf('先单后双') < all.indexOf('层高'), '组合顺序');
});

test('打印页脚左下角显示当前打印方式', () => {
  const rows = [{ location: 'G01-08-42', goods_code: 'A1', goods_name: '水', purpose: '拣选库位' }];
  const html = S.buildPrintHtml([rows], 'X', 't', null, 'PD20261124001', '通道：G01；先单后双');
  assert.ok(html.includes('ftr-mode'), '页脚打印方式元素');
  assert.ok(html.includes('排序方式：通道：G01；先单后双'), '左下角打印方式文本');
  assert.ok(html.includes('.ftr-mode{position:absolute;left:0;top:0'), '左下角定位');
  assert.ok(html.includes('ftr-batch') && html.includes('打印批次：PD20261124001'), '批次仍在右下');
});

// ---------- 13. v112 清洗透视合并 ----------
test('清洗按「库位+代码+条码+名称+生产日期+失效日期」透视合并，数量求和', () => {
  const aoa = [
    ['货主名称', '货物代码', '货物条码', '货物名称', '库位', '库位用途', '库存数量', '可用包装数量', '生产日期', '失效日期'],
    ['沃谷', 'a1', '690', '薯片', 'CC01-01', '中转库位', '1', '1', '2026-07-23', '2028-01-19'],
    ['沃谷', 'a1', '690', '薯片', 'CC01-01', '中转库位', '1', '1', '2026-07-23', '2028-01-19'],
    ['沃谷', 'a2', '691', '饼干', 'CC01-02', '中转库位', '3', '2', '2026-01-01', '2027-01-01'],
  ];
  const r = S.cleanRows(aoa);
  assert.equal(r.rows.length, 2, '重复行合并为一条');
  const first = r.rows.find((x) => x.goods_code === 'a1');
  assert.equal(first.stock_qty, '2', '库存数量求和');
  assert.equal(first.avail_qty, '2', '可用数量求和');
  assert.equal(first._merged, 2, '记录合并行数');
  assert.ok(r.warnings.some((w) => w.indexOf('透视合并') >= 0), '提示已合并');
  const diff = [
    ['货主名称', '货物代码', '货物条码', '货物名称', '库位', '库位用途', '库存数量', '可用包装数量', '生产日期', '失效日期'],
    ['沃谷', 'a1', '690', '薯片', 'CC01-01', '中转库位', '1', '1', '2026-07-23', '2028-01-19'],
    ['沃谷', 'a1', '690', '薯片', 'CC01-01', '中转库位', '1', '1', '2026-08-23', '2028-01-19'],
  ];
  assert.equal(S.cleanRows(diff).rows.length, 2, '生产日期不同不合并');
});

// ---------- 14. v113/v114 导入进度 + 打印前置校验 + 反选 + 草稿 + 清空 ----------
test('导入进度 + 打印前置校验 + 通道反选 + 刷新保留草稿 + 清空按钮', () => {
  const src = fs.readFileSync(path.join(root, 'public/js/stocktake.js'), 'utf8');
  assert.ok(src.includes('let importPct = 0'), '导入进度状态');
  assert.ok(/function setImportPct\(p\)/.test(src), '设置进度函数');
  assert.ok(/setImportPct\(100\)/.test(src), '导入成功置 100%');
  assert.ok(src.includes('stProgressBar') && src.includes('stProgressTxt'), '进度条 DOM');
  assert.ok(/setImportPct\(0\);[\s\S]{0,200}?导入失败/.test(src), '解析 0 行视为导入失败');
  // 导入即完成清洗 → 无独立「数据清洗/分析」按钮
  assert.ok(!/id="stAnalyze"/.test(src), '已移除「数据清洗」按钮');
  assert.ok(!/function doAnalyze/.test(src), '已移除 doAnalyze');
  // 打印前置校验
  assert.ok(/alert\('尚未导入数据，无法打印/.test(src), '未导入时打印弹窗提示');
  const dp = src.slice(src.indexOf('async function doPrintMain'));
  const guard = dp.slice(0, dp.indexOf('const curHash'));
  assert.ok(/if \(!rawRows\.length \|\| importPct < 100\)/.test(guard), '打印前校验是否已导入数据');
  assert.ok(/return;/.test(guard), '校验不通过直接返回');
  // 通道反选
  assert.ok(src.includes('stChanInvert'), '反选按钮');
  assert.ok(/el\.checked = !el\.checked/.test(src), '反选实现');
  // 草稿
  assert.ok(/DRAFT_KEY = 'erp_stocktake_draft_v1'/.test(src), '草稿 key');
  assert.ok(/function saveDraft\(\)/.test(src) && /function loadDraft\(\)/.test(src), '保存/恢复草稿');
  assert.ok(/localStorage\.setItem\(draftKey\(\)/.test(src), '写入本地存储');
  assert.ok(/if \(!rawRows\.length\) loadDraft\(\)/.test(src), 'mount 时恢复草稿');
  // 清空
  assert.ok(src.includes("'stClear'"), '清空按钮');
  assert.ok(/function doClear\(\)/.test(src), '清空函数');
  assert.ok(/rawRows = \[\][\s\S]{0,200}?previewRows = \[\][\s\S]{0,400}?clearDraft\(\)/.test(src), '清空数据并删草稿');
});

// ---------- 15. v115 汇总行可用数量合计 ----------
test('汇总行显示可用数量合计（按当前展示数据）', () => {
  const src = fs.readFileSync(path.join(root, 'public/js/stocktake.js'), 'utf8');
  assert.ok(/const sumOf = \(key\) => previewRows\.reduce/.test(src), '按 previewRows 求和');
  assert.ok(/sumOf\('avail_qty'\)/.test(src), '可用数量合计');
  assert.ok(/sumOf\('stock_qty'\)/.test(src), '库存合计');
  assert.ok(src.includes('可用数量') && src.includes('合计'), '汇总文案（旺店通改为可发库存合计）');
  assert.ok(src.includes('st-sum-qty'), '汇总样式类');
  const rows = [{ avail_qty: '3', stock_qty: '5' }, { avail_qty: '10', stock_qty: '12' }, { avail_qty: '', stock_qty: '1' }];
  const avail = rows.reduce((s, r) => s + S.toNum(r.avail_qty), 0);
  const stock = rows.reduce((s, r) => s + S.toNum(r.stock_qty), 0);
  assert.equal(avail, 13);
  assert.equal(stock, 18);
  assert.equal(S.numText(avail), '13', '整数不带小数点');
});

// ---------- 16. 打印次数提醒 ----------
test('库位类型切换后：不属于该类型的通道/层高置灰不可选', () => {
  const rows = [
    { location: 'G01-08-42', purpose: '拣选库位' },
    { location: 'G02-03-21', purpose: '拣选库位' },
    { location: 'CC01-01', purpose: '存储库位' },
    { location: 'ZZ-1', purpose: '其他库位' },
  ];
  // 只选拣选 → 只有 G01/G02 可选，CC01 不可选
  const pick = S.scopeOfTypes(rows, ['拣选库位']);
  assert.equal(pick.limited, true);
  assert.ok(pick.aisles.has('G01') && pick.aisles.has('G02'), '拣选类型含 G01/G02');
  assert.ok(!pick.aisles.has('CC01'), '拣选类型不含 CC01（应置灰）');
  // 只选存储 → 只有 CC01 可选
  const store = S.scopeOfTypes(rows, ['存储库位']);
  assert.ok(store.aisles.has('CC01'), '存储类型含 CC01');
  assert.ok(!store.aisles.has('G01'), '存储类型不含 G01（应置灰）');
  // 多选合并
  const both = S.scopeOfTypes(rows, ['拣选库位', '存储库位']);
  assert.ok(both.aisles.has('G01') && both.aisles.has('CC01'), '多选合并可用通道');
  // 未选任何类型 → 不限制（全部可选，等于不置灰）
  const none = S.scopeOfTypes(rows, []);
  assert.equal(none.limited, false, '未选类型时不置灰');

  // 层高同样受限：拣选的库位是 4 层/2 层，存储的是 1 层
  assert.ok(pick.levels.has(4) && pick.levels.has(2), '拣选层高 2/4');
  assert.ok(!pick.levels.has(1), '拣选类型不含 1 层');
  assert.ok(store.levels.has(1) && !store.levels.has(4), '存储只有 1 层');

  // 前端实现：置灰用 disabled + st-ck-dis 类，反选只对可选项生效
  const src = fs.readFileSync(path.join(root, 'public/js/stocktake.js'), 'utf8');
  // ★ 盘点方式切换后 scopeOfTypes 加第三个参数 mode
  assert.ok(/function scopeOfTypes\(rows, selectedTypes, mode(, profile)?\)/.test(src), 'scopeOfTypes 实现');
  assert.ok(/const chDisabled = \(a\) => scope\.limited && !scope\.aisles\.has\(a\)/.test(src), '通道置灰判定');
  assert.ok(/const lvDisabled = \(n\) => scope\.limited && !scope\.levels\.has\(n\)/.test(src), '层高置灰判定');
  assert.ok(/st-ck-dis/.test(src), '置灰样式类');
  assert.ok(/\(dis \? ' disabled' : ''\)/.test(src), '置灰时 disabled');
  assert.ok(/if \(!el\.disabled\) el\.checked = !el\.checked/.test(src), '反选跳过置灰项');
  assert.ok(/rerenderPrintModeBar/.test(src), '类型切换后重绘打印方式栏');
  // CSS 置灰样式
  const css = fs.readFileSync(path.join(root, 'public/css/style.css'), 'utf8');
  assert.ok(css.includes('.st-ck-dis'), 'CSS 含置灰类');
});

test('归档详情：查看模式取消打印按钮，仅保留导出；导出 Excel（货品汇总+盘点明细）', () => {
  const src = fs.readFileSync(path.join(root, 'public/js/stocktake.js'), 'utf8');
  // ★ 2026-11-25 需求1：查看模式取消打印按钮及其功能
  assert.ok(!src.includes('id="stDetailPrint"'), '查看模式不再有打印按钮');
  assert.ok(!/const dp = \$\('stDetailPrint'\)/.test(src), '打印按钮事件绑定已移除');
  assert.ok(src.includes('id="stDetailExport"'), '导出按钮存在');
  assert.ok(/>⬇ 导出</.test(src), '按钮文案「⬇ 导出」');
  // 仅在查看模式显示导出（录入模式是新增盘盈行+提交按钮）
  assert.ok(/isEntry\s*\?\s*'<button id="stAddManualRow"/.test(src), '录入模式显示新增盘盈行按钮');
  assert.ok(/id="stSubmitCount"/.test(src), '录入模式显示提交按钮');
  // 导出实现
  assert.ok(/async function exportDetailExcel\(btn\)/.test(src), '导出函数');
  assert.ok(/const head = wdt[\s\S]{0,400}?\? \['序号', '条码', '名称', WDT_LABELS/.test(src), '旺店通表头用 WDT_LABELS');
  assert.ok(/: \['序号', '条码', '名称', '代码', '库位', '可用数量', '实盘数量', '差异', '生产日期', '失效日期', '保质期', '库位用途', '备注'\]/.test(src), '百世表头保持新序+备注列');
  assert.ok(/XLSX\.utils\.aoa_to_sheet\(aoa\)/.test(src), '用 SheetJS 生成工作表');
  assert.ok(/XLSX\.writeFile\(wb, fname\)/.test(src), '写出 xlsx 文件');
  assert.ok(/toNum\(r\.avail_qty\)/.test(src), '可用数量写数值类型');
  assert.ok(src.includes("miss ? '未录入' :"), '未录入行显示未录入');
  assert.ok(/ERP\.ensureXlsx/.test(src), '懒加载 SheetJS 组件');
  // ★ 需求3：货品汇总 sheet（首列新增序号，与盘点明细一致）
  assert.ok(src.includes("XLSX.utils.book_append_sheet(wb, gws, '货品汇总')"), '导出含货品汇总 sheet');
  assert.ok(/buildGoodsSummary\(detail\.rows\)/.test(src), '货品汇总基于行数据');
  assert.ok(/const gHead = \['序号', '货物代码', '货物条码', '货物名称', \(wdt \? WDT_LABELS\.avail_qty : '可用库存数量'\), '实盘数量', '差异'\]/.test(src), '货品汇总表头含序号（旺店通改可发库存）');
  // ★ 需求2：命名 = 盘点报告+日期+货主+备注（不走时间戳）
  assert.ok(src.includes('const fname = detailExportName(detail.archive)'), '文件名用 detailExportName');
  assert.ok(!/ERP\.stampedName\(base/.test(src), '不再带机器时间戳');
  // 事件绑定
  assert.ok(/const ex = \$\('stDetailExport'\); if \(ex\) ex\.onclick = \(\) => exportDetailExcel\(ex\)/.test(src), '绑定点击事件');
});

test('货品汇总 buildGoodsSummary：按代码+条码+名称合并（无日期），统计可用/实盘/差异', () => {
  const rows = [
    { goods_code: 'A', goods_barcode: '1', goods_name: 'X', avail_qty: 10, actual_qty: 12, prod_date: 'a' },
    { goods_code: 'A', goods_barcode: '1', goods_name: 'X', avail_qty: 5, actual_qty: 4, prod_date: 'b' },
    { goods_code: 'B', goods_barcode: '2', goods_name: 'Y', avail_qty: 3, actual_qty: '' },
  ];
  const s = S.buildGoodsSummary(rows);
  assert.equal(s.length, 2, '两条不同日期的 A 合并为一行');
  assert.equal(s[0].avail_qty, 15);
  assert.equal(s[0].actual_qty, 16);
  assert.equal(s[0].diff, 1);
  assert.equal(s[1].missing, true, '未录入标记 missing');
});

test('★ 2026-11-28：前端数量校验 isNonNegIntText/qtyError（非负数整数）', () => {
  assert.equal(S.isNonNegIntText('5'), true);
  assert.equal(S.isNonNegIntText('0'), true);
  assert.equal(S.isNonNegIntText('-1'), false);
  assert.equal(S.isNonNegIntText('1.5'), false);
  assert.equal(S.isNonNegIntText('1.0'), false);
  assert.equal(S.isNonNegIntText('1,234'), false);
  assert.ok(S.qtyError('-3', '实盘数量').includes('非负整数'));
  assert.ok(S.qtyError('1.5', '实盘数量').includes('非负整数'));
  assert.equal(S.qtyError('', '实盘数量', { allowBlank: true }), '');
  assert.ok(S.qtyError('', '实盘数量').includes('不能为空'));
});

test('★ 2026-11-28：盘盈行字段规则（可用数量只读0 / 用途固定盘盈 / 至少一项 / 选填联动）', () => {
  const src = fs.readFileSync(path.join(root, 'public/js/stocktake.js'), 'utf8');
  assert.ok(/class="st-manual-avail" value="0" readonly/.test(src), '可用数量只读且固定 0');
  assert.ok(/value="盘盈" readonly/.test(src), '库位用途固定「盘盈」只读');
  assert.ok(/s\.purpose = '盘盈'/.test(fs.readFileSync(path.join(root, 'src/routes/stocktakes.js'), 'utf8')), '后端固定写盘盈');
  assert.ok(/请至少填写条码、名称、代码中的一项/.test(src), '前端至少一项校验提示');
  assert.ok(/\[r\.goods_barcode, r\.goods_name, r\.goods_code\]\s*\n?\s*\.some/.test(src), '三项 some 校验');
  assert.ok(/st-opt-hint/.test(src) && /refreshIdentityHints/.test(src), '选填标注实时联动');
});

test('★ 2026-11-28：前端日期规范化 normalizeDateInput/isValidYMD/dateError', () => {
  assert.equal(S.normalizeDateInput('2025/01/01'), '2025-01-01');
  assert.equal(S.normalizeDateInput('2025.01.01'), '2025-01-01');
  assert.equal(S.normalizeDateInput('2025年1月1日'), '2025-01-01');
  assert.equal(S.isValidYMD('2025-13-40'), false);
  assert.equal(S.isValidYMD('2024-02-29'), true);
  assert.ok(S.dateError('2025/13/40', '生产日期').includes('格式不合法'));
  assert.equal(S.dateError('2025/01/01', '生产日期'), '');
});

test('★ 2026-11-28：归档页消费返回上下文并高亮定位目标行', () => {
  const arc = fs.readFileSync(path.join(root, 'public/js/stocktake-archive.js'), 'utf8');
  assert.ok(arc.includes('__STOCKTAKE_RETURN_FOCUS__'), '消费返回上下文');
  assert.ok(arc.includes('returnFocus'), '保留本次访问内的定位上下文');
  assert.ok(arc.includes('st-focus-row'), '高亮目标行');
  assert.ok(arc.includes('scrollIntoView'), '滚动到目标行');
  assert.ok(arc.includes('pinReturnFocus'), '目标不在列表时置顶拉取');
  const css = fs.readFileSync(path.join(root, 'public/css/style.css'), 'utf8');
  assert.ok(css.includes('st-focus-row'), '高亮样式');
});

test('★ 2026-11-28：手工补录行 UI（置顶按钮/盘盈标签/必填校验）', () => {
  const src = fs.readFileSync(path.join(root, 'public/js/stocktake.js'), 'utf8');
  assert.ok(src.includes('id="stAddManualRow"'), '有「新增盘盈行」按钮');
  assert.ok(src.includes('st-manual-badge'), '有盘盈标签');
  assert.ok(src.includes('detail.rows.unshift(newRow)'), '手工行置顶');
  assert.ok(src.includes('is_manual: true'), '新行标记 is_manual');
  assert.ok(src.includes('st-manual-remark'), '盘盈行备注可手动录入');
  assert.ok(!src.includes('\'盘盈及数量\''), '不再自动生成「盘盈及数量」备注');
  assert.ok(/qtyError\(r\.actual_qty/.test(src), '提交前数量校验');
  assert.ok(/st-manual-field/.test(src) && /\.st-opt-hint/.test(fs.readFileSync(path.join(root, 'public/css/style.css'), 'utf8')), '选填提示统一在框下方');
});

test('★ 2026-11-28：归档列表「录入人」列（放在归档人后）+ 权限控制', () => {
  const src = fs.readFileSync(path.join(root, 'public/js/stocktake.js'), 'utf8');
  const arc = fs.readFileSync(path.join(root, 'public/js/stocktake-archive.js'), 'utf8');
  // 两个列表都在「归档人」之后插入「录入人」
  assert.ok(/'归档人', '录入人', '状态'/.test(src), '主页面表头：归档人后接录入人');
  assert.ok(/'归档人', '录入人', '状态'/.test(arc), '独立归档页表头：归档人后接录入人');
  assert.ok(/a\.entry_by \? esc\(a\.entry_by\)/.test(src), '主页面显示录入人值');
  assert.ok(/a\.entry_by \? esc\(a\.entry_by\)/.test(arc), '独立归档页显示录入人值');
  assert.ok(/a\.can_entry !== false/.test(src), '按 can_entry 控制录入按钮');
  assert.ok(/a\.can_entry !== false/.test(arc), '独立归档页按 can_entry 控制录入按钮');
  // 详情页无权限时强制查看模式
  assert.ok(/entrySt\.has_report && entrySt\.can_entry === false/.test(src), '无权限强制查看模式');
});

test('★ 2026-11-28：查看模式用录入结果（报告行）而非原始归档行', () => {
  const src = fs.readFileSync(path.join(root, 'public/js/stocktake.js'), 'utf8');
  assert.ok(/async function viewRowsOf\(reports, fallbackRows\)/.test(src), '有 viewRowsOf 辅助函数');
  assert.ok(/viewRowsOf\(reports, r\.data\.rows \|\| \[\]\)/.test(src), '查看模式用报告行，退回归档行');
  assert.ok(/API\.get\(API_BASE \+ '\/report\/' \+ list\[0\]\.report_id\)/.test(src), '拉取最新报告行');
});

test('★ 2026-11-28：effDateText/effShelfText/dateEditNote 有效日期与原数据备注', () => {
  const r = {
    prod_date: '2026-01-01', expire_date: '2027-01-01', shelf_life: '10', shelf_unit: '月',
    date_edits: { prod_date: '2026-02-02', shelf: '12月' },
  };
  assert.equal(S.effDateText(r, 'prod_date', 'bests'), '2026-02-02', '生产日期用修改后');
  assert.equal(S.effDateText(r, 'expire_date', 'bests'), '2027-01-01', '未修改的失效日期用原始');
  assert.equal(S.effShelfText(r), '12月', '保质期用修改后');
  const note = S.dateEditNote(r, 'bests');
  assert.ok(note.includes('原生产日期：2026-01-01'), '备注含原生产日期');
  assert.ok(note.includes('原保质期：10月'), '备注含原保质期');
  assert.ok(!note.includes('失效日期'), '未修改的失效日期不进备注');
  assert.equal(S.dateEditNote({ prod_date: '2026-01-01' }, 'bests'), '', '无修改无备注');
});

test('导出命名 detailExportName：盘点报告+日期+货主+备注', () => {
  assert.equal(S.detailExportName({ archive_date: '2026-11-25', owner_name: '文多多文化传媒（临沂）有限公司', remark: '全盘' }),
    '盘点报告2026-11-25文多多文化传媒（临沂）有限公司【全盘】');
  assert.equal(S.detailExportName({ created_at: '2026-11-26 10:00:00', owner_name: '佐雍西玛', remark: '【已盘】' }),
    '盘点报告2026-11-26佐雍西玛【已盘】', '已带【】不重复');
});

test('打印次数提醒：printCountClass 1绿/2深绿/>=3红 + rowIdentity 稳定', () => {
  assert.equal(S.printCountClass(1), 'st-row-p1');
  assert.equal(S.printCountClass(2), 'st-row-p2');
  assert.equal(S.printCountClass(3), 'st-row-p3');
  assert.equal(S.printCountClass(5), 'st-row-p3');
  assert.equal(S.printCountClass(0), '');
  const r = { location: 'JX-1', goods_code: 'A1', goods_barcode: 'B1', goods_name: '水', purpose: 'p', stock_qty: 1, avail_qty: 1, prod_date: '', expire_date: '' };
  assert.equal(S.rowIdentity(r), S.rowIdentity({ ...r }), '同内容同身份');
  assert.notEqual(S.rowIdentity(r), S.rowIdentity({ ...r, location: 'JX-2' }), '库位不同身份不同');
  assert.equal(S.rowIdentity(r), S.rowIdentity({ ...r, actual_qty: '999' }), '实盘数不参与身份');
});

test('保质期清洗：shelf_life+shelf_unit 合并单元格 + 可选列无数据不打印', () => {
  const r = { shelf_life: '10', shelf_unit: '月' };
  assert.equal(S.shelfLifeText(r), '10月', '数值+单位合并');
  assert.equal(S.shelfLifeText({ shelf_life: '10', shelf_unit: '' }), '10', '无单位仅数值');
  assert.equal(S.shelfLifeText({ shelf_life: '', shelf_unit: '月' }), '月', '无数值仅单位');
  assert.equal(S.shelfLifeText({}), '', '都无则空');
  // 可选列：三者任一整列无数据就不打印该列
  const row = { location: 'JX-1', goods_code: 'A', goods_name: 'n', purpose: '拣选库位' };
  const html = S.buildPrintHtml([[row]], 'X', 't', { prod_date: false, expire_date: false, shelf_life: false }, '', '');
  assert.ok(!html.includes('<th>生产日期</th>') && !html.includes('<th>失效日期</th>') && !html.includes('<th>保质期</th>'), '无数据的可选列不打印');
  // cleanRows 识别保质期两列并合并
  const aoa = [
    ['货主名称', '货物代码', '货物条码', '货物名称', '库位', '库位用途', '库存数量', '可用包装数量', '生产日期', '失效日期', '保质期', '保质期单位'],
    ['X', 'A1', '690', 'n', 'JX-1', '拣选库位', 10, 9, '2026-01-01', '2027-01-01', 10, '月'],
  ];
  const cleaned = S.cleanRows(aoa);
  assert.equal(cleaned.rows[0].shelf_life, '10', '保质期数值已识别');
  assert.equal(cleaned.rows[0].shelf_unit, '月', '保质期单位已识别');
  assert.ok(cleaned.presentOptional.shelf_life, '保质期可选列标记为有数据');
  assert.ok(!cleaned.warnings.some((w) => w.indexOf('保质期') >= 0), '保质期列无「未识别列」警告');
  // ★ 需求1：生产日期与失效日期都没有时，即便有保质期也不展示保质期列
  const noDate = [{ location: 'JX-1', goods_code: 'A', goods_name: 'n', purpose: '拣选库位', shelf_life: '10', shelf_unit: '月' }];
  const opt = S.computeOptional(noDate);
  assert.equal(opt.prod_date, false, '无生产日期');
  assert.equal(opt.expire_date, false, '无失效日期');
  assert.equal(opt.shelf_life, false, '无日期 → 保质期不展示');
  const htmlNoDate = S.buildPrintHtml([noDate], 'X', 't', opt, '', '');
  assert.ok(!htmlNoDate.includes('<th>保质期</th>'), '无日期时保质期列不打印');
  // 有任一日期时保质期正常展示
  const withDate = [{ location: 'JX-1', goods_code: 'A', goods_name: 'n', purpose: '拣选库位', prod_date: '2026-01-01', shelf_life: '10', shelf_unit: '月' }];
  assert.equal(S.computeOptional(withDate).shelf_life, true, '有生产日期 → 保质期展示');
});

test('前端静态：打印方式条件栏 + 打印次数标色接入', () => {
  const src = fs.readFileSync(path.join(root, 'public/js/stocktake.js'), 'utf8');
  assert.ok(src.includes('st-pm-chan') && src.includes('st-pm-level') && src.includes('stParity'), '打印方式控件');
  assert.ok(src.includes('st-pmode-row'), '打印方式/通道/层高各占一行（st-pmode-row）');
  assert.ok((src.match(/class="st-pmode-row/g) || []).length >= 4, '至少四个模块行（盘点方式/库位类型/排序方式/通道/层高）');
  assert.ok(src.includes("bits.push('先单后双')"), '打印方式更名先单后双');
  assert.ok(src.includes("n === LEVEL_CAP ? '6层及以上'"), '6层档标签「6层及以上」');
  assert.ok(src.includes('6层及以上含7/8层'), '提示文案说明 7/8 层归并');
  assert.ok(src.includes('printCountClass'), '次数标色');
  assert.ok(src.includes('打印次数'), '次数列');
  const css = fs.readFileSync(path.join(root, 'public/css/style.css'), 'utf8');
  for (const cls of ['.st-pmode', '.st-row-p1', '.st-row-p2', '.st-row-p3', '.st-pc']) {
    assert.ok(css.includes(cls), 'CSS 含 ' + cls);
  }
});

// ---------- 17. 迁移：报告表补列 ----------
test('迁移：报告表补 submitted_batches 列', () => {
  const mig = fs.readFileSync(path.join(root, 'src/db/migrateStocktakes.js'), 'utf8');
  assert.ok(mig.includes('stocktake_reports'), '报告表');
  assert.ok(mig.includes('submitted_batches'), '提交批次列');
  assert.ok(!/DROP\s+TABLE/i.test(mig.replace(/\/\/[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '')), '不得 DROP');
});

// ---------- 18. 录入盘点结果：差异列索引 + 聚焦行高亮 ----------
test('录入盘点结果：oninput 差异写入索引7（差异列）而非 tds[9]（失效日期）', () => {
  const src = fs.readFileSync(path.join(root, 'public/js/stocktake.js'), 'utf8');
  // 差异列在表头第8列（索引7）；历史 bug 写进 tds[9]（失效日期列）导致差异显示旧值
  assert.ok(src.includes('tds[7].textContent'), '差异写入 tds[7]');
  assert.ok(!src.includes('tds[9].textContent'), '不再误写 tds[9]');
  assert.ok(src.includes("diff === '' ? '未录入' : diff"), '清空实盘时差异显示未录入');
  assert.ok(src.includes("tr.classList.toggle('st-diff-row', diff !== '' && diff !== 0)"), '差异标色仅非空且非0');
});

test('录入盘点结果：聚焦输入单元格整行淡绿高亮', () => {
  const src = fs.readFileSync(path.join(root, 'public/js/stocktake.js'), 'utf8');
  assert.ok(src.includes("inp.onfocus = () => { if (rowEl) rowEl.classList.add('st-row-focused'); }"), '聚焦加 st-row-focused');
  assert.ok(src.includes("inp.onblur = () => { if (rowEl) rowEl.classList.remove('st-row-focused'); }"), '失焦移除');
  const css = fs.readFileSync(path.join(root, 'public/css/style.css'), 'utf8');
  assert.ok(css.includes('tr.st-row-focused td { background:#d9f2dc; }'), 'CSS 含聚焦行高亮规则');
  assert.ok(css.includes('#d9f2dc'), '高亮色=淡绿 #d9f2dc');
  // ★ 回归：详情页包裹层是 .st-page，不是 .st-detail；高亮规则不得依赖 .st-detail 前缀
  const badRule = css.match(/[^\n]*\.st-detail[^\n]*st-row-focused[^\n]*/g) || [];
  assert.equal(badRule.length, 0, '高亮规则不得带 .st-detail 前缀（详情页无此包裹层，规则会失效）');
});
