// 面单异常「纯表格无感录入」回归：
//  · 无「+ 新增一行」按钮 / 无「暂无数据」提示；底部固定空白网格行
//  · Enter→下一行同列、Tab→右邻单元格
//  · 粘贴超出自动追加空白行；非本角色列灰色只读、不接受粘贴
//  · 空白行填完（有单号）即保存并转为正式数据行
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const src = fs.readFileSync(path.join(__dirname, '..', 'public/js/waybill-exception.js'), 'utf8');

test('彻底删除 "+ 新增一行" 按钮与 "暂无数据" 提示', () => {
  assert.ok(!src.includes('weAddRow'), '无 weAddRow 按钮 id');
  assert.ok(!src.includes('＋ 新增一行'), '无新增一行文案');
  assert.ok(!src.includes('新增一行'), '无任何新增一行残留');
  assert.ok(!src.includes('暂无数据'), '无「暂无数据」提示文案');
  assert.ok(!src.includes('ENTRY_HINT'), '无录入提示条');
});

test('固定空白网格：默认 10~20 行，连续衔接在正式数据下方', () => {
  assert.match(src, /const BLANK_ROWS = (1[0-9]|20);/, '空白行数在 10~20 之间');
  assert.match(src, /let drafts = \[\{\}\];/, '空白网格数组，初始 1 行');
  assert.match(src, /function ensureBlankRows\(n\)[\s\S]{0,120}while \(drafts\.length < n\) drafts\.push\(\{\}\)/, '不足时自动补足');
  assert.match(src, /const body = bodyRows \+ blankRows;/, '正式行与空白行连续衔接');
  assert.match(src, /drafts\.map\(\(d, i\) => renderRow\(d, true, i\)\)/, '逐行渲染空白网格');
});

test('Enter→下一行同列；Tab→右邻；保存后重定位焦点', () => {
  assert.match(src, /function nextRowSameCol\(cellId, key\)/, '下一行同列函数存在');
  assert.match(src, /ev\.key === 'Enter'[\s\S]{0,260}navAfter = nextRowSameCol/, 'Enter 键绑定下一行同列');
  assert.match(src, /ev\.key === 'Tab'[\s\S]{0,200}navAfter = nextColSameRow/, 'Tab 键绑定右邻列');
  assert.match(src, /ev\.shiftKey \? -1 : 1/, 'Shift+Tab 反向');
  assert.match(src, /if \(navAfter\) \{ focusCell\(navAfter\.id, navAfter\.key\); navAfter = null; \}/, '保存完成后把焦点移到目标格');
  assert.match(src, /ensureBlankRows\(target \+ 1\)/, 'Enter 到最后一行时自动追加空白行');
});

test('粘贴：多行超出自动追加空白行承接', () => {
  assert.match(src, /if \(startDraftIdx >= 0\) ensureBlankRows\(startDraftIdx \+ matrix\.length \+ 1\)/, '粘贴到空白网格时按粘贴行数自动追加');
  assert.match(src, /text\.indexOf\('\\t'\) >= 0 \|\| text\.indexOf\('\\n'\) >= 0/, 'TSV 多行多列识别');
  assert.match(src, /await pasteMatrix\(text\)/, '多行走批量粘贴');
});

test('只读列严格隔离：灰色样式 + 点击不进入编辑 + 粘贴被守卫拒绝', () => {
  assert.match(src, /roStyle = ed \? '' : 'background:#f5f5f5;color:#b0b0b0;cursor:not-allowed;'/,
    '非本角色列灰色只读');
  assert.match(src, /if \(!editable\(selCell\.key\)\) \{ toast\('该字段当前角色只读，无法粘贴'/,
    '粘贴起点为只读列直接拦截');
  assert.match(src, /if \(!editable\(col\.key\)\) continue; \/\/ 非本角色字段忽略/,
    '粘贴矩阵中非本角色列跳过，绝不落值');
  assert.match(src, /cell\.ondblclick = \(\) => \{[\s\S]{0,120}startEdit\(cell\)/,
    '双击才进入编辑态（单击不再 startEdit）');
});

test('空白行录入后即刻转正式数据行（有单号即幂等保存并刷新）', () => {
  assert.match(src, /if \(d\.waybill_no && d\.waybill_no\.trim\(\)\) await saveDraft\(idx\)/,
    '填入快递单号立即触发保存');
  assert.match(src, /drafts\[idx\] = \{\};/, '保存后该网格槽位就地清空');
  assert.match(src, /await loadData\(\);[\s\S]{0,120}toast\(r\.created/, '保存后刷新列表，新行出现在正式数据区');
});

// ===== 以下是 2026-12-01「异常处理工作台」重构相关断言 =====
const flowSrc = fs.readFileSync(path.join(__dirname, '..', 'src/services/waybillExceptionFlow.js'), 'utf8');
const migSrc = fs.readFileSync(path.join(__dirname, '..', 'src/db/migrateWaybillException.js'), 'utf8');
const routeSrc = fs.readFileSync(path.join(__dirname, '..', 'src/routes/waybill-exception.js'), 'utf8');

test('新状态机：7 态 + 显式动作驱动，不依赖 calcStatus 推断', () => {
  assert.match(flowSrc, /const FLOW_STATUSES = \[[\s\S]{0,300}'待仓库核实'[\s\S]{0,300}'已补发'/);
  assert.match(flowSrc, /const ACTION_RULES = \{[\s\S]{0,400}register:[\s\S]{0,300}set_reason:[\s\S]{0,300}fill_inbound:[\s\S]{0,300}return_register:/);
  assert.match(flowSrc, /function applyFlowAction\(db, waybillNo, action, payload = \{\}, \{ operator = '', role = '' \} = \{\}\)/);
  assert.match(routeSrc, /router\.post\('\/action'/, '/action 路由存在');
});

test('SLA：72h / 168h 分级，剩余 ≤24h 黄色，完结停止', () => {
  assert.match(flowSrc, /const SLA_HOURS = \{ '仓内拦截': 72, '仓外拦截': 168, '虚假路由': 168 \}/);
  assert.match(flowSrc, /remaining <= 24 \* 3600 \* 1000\) level = 'warning'/);
  assert.match(flowSrc, /if \(finished\)[\s\S]{0,200}sla_level: 'done'/);
  assert.match(flowSrc, /function getSummary\(db[\s\S]{0,700}return \{ warning, overdue, tracking, doneToday \}/);
});

test('看板 + 报表 Tab + 卡片联动过滤', () => {
  assert.match(src, /cardHtml\('warning', '🟡 即将超时'/, '预警卡片渲染');
  assert.match(src, /\[\['all', '全部'\], \['tracking', '持续跟踪'\], \['done', '已完结'\]\]/, '报表 Tab');
  assert.match(src, /slaFilter = slaFilter === k \? '' : k/, '卡片再次点击取消过滤');
  assert.match(src, /p\.set\('tab', 'tracking'\)/, '持续跟踪筛选参数');
  assert.ok(routeSrc.includes("tab === 'tracking'"), '后端支持 tab 过滤');
  assert.ok(routeSrc.includes("sla === 'warning' || sla === 'overdue'"), '后端支持 SLA 过滤');
});

test('新字段迁移：7 列 + 幂等指纹 + 旧数据映射', () => {
  for (const col of ['exception_type', 'exception_reason', 'registered_at', 'sla_start_at', 'sla_days', 'finished_at', 'reship_no']) {
    assert.ok(migSrc.includes(col), '迁移包含字段 ' + col);
  }
  assert.match(migSrc, /V2_FINGERPRINT_NAME = 'waybill_exception_module_20261201_v2'/, 'v2 幂等指纹');
  assert.match(migSrc, /runV2Migration\(db, log\)/, 'v2 迁移已挂接');
  assert.match(migSrc, /old === '出仓拦截中'[\s\S]{0,120}仓外拦截处理中/, '旧数据映射');
});

test('角色白名单：客服/仓库/退货三角色字段隔离', () => {
  assert.match(flowSrc, /PATCH_FIELDS = \{[\s\S]{0,500}客服:[\s\S]{0,200}仓库:[\s\S]{0,200}退货:/);
  assert.match(routeSrc, /router\.post\('\/batch-upsert'[\s\S]{0,2000}flow\.PATCH_FIELDS\[role\]/);
  assert.match(src, /const EDITABLE = \{[\s\S]{0,600}客服:[\s\S]{0,200}仓库:[\s\S]{0,200}退货:/);
});

test('角色视图不再按 pending_wh 过滤记录（粘贴成功但列表为空的回归）', () => {
  // buildWhere 中不得再出现旧的 `role === 'cs' → pending_wh=1` 隐藏逻辑
  // 去掉注释行再检查，避免命中解释旧 bug 的注释本身
  const codeOnly = routeSrc.split('\n').filter(l => !l.trim().startsWith('//')).join('\n');
  assert.ok(!/role === 'cs'\)\s*where \+= ' AND pending_wh=1'/.test(codeOnly),
    '客服视图不能再按 pending_wh=1 隐藏记录');
  assert.match(routeSrc, /function buildWhere[\s\S]{0,1200}角色视图只控制[\s\S]{0,400}不再按 pending_wh 过滤/,
    'buildWhere 明确注释新流程的记录范围策略');
});

// 粘贴后重绘表格触发输入框 blur，commit 若再次 renderTable 会重入修改同一节点，
// 浏览器抛 "The node to be removed is no longer a child of this node"，导致列表无法渲染。
test('表格重建期间 blur 不得触发提交（防止 innerHTML 重入崩溃）', () => {
  assert.match(src, /if \(rendering\) return;/, 'renderTable 重入守卫');
  assert.match(src, /rendering = true;\s*try \{/, 'rendering 标志在 try 前置位');
  assert.match(src, /finally \{ rendering = false; \}/, '异常时也复位 rendering 标志');
  assert.match(src, /if \(committed \|\| rendering\) return;/, 'blur commit 在表格重建期间直接返回');
  assert.match(src, /if \(editing \|\| rendering \|\| !hostEl \|\| !hostEl\.isConnected\) return;/, '倒计时与轮询跳过渲染期间');
});

// ===== Excel/金山文档式单元格交互（2026-12-01 追加） =====
test('单击只选中，双击才编辑', () => {
  assert.match(src, /cell\.onmousedown = \(e\) => \{[\s\S]{0,2200}selRange = \{ key, from: seq, to: seq, anchor: seq \}/,
    '单击（mousedown）只建立选区，不调用 startEdit');
  assert.match(src, /cell\.ondblclick = \(\) => \{[\s\S]{0,160}startEdit\(cell\)/,
    '双击才进入编辑');
  assert.ok(!/cell\.onclick = \(\) => \{[\s\S]{0,400}startEdit\(cell\)/.test(src),
    'onclick 中不得直接 startEdit');
});

test('Delete / Backspace 清空选中单元格（草稿与正式行，仅本角色可编辑字段）', () => {
  assert.match(src, /e\.key === 'Delete' \|\| e\.key === 'Backspace'/, 'Delete/Backspace 键监听');
  assert.match(src, /async function clearSelectedCells\(\)/, '清空选区函数存在');
  assert.match(src, /draftUpdates\.forEach\(\(keys, i\) => \{[\s\S]{0,120}drafts\[i\]/, '草稿行直接改 drafts');
  assert.match(src, /await window\.API\.put\('\/waybill-exception\/' \+ id, payload\)/, '正式行按 PUT 清空');
  assert.match(src, /keys\.forEach\(k => \{ payload\[k\] = ''; \}\)/, '清空值写入 payload 为空字符串');
});

test('同列向下多选：Shift+点击 / 拖拽，只选本列，可复制纵向 TSV', () => {
  assert.match(src, /let selRange = null;/, '同列选区状态');
  assert.match(src, /e\.shiftKey && selRange && selRange\.key === key/, 'Shift+点击扩展同列选区');
  assert.match(src, /if \(key !== selRange\.key\) return; \/\/ 只选本列，跨列不扩展/, '跨列不扩展选区');
  assert.match(src, /function inSelRange\(key, seq\)/, '按列与行序号判定选区');
  assert.match(src, /selRange\.to > selRange\.from[\s\S]{0,300}lines\.join\('\\n'\)/, '多选时复制为纵向 TSV');
});
