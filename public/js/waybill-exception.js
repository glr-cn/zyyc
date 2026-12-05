/* ============================================================
   面单异常 — 三角色协作实时工作台（客服/仓库/退货）
   Excel 能力由开源组件 RevoGrid（@revolist/revogrid v4.32.4, MIT）提供：
   虚拟滚动 2000+ 空白行、Excel 式复制粘贴/区域选择/双击编辑/Delete 清空。
   本文件负责：看板卡片、报表 Tab、角色视图、查询/导入/导出、批量编辑、
   8 秒轮询与 SLA 倒计时，并把网格的编辑/粘贴结果落库。
   ============================================================ */
(function () {
  const PAGE = 'waybill_exception';
  // 父级菜单直达，只有客服视图一个工作台；不再按子视图预设筛选。
  // 数据范围统一由「当前状态标卡 + SLA 卡片 + 表头筛选」控制（见后端口径）。

  function esc(s) {
    if (window.ERP && window.ERP.escapeHtml) return window.ERP.escapeHtml(s);
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => (
      { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
    ));
  }
  function toast(msg, kind) {
    if (window.ERP && typeof window.ERP.toast === 'function') window.ERP.toast(msg, kind);
    else alert(msg);
  }

  // ---------- 系统计算列（不可手工编辑，与后端白名单/适配层一致） ----------
  // 取消三视图后所有业务字段对所有角色放开；状态/倒计时/登记时间/更新时间/操作人由后端计算。
  const SYSTEM_COLS = ['status', 'remaining_text', 'registered_at', 'updated_at', 'operator'];
  const COLS = [
    { key: 'waybill_no', label: '快递单号 *', w: 170 },
    { key: 'ship_time', label: '发货时间', w: 145 },
    { key: 'customer', label: '客户', w: 130 },
    { key: 'warehouse', label: '仓库', w: 110 },
    { key: 'carrier', label: '快递公司', w: 110 },
    { key: 'delivery_status', label: '派送状态', w: 110 },
    { key: 'exception_reason', label: '初步核实状态', w: 130 },
    { key: 'registered_at', label: '登记时间', w: 145 },
    { key: 'finished_at', label: '完结时间', w: 145 },
    { key: 'status', label: '当前状态', w: 130 },
    { key: 'remaining_text', label: 'SLA 倒计时', w: 150 },
    { key: 'inbound_no', label: '入库单号', w: 145 },
    { key: 'reship_no', label: '补发单号', w: 145 },
    { key: 'secondary_review_status', label: '二次复核状态', w: 150 },
    { key: 'return_reg_no', label: '退件登记号', w: 145 },
    { key: 'sign_status', label: '签收状态', w: 110 },
    { key: 'return_sign_status', label: '退件签收状态', w: 130 },
    { key: 'sign_time', label: '签收时间', w: 145 },
    { key: 'remark', label: '备注', w: 190 },
    { key: 'updated_at', label: '最后更新时间', w: 145 },
    { key: 'operator', label: '最后更新人', w: 100 },
  ];
  // 当前状态标卡：六选一，点卡过滤表格 + 动态改变列；角标数量由 /summary 下发。
  // 自提按初步核实状态=自提识别，放在已完结前；自提与已完结淡灰背景（无需再查看）。
  const STATUS_CARDS = [
    ['all', '全部'], ['pending', '待仓库核实'], ['inbound', '拦截件'],
    ['tracking', '跟踪路由'], ['ziti', '自提'], ['done', '已完结'],
  ];
  const QUIET_CARDS = ['ziti', 'done']; // 淡灰背景：无需再查看
  // 动态列：基础列在所有标卡下都显示；各卡追加本环节相关列（无关字段隐藏）。
  const BASE_PROPS = ['waybill_no', 'ship_time', 'customer', 'warehouse', 'carrier', 'delivery_status',
    'exception_reason', 'registered_at', 'status', 'remaining_text', 'updated_at', 'operator'];
  const EXTRA_BY_CARD = {
    all: null, // null = 全部列
    pending: [],
    inbound: ['inbound_no'],
    tracking: ['sign_time'],
    ziti: ['inbound_no', 'sign_time', 'finished_at'], // 自提按已完结口径展示
    done: ['inbound_no', 'sign_time', 'finished_at'],
  };
  // 仓内拦截卡：入库单号紧挨异常原因前面。setColumns 按此顺序重排列。
  const INBOUND_CARD_PROPS = ['waybill_no', 'ship_time', 'customer', 'warehouse', 'carrier', 'delivery_status',
    'inbound_no', 'exception_reason', 'registered_at', 'status', 'remaining_text', 'updated_at', 'operator'];
  // 跟踪路由卡：签收时间挪到登记时间前面；不显示入库单号（仅此卡，其余卡列序不变）。
  // 2026-12-05：加二次复核状态列（拦截入库 / 换单补发）。
  const TRACKING_CARD_PROPS = ['waybill_no', 'ship_time', 'customer', 'warehouse', 'carrier', 'delivery_status',
    'exception_reason', 'sign_time', 'registered_at', 'secondary_review_status', 'status', 'remaining_text',
    'updated_at', 'operator'];
  const SECONDARY_REVIEW_OPTIONS = ['', '拦截入库', '换单补发'];
  const LS_KEY = 'waybill_exception_colwidths';

  // ---------- 全局状态 ----------
  let rows = [];
  let selected = new Set();
  // 批量勾选草稿：编辑/粘贴先进本地草稿，点「保存」才提交勾选的脏行。
  // drafts: Map<draftId, {waybill_no,id,payload,ops}>；draftId 用稳定键，改单号/重拉都不丢草稿。
  const drafts = new Map();
  // 服务端原值快照：按稳定键保留每次 /list 拉取的原值，用于「非空值被改动」验证码判定。
  const rowSnapshots = new Map();
  let checkedRows = new Set();
  let _draftSeq = 0;
  function draftIdOf(r) {
    if (!r) return '';
    if (r._draftId) return r._draftId;
    if (r.id != null) return 'id:' + r.id;                 // 数据库 id：改单号也不漂移
    if (r.waybill_no && String(r.waybill_no).trim()) return 'no:' + String(r.waybill_no).trim();
    return 'new:' + (++_draftSeq);
  }

  // 表头筛选条件（RevoGrid MultiFilterItem：{[prop]:FilterData[]}），交给服务端执行
  let filterItems = {};
  // 未筛选时缓存各列完整取值：筛选后弹窗仍列出全部可选值（Excel 行为），不会越筛越少
  let columnValues = {};
  let keyword = '';
  let statusCard = 'all';         // all | pending | inbound | tracking | ziti | done（当前状态标卡）
  let slaFilter = '';             // '' | warning | overdue（KPI 卡片独立筛选，与标卡 AND 叠加）
  let doneTodayOnly = false;      // 今日已完结 KPI 独立筛选
  let summary = { warning: 0, overdue: 0, tracking: 0, doneToday: 0,
    cards: { all: 0, pending: 0, inbound: 0, tracking: 0, ziti: 0, done: 0 } };
  // 默认按创建顺序（id 升序）：新增行往下排；编辑已有行不会因 updated_at 变化跳到顶部
  let sortCol = 'id', sortOrder = 'ASC';
  let page = 1, pageSize = 5000, total = 0;
  let pollSince = '', pollTimer = null, editing = false;
  let hostEl = null, gridApi = null;
  let countdownTimer = null;
  // 日期查询（按发货时间）与「初步核实状态」选项字典
  // 默认最近 7 天（含今天），与工时汇总口径一致；日期组件按日。
  function defaultRange() {
    const pad = (x) => String(x).padStart(2, '0');
    const fmt = (d) => d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
    const t = new Date();
    return { startDate: fmt(new Date(t.getFullYear(), t.getMonth(), t.getDate() - 6)), endDate: fmt(t) };
  }
  const _defRange = defaultRange();
  let dateFrom = _defRange.startDate, dateTo = _defRange.endDate;
  let drp = null; // DateRangePicker 实例
  let reasonOptions = [], reasonCards = [];

  // 核实状态字典维护：仅超级管理员可见/可保存（后端 POST /reason-options 也有硬校验）
  function isSuperAdmin() {
    const u = window.ERP_USER || {};
    return u.role_code === 'super_admin' || u.role === '超级管理员';
  }

  function editable(key) { return !SYSTEM_COLS.includes(key); }

  // 取消三视图后，状态机动作按动作本身自动推断角色（不再依赖视图角色）
  const ACTION_ROLE = {
    register: '客服', set_reason: '仓库', fill_inbound: '客服',
    fill_reship: '客服', fill_sign: '客服',
    secondary_inbound: '客服', secondary_reship: '客服', return_register: '退货',
  };
  function roleForAction(action) { return ACTION_ROLE[action] || '客服'; }

  // ============================================================================
  // 挂载入口
  // ============================================================================
  window.ERP_PAGES = window.ERP_PAGES || {};
  function mount(host) {
    hostEl = host;
    host.innerHTML = renderShell();
    bindShell(host);
    initDateRange(host);
    mountGrid(host);
    loadReasonOptions();
    loadData();
    loadSummary();
    startPolling();
    startCountdown();
  }
  window.ERP_PAGES[PAGE] = mount;
  function onUnmount() { stopPolling(); stopCountdown(); if (drp) { drp.destroy(); drp = null; } if (gridApi) { gridApi.destroy(); gridApi = null; } }
  window.addEventListener('beforeunload', onUnmount);

  function mountGrid(host) {
    const box = host.querySelector('#weTableBox');
    gridApi = window.WaybillExceptionGrid.mountGrid(box, {
      onCellSave: (model, key, val) => queueCellDraft(model, key, val),
      onRowSave: (model) => queueNewRowDraft(model),
      onRangeSave: (edits) => queueRangeDraft(edits),
      onClearCells: (edits) => queueRangeDraft(edits),
      onPaste: (text) => queuePasteDraft(text),
      onRowCheckToggle: (key, isChecked) => { if (isChecked) checkedRows.add(key); else checkedRows.delete(key); updateBatchBar(); },
      onCheckAll: (isChecked) => { checkedRows = new Set(isChecked ? rows.map(draftIdOf).filter(Boolean) : []); updateBatchBar(); },
      onSelectionChange: (ids) => {
        selected = new Set(ids);
        updateBatchBar();
      },
      onDeleteRows: (ids) => deleteRowsByIds(ids),
      onFiltersChange: (items) => {
        filterItems = items || {}; page = 1; selected.clear();
        loadData(); loadSummary(); updateBatchBar();
      },
      // 弹窗列出「未筛选时完整列值」：在 loadData 无筛选时缓存，筛选后仍返回全量
      getColumnValues: (prop) => columnValues[prop] || [],
      // Excel 式值勾选：把勾选值转成服务端 IN 条件（空数组=清除该列筛选）
      getFilterValues: (prop) => {
        const arr = filterItems[prop];
        return arr && arr[0] && arr[0].type === 'in' ? (arr[0].value || []) : [];
      },
      onFilterValues: (prop, values) => {
        const p = String(prop);
        if (Array.isArray(values) && values.length) filterItems[p] = [{ type: 'in', value: values }];
        else delete filterItems[p];
        page = 1; selected.clear();
        loadData(); loadSummary(); updateBatchBar();
      },
      onProtectedClear: () => toast('快递单号是业务唯一键：单独在单号列按 Del 可删除整行；更换请直接输入新单号', 'warning'),
      onSignTimeBlocked: () => toast('只有「需跟踪路由」的单据可以填写签收时间', 'warning'),
    });
  }

  /** 按当前状态标卡动态设置网格列：基础列 + 该卡相关列（无关字段隐藏）。 */
  function applyVisibleColumns() {
    if (!gridApi || typeof gridApi.setColumns !== 'function') return;
    if (statusCard === 'inbound') { gridApi.setColumns(INBOUND_CARD_PROPS); return; }
    if (statusCard === 'tracking') { gridApi.setColumns(TRACKING_CARD_PROPS); return; }
    const extra = EXTRA_BY_CARD[statusCard];
    const visible = extra === null ? null : BASE_PROPS.concat(extra);
    gridApi.setColumns(visible);
  }

  function renderShell() {
    return (
      '<div class="st-page" style="padding:12px;">' +
        '<div style="display:flex;align-items:center;gap:10px;margin-bottom:10px;flex-wrap:wrap;">' +
          '<h2 style="margin:0;font-size:18px;">📋 面单异常 · 客服视图</h2>' +
          '<span style="color:#909399;font-size:12px;">业务唯一键：快递单号（在单号列按 Del 删除整行）· Excel 式网格（复制/粘贴/多选）· 8秒自动刷新</span>' +
          '<span style="flex:1;"></span>' +
          '<span id="weLiveDot" title="实时连接" style="width:8px;height:8px;border-radius:50%;background:#67c23a;display:inline-block;"></span>' +
        '</div>' +
        '<div id="weCards" style="display:flex;gap:10px;margin-bottom:10px;flex-wrap:wrap;">' +
          cardHtml('warning', '🟡 即将超时', '#e6a23c', '剩余 ≤24h') +
          cardHtml('overdue', '🔴 已超时', '#f56c6c', '超时未完结') +
          cardHtml('tracking', '⏳ 持续跟踪中', '#409eff', '未完结总数') +
          cardHtml('doneToday', '✅ 今日已完结', '#67c23a', '今日完结') +
        '</div>' +
        '<div style="display:flex;gap:8px;margin-bottom:8px;border-bottom:2px solid #e4e7ed;align-items:center;flex-wrap:wrap;">' +
          '<span style="font-size:12px;color:#909399;margin-right:4px;">当前状态：</span>' +
          STATUS_CARDS.map(([k, label]) => {
            const quiet = QUIET_CARDS.includes(k); // 自提/已完结：淡灰背景，无需再查看
            return '<button class="we-status-card st-btn ' + (statusCard === k ? 'primary' : 'ghost') + '" data-card-status="' + k + '" type="button" ' +
            'style="border-radius:0;border-bottom:2px solid ' + (statusCard === k ? '#409eff' : 'transparent') + ';font-size:13px;' + (quiet ? 'background:#f5f7fa;color:#909399;' : '') + '">' +
            label + ' <span class="we-card-badge" data-badge="' + k + '" style="display:inline-block;min-width:18px;padding:0 5px;margin-left:4px;' +
            'border-radius:9px;background:' + (statusCard === k ? '#409eff' : '#e4e7ed') + ';color:' + (statusCard === k ? '#fff' : '#606266') +
            ';font-size:11px;line-height:18px;text-align:center;">' + ((summary.cards && summary.cards[k]) || 0) + '</span></button>';
          }).join('') +
        '</div>' +
        '<div style="display:flex;gap:8px;align-items:center;margin-bottom:8px;flex-wrap:wrap;">' +
          '<input type="text" id="weKeyword" class="st-input" placeholder="搜索单号/客户/仓库/入库单号（多个用逗号/空格分隔）" value="' + esc(keyword) + '" style="width:220px;padding:5px 8px;">' +
          '<span style="color:#909399;font-size:12px;">发货日期：</span>' +
          '<span id="weDateSlot" style="display:inline-block;vertical-align:middle;"></span>' +
          '<button id="weSearch" class="st-btn" type="button">🔍 查询</button>' +
          '<button id="weReset" class="st-btn ghost" type="button">↺ 重置</button>' +
          '<button id="weRefresh" class="st-btn ghost" type="button">🔄 刷新</button>' +
          (isSuperAdmin() ? '<button id="weReasonCfg" class="st-btn ghost" type="button">⚙ 核实状态维护</button>' : '') +
          '<span style="flex:1;"></span>' +
          '<label class="st-btn ghost st-file-btn" style="cursor:pointer;">⬆ 导入Excel' +
            '<input type="file" id="weImportFile" accept=".xlsx,.xls" style="display:none;"></label>' +
          '<button id="weExport" class="st-btn ghost" type="button" style="background:#e1f3d8;border-color:#a3d977;color:#529b2e;">⬇ 导出Excel</button>' +
        '</div>' +
        '<div id="weBatchBar" style="display:none;gap:8px;align-items:center;margin-bottom:8px;padding:6px 12px;background:#fef0f0;border-radius:4px;">' +
          '<span id="weSelCount" style="font-weight:500;color:#f56c6c;">已选 0 条</span>' +
          '<span id="weDraftCount" style="color:#e6a23c;font-size:12px;"></span>' +
          '<button id="weSaveDraft" class="st-btn primary" type="button" style="padding:3px 10px;">💾 保存</button>' +
          '<button id="weBatchDel" class="st-btn ghost" type="button" style="padding:3px 10px;">🗑 删除选中</button>' +
          '<span style="color:#909399;font-size:12px;">编辑/粘贴先暂存，点保存才流转；Del 整行立即删除</span>' +
        '</div>' +
        // RevoGrid 承载表格：虚拟滚动 + Excel 式交互
        '<div id="weTableBox" style="border:1px solid #ebeef5;border-radius:4px;background:#fff;"></div>' +
        '<div style="margin-top:8px;color:#909399;font-size:12px;">共 <span id="weTotalCount">0</span> 条（单屏加载，无分页）· 网格由 RevoGrid 提供</div>' +
        '<div id="weReasonModal" style="display:none;position:fixed;inset:0;background:rgba(0,0,0,.35);z-index:2000;align-items:center;justify-content:center;">' +
          '<div style="background:#fff;border-radius:8px;width:520px;max-width:92vw;padding:18px;box-shadow:0 8px 32px rgba(0,0,0,.2);">' +
            '<div style="font-size:16px;font-weight:600;margin-bottom:12px;">初步核实状态维护</div>' +
            '<div style="color:#909399;font-size:12px;margin-bottom:10px;">第 2 列是保存该项后单据进入的标卡；系统自动决定内部状态、SLA 时长与后续可填字段。各项可自由改名、改标卡、删除。</div>' +
            '<div id="weReasonList" style="max-height:320px;overflow:auto;margin-bottom:12px;"></div>' +
            '<div style="display:flex;gap:8px;align-items:center;">' +
              '<button id="weReasonAdd" class="st-btn ghost" type="button">＋ 添加自定义项</button>' +
              '<span style="flex:1;"></span>' +
              '<button id="weReasonCancel" class="st-btn ghost" type="button">取消</button>' +
              '<button id="weReasonSave" class="st-btn primary" type="button">保存</button>' +
            '</div>' +
          '</div>' +
        '</div>' +
      '</div>'
    );
  }

  /** 日期范围：按日，默认最近 7 天（与工时汇总/盘点归档一致） */
  /** 一键恢复初始查询状态：关键字/表头筛选/标卡/KPI/排序/日期，然后立即重查 */
  function resetFilters() {
    keyword = '';
    filterItems = {};
    statusCard = 'all';
    slaFilter = '';
    doneTodayOnly = false;
    sortCol = 'id'; sortOrder = 'ASC';
    page = 1;
    dateFrom = _defRange.startDate; dateTo = _defRange.endDate;
    const host = hostEl;
    if (host) {
      const kw = host.querySelector('#weKeyword'); if (kw) kw.value = '';
      host.querySelectorAll('.we-status-card').forEach(x => {
        const active = x.dataset.cardStatus === 'all';
        x.className = 'we-status-card st-btn ' + (active ? 'primary' : 'ghost');
        x.style.borderBottom = '2px solid ' + (active ? '#409eff' : 'transparent');
        const badge = x.querySelector('.we-card-badge');
        if (badge) {
          badge.style.background = active ? '#409eff' : '#e4e7ed';
          badge.style.color = active ? '#fff' : '#606266';
        }
      });
      host.querySelectorAll('.we-card').forEach(x => {
        const kk = x.dataset.card;
        const active = kk === 'warning' ? slaFilter === 'warning' : kk === 'overdue' ? slaFilter === 'overdue' : kk === 'doneToday' && doneTodayOnly;
        x.style.borderColor = active ? x.style.borderLeftColor : '#e4e7ed';
        x.style.background = active ? '#f5f7fa' : '';
      });
    }
    if (drp && typeof drp.setValue === 'function') drp.setValue({ startDate: _defRange.startDate, endDate: _defRange.endDate });
    if (gridApi && typeof gridApi.refreshFilterStyles === 'function') gridApi.refreshFilterStyles();
    loadData(); loadSummary();
    toast('已恢复初始查询状态', 'info');
  }

  function initDateRange(host) {
    const slot = host && host.querySelector('#weDateSlot');
    if (!slot || !window.DateRangePicker) return;
    if (drp && drp.destroy) drp.destroy();
    drp = new window.DateRangePicker({
      mount: slot,
      mode: 'day',
      startDate: dateFrom,
      endDate: dateTo,
      onChange: (v) => { dateFrom = v.startDate || ''; dateTo = v.endDate || ''; },
    });
    const modeSel = slot.querySelector('.drp-mode');
    if (modeSel) modeSel.style.display = 'none'; // 只按日查询
  }

  function cardHtml(kind, label, color, sub) {
    // KPI 卡片是独立快捷筛选，不再与状态标卡互斥；active 仅由本卡自己的筛选项决定。
    const active = (kind === 'warning' || kind === 'overdue') ? slaFilter === kind
      : (kind === 'doneToday' ? doneTodayOnly : false);
    return '<button class="we-card st-btn ghost" data-card="' + kind + '" type="button" ' +
      'style="flex:1;min-width:140px;text-align:left;padding:10px 14px;border:1px solid ' + (active ? color : '#e4e7ed') + ';' +
      'border-left:4px solid ' + color + ';border-radius:6px;cursor:pointer;' + (active ? 'background:#f5f7fa;' : '') + '">' +
        '<div style="font-size:12px;color:#606266;">' + label + '</div>' +
        '<div style="font-size:22px;font-weight:600;color:' + color + ';margin:2px 0;" id="weCard-' + kind + '">' + (summary[kind] || 0) + '</div>' +
        '<div style="font-size:11px;color:#909399;">' + sub + '</div>' +
      '</button>';
  }

  // ============================================================================
  // 数据加载
  // ============================================================================
  /** 把表头筛选条件挂到查询参数（JSON，服务端白名单解析） */
  function applyFilters(p) {
    const keys = Object.keys(filterItems || {}).filter(k => Array.isArray(filterItems[k]) && filterItems[k].length);
    if (keys.length) p.set('filters', JSON.stringify(filterItems));
  }
  /** 从后端字典加载「初步核实状态」选项并注入网格下拉 */
  async function loadReasonOptions() {
    try {
      const r = await window.API.get('/waybill-exception/reason-options');
      reasonOptions = (r && r.options) || [];
      reasonCards = (r && r.cards) || [];
      if (gridApi && typeof gridApi.setReasonOptions === 'function') {
        gridApi.setReasonOptions(reasonOptions.map(o => o.value));
      }
    } catch (e) { /* 静默：字典不可用时沿用网格内置选项 */ }
  }

  /** 维护弹窗：全部选项可改名、改进入标卡、删除 */
  function renderReasonList() {
    const box = hostEl && hostEl.querySelector('#weReasonList');
    if (!box) return;
    const cards = (reasonCards && reasonCards.length ? reasonCards :
      [{ key: 'pending', label: '待仓库核实' }, { key: 'inbound', label: '拦截件' },
       { key: 'tracking', label: '跟踪路由' }, { key: 'ziti', label: '自提' }, { key: 'done', label: '已完结' }]);
    box.innerHTML = reasonOptions.map((o, i) =>
      '<div style="display:flex;gap:8px;align-items:center;padding:6px 4px;border-bottom:1px solid #f0f0f0;">' +
        '<input class="we-rv" data-i="' + i + '" style="width:44%;padding:4px 6px;" value="' + esc(o.value) + '">' +
        '<select class="we-rc" data-i="' + i + '" style="width:38%;padding:4px;">' +
          cards.map(c => '<option value="' + c.key + '"' + (o.card === c.key ? ' selected' : '') + '>' + esc(c.label) + '</option>').join('') +
        '</select>' +
        '<button class="we-rdel st-btn ghost" data-i="' + i + '" type="button">删除</button>' +
      '</div>'
    ).join('');
  }
  function openReasonModal() {
    const m = hostEl && hostEl.querySelector('#weReasonModal');
    if (!m) return;
    renderReasonList();
    m.style.display = 'flex';
  }
  function closeReasonModal() {
    const m = hostEl && hostEl.querySelector('#weReasonModal');
    if (m) m.style.display = 'none';
  }
  /** 保存维护弹窗：收集全量选项（含原内置项，服务端按提交结果整体覆盖） */
  async function saveReasonOptions() {
    const box = hostEl && hostEl.querySelector('#weReasonList');
    if (!box) return;
    const all = [];
    box.querySelectorAll('.we-rv').forEach((inp) => {
      const i = Number(inp.dataset.i);
      const value = inp.value.trim();
      const sel = box.querySelector('.we-rc[data-i="' + i + '"]');
      if (value && sel) {
        const old = reasonOptions[i] || {};
        all.push({ value, card: sel.value, flow: old.card === sel.value ? old.flow : '' });
      }
    });
    try {
      const r = await window.API.post('/waybill-exception/reason-options', { options: all });
      reasonOptions = (r && r.options) || reasonOptions;
      if (gridApi && typeof gridApi.setReasonOptions === 'function') {
        gridApi.setReasonOptions(reasonOptions.map(o => o.value));
      }
      closeReasonModal();
      toast('✅ 初步核实状态已保存', 'success');
    } catch (e) { toast('保存失败：' + (e.message || e), 'error'); }
  }

  async function loadData() {
    try {
      const p = new URLSearchParams();
      p.set('page', page); p.set('pageSize', pageSize);
      p.set('sort', sortCol); p.set('order', sortOrder);
      if (keyword) p.set('keyword', keyword);
      if (dateFrom) p.set('dateFrom', dateFrom);
      if (dateTo) p.set('dateTo', dateTo);
      p.set('card', statusCard);
      if (doneTodayOnly) p.set('doneToday', '1');
      if (slaFilter) p.set('sla', slaFilter);
      applyFilters(p);
      const res = await window.API.get('/waybill-exception/list?' + p.toString());
      rows = res.rows || []; total = res.total || 0;
      rows.forEach(r => {
        r._slaAt = Date.now();
        rowSnapshots.set(draftIdOf(r), Object.assign({}, r)); // 保存服务端原值（验证码判定用）
      });
      rebaseDrafts(); // 重拉后把未保存草稿覆盖到新行，避免服务器旧值把草稿冲掉
      if (gridApi) applyVisibleColumns();
      // 仅无任何筛选时缓存完整列值：表头筛选/关键字/状态/看板卡片/视图都不应用
      if (!Object.keys(filterItems).length && !keyword && !slaFilter &&
          statusCard === 'all' && !doneTodayOnly) {
        const next = {};
        COLS.forEach(c => {
          const vals = [];
          rows.forEach(r => {
            const v = r[c.key] == null ? '' : String(r[c.key]);
            if (vals.indexOf(v) < 0) vals.push(v);
          });
          vals.sort((a, b) => a.localeCompare(b, 'zh-CN'));
          next[c.key] = vals;
        });
        columnValues = next;
      }
      if (gridApi) gridApi.setRows(rows);
      const tc = hostEl && hostEl.querySelector('#weTotalCount');
      if (tc) tc.textContent = total;
    } catch (e) { toast('加载失败：' + (e.message || e), 'error'); }
  }

  async function loadSummary() {
    try {
      const p = new URLSearchParams();
      p.set('card', statusCard);
      if (slaFilter) p.set('sla', slaFilter);
      if (doneTodayOnly) p.set('doneToday', '1');
      if (dateFrom) p.set('dateFrom', dateFrom);
      if (dateTo) p.set('dateTo', dateTo);
      applyFilters(p);
      const s = await window.API.get('/waybill-exception/summary' + (p.toString() ? '?' + p.toString() : ''));
      summary = s || { warning: 0, overdue: 0, tracking: 0, doneToday: 0, cards: {} };
      updateBadges();
      ['warning', 'overdue', 'tracking', 'doneToday'].forEach(k => {
        const el = hostEl && hostEl.querySelector('#weCard-' + k);
        if (el) el.textContent = summary[k] || 0;
      });
    } catch (e) { /* 静默 */ }
  }

  /** 更新 5 张状态标卡右上角数量角标 */
  function updateBadges() {
    if (!hostEl) return;
    STATUS_CARDS.forEach(([k]) => {
      const el = hostEl.querySelector('[data-badge="' + k + '"]');
      if (el) el.textContent = (summary.cards && summary.cards[k]) || 0;
    });
  }

  /** 本地倒计时：每 30 秒递减 remaining_ms 并更新网格倒计时列（无整表重拉） */
  function startCountdown() {
    stopCountdown();
    countdownTimer = setInterval(() => {
      if (editing || !hostEl || !hostEl.isConnected || !gridApi) return;
      const now = Date.now();
      const updates = [];
      rows.forEach((r, i) => {
        if (r.finished_at || !r.sla_start_at || r.remaining_ms == null) return;
        const ms = r.remaining_ms - (now - (r._slaAt || now));
        r._slaAt = now;
        const abs = Math.abs(ms), d = Math.floor(abs / 86400000);
        const h = Math.floor((abs % 86400000) / 3600000), m = Math.floor((abs % 3600000) / 60000);
        const text = (ms < 0 ? '超时 ' : '剩余 ') + (d ? d + ' 天 ' : '') + h + ' 小时 ' + m + ' 分';
        r.remaining_text = text; r.remaining_ms = ms;
        updates.push({ row: i, prop: 'remaining_text', val: text });
      });
      if (updates.length) gridApi.updateCells(updates);
    }, 30000);
  }
  function stopCountdown() { if (countdownTimer) { clearInterval(countdownTimer); countdownTimer = null; } }

  // ============================================================================
  // 事件绑定
  // ============================================================================
  function bindShell(host) {
    // 当前状态标卡：单选，点卡切换过滤 + 动态列；KPI 筛选保留，二者 AND 叠加。
    host.querySelectorAll('.we-status-card').forEach(b => {
      b.onclick = () => {
        statusCard = b.dataset.cardStatus || 'all';
        page = 1; selected.clear(); filterItems = {};
        if (gridApi && typeof gridApi.refreshFilterStyles === 'function') gridApi.refreshFilterStyles();
        host.querySelectorAll('.we-status-card').forEach(x => {
          const active = x.dataset.cardStatus === statusCard;
          x.className = 'we-status-card st-btn ' + (active ? 'primary' : 'ghost');
          x.style.borderBottom = '2px solid ' + (active ? '#409eff' : 'transparent');
          const badge = x.querySelector('.we-card-badge');
          if (badge) {
            badge.style.background = active ? '#409eff' : '#e4e7ed';
            badge.style.color = active ? '#fff' : '#606266';
          }
        });
        loadData(); loadSummary();
      };
    });
    // KPI 卡只是独立快捷筛选：切换只改自己的条件，不再自动切状态标卡。
    host.querySelectorAll('.we-card').forEach(b => {
      b.onclick = () => {
        const k = b.dataset.card;
        if (k === 'warning' || k === 'overdue') slaFilter = slaFilter === k ? '' : k;
        else if (k === 'doneToday') doneTodayOnly = !doneTodayOnly;
        else return;
        page = 1; selected.clear();
        host.querySelectorAll('.we-card').forEach(x => {
          const kk = x.dataset.card;
          const active = (kk === 'warning' || kk === 'overdue') ? slaFilter === kk
            : (kk === 'doneToday' ? doneTodayOnly : false);
          const color = x.style.borderLeftColor;
          x.style.borderColor = active ? color : '#e4e7ed';
          x.style.background = active ? '#f5f7fa' : '';
        });
        loadData(); loadSummary();
      };
    });
    host.querySelector('#weSearch').onclick = () => {
      keyword = host.querySelector('#weKeyword').value.trim();
      if (drp && drp.getValue) {
        const v = drp.getValue();
        dateFrom = v.startDate || ''; dateTo = v.endDate || '';
      }
      if (dateFrom && dateTo && dateFrom > dateTo) { toast('开始日期不能晚于结束日期', 'warning'); return; }
      page = 1; loadData(); loadSummary();
    };
    host.querySelector('#weKeyword').onkeydown = (e) => { if (e.key === 'Enter') host.querySelector('#weSearch').click(); };
    host.querySelector('#weReset').onclick = resetFilters;
    host.querySelector('#weRefresh').onclick = () => { loadData(); loadSummary(); };
    host.querySelector('#weSaveDraft').onclick = saveCheckedDrafts;
    host.querySelector('#weBatchDel').onclick = () => {
      const ids = Array.from(checkedRows).map(k => drafts.get(k) || rows.find(r => draftIdOf(r) === k))
        .filter(Boolean).map(r => r.id || (rows.find(x => x.waybill_no === r.waybill_no) || {}).id).filter(x => x != null);
      if (!ids.length) { toast('请先勾选要删除的行', 'warning'); return; }
      deleteRowsByIds(ids);
    };
    // 初步核实状态维护弹窗（仅超级管理员）
    if (isSuperAdmin()) {
      host.querySelector('#weReasonCfg').onclick = openReasonModal;
      host.querySelector('#weReasonCancel').onclick = closeReasonModal;
      host.querySelector('#weReasonSave').onclick = saveReasonOptions;
      host.querySelector('#weReasonModal').onclick = (e) => { if (e.target.id === 'weReasonModal') closeReasonModal(); };
      host.querySelector('#weReasonAdd').onclick = () => {
        let n = reasonOptions.length + 1;
        while (reasonOptions.some(o => o.value === '自定义状态' + n)) n++;
        reasonOptions.push({ value: '自定义状态' + n, card: 'inbound', flow: '' });
        renderReasonList();
      };
      host.querySelector('#weReasonList').onclick = (e) => {
        const btn = e.target.closest('.we-rdel');
        if (!btn) return;
        reasonOptions.splice(Number(btn.dataset.i), 1);
        renderReasonList();
      };
    }
    host.querySelector('#weImportFile').onchange = async (e) => {
      const f = e.target.files[0]; if (!f) return;
      const fd = new FormData(); fd.append('file', f);
      // 全部卡走原 7 列导入；其他 3 卡走全列导入（改哪列生效哪列）
      if (statusCard !== 'all') fd.append('mode', 'full');
      try {
        toast('⏳ 导入中...', 'info');
        const r = await window.API.upload('/waybill-exception/import', fd);
        toast('✅ 导入完成：新建 ' + r.created + ' 条，更新 ' + r.updated + ' 条，合并 ' + r.merged + ' 条，跳过 ' + r.skipped, 'success');
        page = 1; loadData(); loadSummary();
      } catch (err) { toast('导入失败：' + (err.message || err), 'error'); }
      e.target.value = '';
    };
    host.querySelector('#weExport').onclick = async () => {
      try {
        const p = new URLSearchParams();
        if (keyword) p.set('keyword', keyword);
        if (dateFrom) p.set('dateFrom', dateFrom);
        if (dateTo) p.set('dateTo', dateTo);
        p.set('card', statusCard);
        if (doneTodayOnly) p.set('doneToday', '1');
        if (slaFilter) p.set('sla', slaFilter);
        applyFilters(p);
        toast('⏳ 导出中...', 'info');
        await window.API.download('/waybill-exception/export' + (p.toString() ? '?' + p.toString() : ''), undefined, true);
        toast('✅ 导出完成', 'success');
      } catch (e) { toast('导出失败：' + (e.message || e), 'error'); }
    };
  }

  // ============================================================================
  // 草稿层：编辑/粘贴只记本地，点「保存」才提交勾选的脏行
  // ============================================================================
  function getDraft(r) {
    const id = draftIdOf(r);
    if (!id) return null;
    let d = drafts.get(id);
    if (!d) {
      // 随机4位验证码判定用：保存草稿时冻结服务端原值。
      d = { id, waybill_no: r.waybill_no, rowId: r.id, payload: {}, ops: [], originals: Object.assign({}, rowSnapshots.get(id) || {}) };
      drafts.set(id, d);
    }
    return d;
  }
  /** 草稿里是否存在「原值非空且新值不同」的改动（空→值/值→空里的值→空也要校验） */
  function hasNonEmptyEdit(d) {
    return Object.keys(d.payload || {}).some(k => {
      const oldVal = (d.originals || {})[k];
      const newVal = d.payload[k];
      return String(oldVal || '').trim() !== '' && String(oldVal || '').trim() !== String(newVal || '').trim();
    });
  }
  function recordDraft(model, prop, val) {
    const r = rows.find(x => draftIdOf(x) === draftIdOf(model)) || model;
    if (!r || !editable(prop)) return;
    // 签收时间只在「需跟踪路由」行可填：其余状态行挡住写入草稿（保存失败的根因）
    if (prop === 'sign_time' && String(r.status || '').trim() !== '需跟踪路由') {
      toast('只有「需跟踪路由」的单据可以填写签收时间', 'warning');
      return;
    }
    const d = getDraft(r);
    if (!d) return;
    const v = String(val == null ? '' : val).trim();
    d.payload[prop] = v;
    d.ops.push({ prop, val: v });
    checkedRows.add(d.id); // 编辑过的行自动勾选，避免「改了却没勾」点了保存没反应
    updateBatchBar();
  }
  /** 单元格编辑 → 草稿（不落库） */
  function queueCellDraft(model, key, val) { recordDraft(model, key, val); }
  /** 区域编辑 / Del 清空 → 草稿（不落库） */
  function queueRangeDraft(edits) {
    (edits || []).forEach(e => recordDraft(e.model, e.prop, e.val));
  }
  /** 空白行填单号 → 草稿新行 */
  function queueNewRowDraft(model) {
    const no = String(model.waybill_no || '').trim();
    if (!no) return;
    const id = 'new:' + no;
    let d = drafts.get(id);
    if (!d) { d = { id, waybill_no: no, rowId: null, payload: {}, ops: [], originals: {} }; drafts.set(id, d); }
    COLS.forEach(c => {
      if (c.key === 'waybill_no' || !editable(c.key)) return;
      const v = model[c.key] == null ? '' : String(model[c.key]).trim();
      if (v) { d.payload[c.key] = v; d.ops.push({ prop: c.key, val: v }); }
    });
    checkedRows.add(id);
    updateBatchBar();
  }
  /** 粘贴 → 逐行草稿（复用原粘贴解析，只把最终对象记草稿） */
  async function queuePasteDraft(text) {
    const lines = String(text).replace(/\r/g, '').split('\n');
    while (lines.length && lines[lines.length - 1] === '') lines.pop();
    let startProp = 'waybill_no', startRow = 0;
    if (gridApi) {
      const focus = await gridApi.getFocus();
      if (focus && focus.prop) startProp = focus.prop;
      if (focus && focus.row != null) startRow = focus.row;
    }
    const startColIdx = Math.max(0, COLS.findIndex(c => c.key === startProp));
    let n = 0;
    lines.forEach((line, i) => {
      const cells = line.split('\t');
      const obj = {};
      cells.forEach((cell, j) => {
        const col = COLS[startColIdx + j];
        if (!col || !editable(col.key)) return;
        obj[col.key] = cell.trim();
      });
      if (!obj.waybill_no) {
        const target = rows[startRow + i];
        if (target) obj.waybill_no = target.waybill_no;
      }
      if (!obj.waybill_no || !obj.waybill_no.trim()) return;
      const r = rows.find(x => x.waybill_no === obj.waybill_no) || { waybill_no: obj.waybill_no, id: null };
      const d = getDraft(r);
      if (!d) return;
      Object.keys(obj).forEach(k => {
        if (k === 'waybill_no') return;
        d.payload[k] = obj[k]; d.ops.push({ prop: k, val: obj[k] });
      });
      checkedRows.add(d.id); // 粘贴行自动勾选
      n++;
    });
    if (n) toast('已暂存 ' + n + ' 行草稿，点「保存」后生效', 'info');
    else toast('没有可粘贴的数据（快递单号为空的行已忽略）', 'warning');
    updateBatchBar();
  }
  /** 重拉数据后按稳定键把草稿 rebase 到最新行，避免服务器旧值覆盖草稿 */
  function rebaseDrafts() {
    drafts.forEach(d => {
      const r = rows.find(x => draftIdOf(x) === d.id) ||
        (d.waybill_no ? rows.find(x => x.waybill_no === d.waybill_no) : null);
      if (r) {
        d.rowId = r.id;
        d.waybill_no = r.waybill_no;
        Object.keys(d.payload).forEach(k => { r[k] = d.payload[k]; }); // 重拉后恢复草稿显示值
      }
    });
  }
  /** 只提交勾选的脏行：按原写入语义逐行提交（状态机字段走 /action，其余走 PUT/新建） */
  async function saveCheckedDrafts() {
    // 勾选 / 草稿键同源：勾选集合存 draftId；没有草稿时也从当前行按 draftId 找。
    const chosen = Array.from(checkedRows).map(k => drafts.get(k) ||
      (() => { const r = rows.find(x => draftIdOf(x) === k); return r ? { id: k, waybill_no: r.waybill_no, rowId: r.id, payload: {}, ops: [] } : null; })()).filter(d => d && Object.keys(d.payload || {}).length);
    if (!chosen.length) { toast('请先编辑要保存的单元格，或勾选有草稿的行（行首复选框）', 'warning'); return; }
    // 随机4位验证码：只拦「已有非空值被改动」的草稿，空白格首次填写/全新行不拦。
    // 与蟹卡清空规则一致，体验层防误触；一次弹窗覆盖全部勾选行。
    if (chosen.some(hasNonEmptyEdit)) {
      const codeOk = window.ERP && typeof window.ERP.promptNumericCode === 'function'
        ? await window.ERP.promptNumericCode('修改已有数据 · 随机数字验证', '本次修改包含已录入内容，请输入下方 4 位验证码确认保存。')
        : window.confirm('本次修改包含已录入内容，确定保存？');
      if (!codeOk) { toast('已取消保存', 'info'); return; }
    }
    editing = true;
    let ok = 0, failed = 0;
    try {
      for (const d of chosen) {
        try {
          const actionMap = { exception_reason: 'set_reason', inbound_no: 'fill_inbound',
            reship_no: 'fill_reship', sign_time: 'fill_sign',
            secondary_review_status: (v) => v === '拦截入库' ? 'secondary_inbound' : v === '换单补发' ? 'secondary_reship' : null };
          // 按行聚合：状态机字段各走 /action，普通字段合并走 PUT/batch-upsert
          let action = null, actionPayload = null;
          Object.keys(d.payload).forEach(k => {
            const v = d.payload[k];
            if (!v) return;
            const act = typeof actionMap[k] === 'function' ? actionMap[k](v) : actionMap[k];
            if (!act) return;
            action = act;
            actionPayload = { [k]: v };
          });
          const plain = {};
          Object.keys(d.payload).forEach(k => {
            if (!actionMap[k]) plain[k] = d.payload[k];
          });
          if (action === 'secondary_reship') {
            const newNo = window.prompt('录入新快递单号（换单补发）', '');
            if (newNo == null || !String(newNo).trim()) throw new Error('已取消：未录入新快递单号');
            actionPayload.secondary_review_status = '换单补发';
            actionPayload.reship_no = String(newNo).trim();
          }
          if (d.rowId == null && d.waybill_no) {
            const obj = Object.assign({ waybill_no: d.waybill_no }, plain);
            if (action) Object.assign(obj, actionPayload);
            const rr = await window.API.post('/waybill-exception/batch-upsert', { rows: [obj] });
            if (rr.errors && rr.errors.length) throw new Error(rr.errors.join('；'));
          } else {
            if (action) {
              await window.API.post('/waybill-exception/action', {
                waybill_no: d.waybill_no, action, payload: actionPayload, _role: roleForAction(action),
              });
            }
            if (Object.keys(plain).length) await window.API.put('/waybill-exception/' + d.rowId, plain);
          }
          drafts.delete(d.id); checkedRows.delete(d.id);
          ok++;
        } catch (e) { failed++; console.warn('[面单异常] 草稿行保存失败', d.waybill_no, e.message); }
      }
      await loadData(); await loadSummary();
      toast(failed ? `已保存 ${ok} 行，${failed} 行失败` : `✅ 已保存 ${ok} 行`, failed ? 'warning' : 'success');
    } finally { editing = false; updateBatchBar(); }
  }

  /** 已有行单格编辑：状态机字段走 /action，其余走 PUT 普通补丁 */
  async function saveCell(model, key, val) {
    const v = String(val == null ? '' : val).trim();
    const r = rows.find(x => x.id === model.id);
    if (!r) return;
    editing = true;
    try {
      const actionMap = {
        exception_type: 'register', exception_reason: 'set_reason',
        inbound_no: 'fill_inbound', reship_no: 'fill_reship',
        sign_time: 'fill_sign',
        secondary_review_status: (x) => x === '拦截入库' ? 'secondary_inbound' : x === '换单补发' ? 'secondary_reship' : null,
      };

      // 签收时间格式校验统一交后端（applyFlowAction/fill_sign）：与发货时间同口径，
      // 支持中文/短格式等多种日期写法并规范化为 YYYY-MM-DD HH:MM:SS，展示时转斜杠。
      // 退货字段按现行状态判断是否走状态机动作：
      // 只有「仓外拦截处理中」且填写退件登记号时才走 return_register；
      // 其余（如已完结记录改签收状态）走普通 PUT，避免被状态机前置条件拒绝。
      // 清空（Del）一律走普通 PUT 清字段，不触发状态机动作（否则前置状态校验会拒绝）
      let action = v ? (typeof actionMap[key] === 'function' ? actionMap[key](v) : actionMap[key]) : null;
      let actionPayload = { [key]: v };
      if (action === 'secondary_reship') {
        const newNo = window.prompt('录入新快递单号（换单补发）', '');
        if (newNo == null || !String(newNo).trim()) { toast('已取消：未录入新快递单号', 'warning'); return; }
        actionPayload = { secondary_review_status: '换单补发', reship_no: String(newNo).trim() };
      }
      if (!action && v && (key === 'return_reg_no' || key === 'return_sign_status') &&
          r.status === '仓外拦截处理中' && (r.return_reg_no || v)) {
        action = 'return_register';
      }
      if (action) {
        if (key === 'return_reg_no' || key === 'return_sign_status') {
          actionPayload.return_reg_no = r.return_reg_no || v;
          actionPayload.return_sign_status = key === 'return_sign_status' ? v : (r.return_sign_status || '待签收');
        }
        await window.API.post('/waybill-exception/action', { waybill_no: r.waybill_no, action, payload: actionPayload, _role: roleForAction(action) });
      } else {
        const payload = { [key]: v };
        // 状态/操作字段（status、operator、remaining_text 等）是系统计算列，
        // 用户编辑这些列时后端白名单会拒绝；给出明确提示而不是静默失败。
        if (!editable(key)) {
          toast('「' + (COLS.find(c => c.key === key)?.label || key) + '」为系统计算字段，不可手工修改', 'warning');
          return;
        }
        await window.API.put('/waybill-exception/' + r.id, payload);
      }
      toast('已保存', 'success');
    } catch (e) { toast('保存失败：' + (e.message || e), 'error'); }
    finally {
      editing = false;
      // 无论成功失败都从服务器重拉并重置网格：失败时回滚 RevoGrid 里的本地改动。
      // 典型场景：改快递单号目标已存在，后端拒绝，本地却已显示新号——必须恢复旧号。
      try { await loadData(); await loadSummary(); } catch (_) { /* 忽略刷新失败 */ }
    }
  }

  /** 空白行填了快递单号 → 新建/更新（幂等 batch-upsert） */
  async function saveNewRow(model) {
    const obj = {};
    COLS.forEach(c => { if (model[c.key] != null && model[c.key] !== '') obj[c.key] = model[c.key]; });
    if (!obj.waybill_no || !String(obj.waybill_no).trim()) return;
    editing = true;
    try {
      const r = await window.API.post('/waybill-exception/batch-upsert', { rows: [obj] });
      if (r.errors && r.errors.length) { toast('保存失败：' + r.errors.join('；'), 'warning'); return; }
      toast(r.created ? '✅ 已新增 1 条' : '✅ 已更新', 'success');
      await loadData(); await loadSummary();
    } catch (e) { toast('保存失败：' + (e.message || e), 'error'); }
    finally { editing = false; }
  }

  /** 区域编辑（Delete 清空/批量改值）→ 逐行合并 PUT */
  async function saveRange(edits) {
    editing = true;
    let failed = 0;
    try {
      const byId = new Map();
      edits.forEach(({ model, prop, val }) => {
        const r = rows.find(x => x.id === model.id);
        if (!r) return;
        if (!byId.has(r.id)) byId.set(r.id, { id: r.id, payload: {} });
        byId.get(r.id).payload[prop] = String(val == null ? '' : val).trim();
      });
      for (const { id, payload } of byId.values()) {
        try { await window.API.put('/waybill-exception/' + id, payload); } catch (e) { failed++; }
      }
      await loadData();
      toast(failed ? '已保存，' + failed + ' 行失败' : '已保存所选单元格', failed ? 'warning' : 'success');
    } finally { editing = false; }
  }

  /** Excel 式多行多列粘贴：按角色白名单过滤 → 批量 upsert（单号为空的行忽略） */
  async function pasteMatrix(text) {
    const lines = String(text).replace(/\r/g, '').split('\n');
    while (lines.length && lines[lines.length - 1] === '') lines.pop();
    let startProp = 'waybill_no';
    let startRow = 0;
    if (gridApi) {
      const focus = await gridApi.getFocus();
      if (focus && focus.prop) startProp = focus.prop;
      if (focus && focus.row != null) startRow = focus.row;
    }
    const startColIdx = Math.max(0, COLS.findIndex(c => c.key === startProp));
    const matrix = lines.map(l => l.split('\t'));
    const toSend = [];
    for (let i = 0; i < matrix.length; i++) {
      const obj = {};
      for (let j = 0; j < matrix[i].length; j++) {
        const col = COLS[startColIdx + j];
        if (!col) break;
        if (!editable(col.key)) continue; // 系统列跳过
        obj[col.key] = matrix[i][j].trim();
      }
      // 粘贴块不含单号时，沿用目标行现有单号（仅更新已有行）
      if (!obj.waybill_no) {
        const target = rows[startRow + i];
        if (target) obj.waybill_no = target.waybill_no;
      }
      if (!obj.waybill_no || !obj.waybill_no.trim()) continue;
      toSend.push(obj);
    }
    if (!toSend.length) { toast('没有可粘贴的数据（快递单号为空的行已忽略）', 'warning'); return; }
    editing = true;
    let renamed = 0, renameFailed = 0;
    try {
      // 场景3：粘贴的新单号与已有行单号不同 → 视为「换单号」而不是新建行。
      // 快递单号是业务唯一键：必须走 PUT 换键迁移（同步留痕/退货登记），
      // 否则 batch-upsert 会因为找不到新单号而另建一行，旧行还留在表里。
      const regular = [];
      for (const obj of toSend) {
        // 粘贴块首列不是快递单号时，沿用目标行现有单号（已在上面赋值），不触发换键
        if (startColIdx === 0 && obj.waybill_no) {
          const target = rows[startRow + toSend.indexOf(obj)];
          if (target && target.waybill_no !== obj.waybill_no) {
            try {
              await window.API.put('/waybill-exception/' + target.id, { waybill_no: obj.waybill_no });
              renamed++;
              // 换键后其余列继续按新单号写（batch-upsert 以新单号定位）
            } catch (e) {
              renameFailed++;
              console.warn('[面单异常] 粘贴换单号失败：', e.message || e);
              continue; // 目标单号已存在等冲突：该行不写入，避免产生重复行
            }
          }
        }
        regular.push(obj);
      }
      let created = 0, updated = 0, skipped = renameFailed;
      if (regular.length) {
        const r = await window.API.post('/waybill-exception/batch-upsert', { rows: regular });
        created = r.created || 0; updated = r.updated || 0; skipped += r.skipped || 0;
        if (r.errors && r.errors.length) console.warn('[面单异常] 粘贴跳过：', r.errors);
      }
      toast(`粘贴完成：新建 ${created}，更新 ${updated}，换单号 ${renamed}${renameFailed ? '，换号失败 ' + renameFailed : ''}，忽略 ${skipped}`,
        (skipped || renameFailed) ? 'warning' : 'success');
      await loadData(); await loadSummary();
    } catch (e) { toast('粘贴失败：' + (e.message || e), 'error'); }
    finally { editing = false; }
  }

  // ---------- 批量编辑 ----------
  function updateBatchBar() {
    const bar = hostEl && hostEl.querySelector('#weBatchBar');
    if (!bar) return;
    const show = checkedRows.size || drafts.size;
    bar.style.display = show ? 'flex' : 'none';
    const cnt = hostEl.querySelector('#weSelCount');
    if (cnt) cnt.textContent = '已选 ' + checkedRows.size + ' 条';
    const dc = hostEl.querySelector('#weDraftCount');
    if (dc) dc.textContent = drafts.size ? '· 暂存 ' + drafts.size + ' 行未保存' : '';
  }
  /** 删除指定 id 列表（Del 键整行删除 / 批量条复用）：本地先按 can_delete 过滤，服务端再校验一次 */
  async function deleteRowsByIds(ids) {
    if (!ids || !ids.length) return;
    const idSet = new Set(ids);
    const chosen = rows.filter(r => idSet.has(r.id));
    const allowed = chosen.filter(r => r.can_delete !== false);
    const denied = chosen.length - allowed.length;
    if (!allowed.length) { toast('无权删除：只能删除自己创建的记录（超级管理员可删除全部）', 'error'); return; }
    const names = allowed.slice(0, 3).map(r => r.waybill_no).join('、') + (allowed.length > 3 ? ' 等' : '');
    if (!window.confirm('确定删除 ' + allowed.length + ' 条记录？\n' + names + (denied ? '\n（' + denied + ' 条非本人创建，已跳过）' : ''))) return;
    // 随机4位验证码：删除是高危操作，按「海洋演义蟹卡」清空规则做一次防误触确认。
    const codeOk = window.ERP && typeof window.ERP.promptNumericCode === 'function'
      ? await window.ERP.promptNumericCode('删除记录 · 随机数字验证', '即将删除 ' + allowed.length + ' 条面单记录，删除后不可恢复。请输入下方 4 位验证码确认。')
      : window.confirm('请输入验证码确认删除（当前验证组件不可用，使用普通确认）');
    if (!codeOk) return;
    editing = true;
    let ok = 0, failed = 0;
    try {
      for (const r of allowed) {
        try { await window.API.del('/waybill-exception/' + r.id); ok++; }
        catch (e) { failed++; console.warn('[面单异常] 删除失败', r.waybill_no, e.message); }
      }
      selected.clear();
      toast(failed ? `已删除 ${ok} 条，${failed} 条失败` : `✅ 已删除 ${ok} 条`, failed ? 'warning' : 'success');
      await loadData(); await loadSummary();
    } finally { editing = false; }
  }

  // ============================================================================
  // 实时轮询（8s，编辑中延迟刷新）
  // ============================================================================
  function startPolling() {
    stopPolling();
    pollTimer = setInterval(async () => {
      if (editing || !hostEl || !hostEl.isConnected) return;
      try {
        const p = new URLSearchParams();
        p.set('since', pollSince);
          applyFilters(p);
        const res = await window.API.get('/waybill-exception/poll?' + p.toString());
        pollSince = res.since || '';
        if (res.summary) {
          summary = res.summary;
          updateBadges();
          ['warning', 'overdue', 'tracking', 'doneToday'].forEach(k => {
            const el = hostEl && hostEl.querySelector('#weCard-' + k);
            if (el) el.textContent = summary[k] || 0;
          });
        }
        if ((res.rows || []).length) { loadData(); flashDot(); }
      } catch (e) { /* 静默 */ }
    }, 8000);
  }
  function stopPolling() { if (pollTimer) { clearInterval(pollTimer); pollTimer = null; } }
  function flashDot() {
    const dot = hostEl && hostEl.querySelector('#weLiveDot');
    if (!dot) return;
    dot.style.background = '#f56c6c';
    setTimeout(() => { dot.style.background = '#67c23a'; }, 1200);
  }
})();
