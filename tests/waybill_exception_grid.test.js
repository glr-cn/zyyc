// 面单异常「Excel 网格录入」回归（2026-12-01 接入开源 RevoGrid v4.32.4, MIT）：
//  · 2000+ 空白网格行由 RevoGrid 虚拟滚动承载（不再手写 <table>）
//  · Excel 式：区域选择 / 复制粘贴 TSV / 双击编辑 / Delete 清空 → 均走保存回调
//  · 非本角色列 readonly；粘贴按角色白名单过滤后批量 upsert
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const src = fs.readFileSync(path.join(__dirname, '..', 'public/js/waybill-exception.js'), 'utf8');
const gridSrc = fs.readFileSync(path.join(__dirname, '..', 'public/js/waybill-exception.grid.js'), 'utf8');
const loaderSrc = fs.readFileSync(path.join(__dirname, '..', 'public/js/_page_loader.js'), 'utf8');
const appHtml = fs.readFileSync(path.join(__dirname, '..', 'public/app.html'), 'utf8');
const vendorSrc = fs.readFileSync(path.join(__dirname, '..', 'public/js/vendor/revogrid.standalone.js'), 'utf8');
const bundleEntrySrc = fs.readFileSync(path.join(__dirname, '..', 'scripts/revogrid-bundle-entry.js'), 'utf8');

// ===== 开源 RevoGrid 组件接入 =====
test('使用开源 RevoGrid（MIT），虚拟滚动 2000+ 空白行', () => {
  assert.match(gridSrc, /@revolist\/revogrid v4\.32\.4, MIT/, '适配层标注组件来源与许可证');
  assert.match(gridSrc, /const BLANK_ROWS = 2000;/, '空白网格行数 2000');
  assert.match(gridSrc, /while \(source\.length < BLANK_ROWS\) source\.push\(\{ _saved: false \}\)/, '补足空白行');
  assert.match(gridSrc, /document\.createElement\('revo-grid'\)/, '创建 revo-grid 组件');
  assert.match(gridSrc, /grid\.source = source\.slice\(\)/, '数据交给网格渲染');
  assert.ok(!/<table|createElement\('table'\)/.test(gridSrc), '不再手写 table');
});

test('页面在主脚本之前加载 adapter 与适配层（module 优先）', () => {
  assert.match(loaderSrc, /js\/vendor\/revogrid-adapter\.js\?v=\d+['"],\s*['"]module['"]/, '预加载 ESM adapter');
  assert.match(loaderSrc, /js\/waybill-exception\.grid\.js\?v=\d+/, '预加载适配层');
  assert.match(loaderSrc, /Promise\.all/, '依赖加载完成后再注入主脚本');
  assert.match(loaderSrc, /const BUILD_VERSION = 'v=\d+'/, '构建版本号已提升');
  assert.match(appHtml, /_page_loader\.js\?v=\d+/, 'app.html 中 loader 版本已提升');
});

test('Excel 式交互配置：区域选择 / 行号 / 列宽拖拽 / 复制粘贴 / 表头筛选', () => {
  assert.match(gridSrc, /grid\.setAttribute\('range', 'true'\)/, '显式开启区域选择（默认 false）');
  assert.match(gridSrc, /grid\.setAttribute\('row-headers', 'true'\)/, '行号');
  assert.match(gridSrc, /grid\.setAttribute\('resize', 'true'\)/, '列宽拖拽');
  assert.match(gridSrc, /grid\.setAttribute\('use-clipboard', 'true'\)/, '原生复制粘贴');
  // 表头筛选：RevoGrid 漏斗按钮 + Excel 式「按下方数据值多选」弹窗，服务端执行 IN 过滤
  assert.match(gridSrc, /grid\.setAttribute\('filter', 'true'\)/, '启用 RevoGrid filter 插件（表头漏斗）');
  assert.match(gridSrc, /filter: NO_FILTER\.indexOf\(prop\) < 0/, '计算列不开筛选');
  // 原生条件式面板（None/Equal/Contains…）不符合需求：捕获阶段拦截漏斗点击，改弹值勾选
  assert.match(gridSrc, /document\.addEventListener\('headerclick', onHeaderClickCapture, true\)/, '捕获阶段拦截漏斗点击');
  assert.match(gridSrc, /t\.closest\('\.rv-filter'\)/, '识别漏斗按钮');
  assert.match(gridSrc, /e\.stopPropagation\(\)/, '阻止原生条件面板弹出');
  assert.match(gridSrc, /openFilterPopup\(String\(d\.prop\)/, '改开值勾选弹窗');
  assert.match(gridSrc, /opts\.getColumnValues/, '弹窗向宿主页取未筛选时完整列值');
  assert.match(src, /if \(!Object\.keys\(filterItems\)\.length && !keyword && !slaFilter/, '仅无筛选时缓存完整列值');
  assert.match(gridSrc, /cb\.type = 'checkbox'; cb\.checked = filterSelected\.has\(v\)/, '每个数据值一个复选框');
  assert.match(gridSrc, /onFilterValues\(filterProps, \[\]\)/, '清除筛选');
  assert.match(gridSrc, /onFilterValues\(prop, chosen\)/, '勾选值回传宿主页');
  assert.match(gridSrc, /document\.removeEventListener\('headerclick', onHeaderClickCapture, true\)/, '销毁时解绑');
  assert.match(src, /getFilterValues: \(prop\) =>/, '宿主页读取当前勾选值');
  assert.match(src, /type: 'in', value: values/, '勾选值转成服务端 IN 条件');
  assert.match(src, /p\.set\('filters', JSON\.stringify\(filterItems\)\)/, '筛选条件随请求下发服务端');
  // vendor bundle 必须注册 revogr-filter-panel，否则漏斗按钮点开无面板 = 筛选不生效
  assert.match(bundleEntrySrc, /defineCustomElementRevogrFilterPanel/, '打包入口包含 filter-panel 定义');
  assert.match(vendorSrc, /customElements\.define\(R\(t\),Xg\)/, 'vendor bundle 已注册 revogr-filter-panel 组件');
  assert.match(vendorSrc, /function Ob\(\)\{Rn\(\),En\(\)\}/, 'defineCustomElement 同时注册 grid 与 filter-panel');
  assert.match(routeSrc, /const FILTER_COLUMNS = \{/, '后端列白名单');
  assert.match(routeSrc, /in: \(c\) => \{/, '服务端支持 in 多值筛选');
  assert.match(routeSrc, /buildFilterWhere\(filters\)/, '后端构造筛选 SQL');
  assert.match(routeSrc, /JSON\.parse\(String\(req\.query\.filters\)\)/, '后端解析 JSON 筛选');
  assert.ok(!/remaining_text: 'remaining_text'/.test(routeSrc), '计算列不进 SQL 白名单');
  assert.match(routeSrc, /getSummary\(db, now, null, rows\)/, '看板与列表同一筛选口径');
  // 有筛选值的列：表头黄底；勾选值（自提）加粗，方便看出哪列在筛
  assert.match(gridSrc, /FILTERED_HEADER_STYLE = \{ background: '#fff3cd'/, '筛选列表头黄底');
  assert.match(gridSrc, /columnProperties: \(\) =>[\s\S]{0,200}getFilterValues/, '有筛选值时表头样式生效');
  assert.match(gridSrc, /font-weight:700/, '勾选值在弹窗中加粗');
  assert.match(gridSrc, /cellProperties:[\s\S]{0,1200}自提[\s\S]{0,300}fontWeight: '700'/, '自提单元格加粗');
  assert.match(gridSrc, /refreshFilterStyles/, '外部清空筛选后表头恢复');
});

test('afteredit：单格保存 / 空白行新建 / 区域批量保存', () => {
  assert.match(gridSrc, /grid\.addEventListener\('afteredit'/, '监听 afteredit');
  assert.match(gridSrc, /if \(d && Array\.isArray\(d\.models\)\) applyRangeChange\(d\);[\s\S]{0,40}else applyCellChange\(d\)/, '区分区域与单格');
  assert.match(gridSrc, /const val = detail\.val;/, '取本次编辑值');
  assert.match(gridSrc, /opts\.onCellSave\(model, key, val\)/, '正式行→单格保存');
  assert.match(gridSrc, /model\[key\] = val;/, '把本次编辑值合并进 model（空白行新建不丢字段）');
  // RevoGrid v4 detail 字段是 rowIndex（不是 rgRow），之前误用 rgRow 导致改了单元格不保存
  assert.match(gridSrc, /detail\.rowIndex != null \? detail\.rowIndex : detail\.rgRow/, '兼容取 rowIndex');
  assert.match(gridSrc, /const model = detail\.model \|\| \(Number\.isFinite\(rowIndex\) \? source\[rowIndex\] : null\)/, '优先用 detail.model 定位行');
  assert.match(gridSrc, /opts\.onRowSave\(model, Number\.isFinite\(rowIndex\) \? rowIndex : 0\)/, '空白行有单号→新建');
  assert.match(gridSrc, /opts\.onRangeSave\(edits\)/, '区域→批量保存');
  assert.match(src, /onCellSave: \(model, key, val\) => queueCellDraft/, '宿主页绑定单格草稿');
  assert.match(src, /onRowSave: \(model\) => queueNewRowDraft/, '宿主页绑定新建草稿');
  assert.match(src, /onRangeSave: \(edits\) => queueRangeDraft/, '宿主页绑定区域草稿');
  assert.match(src, /async function saveCell\(/, '原单格写入函数保留（保存按钮复用）');
});

test('编辑字段落库修复：只走状态机动作或普通字段，系统列明确拒绝', () => {
  // 退货字段不能无条件映射 return_register（该动作要求前置状态=仓外拦截处理中），
  // 否则改签收状态等普通字段会被状态机前置校验拒绝 → 看起来“改了没保存”。
  assert.ok(!/return_reg_no: 'return_register', return_sign_status: 'return_register'/.test(src),
    '退货字段不再无条件走 return_register');
  assert.match(src, /r\.status === '仓外拦截处理中' && \(r\.return_reg_no \|\| v\)/,
    '退货动作仅在仓外拦截处理中时触发');
  assert.match(src, /if \(!editable\(key\)\) \{[\s\S]{0,300}系统计算字段，不可手工修改/,
    '系统字段给出明确提示');
  assert.match(gridSrc, /if \(model\._saved\) \{[\s\S]{0,200}opts\.onCellSave\(model, key, val\)/,
    '正式行编辑确实调用保存回调');
});

test('Del 键智能判断：整行选中删除记录，否则本地清空并落库', () => {
  assert.match(gridSrc, /e\.key !== 'Delete' && e\.key !== 'Del'/, '监听 Delete/Del 键');
  assert.match(gridSrc, /document\.addEventListener\('keydown', onDeleteCapture, true\)/, 'document 捕获阶段拦截');
  // 根因回归：preventDefault/stopImmediatePropagation 必须在 getSelectedRange 的异步 then 之前【同步】执行，
  // 否则事件已传播进 shadow DOM 触发 RevoGrid 原生清空，且 afteredit 空值不可靠 → 数据消失又回来。
  assert.match(gridSrc, /e\.preventDefault\(\);\s*e\.stopImmediatePropagation\(\);/,
    '同步阻止原生 Del（不得放进 then 里）');
  assert.ok(gridSrc.indexOf('e.stopImmediatePropagation()') < gridSrc.indexOf('Promise.all(['),
    '阻止发生在异步取选区之前');
  assert.match(gridSrc, /x0 === 0 && x1 === currentProps\.length - 1/, '整行选中判据：横跨全部列');
  assert.match(gridSrc, /can_delete !== false/, '只删有权限的行');
  assert.match(gridSrc, /opts\.onDeleteRows\(ids\)/, '整行删除回调');
  assert.match(gridSrc, /grid\.source = next/, '本地清空 grid.source（不依赖原生 afteredit）');
  assert.match(gridSrc, /opts\.onClearCells \|\| opts\.onRangeSave/, '清空经 onClearCells/onRangeSave 落库');
  assert.match(src, /onClearCells: \(edits\) => queueRangeDraft/, '宿主页绑定清空草稿回调');
  assert.match(src, /onDeleteRows: \(ids\) => deleteRowsByIds\(ids\)/, '宿主页绑定整行删除');
});

test('Del 清空必须落库：后端白名单角色回退 + 清空走普通 PUT', () => {
  // 后端三处入口在取消视图/前端不传角色时，白名单回退到统一 ALL_PATCH_FIELDS，
  // 否则空字段被静默丢弃 → loadData 把旧值拉回（用户反馈"数据消失又回来"）。
  assert.match(routeSrc, /String\(roleName \|\| ''\)\.trim\(\) \|\| '客服'/,
    'batch-upsert 角色为空回退客服');
  assert.match(routeSrc, /const allowed = flow\.PATCH_FIELDS\['客服'\] \|\| \[\]/,
    'PUT / batch-update 白名单回退统一字段');
  assert.match(src, /let action = v \? \(typeof actionMap\[key\] === 'function'/,
    '清空值不触发状态机动作（走普通 PUT）');
  assert.match(src, /await window\.API\.put\('\/waybill-exception\/' \+ r\.id, payload\)/,
    '普通字段清空经 PUT 落库');
});

test('粘贴：shadow DOM 内 paste 用 document 捕获拦截，按角色白名单过滤', () => {
  assert.match(gridSrc, /document\.addEventListener\('paste', onPasteCapture, true\)/, '捕获阶段拦截 paste');
  assert.match(gridSrc, /e\.composedPath\(\)/, '识别事件是否来自网格');
  assert.match(gridSrc, /e\.preventDefault\(\);[\s\S]{0,60}e\.stopPropagation\(\)/, '阻止原生粘贴');
  assert.match(gridSrc, /opts\.onPaste\(text\)/, '转交宿主页处理');
  assert.match(src, /onPaste: \(text\) => queuePasteDraft/, '宿主页绑定粘贴草稿');
  assert.match(src, /if \(!col \|\| !editable\(col\.key\)\) return;/, '系统列跳过');
});

// ===== 快递单号列三场景：Del 禁清空 / 改单号失败回滚 / 粘贴换键不新建行 =====
test('快递单号列：Del 禁止清空 + 改单号失败回滚 + 粘贴换单号不新建行', () => {
  // 场景1：快递单号是业务唯一键，Del 不得清空（否则无法定位行）
  assert.match(gridSrc, /const CLEAR_PROTECTED = \['waybill_no'\]/, '适配层标记快递单号列');
  assert.match(gridSrc, /const waybillCol = currentProps\[0\] === 'waybill_no' && x0 === 0 && x1 === 0/,
    '在快递单号列按 Del 识别为删整行');
  assert.match(gridSrc, /\(wholeRow \|\| waybillCol\) && y0 <= y1/, '单号列 Del 与整行 Del 走同一删除路径');
  assert.match(gridSrc, /CLEAR_PROTECTED\.indexOf\(prop\) >= 0\) \{ protectedSkipped = true; continue; \}/,
    '部分列选区含单号时跳过清空（单号不能用文字清空）');
  assert.match(gridSrc, /if \(protectedSkipped && opts\.onProtectedClear\) opts\.onProtectedClear\(\)/,
    '跳过时回调宿主页提示');
  assert.match(src, /onProtectedClear: \(\) => toast\([^\n]*删除整行/, '宿主页提示"在单号列按 Del 删除整行"');

  // 场景2：改单号保存失败（如目标单号已存在）必须回滚本地显示
  assert.match(src, /finally \{\s*editing = false;[\s\S]{0,240}await loadData\(\); await loadSummary\(\)/,
    'saveCell finally 无论成败都重拉数据（失败回滚本地单号）');

  // 场景3：粘贴新单号到已有行 → 走 PUT 换键，而不是 batch-upsert 另建一行
  assert.match(src, /target\.waybill_no !== obj\.waybill_no[\s\S]{0,200}window\.API\.put\('\/waybill-exception\/' \+ target\.id, \{ waybill_no: obj\.waybill_no \}\)/,
    '粘贴换单号走 PUT 换键迁移');
  assert.match(src, /换单号 \$\{renamed\}/, '粘贴结果提示含换单号数量');
});

test('仅系统计算列只读，全部业务列开放编辑', () => {
  assert.match(gridSrc, /const SYSTEM_COLS = \['status', 'remaining_text', 'registered_at', 'updated_at', 'operator'\]/, '系统列清单');
  assert.match(gridSrc, /readonly: SYSTEM_COLS\.indexOf\(prop\) >= 0/, '只有系统列只读');
  assert.ok(!/EDITABLE/.test(gridSrc), '不再有按角色区分的 EDITABLE');
  assert.ok(!/we-role-tab/.test(src), '前端不再渲染三角色视图按钮');
  assert.ok(!/weBatchField|weBatchApply/.test(src), '批量设置工具已取消');
  assert.match(src, /编辑\/粘贴先暂存，点保存才流转/, '批量条提示草稿保存语义');
});

test('倒计时列实时更新：updateCells 局部刷新不整表重拉', () => {
  assert.match(gridSrc, /function updateCells\(updates\)/, '适配层提供局部更新');
  assert.match(src, /gridApi\.updateCells\(updates\)/, '宿主页调用局部更新');
  assert.match(src, /startCountdown\(\)/, '倒计时定时器存在');
  assert.ok(!/innerHTML[\s\S]{0,80}renderTable/.test(src), '不再整表 innerHTML 重绘');
});

// ===== 以下是 2026-12-01「异常处理工作台」重构相关断言 =====
const flowSrc = fs.readFileSync(path.join(__dirname, '..', 'src/services/waybillExceptionFlow.js'), 'utf8');
const svcSrc = fs.readFileSync(path.join(__dirname, '..', 'src/services/waybillException.js'), 'utf8');
const migSrc = fs.readFileSync(path.join(__dirname, '..', 'src/db/migrateWaybillException.js'), 'utf8');
const routeSrc = fs.readFileSync(path.join(__dirname, '..', 'src/routes/waybill-exception.js'), 'utf8');

test('新状态机：7 态 + 显式动作驱动，不依赖 calcStatus 推断', () => {
  assert.match(flowSrc, /const FLOW_STATUSES = \[[\s\S]{0,300}'待仓库核实'[\s\S]{0,300}'已补发'/);
  assert.match(flowSrc, /const ACTION_RULES = \{[\s\S]{0,400}register:[\s\S]{0,400}set_reason:[\s\S]{0,400}fill_inbound:[\s\S]{0,900}return_register:/);
  assert.match(flowSrc, /function applyFlowAction\(db, waybillNo, action, payload = \{\}, \{ operator = '', role = '', created_by_id/);
  assert.match(routeSrc, /router\.post\('\/action'/, '/action 路由存在');
});

test('SLA：72h / 168h 分级，剩余 ≤24h 黄色，完结停止', () => {
  assert.match(flowSrc, /const SLA_HOURS = \{ '仓内拦截': 72, '仓外拦截': 168, '虚假路由': 168, '已揽收': 168 \}/);
  assert.match(flowSrc, /remaining <= 24 \* 3600 \* 1000\) level = 'warning'/);
  assert.match(flowSrc, /if \(finished\)[\s\S]{0,200}sla_level: 'done'/);
  assert.match(flowSrc, /function getSummary\(db[\s\S]{0,2000}return \{ warning, overdue, tracking, doneToday, cards \}/);
  assert.match(flowSrc, /const hours = Number\(row && row\.sla_days\) \* 24[\s\S]{0,160}SLA_HOURS/, '动作重起的 sla_days 优先于原因默认时长');
  assert.match(routeSrc, /CASE WHEN COALESCE\(sla_days,0\)>0 THEN COALESCE\(sla_days,0\)\*24/, 'SLA 卡片 SQL 同样优先用动作重起的 sla_days');
});

test('当前状态标卡 + 动态列 + KPI 独立筛选', () => {
  assert.match(src, /cardHtml\('warning', '🟡 即将超时'/, '预警卡片渲染');
  assert.match(src, /const STATUS_CARDS = \[[\s\S]{0,240}\['all', '全部'\][\s\S]{0,360}\['ziti', '自提'\][\s\S]{0,80}\['done', '已完结'\]/, '6 张状态标卡（自提在已完结前）');
  assert.match(src, /\['inbound', '拦截件'\]/, '仓内拦截改名拦截件');
  assert.match(src, /\['tracking', '跟踪路由'\]/, '需跟踪路由改名跟踪路由');
  assert.match(src, /const QUIET_CARDS = \['ziti', 'done'\]/, '自提与已完结淡灰背景');
  assert.match(src, /QUIET_CARDS\.includes\(k\)[\s\S]{0,500}background:#f5f7fa/, '淡灰背景生效');
  assert.match(src, /data-card-status=/, '标卡按钮渲染');
  assert.match(src, /function applyVisibleColumns\(\)[\s\S]{0,400}gridApi\.setColumns\(visible\)/, '切卡动态列');
  assert.match(src, /p\.set\('card', statusCard\)/, '列表带 card 参数');
  assert.match(src, /const EXTRA_BY_CARD = \{[\s\S]{0,200}inbound: \['inbound_no'\]/, '仓内拦截列配置');
  assert.match(src, /tracking: \['sign_time'\]/, '需跟踪路由列配置');
  assert.match(src, /slaFilter = slaFilter === k \? '' : k/, 'KPI 卡片再次点击取消过滤（不再切状态标卡）');
  assert.ok(routeSrc.includes("STATUS_CARDS = {"), '后端支持 card 过滤');
  assert.ok(routeSrc.includes("sla === 'warning' || sla === 'overdue'"), '后端支持 SLA 过滤');
  assert.match(routeSrc, /summaryResponse[\s\S]{0,1400}out\.cards = counts/, '角标统计忽略 card 自身');
});

test('状态机新增：已揽收→需跟踪路由→填签收时间→已完结（必填+时间校验）', () => {
  assert.match(flowSrc, /const EXCEPTION_REASONS = \[[\s\S]{0,120}'已揽收'\]/, '异常原因新增已揽收');
  assert.match(flowSrc, /'已揽收': '需跟踪路由'/, '已揽收触发需跟踪路由');
  assert.match(flowSrc, /fill_sign:[\s\S]{0,120}from: \['需跟踪路由'\]/, 'fill_sign 前置状态');
  assert.match(flowSrc, /if \(!signTime\) throw new Error\('签收时间不能为空'\)/, '签收时间必填');
  assert.match(flowSrc, /签收时间不能晚于当前时间/, '签收时间不得晚于当前时间');
  assert.match(flowSrc, /newStatus = '已完结'/, '写已完结终态');
  assert.match(flowSrc, /tracking: \['需跟踪路由'\]/, '跟踪路由标卡只归入需跟踪路由');
  assert.match(routeSrc, /tracking: \{ sql: `\(status='需跟踪路由'/, '后端跟踪路由标卡只筛需跟踪路由');
  assert.match(gridSrc, /exception_reason: \[[\s\S]{0,200}'已揽收'[\s\S]{0,40}\]/, '下拉含已揽收（可动态注入）');
  assert.match(gridSrc, /setColumns: \(props\) =>/, '适配层暴露 setColumns 动态列');
  assert.match(src, /sign_time: 'fill_sign'/, '前端保存走 fill_sign 动作');
});

test('初步核实状态可随时改：任意状态走 set_reason + 粘贴批量生效', () => {
  assert.match(flowSrc, /set_reason:\s*\{ roles: \['仓库'\], from: '\*' \}/, 'set_reason 允许任意当前状态');
  assert.match(flowSrc, /rule\.from !== '\*' && !rule\.from\.includes/, '任意状态跳过前置校验');
  assert.match(flowSrc, /if \(newStatus !== '已完结'\) put\('finished_at', ''\)/, '终态改非终态清完结时间');
  assert.match(routeSrc, /\} else if \(reason\) \{\s*\/\/ 初步核实状态可随时改/, 'batch-upsert 粘贴任意状态均可改原因');
  assert.match(routeSrc, /action = 'set_reason'; payload\.exception_reason = reason;/, '粘贴 reason 触发 set_reason');
});

test('取消异常类型列；仓内拦截卡入库单号排在异常原因前', () => {
  assert.ok(!/\['exception_type', '异常类型'/.test(gridSrc), '适配层无异常类型列');
  assert.ok(!/key: 'exception_type'/.test(src), '宿主页无异常类型列');
  assert.match(src, /const INBOUND_CARD_PROPS = \[[\s\S]{0,400}'inbound_no', 'exception_reason'/, '仓内拦截卡入库在前');
  assert.match(src, /statusCard === 'inbound'[\s\S]{0,120}setColumns\(INBOUND_CARD_PROPS\)/, '切到仓内拦截按此顺序设列');
  assert.match(gridSrc, /grid\.columns = currentProps\.map\(/, '适配层按 currentProps 顺序重建列');
});

test('新字段迁移：7 列 + 幂等指纹 + 旧数据映射', () => {
  for (const col of ['exception_type', 'exception_reason', 'registered_at', 'sla_start_at', 'sla_days', 'finished_at', 'reship_no']) {
    assert.ok(migSrc.includes(col), '迁移包含字段 ' + col);
  }
  assert.match(migSrc, /V2_FINGERPRINT_NAME = 'waybill_exception_module_20261201_v2'/, 'v2 幂等指纹');
  assert.match(migSrc, /runV2Migration\(db, log\)/, 'v2 迁移已挂接');
  assert.match(migSrc, /old === '出仓拦截中'[\s\S]{0,120}仓外拦截处理中/, '旧数据映射');
});

test('取消三视图：所有业务字段对三角色统一开放，系统列仍只读', () => {
  // 日期格式：存储横杠、展示斜杠（YYYY/MM/DD HH:MM:SS）
  assert.match(svcSrc, /function formatDateTime\(v\)[\s\S]{0,240}\$\{d\.getFullYear\(\)\}\/\$\{pad2\(d\.getMonth\(\) \+ 1\)\}\/\$\{pad2\(d\.getDate\(\)\)\}/,
    '展示日期格式化为 YYYY/MM/DD');
  assert.match(svcSrc, /c === 'registered_at'\) return String\(data\.registered_at \|\| ''\)\.trim\(\) \? normalizeDateTime\(data\.registered_at\) : now/,
    '新建行自动登记当前时间');
  assert.match(routeSrc, /ship_time: svc\.formatDateTime\(r\.ship_time\)[\s\S]{0,80}registered_at: svc\.formatDateTime\(r\.registered_at\)/,
    '列表接口返回斜杠格式日期');
  // 新行状态默认为空：只填单号不留状态；填异常类型仍经 register 进入待仓库核实
  assert.match(routeSrc, /existing \? \{\} : \{ status: '' \}/, 'batch-upsert 新行状态默认空');
  assert.match(svcSrc, /if \(c === 'status'\) return String\(data\.status \|\| ''\)\.trim\(\) \|\| ''/, 'upsert 新建不预设状态');
  assert.match(flowSrc, /if \(rule\.from\[0\] === null && existing && String\(existing\.status \|\| ''\)\.trim\(\)\)/,
    '空状态行允许补登记异常类型');
  assert.match(svcSrc, /if \(!s\) return ''/, 'calcStatus 空状态不推断');
  assert.match(flowSrc, /const ALL_PATCH_FIELDS = \[/, '统一字段白名单');
  assert.match(flowSrc, /PATCH_FIELDS = \{[\s\S]{0,200}客服: ALL_PATCH_FIELDS[\s\S]{0,120}仓库: ALL_PATCH_FIELDS[\s\S]{0,120}退货: ALL_PATCH_FIELDS/,
    '三角色共用全字段白名单');
  assert.match(routeSrc, /router\.post\('\/batch-upsert'[\s\S]{0,2000}flow\.PATCH_FIELDS\[role\]/, 'batch-upsert 仍按白名单过滤');
  assert.match(routeSrc, /动作完全由数据 \+ 当前状态推断/, 'batch-upsert 动作推断不再依赖视图角色');
  assert.match(src, /function roleForAction\(action\)/, '单格编辑按动作推断角色');
  // 缓存版本已提升（日期格式改动要能让浏览器取到新脚本）
  assert.match(loaderSrc, /const BUILD_VERSION = 'v=\d+'/, 'loader 版本已提升');
  assert.match(appHtml, /_page_loader\.js\?v=\d+/, 'app.html loader 版本已提升');
});

test('角色视图不再按 pending_wh 过滤记录（粘贴成功但列表为空的回归）', () => {
  // buildWhere 中不得再出现旧的 `role === 'cs' → pending_wh=1` 隐藏逻辑
  // 去掉注释行再检查，避免命中解释旧 bug 的注释本身
  const codeOnly = routeSrc.split('\n').filter(l => !l.trim().startsWith('//')).join('\n');
  assert.ok(!/role === 'cs'\)\s*where \+= ' AND pending_wh=1'/.test(codeOnly),
    '客服视图不能再按 pending_wh=1 隐藏记录');
  assert.match(routeSrc, /function buildWhere[\s\S]{0,3000}角色视图只控制[\s\S]{0,400}不再按 pending_wh 过滤/,
    'buildWhere 明确注释新流程的记录范围策略');
});

// ===== 单屏加载：无页码限制，至少 2000 行 =====
test('单屏加载无分页：一次至少加载 2000 行（像 Excel 表格一样）', () => {
  assert.ok(!src.includes('wePager'), '前端不再渲染分页控件 wePager');
  assert.ok(!src.includes('wePageSize'), '前端不再有每页条数选择 wePageSize');
  const fm = /pageSize\s*=\s*(\d+)/.exec(src);
  assert.ok(fm, '前端定义了 pageSize');
  assert.ok(Number(fm[1]) >= 2000, '前端 pageSize 至少 2000 行（实际 ' + fm[1] + '）');
  assert.match(src, /单屏加载，无分页/, '底部信息条明确单屏无分页');
  const rm = /Math\.min\((\d+), Math\.max\(1, Number\(req\.query\.pageSize\)/.exec(routeSrc);
  assert.ok(rm, '后端有 pageSize 上限保护');
  assert.ok(Number(rm[1]) >= 2000, '后端 pageSize 上限至少 2000 行（实际 ' + rm[1] + '）');
});

// ===== 快递单号 / 发货时间三角色可改 =====
test('快递单号走换键迁移，发货时间三角色可改', () => {
  // 换键服务：事务内同步主表/留痕/退货登记，新键已存在则拒绝
  assert.match(svcSrc, /function renameWaybill\(db, oldNo, newNo/, '提供 renameWaybill 换键服务');
  assert.match(svcSrc, /新快递单号已存在，不能覆盖合并/, '目标单号已存在时拒绝');
  assert.match(svcSrc, /BEGIN IMMEDIATE[\s\S]{0,600}COMMIT/, '用通用 SQL 事务迁移主表单号（兼容 node:sqlite/wasm 驱动）');
  assert.match(svcSrc, /UPDATE waybill_exception_log SET waybill_no[\s\S]{0,200}UPDATE waybill_return_reg SET waybill_no/,
    '留痕表与退货登记表同步迁移');
  // PUT /:id 上面处理换键
  assert.match(routeSrc, /svc\.renameWaybill\(db, row\.waybill_no, rawNewNo/,
    'PUT 路由对改单号走换键迁移');
  // 发货时间在统一白名单中（取消三视图后三角色共用 ALL_PATCH_FIELDS）
  for (const srcObj of [flowSrc, routeSrc, src, gridSrc]) {
    assert.ok(srcObj.includes('ship_time'), '字段白名单含 ship_time');
  }
  assert.match(flowSrc, /const ALL_PATCH_FIELDS = \[[\s\S]{0,80}'ship_time'/, '统一白名单含 ship_time');
});

// ===== 删除权限：超管删全部 / 其他人仅删自己创建 =====
test('删除权限：超管可删全部，其他人只能删自己创建的', () => {
  // 迁移：加创建人列 + 旧数据回填
  assert.match(migSrc, /V3_FINGERPRINT_NAME = 'waybill_exception_module_20261201_v3_delete'/, 'v3 迁移指纹');
  assert.match(migSrc, /created_by_id INTEGER NOT NULL DEFAULT 0/, '主表加 created_by_id 列');
  assert.match(migSrc, /created_by\s+TEXT NOT NULL DEFAULT/, '主表加 created_by 列');
  assert.match(migSrc, /runV3Migration\(db, log\)/, '迁移链执行 v3');
  assert.match(migSrc, /SELECT \$\{idCol\} FROM users WHERE \$\{nameCol\}=waybill_exception\.operator|FROM users WHERE .*=waybill_exception\.operator/, '旧数据按 operator 回填 user_id');
  // 后端权限校验
  assert.match(routeSrc, /function canDelete\(req, row\)/, '后端有 canDelete 判定');
  assert.match(routeSrc, /role_code === 'super_admin'\) return true/, '超管可删全部');
  assert.match(routeSrc, /Number\(row\.created_by_id\) === uid/, '其他人按 created_by_id 比对');
  assert.match(routeSrc, /router\.delete\('\/:id'[\s\S]{0,400}if \(!canDelete\(req, row\)\)/, 'DELETE 路由做权限校验');
  assert.match(routeSrc, /status\(403\)\.json\(\{ error: '无权删除/, '无权限返回 403');
  assert.match(routeSrc, /can_delete: canDelete\(req, r\)/, '列表回传 can_delete 标记');
  // 创建入口全部回填 created_by
  assert.match(routeSrc, /\.\.\.creator\(req\)/, '路由调用 service 时传创建人信息');
  assert.ok((routeSrc.match(/\.\.\.creator\(req\)/g) || []).length >= 5, '所有创建/更新入口都传创建人');
  // 前端删除入口
  assert.match(src, /onDeleteRows: \(ids\) => deleteRowsByIds\(ids\)/, '前端 Del 删除绑定删除回调');
  assert.match(src, /can_delete !== false/, '前端按 can_delete 过滤可删行');
  assert.match(src, /window\.API\.del\('\/waybill-exception\/'/, '前端调 DELETE 接口');
});

// ===== 取消列头整选，只保留行头整选 =====
// 用户反馈：点「仓库」「异常类型」等列头被意外整选，按 Del 期望删记录却删不掉；
//   改为点列头不再整选。删记录用 Shift+点行号选多行 → Del（与 Excel 一致）。
test('RevoGrid 仅行头整选，点列头不再整选', () => {
  assert.ok(!/addEventListener\('headerclick', onHeaderClick\)/.test(gridSrc), '已移除列头整选监听');
  assert.match(gridSrc, /addEventListener\('click', onRowHeaderClick\)/, '保留行头整选监听（composedPath 穿透 shadow DOM）');
  assert.match(gridSrc, /REVOGR-ROW-HEADERS/, '识别行头容器');
  assert.match(gridSrc, /data-rgrow/, '用 data-rgRow 取虚拟滚动下的绝对行号');
  assert.match(gridSrc, /setCellsFocus\(\{ x: 0, y \}, \{ x: currentProps\.length - 1, y \}, 'rgCol', 'rgRow'\)/, '点行号选整行');
  assert.ok(!/setCellsFocus\(\{ x, y: 0 \}, \{ x, y: src\.length - 1 \}, 'rgCol', 'rgRow'\)/.test(gridSrc), '不再有列头整选的 setCellsFocus');
  assert.match(gridSrc, /function syncSelectionIds/, '行头整选后手动同步选区 id');
});

// ===== 面单异常：撤销 3 个子视图，父级菜单直达 =====
test('面单异常父级直达，不再有客服/仓库/退货子菜单', () => {
  const tabsSrc = fs.readFileSync(path.join(__dirname, '..', 'public/js/tabs.js'), 'utf8');
  const authSrc = fs.readFileSync(path.join(__dirname, '..', 'src/routes/auth.js'), 'utf8');
  const menuSrc = fs.readFileSync(path.join(__dirname, '..', 'public/js/menu.js'), 'utf8');
  assert.ok(!/we_view_cs|we_view_wh|we_view_return/.test(src), '前端页面脚本无子视图残留');
  assert.ok(!/activeView|VIEW_FILTERS/.test(src), '前端无子视图筛选逻辑');
  assert.ok(!/we_view_cs|we_view_wh|we_view_return/.test(loaderSrc), 'loader 无子视图映射');
  assert.ok(!/we_view_cs|we_view_wh|we_view_return/.test(tabsSrc), 'tabs 无子视图入口');
  assert.match(routeSrc, /router\.use\(menuGate\('waybill_exception'\)\)/, '路由仅校验父级菜单权限');
  assert.ok(!/VIEW_STATUSES|query\.view/.test(routeSrc), '后端无子视图状态过滤');
  assert.match(authSrc, /menu_version: 21/, '菜单结构版本升到 21');
  assert.match(menuSrc, /ERP\.MENU_SCHEMA_VERSION = 21/, '前端菜单版本同步为 21');
  const migration = fs.readFileSync(path.join(__dirname, '..', 'scripts/migrateWaybillDirectMenu.js'), 'utf8');
  assert.match(migration, /is_built=1/, '父级恢复为直达菜单');
  assert.match(migration, /DELETE FROM menus WHERE menu_code=\?/, '迁移脚本删除 3 个子视图');
});

// ===== 默认按创建顺序：新增往下排，编辑不跳顶部 =====
test('默认按创建顺序排序（id 升序），新增行往下排', () => {
  assert.match(src, /let sortCol = 'id', sortOrder = 'ASC'/, '前端默认按 id 升序');
  assert.match(routeSrc, /const sort = String\(req\.query\.sort \|\| 'id'\)/, '后端默认排序字段 id');
  assert.match(routeSrc, /const order = String\(req\.query\.order \|\| 'ASC'\)/, '后端默认升序');
  assert.match(src, /新增行往下排|编辑已有行不会因 updated_at 变化跳到顶部/, '前端注释说明排序意图');
});

// ===== 2026-12-02：日期查询 + 入库单号全表唯一 + 初步核实状态可维护 =====
test('日期查询（按发货时间）+ 入库单号唯一硬拦截 + 初步核实状态字典', () => {
  // 日期查询：前端传 dateFrom/dateTo，后端按 ship_time 过滤（列表/导出/角标共用 buildWhere）
  assert.match(src, /p\.set\('dateFrom', dateFrom\)[\s\S]{0,200}p\.set\('dateTo', dateTo\)/, '前端带日期查询参数');
  assert.match(src, /function defaultRange\(\)[\s\S]{0,320}getDate\(\) - 6/, '默认最近 7 天');
  assert.ok(src.includes('weDateSlot') && src.includes('DateRangePicker'), '日期改为按日 DateRangePicker');
  assert.match(src, /mode: 'day'[\s\S]{0,240}drp-mode/, '隐藏维度下拉，只按日');
  assert.ok(!src.includes('weStatus'), '「全部状态」下拉已去除');
  assert.match(routeSrc, /dateFrom[\s\S]{0,200}substr\(ship_time,1,10\)>=/, '后端按发货时间过滤');
  // 入库单号全表唯一：flow 动作 + svc.upsert（覆盖 PUT/批量/导入/粘贴）双重拦截
  assert.match(flowSrc, /function assertInboundUnique[\s\S]{0,500}已被单号/, 'flow 唯一校验含占用单号提示');
  assert.match(svcSrc, /入库单号 \$\{inbound\} 已被单号 \$\{hit\.waybill_no\} 占用/, 'svc.upsert 唯一校验');
  assert.match(flowSrc, /if \(f === 'inbound_no'[\s\S]{0,120}assertInboundUnique/, '通用补丁也校验入库单号');
  // 初步核实状态：改名 + 字典 API + 自定义项映射 flow
  assert.ok(src.includes('初步核实状态') && gridSrc.includes('初步核实状态'), '异常原因改名为初步核实状态');
  assert.match(routeSrc, /router\.get\('\/reason-options'[\s\S]{0,1200}router\.post\('\/reason-options'/, '字典读写 API');
  assert.match(flowSrc, /DEFAULT_REASON_OPTIONS\.map/, '字典无记录时用内置种子，之后全量可编辑');
  assert.match(flowSrc, /const REASON_CARDS = \[[\s\S]{0,220}'ziti'[\s\S]{0,80}'done'/, '选项第2列含自提标卡（非内部环节）');
  assert.match(flowSrc, /function normalizeReasonOption/, '历史 flow 项反推 card，新项按 card 补 flow');
  assert.match(flowSrc, /opt\.card === 'ziti' \|\| opt\.card === 'done'[\s\S]{0,180}newStatus = '已完结'/, '自提与已完结同为终态');
  assert.match(flowSrc, /exception_reason\) \|\| ''\)\.trim\(\) === '自提'\) return 'ziti'/, 'cardOf 自提优先');
  assert.ok(routeSrc.includes("ziti: { sql: `exception_reason='自提'`"), '后端自提标卡 SQL');
  assert.match(routeSrc, /SELECT status, finished_at, exception_reason FROM waybill_exception \$\{base\.where\}/, '角标统计必须带 exception_reason，否则 cardOf 认不出自提');
  assert.match(src, /\.we-rc\[data-i/, '维护弹窗第2列下拉是标卡');
  assert.match(routeSrc, /router\.post\('\/reason-options', superAdminOnly/, '字典保存仅超级管理员');
  assert.match(src, /isSuperAdmin\([\s\S]{0,80}role_code === 'super_admin'/, '维护按钮仅超管可见');
  assert.match(gridSrc, /setReasonOptions: \(values\)/, '网格可动态刷新下拉');
});

// ===== 2026-12-02：客服导入「物流在途」原始表格，按表头名抓 6 字段 + 派送状态列 =====
test('客服导入抓取 6 字段（含派送状态），缺失列补全并全链路落库', () => {
  // v4 幂等迁移：派送状态列
  assert.match(migSrc, /V4_FINGERPRINT_NAME = 'waybill_exception_module_20261202_v4_delivery_status'/, 'v4 幂等指纹');
  assert.match(migSrc, /ALTER TABLE waybill_exception ADD COLUMN delivery_status/, 'v4 加 delivery_status 列');
  assert.match(migSrc, /runV4Migration\(db, log\)/, '迁移链执行 v4');
  // 按表头名解析（不用固定列字母）
  assert.match(svcSrc, /delivery_status: \['派送状态'/, '派送状态表头别名');
  assert.match(svcSrc, /for \(const key of Object\.keys\(aliases\)\) idx\[key\] = resolveCol\(headers, aliases\[key\]\)/, '按表头名定位全部列（含派送状态）');
  assert.match(svcSrc, /item\[key\] = fmt\(idx\[key\] >= 0 \? row\[idx\[key\]\] : ''\)/, '按表头名解析全部列值（含派送状态）');
  // upsert 白名单
  assert.match(svcSrc, /'carrier', 'delivery_status', 'inbound_no'/, 'INSERT 含派送状态');
  assert.match(svcSrc, /'ship_time', 'customer', 'warehouse', 'carrier', 'delivery_status', 'inbound_no'/, 'UPDATE 含派送状态');
  // 路由透传 + 前端列
  assert.match(routeSrc, /delivery_status: item\.delivery_status/, '导入路由透传派送状态');
  assert.match(src, /\{ key: 'delivery_status', label: '派送状态'/, '前端展示派送状态列');
  assert.match(gridSrc, /\['delivery_status', '派送状态'/, '网格展示派送状态列');
  assert.match(svcSrc, /'快递单号', '派送状态'/, '导出表头含派送状态');
  assert.match(svcSrc, /header = \['发货时间', '客户', '仓库', '快递公司', '快递单号', '派送状态'/, '导入模板含派送状态');
  // 导入行必须用新流程初值「待仓库核实」，否则被子视图状态白名单过滤（导入成功但列表空）
  assert.match(svcSrc, /item\.status = '待仓库核实'/, '解析导入行写新流程初值');
  assert.match(routeSrc, /data\.status = '待仓库核实'/, '导入路由写新流程初值');
  assert.match(routeSrc, /历史导入行[\s\S]{0,120}就地纠正/, '历史旧词表导入行就地纠正');
});

// ===== 2026-12-02：跟踪路由列序 + 按标卡下载数据模板 + 全列幂等导入 =====
test('跟踪路由列序、按标卡模板下载、全列导入幂等（改动列才触发流转）', () => {
  // 跟踪路由卡：签收时间挪到登记时间前
  assert.match(src, /const TRACKING_CARD_PROPS = \[[\s\S]{0,300}'sign_time', 'registered_at'/, '跟踪路由专属列序：签收时间在登记时间前');
  assert.match(src, /statusCard === 'tracking'[\s\S]{0,60}gridApi\.setColumns\(TRACKING_CARD_PROPS\)/, '仅跟踪路由卡切换列序');
  // 模板按钮已删除：下载数据统一走「导出Excel」（/export，按当前筛选+卡列）
  assert.ok(!src.includes("id=\"weTpl\""), '页面不再有模板按钮');
  assert.match(src, /\/waybill-exception\/export'\s*\+/, '导出Excel 按当前筛选下载');
  assert.match(routeSrc, /filteredExportBuffer/, '后端按筛选生成导出数据');
  assert.match(routeSrc, /filteredExportBuffer[\s\S]{0,200}buildWhere\(query, parseFilters\(/, '导出复用筛选条件');
  // 全列导入幂等
  assert.match(src, /if \(statusCard !== 'all'\) fd\.append\('mode', 'full'\)/, '其他卡导入走全列模式');
  assert.match(svcSrc, /const FULL_HEADER_ALIASES = \{/, '全列导入表头别名（不含系统计算列）');
  assert.ok(!/FULL_HEADER_ALIASES[\s\S]{0,700}'status'/.test(svcSrc), '全列别名不含当前状态，避免覆盖状态机');
  assert.match(routeSrc, /const full = String\(req\.body && req\.body\.mode \|\| ''\)\.trim\(\) === 'full'/, '路由识别 mode=full');
  assert.match(routeSrc, /if \(existing && !Object\.keys\(raw\)\.length\) \{ unchanged\+\+; continue; \}/, '原样回传不重复流转（幂等）');
  assert.match(routeSrc, /动作只看「本次真正改动的列」/, '动作只依据改动列');
  assert.match(routeSrc, /Object\.prototype\.hasOwnProperty\.call\(raw, 'sign_time'\)[\s\S]{0,120}fill_sign/, '改动签收时间走 fill_sign 流转到已完结');
});

// ===== 2026-12-02：跟踪路由去入库单号 + 签收时间日期+时间多格式校验 =====
test('跟踪路由卡不显示入库单号；签收时间强制日期+时间且多格式规范化', () => {
  // 跟踪路由列不含 inbound_no
  const tm = /const TRACKING_CARD_PROPS = \[([\s\S]*?)\];/.exec(src);
  assert.ok(tm, '存在 TRACKING_CARD_PROPS');
  assert.ok(!tm[1].includes('inbound_no'), '跟踪路由卡不显示入库单号');
  // 签收时间必须带时间分隔符（后端 fill_sign 校验）
  assert.match(flowSrc, /action === 'fill_sign'[\s\S]{0,300}\/:\/\.test\(signTime\)/, 'fill_sign 强制签收时间含「:」时间部分');
  // 多格式解析：中文日期（上午/下午）、斜杠、点号、短格式
  assert.match(svcSrc, /CN_DATE_RE = \/\^\(\\d\{4\}\)年/, '发货时间解析支持中文日期格式');
  assert.match(svcSrc, /上午\|下午\|AM\|PM/, '中文日期支持上午/下午 12 小时制');
  assert.match(flowSrc, /function parseTime\(s\)[\s\S]{0,900}年[\s\S]{0,200}上午\|下午/, '签收时间 parseTime 支持中文日期');
  assert.match(flowSrc, /replace\(\/\[\/\.\]\/g, '-'\)/, 'parseTime 支持斜杠/点号日期');
  // 签收时间在列表/导出/轮询统一转斜杠展示
  assert.match(routeSrc, /sign_time: svc\.formatDateTime\(r\.sign_time\)/, '列表输出签收时间斜杠格式');
  // 签收时间统一横杠入库（svc.upsert 与 flow.fill_sign 均规范化）
  assert.match(svcSrc, /for \(const dtField of \['ship_time', 'sign_time'\]\)/, 'upsert 规范化发货/签收时间');
});

// ===== 2026-12-03：待仓库核实卡导出表头与页面列一一对应，导出文件可回导更新状态 =====
test('待仓库核实卡：数据模板/导出表头与页面逐列对应，回导可更新初步核实状态', () => {
  // 前端页面待仓库核实卡列：快递单号/发货时间/客户/仓库/快递公司/派送状态/初步核实状态/登记时间/当前状态
  const base = /const BASE_PROPS = \['waybill_no', 'ship_time', 'customer', 'warehouse', 'carrier', 'delivery_status',\s*'exception_reason', 'registered_at', 'status'/;
  assert.match(src, base, '页面待仓库核实列顺序');
  // 后端导出按标卡选择列顺序；pending 卡导出列与页面一致（统一走 /export）
  assert.match(svcSrc, /async function buildExportBuffer\(rows, props = null\)/, '导出支持按列集合生成');
  assert.match(routeSrc, /buildExportBuffer\([\s\S]{0,400}visibleProps\)/, '按页面可见列导出');
  // 导出列名「初步核实状态」能被全列回导识别并触发 set_reason
  assert.match(svcSrc, /exception_reason: \['初步核实状态', '异常原因'\]/, '全列别名含初步核实状态');
  assert.match(routeSrc, /Object\.prototype\.hasOwnProperty\.call\(raw, 'exception_reason'\)[\s\S]{0,120}set_reason/,
    '回导修改初步核实状态走 set_reason 流转');
});

// ===== 2026-12-02：批量勾选提交 + 草稿保存（编辑不自动保存，点保存才流转） =====
test('批量勾选草稿保存：行头复选框、草稿层、只提交勾选行、刷新 rebase', () => {
  // 1) 复选框在行头区（rowHeaders），不进数据列 currentProps
  assert.match(gridSrc, /rowHeaders\s*=\s*\{[\s\S]{0,400}cellTemplate/, '行头自定义 cellTemplate 画复选框');
  assert.match(gridSrc, /columnTemplate/, '角头 columnTemplate 画全选框');
  assert.match(gridSrc, /onRowCheckToggle/, '行勾选切换上报宿主页');
  assert.match(gridSrc, /onCheckAll/, '表头全选上报宿主页');
  // 2) 宿主页接管写入回调（不再直接落库）
  assert.match(src, /onCellSave: \(model, key, val\) => queueCellDraft/, '单元格编辑进草稿');
  assert.match(src, /onRangeSave: \(edits\) => queueRangeDraft/, '区域编辑/清空进草稿');
  assert.match(src, /onPaste: \(text\) => queuePasteDraft/, '粘贴进草稿');
  // 3) 宿主页草稿层：稳定键 + rebase + 只提交勾选
  assert.match(src, /const drafts = new Map\(\)/, '草稿 Map 按稳定键存编辑操作');
  assert.match(src, /_draftId/, '每行稳定草稿键（不依赖单号/id）');
  assert.match(src, /function rebaseDrafts/, '重拉数据后按草稿键 rebase');
  assert.match(src, /function saveCheckedDrafts/, '只提交勾选的脏行');
  assert.match(src, /weSaveDraft/, '保存按钮');
  // 4) 轮询/切卡/搜索重拉不能吞掉草稿
  assert.match(src, /rebaseDrafts\(\)/, 'loadData 重拉后调用 rebase');
});

// ===== 2026-12-03：签收时间只有「需跟踪路由」行可填（其余状态保存必失败）=====
test('签收时间按行收紧：仅需跟踪路由行可编辑/粘贴/清空，其他状态跳过并提示', () => {
  // 1) 显示层：非需跟踪路由行的 sign_time 单元格灰显
  assert.match(gridSrc, /prop === 'sign_time'[\s\S]{0,400}background: '#f5f5f5'/, '非跟踪行签收时间灰显');
  // 2) 编辑：beforeedit 拦截，preventDefault 后不写 source/不触发保存
  assert.match(gridSrc, /addEventListener\('beforeedit'[\s\S]{0,200}d\.prop !== 'sign_time'/, 'beforeedit 拦截签收时间');
  assert.match(gridSrc, /String\(m\.status \|\| ''\)\.trim\(\) === '需跟踪路由'\) return/, '需跟踪路由行放行');
  assert.match(gridSrc, /onSignTimeBlocked\(m\)/, '拦截后回调宿主页提示');
  // 3) Del 清空也跳过非跟踪行
  assert.match(gridSrc, /prop === 'sign_time' && m && m\._saved[\s\S]{0,120}需跟踪路由[\s\S]{0,120}continue/, 'Del 清空跳过非跟踪行');
  // 4) 宿主页：粘贴/编辑草稿兜底过滤，避免绕过网格回调
  assert.match(src, /prop === 'sign_time' && String\(r\.status \|\| ''\)\.trim\(\) !== '需跟踪路由'/, '草稿层按行状态拦截签收时间');
  assert.match(src, /onSignTimeBlocked: \(\) => toast\('只有「需跟踪路由」的单据可以填写签收时间'/, '宿主页提示文案');
});

// ===== 2026-12-03：查询旁「重置」按钮，一键恢复初始查询状态 =====
test('重置按钮：清空关键字/表头筛选/标卡与KPI筛选/排序，日期回默认最近7天并重新查询', () => {
  assert.match(src, /id="weReset"[^>]*>↺ 重置|id="weReset"[^>]*>♻ 重置|id="weReset"/, '查询区有重置按钮');
  assert.match(src, /function resetFilters\(\)/, '有统一重置函数');
  assert.match(src, /resetFilters\(\)[\s\S]{0,500}keyword = ''/, '重置清空关键字');
});

// ===== 2026-12-03：搜索框支持多单号（逗号/空格/换行分隔）=====
test('搜索多单号：后端把 keyword 拆成单号列表按 IN 精确匹配', () => {
  assert.ok(src.includes('多个用逗号/空格分隔'), '搜索框提示支持多单号');
  assert.match(routeSrc, /keyword[\s\S]{0,180}split\(\/\[,\uff0c;\uff1b\\s\\n\\t\]\+\/\)/, '后端按逗号/分号/空白拆分关键词');
  assert.match(routeSrc, /waybill_no IN \(\$\{nos[\s\S]{0,120}map\(\(\) => '\?'\)/, '多单号用 IN 参数化精确匹配');
  assert.match(src, /resetFilters\(\)[\s\S]{0,500}filterItems = \{\}/, '重置清空表头筛选');
  assert.match(src, /resetFilters\(\)[\s\S]{0,500}statusCard = 'all'/, '重置回到全部标卡');
  assert.match(src, /resetFilters\(\)[\s\S]{0,500}slaFilter = ''/, '重置清空 KPI 筛选');
  assert.match(src, /resetFilters\(\)[\s\S]{0,500}dateFrom = _defRange\.startDate/, '重置日期回默认最近7天');
  assert.match(src, /drp\.setValue\(\{ startDate: _defRange\.startDate, endDate: _defRange\.endDate \}\)/, '重置同步刷新日期组件显示');
  assert.match(src, /sortCol = 'id', sortOrder = 'ASC'/, '重置恢复默认排序');
  assert.match(src, /weReset['"]\)\.onclick = resetFilters/, '按钮绑定重置函数');
});

// ===== 2026-12-05：跟踪路由二次复核（拦截入库 / 换单补发） =====
test('跟踪路由二次复核：新列、拦截入库转拦截件、换单补发写补发单号且不移卡', () => {
  assert.match(migSrc, /V5_FINGERPRINT_NAME = 'waybill_exception_module_20261205_v5_secondary_review'/, 'v5 幂等指纹');
  assert.match(migSrc, /ALTER TABLE waybill_exception ADD COLUMN secondary_review_status/, 'v5 加二次复核状态列');
  assert.match(migSrc, /runV5Migration\(db, log\)/, '迁移链执行 v5');
  assert.match(flowSrc, /SECONDARY_REVIEW_STATUSES = \['拦截入库', '换单补发'\]/, '二次复核选项');
  assert.match(flowSrc, /secondary_inbound:[\s\S]{0,80}from: \['需跟踪路由'\]/, '拦截入库仅从需跟踪路由触发');
  assert.match(flowSrc, /secondary_reship:[\s\S]{0,80}from: \['需跟踪路由'\]/, '换单补发仅从需跟踪路由触发');
  assert.match(flowSrc, /action === 'secondary_inbound'[\s\S]{0,300}newStatus = '仓内拦截处理中'/, '拦截入库转到拦截件');
  assert.match(flowSrc, /action === 'secondary_reship'[\s\S]{0,300}put\('reship_no', reship\)/, '换单补发写补发单号');
  const reshipBranch = flowSrc.slice(flowSrc.indexOf("action === 'secondary_reship'"));
  assert.ok(!reshipBranch.slice(0, 260).includes("put('finished_at'"), '换单补发不写完结时间/不移卡');
  assert.match(svcSrc, /secondary_review_status: \['二次复核状态'\]/, '全列回导可识别二次复核状态');
  assert.match(routeSrc, /const editable = \[[\s\S]{0,600}'secondary_review_status'[\s\S]{0,300}\]/, '全列导入包含二次复核状态列');
  assert.match(src, /SECONDARY_REVIEW_OPTIONS = \['', '拦截入库', '换单补发'\]/, '前端二次复核下拉选项');
  assert.match(src, /secondary_review_status: \(x\) => x === '拦截入库' \? 'secondary_inbound' : x === '换单补发' \? 'secondary_reship' : null/, '前端保存两个二次复核动作');
  assert.match(src, /window\.prompt\('录入新快递单号（换单补发）'/, '换单补发保存时弹窗录入新单号');
  assert.match(gridSrc, /'换单补发：' \+ String\(r\.reship_no\)\.trim\(\)/, '单元格显示换单补发：录入单号');
  assert.match(gridSrc, /cellTemplate: \(h, c\) =>[\s\S]{0,240}_secondary_display/, '二次复核列用自定义显示模板');
  assert.match(gridSrc, /\['secondary_review_status', '二次复核状态', 150\]/, '网格列定义含二次复核状态');
  assert.match(svcSrc, /secondary_review_status: \['二次复核状态'\]/, '全列回导可识别二次复核状态');
});

// ===== 2026-12-05：每个状态标卡显示最后更新人/最后更新时间 =====
test('每个状态标卡都显示最后更新人和最后更新时间', () => {
  assert.match(src, /\{ key: 'operator', label: '最后更新人'/, '宿主页列名改为最后更新人');
  assert.match(src, /\{ key: 'updated_at', label: '最后更新时间'/, '宿主页列名改为最后更新时间');
  assert.match(gridSrc, /\['operator', '最后更新人',/, '网格列名改为最后更新人');
  assert.match(gridSrc, /\['updated_at', '最后更新时间',/, '网格列名改为最后更新时间');

  const baseProps = src.match(/const BASE_PROPS = \[([\s\S]*?)\];/);
  assert.ok(baseProps, 'BASE_PROPS 存在');
  assert.match(baseProps[1], /'operator'/, '基础列包含最后更新人');
  assert.match(baseProps[1], /'updated_at'/, '基础列包含最后更新时间');

  const inboundProps = src.match(/const INBOUND_CARD_PROPS = \[([\s\S]*?)\];/);
  assert.ok(inboundProps, 'INBOUND_CARD_PROPS 存在');
  assert.match(inboundProps[1], /'operator'/, '拦截件卡包含最后更新人');
  assert.match(inboundProps[1], /'updated_at'/, '拦截件卡包含最后更新时间');

  const trackingProps = src.match(/const TRACKING_CARD_PROPS = \[([\s\S]*?)\];/);
  assert.ok(trackingProps, 'TRACKING_CARD_PROPS 存在');
  assert.match(trackingProps[1], /'operator'/, '跟踪路由卡包含最后更新人');
  assert.match(trackingProps[1], /'updated_at'/, '跟踪路由卡包含最后更新时间');

  assert.match(src, /EXTRA_BY_CARD\[statusCard\][\s\S]{0,160}BASE_PROPS\.concat\(extra\)/, '其他标卡复用基础列');
});

// ===== 2026-12-05：点击单元格高亮所在行/列（淡蓝） =====
test('点击单元格高亮当前行和当前列（淡蓝色）', () => {
  assert.match(gridSrc, /const FOCUS_ROW_COL_STYLE = \{ background: '#e6f4ff'/, '淡蓝高亮样式常量');
  assert.match(gridSrc, /let focusCellPos = null/, '记录当前焦点行列');

  assert.match(gridSrc, /grid\.addEventListener\('focuscell', onCellClickFocus\)/, '监听单元格获得焦点（单选点击只触发 focuscell，非 selectionchangeinit）');
  assert.match(gridSrc, /const fp = d && \(d\.focus \|\| \(d\.range && d\.newRange\) \|\| d\.range\)/, '读取 focus 坐标（与 cellProperties 同行列坐标系）');
  assert.match(gridSrc, /function refreshFocusStyles\(\)/, '刷新行列样式');
  assert.match(gridSrc, /prop === currentProps\[focusCellPos\.x\]/, '当前列单元格高亮');
  assert.match(gridSrc, /Number\(rowIndex\) === focusCellPos\.y/, '当前行单元格高亮');
  assert.match(gridSrc, /grid\.removeEventListener\('focuscell', onCellClickFocus\)/, '销毁时解绑');
});

// ===== 2026-12-05：已录入单元格/删除需随机4位验证码 =====
test('已有非空值改动与删除需要随机4位验证码，空白格和Excel导入不需要', () => {
  assert.match(src, /function hasNonEmptyEdit\(d\)/, '存在「原值非空且被改动」判定');
  assert.match(src, /String\(oldVal \|\| ''\)\.trim\(\) !== ''/, '空白格原值不触发校验');
  assert.match(src, /rowSnapshots\.set\(draftIdOf\(r\), Object\.assign\(\{\}, r\)\)/, '重拉后保留服务端原值快照');
  assert.match(src, /originals: Object\.assign\(\{\}, rowSnapshots\.get\(id\) \|\| \{\}\)/, '草稿记录原值');
  assert.match(src, /window\.ERP\.promptNumericCode\('修改已有数据 · 随机数字验证'/, '保存已录入改动前弹随机验证码');
  assert.match(src, /window\.ERP\.promptNumericCode\('删除记录 · 随机数字验证'/, '删除记录前弹随机验证码');
  assert.match(src, /if \(!codeOk\) \{ toast\('已取消保存'/, '验证码未通过不保存');
  assert.match(src, /if \(!codeOk\) return;/, '验证码未通过不删除');
  assert.ok(!routeSrc.includes('promptNumericCode'), 'Excel 导入路由不做前端验证码校验');
});

// ===== 2026-12-03：导出文件名按「功能-日期-单量」命名 =====
test('导出文件名按功能-日期-单量命名（例：待仓库核实-20261203-6单）', () => {
  assert.ok(routeSrc.includes("-${ymd}-${rows.length}单.xlsx"), '文件名格式：功能-日期-单量');
  assert.ok(routeSrc.includes("label || '全部'"), '无卡名时用「全部」作为功能名');
  assert.ok(routeSrc.includes('const ymd = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}`'), '日期只取 YYYYMMDD');
  assert.ok(routeSrc.includes("CARD_LABELS[card] || '全部'"), '/export 用卡名映射');
  // 中文文件名标准头，避免 percent 编码被当字面显示成乱码
  assert.ok(routeSrc.includes("filename*=UTF-8''"), 'Content-Disposition 用 filename*=UTF-8 标准头');
  // 前端跳过自动加戳，保留「功能-日期-单量」格式（模板按钮删掉后仅剩导入数据 + 导出两处下载）
  assert.ok((src.match(/window\.API\.download\([^\n]*undefined, true\)/g) || []).length >= 1, '导出 API 调用传 skipStamp=true');
});


