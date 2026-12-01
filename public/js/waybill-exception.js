/* ============================================================
   面单异常 — 三角色协作实时表格（客服/仓库/退货）
   Excel/金山文档式交互：单击选中、双击编辑、Delete 清空、
   同列 Shift+点击 / 拖拽多选（只选本列）、空白草稿行批量粘贴自动展开、回车/失焦自动保存
   ============================================================ */
(function () {
  const PAGE = 'waybill_exception';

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

  // ---------- 角色字段权限矩阵（单元格可编辑字段） ----------
  // 快递单号在三个视图都可编辑：新行必填 / 退货关联用
  const EDITABLE = {
    客服: ['waybill_no', 'ship_time', 'customer', 'warehouse', 'carrier', 'exception_type', 'inbound_no', 'reship_no', 'sign_time', 'sign_status', 'remark'],
    仓库: ['waybill_no', 'customer', 'warehouse', 'carrier', 'exception_reason', 'remark'],
    退货: ['waybill_no', 'return_reg_no', 'return_sign_status', 'sign_status', 'sign_time', 'remark'],
  };
  // 批量下拉字段（不含主键 waybill_no）
  const BATCH_FIELDS = {
    客服: ['ship_time', 'customer', 'warehouse', 'carrier', 'exception_type', 'inbound_no', 'reship_no', 'sign_time', 'sign_status', 'remark'],
    仓库: ['customer', 'warehouse', 'carrier', 'exception_reason', 'remark'],
    退货: ['return_reg_no', 'return_sign_status', 'sign_status', 'sign_time', 'remark'],
  };
  // 各角色推荐录入列（草稿行高亮提示）
  const COLS = [
    { key: 'waybill_no', label: '快递单号 *', w: 180 },
    { key: 'ship_time', label: '发货时间', w: 150 },
    { key: 'customer', label: '客户', w: 130 },
    { key: 'warehouse', label: '仓库', w: 110 },
    { key: 'carrier', label: '快递公司', w: 110 },
    { key: 'exception_type', label: '异常类型', w: 100 },
    { key: 'exception_reason', label: '异常原因', w: 110 },
    { key: 'registered_at', label: '登记时间', w: 150 },
    { key: 'status', label: '当前状态', w: 130 },
    { key: 'remaining_text', label: 'SLA 倒计时', w: 150 },
    { key: 'inbound_no', label: '入库单号', w: 150 },
    { key: 'reship_no', label: '补发单号', w: 150 },
    { key: 'return_reg_no', label: '退件登记号', w: 150 },
    { key: 'sign_status', label: '签收状态', w: 120 },
    { key: 'return_sign_status', label: '退件签收状态', w: 130 },
    { key: 'sign_time', label: '签收时间', w: 150 },
    { key: 'remark', label: '备注', w: 200 },
    { key: 'updated_at', label: '更新时间', w: 150 },
    { key: 'operator', label: '操作人', w: 100 },
  ];
  const STATUS_OPTIONS = ['待仓库核实', '仓内拦截处理中', '仓外拦截处理中', '虚假路由处理中', '已入库', '退件入库', '已补发',
    '客户正常签收', '拦截失败'];
  const EXCEPTION_TYPE_OPTIONS = ['未揽收', '未中转'];
  const EXCEPTION_REASON_OPTIONS = ['仓内拦截', '仓外拦截', '虚假路由'];
  const SIGN_OPTIONS = ['待签收', '已签收', '拒收'];
  const LS_KEY = 'waybill_exception_colwidths';
  // Excel 式空白网格：表格底部始终保留的空白行数（光标往下走可一直填，粘贴超出自动追加）
  const BLANK_ROWS = 15;

  // ---------- 全局状态 ----------
  let role = '客服';
  let rows = [];
  let selected = new Set();
  let selCell = null;             // { id, key } —— id 可为 'draft:N' 表示第 N 行空白网格（当前活动单元格）
  // Excel/金山文档式同列多选：{ key, from, to }，from/to 为「行序号」＝正式行下标 0..rows.length-1，
  // 空白网格行接续为 rows.length..rows.length+drafts.length-1。只选本列，不跨列。
  let selRange = null;
  let dragSelecting = false;      // 同列拖拽框选进行中
  let keyHandlerBound = false;    // 全局 Delete 键监听只绑定一次
  let keyword = '', statusFilter = '';
  let reportTab = 'all';          // all | tracking | done
  let slaFilter = '';             // '' | warning | overdue（看板卡片联动）
  let doneTodayOnly = false;
  let summary = { warning: 0, overdue: 0, tracking: 0, doneToday: 0 };
  let sortCol = 'updated_at', sortOrder = 'DESC';
  let page = 1, pageSize = 5000, total = 0;
  let colWidths = loadWidths();
  let pollSince = '', pollTimer = null, editing = false;
  let hostEl = null;
  let rendering = false;          // 正在整体重建表格；此期间的 blur 是 DOM 被销毁触发的，不能当作用户提交
  let countdownTimer = null;
  let drafts = [{}];              // 空白网格行（始终至少 BLANK_ROWS 行；索引对应 'draft:N'）

  /** 保证空白网格至少 N 行（粘贴超出时向下追加） */
  function ensureBlankRows(n) {
    while (drafts.length < n) drafts.push({});
  }
  ensureBlankRows(BLANK_ROWS);
  /** 解析草稿行 id（'draft:3' → 索引 3；兼容旧 'draft' → 0） */
  function draftIndex(rawId) {
    if (rawId === 'draft') return 0;
    const m = /^draft:(\d+)$/.exec(String(rawId));
    return m ? Number(m[1]) : 0;
  }
  function isDraftId(rawId) { return String(rawId).indexOf('draft') === 0; }

  function loadWidths() {
    try { return JSON.parse(localStorage.getItem(LS_KEY) || '{}'); } catch (e) { return {}; }
  }
  function saveWidths() {
    try { localStorage.setItem(LS_KEY, JSON.stringify(colWidths)); } catch (e) { /* ignore */ }
  }
  function editable(key) { return (EDITABLE[role] || []).includes(key); }

  // ---------- Excel/金山文档式选区辅助 ----------
  /** 行序号：正式行 0..rows.length-1，空白网格行接续 rows.length.. */
  function rowSeqOfId(rawId) {
    if (isDraftId(rawId)) return rows.length + draftIndex(rawId);
    return rows.findIndex(r => r.id === rawId);
  }
  /** 行序号 → 单元格 id（正式行 id 为数字，空白网格行为 'draft:N'） */
  function idFromRowSeq(seq) {
    if (seq >= rows.length) return 'draft:' + (seq - rows.length);
    return rows[seq] ? rows[seq].id : null;
  }
  function inSelRange(key, seq) {
    return !!(selRange && selRange.key === key && seq >= selRange.from && seq <= selRange.to);
  }
  /** 轻量刷新选中态（不改 DOM 结构，避免整体重建触发 blur 重入） */
  function refreshSelection(box) {
    box = box || (hostEl && hostEl.querySelector('#weTableBox'));
    if (!box) return;
    box.querySelectorAll('.we-cell').forEach(c => {
      const key = c.dataset.key;
      const seq = Number(c.dataset.seq);
      const isActive = !!selCell && String(selCell.id) === String(c.dataset.id) && selCell.key === key;
      const inRange = inSelRange(key, seq);
      c.classList.toggle('we-selected', isActive);
      c.classList.toggle('we-range-selected', inRange && !isActive);
      c.style.outline = isActive ? '2px solid #409eff' : '';
      c.style.outlineOffset = isActive ? '-2px' : '';
      c.style.background = inRange ? '#dbeafe' : (editable(key) ? '' : '#f5f5f5');
      c.style.color = editable(key) ? '' : '#b0b0b0';
    });
  }
  /** 全局监听只绑定一次：拖拽结束 + Delete/Backspace 清空 */
  function bindGlobalSelectionHandlers() {
    if (keyHandlerBound) return;
    keyHandlerBound = true;
    document.addEventListener('mouseup', () => { dragSelecting = false; });
    document.addEventListener('keydown', (e) => {
      if (editing || rendering) return;
      const t = e.target;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'SELECT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
      if (e.key === 'Delete' || e.key === 'Backspace') {
        if (!selRange && !selCell) return;
        e.preventDefault();
        clearSelectedCells();
      } else if (e.key === 'Escape') {
        selCell = null; selRange = null;
        refreshSelection();
      }
    });
  }
  /** 清空当前选区（仅本角色可编辑字段）：草稿行直接改 drafts，正式行按行合并 PUT */
  async function clearSelectedCells() {
    const refs = [];
    if (selRange) {
      for (let seq = selRange.from; seq <= selRange.to; seq++) {
        const id = idFromRowSeq(seq);
        if (id != null) refs.push({ id, key: selRange.key });
      }
    } else if (selCell) refs.push(selCell);
    const draftUpdates = new Map(), rowUpdates = new Map();
    refs.forEach(({ id, key }) => {
      if (!editable(key)) return;
      if (isDraftId(id)) {
        const i = draftIndex(id);
        if (!draftUpdates.has(i)) draftUpdates.set(i, []);
        draftUpdates.get(i).push(key);
      } else {
        if (!rowUpdates.has(id)) rowUpdates.set(id, []);
        rowUpdates.get(id).push(key);
      }
    });
    if (!draftUpdates.size && !rowUpdates.size) return;
    editing = true;
    let failed = 0;
    try {
      draftUpdates.forEach((keys, i) => {
        keys.forEach(k => { (drafts[i] || (drafts[i] = {}))[k] = ''; });
      });
      for (const [id, keys] of rowUpdates) {
        try {
          const payload = { _role: role };
          keys.forEach(k => { payload[k] = ''; });
          await window.API.put('/waybill-exception/' + id, payload);
        } catch (err) { failed++; }
      }
      await loadData();
      toast(failed ? '已清空，' + failed + ' 行保存失败' : '已清空所选单元格', failed ? 'warning' : 'success');
    } finally { editing = false; }
  }

  // ============================================================================
  // 挂载入口
  // ============================================================================
  window.ERP_PAGES = window.ERP_PAGES || {};
  window.ERP_PAGES[PAGE] = function mount(host) {
    hostEl = host;
    host.innerHTML = renderShell();
    bindShell(host);
    bindGlobalSelectionHandlers();
    loadData();
    loadSummary();
    startPolling();
    startCountdown();
  };

  function renderShell() {
    return (
      '<div class="st-page" style="padding:12px;">' +
        '<div style="display:flex;align-items:center;gap:10px;margin-bottom:10px;flex-wrap:wrap;">' +
          '<h2 style="margin:0;font-size:18px;">📋 面单异常 · 异常处理工作台</h2>' +
          '<span style="color:#909399;font-size:12px;">业务唯一键：快递单号 · 表格内直接编辑 · 8秒自动刷新</span>' +
          '<span style="flex:1;"></span>' +
          '<span id="weLiveDot" title="实时连接" style="width:8px;height:8px;border-radius:50%;background:#67c23a;display:inline-block;"></span>' +
        '</div>' +
        // ① 预警看板（4 卡片，点击联动过滤）
        '<div id="weCards" style="display:flex;gap:10px;margin-bottom:10px;flex-wrap:wrap;">' +
          cardHtml('warning', '🟡 即将超时', '#e6a23c', '剩余 ≤24h') +
          cardHtml('overdue', '🔴 已超时', '#f56c6c', '超时未完结') +
          cardHtml('tracking', '⏳ 持续跟踪中', '#409eff', '未完结总数') +
          cardHtml('doneToday', '✅ 今日已完结', '#67c23a', '今日完结') +
        '</div>' +
        // ② 报表 Tab + 角色 Tab
        '<div style="display:flex;gap:6px;margin-bottom:8px;border-bottom:2px solid #e4e7ed;align-items:center;">' +
          '<span style="font-size:12px;color:#909399;margin-right:4px;">报表：</span>' +
          [['all', '全部'], ['tracking', '持续跟踪'], ['done', '已完结']].map(([k, label]) =>
            '<button class="we-tab st-btn' + (reportTab === k ? ' primary' : ' ghost') + '" data-tab="' + k + '" type="button" ' +
            'style="border-radius:0;border-bottom:2px solid ' + (reportTab === k ? '#409eff' : 'transparent') + ';">' + label + '</button>'
          ).join('') +
          '<span style="flex:1;"></span>' +
          ['客服', '仓库', '退货'].map(r =>
            '<button class="we-role-tab st-btn' + (r === role ? ' primary' : ' ghost') + '" data-role="' + r + '" type="button" ' +
            'style="border-radius:0;border-bottom:2px solid ' + (r === role ? '#409eff' : 'transparent') + ';">' + r + '视图</button>'
          ).join('') +
        '</div>' +
        // 查询/导出工具栏
        '<div style="display:flex;gap:8px;align-items:center;margin-bottom:8px;flex-wrap:wrap;">' +
          '<input type="text" id="weKeyword" class="st-input" placeholder="搜索单号/客户/仓库/入库单号" value="' + esc(keyword) + '" style="width:220px;padding:5px 8px;">' +
          '<select id="weStatus" class="st-input" style="width:130px;padding:5px;">' +
            '<option value="">全部状态</option>' +
            STATUS_OPTIONS.map(s => '<option value="' + s + '"' + (s === statusFilter ? ' selected' : '') + '>' + s + '</option>').join('') +
          '</select>' +
          '<button id="weSearch" class="st-btn" type="button">🔍 查询</button>' +
          '<button id="weRefresh" class="st-btn ghost" type="button">🔄 刷新</button>' +
          '<span style="flex:1;"></span>' +
          '<label class="st-btn ghost st-file-btn" style="cursor:pointer;">⬆ 导入Excel' +
            '<input type="file" id="weImportFile" accept=".xlsx,.xls" style="display:none;"></label>' +
          '<button id="weTpl" class="st-btn ghost" type="button">📥 模板</button>' +
          '<button id="weExport" class="st-btn ghost" type="button" style="background:#e1f3d8;border-color:#a3d977;color:#529b2e;">⬇ 导出Excel</button>' +
        '</div>' +
        // 批量编辑工具条
        '<div id="weBatchBar" style="display:none;gap:8px;align-items:center;margin-bottom:8px;padding:8px 12px;background:#f4f4f5;border-radius:4px;">' +
          '<span id="weSelCount" style="font-weight:500;color:#409eff;">已选 0 条</span>' +
          '<span style="color:#606266;font-size:12px;">批量设置：</span>' +
          '<input type="text" id="weBatchValue" class="st-input" placeholder="输入新值" style="width:180px;padding:5px;">' +
          '<select id="weBatchField" class="st-input" style="width:150px;padding:5px;">' +
            (BATCH_FIELDS[role] || []).map(k => {
              const col = COLS.find(c => c.key === k);
              return '<option value="' + k + '">' + (col ? col.label : k) + '</option>';
            }).join('') +
          '</select>' +
          '<button id="weBatchApply" class="st-btn primary" type="button">应用</button>' +
          '<button id="weBatchClear" class="st-btn ghost" type="button">取消选择</button>' +
        '</div>' +
        // 表格容器（sticky 冻结表头 + 横向滚动）
        '<div id="weTableBox" style="overflow:auto;max-height:calc(100vh - 320px);border:1px solid #ebeef5;border-radius:4px;background:#fff;"></div>' +
        // 底部信息条：显示总条数
        '<div style="margin-top:8px;color:#909399;font-size:12px;">共 <span id="weTotalCount">0</span> 条（单屏加载，无分页）</div>' +
      '</div>'
    );
  }

  // ---------- 预警看板卡片 ----------
  function cardHtml(kind, label, color, sub) {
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

  // ---------- 单元格值格式化 ----------
  function cellValue(r, key) {
    let v = r[key] == null ? '' : String(r[key]);
    if (key === 'status') {
      const color = {
        '待仓库核实': '#e6a23c', '仓内拦截处理中': '#409eff', '仓外拦截处理中': '#409eff',
        '虚假路由处理中': '#409eff', '已入库': '#67c23a', '退件入库': '#67c23a',
        '已补发': '#67c23a', '客户正常签收': '#67c23a', '拦截失败': '#f56c6c',
        '仓内拦截': '#e6a23c', '已揽收': '#409eff', '出仓拦截中': '#f56c6c', '退件签收': '#909399',
      }[v] || '#606266';
      return '<span style="color:' + color + ';font-weight:500;">' + esc(v) + '</span>';
    }
    if (key === 'remaining_text') {
      const color = { done: '#67c23a', normal: '#606266', warning: '#e6a23c', overdue: '#f56c6c' }[r.sla_level] || '#606266';
      if (!v) return '';
      return '<span style="color:' + color + ';font-weight:' + (r.sla_level === 'overdue' ? '600' : '400') + ';">' + esc(v) + '</span>';
    }
    if ((key === 'sign_status' || key === 'return_sign_status') && v.includes('签收')) {
      return '<span style="color:#67c23a;">' + esc(v) + '</span>';
    }
    return esc(v);
  }

  // ============================================================================
  // 表格渲染
  // ============================================================================
  function renderTable() {
    const box = hostEl.querySelector('#weTableBox');
    if (!box) return;
    // 防御：整体重建表格会移除正在编辑的输入框并同步触发 blur；若 blur 的 commit
    // 又调用 renderTable，就会在 outerHTML 赋值未完成前重入修改同一节点，浏览器抛
    // "The node to be removed is no longer a child of this node"。此守卫阻断重入。
    if (rendering) return;
    rendering = true;
    try {
    const scrollTop = box.scrollTop, scrollLeft = box.scrollLeft;
    const head = '<thead><tr>' +
      '<th style="width:38px;position:sticky;top:0;left:0;z-index:4;background:#f5f7fa;"><input type="checkbox" id="weCheckAll"></th>' +
      COLS.map(c => {
        const w = colWidths[c.key] || c.w;
        const sortIcon = sortCol === c.key ? (sortOrder === 'ASC' ? ' ↑' : ' ↓') : '';
        const editableMark = editable(c.key) ? '<span style="color:#409eff;font-size:10px;">✏️</span>' : '';
        return '<th data-key="' + c.key + '" class="we-th" style="width:' + w + 'px;min-width:' + w + 'px;position:sticky;top:0;z-index:3;background:#f5f7fa;cursor:pointer;white-space:nowrap;">' +
          esc(c.label) + sortIcon + ' ' + editableMark +
          '<span class="we-resize" data-key="' + c.key + '" style="position:absolute;right:0;top:0;width:5px;height:100%;cursor:col-resize;z-index:5;"></span>' +
        '</th>';
      }).join('') + '</tr></thead>';

    // 数据行 + 固定的空白网格行（连续衔接的网格；数量不足时补足）
    ensureBlankRows(BLANK_ROWS);
    const bodyRows = rows.map(r => renderRow(r, false)).join('');
    const blankRows = drafts.map((d, i) => renderRow(d, true, i)).join('');
    const body = bodyRows + blankRows;

    box.innerHTML = '<table class="st-table" style="border-collapse:collapse;width:max-content;min-width:100%;font-size:12px;">' + head + '<tbody>' + body + '</tbody></table>';
    box.scrollTop = scrollTop; box.scrollLeft = scrollLeft;
    const tc = hostEl.querySelector('#weTotalCount');
    if (tc) tc.textContent = total;
    bindTable(box);
    } finally { rendering = false; }
  }

  function renderRow(r, isDraft, draftIdx) {
    const id = isDraft ? ('draft:' + draftIdx) : r.id;
    const sel = !isDraft && selected.has(r.id);
    // 空白网格行与普通行同色（纯白网格，仅极浅的划线感），不再用蓝色高亮整行
    const rowBg = sel ? '#ecf5ff' : '';
    let html = '<tr data-id="' + id + '"' + (isDraft ? ' class="we-blank-row"' : ' class="we-table-row"') + ' style="background:' + rowBg + ';">' +
      '<td style="position:sticky;left:0;z-index:2;background:' + rowBg + ';">' +
        (isDraft ? '' : '<input type="checkbox" class="we-check" data-id="' + r.id + '"' + (sel ? ' checked' : '') + '>') +
      '</td>';
    const seq = rowSeqOfId(id);
    COLS.forEach(c => {
      const key = c.key;
      const isSel = selCell && String(selCell.id) === String(id) && selCell.key === key;
      const inRange = inSelRange(key, seq);
      const ed = editable(key);
      // 非本角色字段：灰色只读，禁止点击/粘贴落值
      let cellCls = 'we-cell' + (ed ? ' we-editable' : ' we-readonly') + (isSel ? ' we-selected' : '') +
        (inRange && !isSel ? ' we-range-selected' : '');
      const roStyle = ed ? '' : 'background:#f5f5f5;color:#b0b0b0;cursor:not-allowed;';
      const style = 'max-width:' + (colWidths[key] || c.w) + 'px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;' +
        (inRange ? 'background:#dbeafe;' : roStyle) +
        (isSel ? 'outline:2px solid #409eff;outline-offset:-2px;' : '');
      html += '<td class="' + cellCls + '" data-id="' + id + '" data-key="' + key + '" data-seq="' + seq + '" style="' + style + '">' +
        cellValue(r, key) + '</td>';
    });
    return html + '</tr>';
  }


  // ============================================================================
  // 数据加载
  // ============================================================================
  async function loadData() {
    try {
      const p = new URLSearchParams();
      p.set('page', page); p.set('pageSize', pageSize);
      p.set('sort', sortCol); p.set('order', sortOrder);
      if (keyword) p.set('keyword', keyword);
      if (statusFilter) p.set('status', statusFilter);
      if (role === '客服') p.set('role', 'cs');
      if (reportTab === 'tracking') p.set('tab', 'tracking');
      else if (reportTab === 'done') { p.set('tab', 'done'); if (doneTodayOnly) p.set('doneToday', '1'); }
      if (slaFilter) p.set('sla', slaFilter);
      const res = await window.API.get('/waybill-exception/list?' + p.toString());
      rows = res.rows || []; total = res.total || 0;
      rows.forEach(r => { r._slaAt = Date.now(); });
      renderTable();
      updateBatchBar();
    } catch (e) { toast('加载失败：' + (e.message || e), 'error'); }
  }

  /** 刷新 4 张预警卡片数字（与 /list 同一 SLA 口径） */
  async function loadSummary() {
    try {
      const s = await window.API.get('/waybill-exception/summary');
      summary = s || { warning: 0, overdue: 0, tracking: 0, doneToday: 0 };
      ['warning', 'overdue', 'tracking', 'doneToday'].forEach(k => {
        const el = hostEl && hostEl.querySelector('#weCard-' + k);
        if (el) el.textContent = summary[k] || 0;
      });
    } catch (e) { /* 静默 */ }
  }

  /** 本地倒计时：每 30 秒递减 remaining_ms 并重绘倒计时列（无整表重拉） */
  function startCountdown() {
    stopCountdown();
    countdownTimer = setInterval(() => {
      if (editing || rendering || !hostEl || !hostEl.isConnected) return;
      let changed = false;
      const now = Date.now();
      rows.forEach(r => {
        if (r.finished_at || !r.sla_start_at || r.remaining_ms == null) return;
        const ms = r.remaining_ms - (now - (r._slaAt || now));
        r._slaAt = now;
        const abs = Math.abs(ms), d = Math.floor(abs / 86400000);
        const h = Math.floor((abs % 86400000) / 3600000), m = Math.floor((abs % 3600000) / 60000);
        const text = (ms < 0 ? '超时 ' : '剩余 ') + (d ? d + ' 天 ' : '') + h + ' 小时 ' + m + ' 分';
        const level = ms < 0 ? 'overdue' : (ms <= 24 * 3600 * 1000 ? 'warning' : 'normal');
        if (text !== r.remaining_text || level !== r.sla_level) changed = true;
        r.remaining_text = text; r.remaining_ms = ms; r.sla_level = level;
      });
      if (changed) {
        hostEl.querySelectorAll('.we-cell[data-key="remaining_text"]').forEach(td => {
          const r = rows.find(x => x.id === Number(td.dataset.id));
          if (r) td.innerHTML = cellValue(r, 'remaining_text');
        });
      }
    }, 30000);
  }
  function stopCountdown() { if (countdownTimer) { clearInterval(countdownTimer); countdownTimer = null; } }

  // ============================================================================
  // 事件绑定
  // ============================================================================
  function bindShell(host) {
    // 报表 Tab：全部 / 持续跟踪 / 已完结
    host.querySelectorAll('.we-tab').forEach(b => {
      b.onclick = () => {
        reportTab = b.dataset.tab; page = 1; selCell = null; selected.clear();
        host.querySelectorAll('.we-tab').forEach(x => {
          const active = x.dataset.tab === reportTab;
          x.className = 'we-tab st-btn ' + (active ? 'primary' : 'ghost');
          x.style.borderBottom = '2px solid ' + (active ? '#409eff' : 'transparent');
        });
        loadData();
      };
    });
    // 预警卡片：warning/overdue 切换 SLA 过滤；doneToday 切换"今日完结"；再次点击取消
    host.querySelectorAll('.we-card').forEach(b => {
      b.onclick = () => {
        const k = b.dataset.card;
        if (k === 'warning' || k === 'overdue') {
          slaFilter = slaFilter === k ? '' : k;
          if (slaFilter) reportTab = 'tracking';
        } else if (k === 'doneToday') {
          doneTodayOnly = !doneTodayOnly;
          reportTab = doneTodayOnly ? 'done' : 'all';
        } else {
          reportTab = reportTab === 'tracking' ? 'all' : 'tracking';
        }
        page = 1; selCell = null; selected.clear();
        // 重绘卡片选中态与 Tab 选中态
        host.querySelectorAll('.we-card').forEach(x => {
          const kk = x.dataset.card;
          const active = (kk === 'warning' || kk === 'overdue') ? slaFilter === kk
            : (kk === 'doneToday' ? doneTodayOnly : false);
          const color = x.style.borderLeftColor;
          x.style.borderColor = active ? color : '#e4e7ed';
          x.style.background = active ? '#f5f7fa' : '';
        });
        host.querySelectorAll('.we-tab').forEach(x => {
          const active = x.dataset.tab === reportTab;
          x.className = 'we-tab st-btn ' + (active ? 'primary' : 'ghost');
          x.style.borderBottom = '2px solid ' + (active ? '#409eff' : 'transparent');
        });
        loadData();
      };
    });
    host.querySelectorAll('.we-role-tab').forEach(b => {
      b.onclick = () => {
        role = b.dataset.role; page = 1; selCell = null; selected.clear();
        drafts = [{}]; ensureBlankRows(BLANK_ROWS);
        host.querySelectorAll('.we-role-tab').forEach(x => {
          const active = x.dataset.role === role;
          x.className = 'we-role-tab st-btn ' + (active ? 'primary' : 'ghost');
          x.style.borderBottom = '2px solid ' + (active ? '#409eff' : 'transparent');
        });
        // 重建批量字段下拉
        const sel = host.querySelector('#weBatchField');
        if (sel) sel.innerHTML = (BATCH_FIELDS[role] || []).map(k => {
          const col = COLS.find(c => c.key === k);
          return '<option value="' + k + '">' + (col ? col.label : k) + '</option>';
        }).join('');
        loadData();
      };
    });
    host.querySelector('#weSearch').onclick = () => { keyword = host.querySelector('#weKeyword').value.trim(); statusFilter = host.querySelector('#weStatus').value; page = 1; loadData(); };
    host.querySelector('#weKeyword').onkeydown = (e) => { if (e.key === 'Enter') host.querySelector('#weSearch').click(); };
    host.querySelector('#weRefresh').onclick = () => loadData();
    host.querySelector('#weImportFile').onchange = async (e) => {
      const f = e.target.files[0]; if (!f) return;
      const fd = new FormData(); fd.append('file', f);
      try {
        toast('⏳ 导入中...', 'info');
        const r = await window.API.upload('/waybill-exception/import', fd);
        toast('✅ 导入完成：新建 ' + r.created + ' 条，更新 ' + r.updated + ' 条，合并 ' + r.merged + ' 条，跳过 ' + r.skipped, 'success');
        page = 1; loadData();
      } catch (err) { toast('导入失败：' + (err.message || err), 'error'); }
      e.target.value = '';
    };
    host.querySelector('#weTpl').onclick = async () => {
      try { await window.API.download('/waybill-exception/template'); toast('✅ 模板已下载', 'success'); }
      catch (e) { toast('模板下载失败：' + (e.message || e), 'error'); }
    };
    host.querySelector('#weExport').onclick = async () => {
      try {
        const p = new URLSearchParams();
        if (keyword) p.set('keyword', keyword);
        if (statusFilter) p.set('status', statusFilter);
        if (role === '客服') p.set('role', 'cs');
        if (reportTab === 'tracking') p.set('tab', 'tracking');
        else if (reportTab === 'done') { p.set('tab', 'done'); if (doneTodayOnly) p.set('doneToday', '1'); }
        if (slaFilter) p.set('sla', slaFilter);
        toast('⏳ 导出中...', 'info');
        await window.API.download('/waybill-exception/export' + (p.toString() ? '?' + p.toString() : ''));
        toast('✅ 导出完成', 'success');
      } catch (e) { toast('导出失败：' + (e.message || e), 'error'); }
    };
    host.querySelector('#weBatchApply').onclick = applyBatch;
    host.querySelector('#weBatchClear').onclick = () => { selected.clear(); selCell = null; selRange = null; renderTable(); };
  }

  function bindTable(box) {
    const all = box.querySelector('#weCheckAll');
    if (all) all.onchange = () => {
      rows.forEach(r => { if (all.checked) selected.add(r.id); else selected.delete(r.id); });
      renderTable(); updateBatchBar();
    };
    box.querySelectorAll('.we-check').forEach(c => {
      c.onchange = () => {
        const id = Number(c.dataset.id);
        if (c.checked) selected.add(id); else selected.delete(id);
        renderTable(); updateBatchBar();
      };
    });
    box.querySelectorAll('.we-th').forEach(th => {
      th.onclick = (e) => {
        if (e.target.classList.contains('we-resize')) return;
        const key = th.dataset.key;
        if (sortCol === key) sortOrder = sortOrder === 'ASC' ? 'DESC' : 'ASC';
        else { sortCol = key; sortOrder = 'ASC'; }
        page = 1; loadData();
      };
    });
    box.querySelectorAll('.we-resize').forEach(h => {
      h.onmousedown = (e) => {
        e.preventDefault(); e.stopPropagation();
        const key = h.dataset.key;
        const startX = e.clientX;
        const startW = colWidths[key] || (COLS.find(c => c.key === key) || {}).w || 120;
        const onMove = (ev) => {
          const w = Math.max(60, startW + ev.clientX - startX);
          colWidths[key] = w;
          const th = box.querySelector('.we-th[data-key="' + key + '"]');
          if (th) { th.style.width = w + 'px'; th.style.minWidth = w + 'px'; }
        };
        const onUp = () => {
          document.removeEventListener('mousemove', onMove);
          document.removeEventListener('mouseup', onUp);
          saveWidths();
        };
        document.addEventListener('mousemove', onMove);
        document.addEventListener('mouseup', onUp);
      };
    });
    // Excel/金山文档式单元格交互：单击只选中；双击进入编辑；
    // Shift+单击 或 同列向下拖拽 → 同列多选（只选本列，不跨列）。
    box.querySelectorAll('.we-cell').forEach(cell => {
      cell.onmousedown = (e) => {
        if (e.button !== 0) return;
        const id = cell.dataset.id, key = cell.dataset.key, seq = Number(cell.dataset.seq);
        // 只读列也允许选中/多选（可复制），只是不能编辑、不能粘贴落值
        if (e.shiftKey && selRange && selRange.key === key) {
          // Shift+点击：以当前活动格为锚点扩展同列选区
          const anchor = selRange.anchor != null ? selRange.anchor : selRange.from;
          selRange = { key, from: Math.min(anchor, seq), to: Math.max(anchor, seq), anchor };
          selCell = { id: isDraftId(id) ? id : Number(id), key };
          refreshSelection(box);
          e.preventDefault(); // 避免双击选中文字
        } else if (!e.shiftKey) {
          // 普通单击：重置选区为单格，并启动同列拖拽框选
          selRange = { key, from: seq, to: seq, anchor: seq };
          selCell = { id: isDraftId(id) ? id : Number(id), key };
          dragSelecting = true;
          refreshSelection(box);
        }
        bindGlobalSelectionHandlers();
      };
      cell.onmouseenter = () => {
        if (!dragSelecting || !selRange) return;
        const key = cell.dataset.key, seq = Number(cell.dataset.seq);
        if (key !== selRange.key) return; // 只选本列，跨列不扩展
        const anchor = selRange.anchor != null ? selRange.anchor : selRange.from;
        selRange.from = Math.min(anchor, seq);
        selRange.to = Math.max(anchor, seq);
        refreshSelection(box);
      };
      // 单击不再进入编辑，仅确保选中态（主要选中逻辑在 onmousedown）
      cell.onclick = () => {
        const id = cell.dataset.id, key = cell.dataset.key;
        if (!selCell || String(selCell.id) !== String(id) || selCell.key !== key) {
          selCell = { id: isDraftId(id) ? id : Number(id), key };
          selRange = { key, from: Number(cell.dataset.seq), to: Number(cell.dataset.seq), anchor: Number(cell.dataset.seq) };
          refreshSelection(box);
        }
      };
      // 双击才进入编辑
      cell.ondblclick = () => {
        if (editable(cell.dataset.key) && !cell.querySelector('input,select')) startEdit(cell);
      };
    });
    // 复制：有同列多选 → 纵向 TSV；否则复制单格值
    box.oncopy = (e) => {
      if (!selCell) return;
      let text;
      if (selRange && selRange.to > selRange.from) {
        const lines = [];
        for (let seq = selRange.from; seq <= selRange.to; seq++) {
          const id = idFromRowSeq(seq);
          if (id == null) { lines.push(''); continue; }
          lines.push(String(getCellValue({ id, key: selRange.key }) || ''));
        }
        text = lines.join('\n');
      } else {
        text = String(getCellValue(selCell) == null ? '' : getCellValue(selCell));
      }
      e.clipboardData.setData('text/plain', text);
      e.preventDefault();
    };
    // 粘贴：含 Tab/换行 → 多行多列批量展开；单值 → 落入当前单元格
    box.onpaste = async (e) => {
      if (!selCell) return;
      if (!editable(selCell.key)) { toast('该字段当前角色只读，无法粘贴', 'warning'); return; }
      const text = e.clipboardData.getData('text/plain');
      if (!text) return;
      e.preventDefault();
      if (text.indexOf('\t') >= 0 || text.indexOf('\n') >= 0) {
        await pasteMatrix(text);
      } else {
        await setCellValue(selCell, text.trim());
      }
    };
  }

  // ---------- 读取单元格当前值 ----------
  function getCellValue(cellRef) {
    if (isDraftId(cellRef.id)) return (drafts[draftIndex(cellRef.id)] || {})[cellRef.key] || '';
    const r = rows.find(x => x.id === cellRef.id);
    return r ? (r[cellRef.key] || '') : '';
  }

  // ---------- 进入编辑模式（输入框/下拉） ----------
  function startEdit(cell) {
    const key = cell.dataset.key;
    const rawId = cell.dataset.id;
    const isDraft = isDraftId(rawId);
    const cellId = isDraft ? rawId : Number(rawId);
    const cur = getCellValue({ id: cellId, key });
    let input;
    if (key === 'exception_type') {
      input = document.createElement('select');
      EXCEPTION_TYPE_OPTIONS.forEach(o => {
        const op = document.createElement('option'); op.value = o; op.textContent = o;
        if (o === String(cur || '')) op.selected = true;
        input.appendChild(op);
      });
    } else if (key === 'exception_reason') {
      input = document.createElement('select');
      EXCEPTION_REASON_OPTIONS.forEach(o => {
        const op = document.createElement('option'); op.value = o; op.textContent = o;
        if (o === String(cur || '')) op.selected = true;
        input.appendChild(op);
      });
    } else if (key === 'status') {
      input = document.createElement('select');
      STATUS_OPTIONS.forEach(o => {
        const op = document.createElement('option'); op.value = o; op.textContent = o;
        if (o === String(cur || '')) op.selected = true;
        input.appendChild(op);
      });
    } else if (key === 'sign_status' || key === 'return_sign_status') {
      input = document.createElement('select');
      SIGN_OPTIONS.forEach(o => {
        const op = document.createElement('option'); op.value = o; op.textContent = o;
        if (o === String(cur || '')) op.selected = true;
        input.appendChild(op);
      });
    } else {
      input = document.createElement('input');
      input.type = 'text'; input.value = String(cur == null ? '' : cur);
    }
    input.className = 'st-input';
    input.style.cssText = 'width:100%;padding:2px 4px;box-sizing:border-box;';
    cell.innerHTML = ''; cell.appendChild(input);
    input.focus(); if (input.select) input.select();

    let committed = false;
    let navAfter = null; // 保存完成后要聚焦的单元格 { id, key }
    const commit = async () => {
      if (committed || rendering) return; // rendering=true 说明表格正在重建，本次 blur 是 DOM 移除触发，不是用户提交
      committed = true;
      await setCellValue({ id: cellId, key }, input.value);
      // 保存可能重绘表格（草稿行转正），待重绘后再把焦点移到目标格
      if (navAfter) { focusCell(navAfter.id, navAfter.key); navAfter = null; }
    };
    input.onblur = commit;
    input.onkeydown = (ev) => {
      if (ev.key === 'Enter') {
        // Enter → 下一行同列（若当前行快照已填单号则转正后再定位，否则仍是空白网格下一行）
        ev.preventDefault();
        navAfter = nextRowSameCol(cellId, key);
        input.blur();
      } else if (ev.key === 'Escape') {
        committed = true; renderTable();
      } else if (ev.key === 'Tab') {
        ev.preventDefault();
        navAfter = nextColSameRow(cellId, key, ev.shiftKey ? -1 : 1);
        input.blur();
      }
    };
  }

  /** 下一行同列：空白网格行 → 下一空白网格行（不足则追加）；正式行 → 下一正式行 */
  function nextRowSameCol(cellId, key) {
    if (isDraftId(cellId)) {
      const i = draftIndex(cellId);
      const target = i + 1;
      ensureBlankRows(target + 1);
      return { id: 'draft:' + target, key };
    }
    const idx = rows.findIndex(r => r.id === cellId);
    if (idx >= 0 && rows[idx + 1]) return { id: rows[idx + 1].id, key };
    // 已是最后一条正式行 → 落到第 0 个空白网格行
    return { id: 'draft:0', key };
  }

  /** 右/左相邻可编辑列（同一行） */
  function nextColSameRow(cellId, key, dir) {
    const idx = COLS.findIndex(c => c.key === key);
    for (let i = idx + dir; i >= 0 && i < COLS.length; i += dir) {
      if (editable(COLS[i].key)) return { id: cellId, key: COLS[i].key };
    }
    return null;
  }

  /** 重绘后聚焦到指定单元格：仅选中、不进入编辑（Excel 中 Enter/Tab 后可直接输入，故保留编辑态） */
  function focusCell(id, key, enterEdit) {
    const sel = '[data-id="' + id + '"][data-key="' + key + '"]';
    const cell = hostEl && hostEl.querySelector('.we-cell' + sel);
    if (!cell) return;
    cell.scrollIntoView({ block: 'nearest' });
    if (enterEdit === false) {
      selCell = { id: isDraftId(id) ? id : Number(id), key };
      selRange = { key, from: Number(cell.dataset.seq), to: Number(cell.dataset.seq), anchor: Number(cell.dataset.seq) };
      refreshSelection();
    } else {
      startEdit(cell); // Enter/Tab 连续录入：聚焦后直接进入编辑
    }
  }

  // ---------- 设置单元格值（保存） ----------
  async function setCellValue(cellRef, value) {
    const key = cellRef.key;
    const v = String(value == null ? '' : value).trim();
    if (isDraftId(cellRef.id)) {
      const idx = draftIndex(cellRef.id);
      const d = drafts[idx] || (drafts[idx] = {});
      d[key] = v;
      // 空白网格行：有快递单号即自动保存（幂等），保存后该行转为正式数据行
      if (d.waybill_no && d.waybill_no.trim()) await saveDraft(idx);
      else renderTable();
      return;
    }
    // 已有行：状态机字段走 /action 显式流转，其余走 PUT 普通补丁
    editing = true;
    try {
      const r = rows.find(x => x.id === cellRef.id);
      const actionMap = {
        exception_type: 'register', exception_reason: 'set_reason',
        inbound_no: 'fill_inbound', reship_no: 'fill_reship',
        return_reg_no: 'return_register', return_sign_status: 'return_register',
      };
      const action = actionMap[key];
      if (action && r) {
        const payload = { [key]: v };
        if (key === 'return_reg_no' || key === 'return_sign_status') {
          payload.return_reg_no = r.return_reg_no || v;
          payload.return_sign_status = key === 'return_sign_status' ? v : (r.return_sign_status || '待签收');
        }
        await window.API.post('/waybill-exception/action', { waybill_no: r.waybill_no, action, payload, _role: role });
        await loadData(); await loadSummary();
      } else {
        await window.API.put('/waybill-exception/' + cellRef.id, { _role: role, [key]: v });
        if (r) r[key] = v;
        renderTable();
      }
      toast('已保存', 'success');
    } catch (e) { toast('保存失败：' + (e.message || e), 'error'); renderTable(); }
    finally { editing = false; }
  }

  // ---------- 保存空白网格行（新建/更新，幂等）；保存后该行转为正式数据行 ----------
  async function saveDraft(idx, keepDraft) {
    const d = drafts[idx];
    if (!d || !d.waybill_no || !d.waybill_no.trim()) return false;
    editing = true;
    try {
      const r = await window.API.post('/waybill-exception/batch-upsert', { rows: [d], role });
      if (r.errors && r.errors.length) { toast('保存失败：' + r.errors.join('；'), 'warning'); return false; }
      const done = (r.created || r.updated || 0);
      if (done > 0) {
        if (!keepDraft) {
          // 就地清空该网格槽位（索引保持稳定，Enter 换行可预测）；新行已存入正式数据区
          drafts[idx] = {};
          ensureBlankRows(BLANK_ROWS);
        }
        // 重绘：新行按当前筛选/排序出现在正式数据区，网格始终承接在下方
        await loadData();
        toast(r.created ? '✅ 已新增 1 条' : '✅ 已更新', 'success');
        return true;
      }
      return false;
    } catch (e) { toast('保存失败：' + (e.message || e), 'error'); return false; }
    finally { editing = false; }
  }

  // ---------- Excel 式多行多列粘贴 ----------
  async function pasteMatrix(text) {
    const lines = String(text).replace(/\r/g, '').split('\n');
    while (lines.length && lines[lines.length - 1] === '') lines.pop();
    const matrix = lines.map(l => l.split('\t'));
    const startColIdx = COLS.findIndex(c => c.key === selCell.key);
    const startDraftIdx = isDraftId(selCell.id) ? draftIndex(selCell.id) : -1;
    const startRowIdx = startDraftIdx >= 0 ? -1 : rows.findIndex(r => r.id === selCell.id);
    // 粘贴到空白网格且数据超过展示行数 → 自动向下追加空白行承接
    if (startDraftIdx >= 0) ensureBlankRows(startDraftIdx + matrix.length + 1);
    const toSend = [];

    for (let i = 0; i < matrix.length; i++) {
      const obj = {};
      for (let j = 0; j < matrix[i].length; j++) {
        const col = COLS[startColIdx + j];
        if (!col) break;
        if (!editable(col.key)) continue; // 非本角色字段忽略
        obj[col.key] = matrix[i][j].trim();
      }
      // 若粘贴块不含快递单号，沿用目标行现有单号（仅更新已有行）
      if (!obj.waybill_no && startRowIdx >= 0 && rows[startRowIdx + i]) {
        obj.waybill_no = rows[startRowIdx + i].waybill_no;
      }
      if (!obj.waybill_no || !obj.waybill_no.trim()) continue; // 单号为空 → 忽略该行
      toSend.push(obj);
    }

    if (!toSend.length) { toast('没有可粘贴的数据（快递单号为空的行已忽略）', 'warning'); return; }
    editing = true;
    try {
      const r = await window.API.post('/waybill-exception/batch-upsert', { rows: toSend, role });
      let msg = `粘贴完成：新建 ${r.created}，更新 ${r.updated}，忽略 ${r.skipped}`;
      toast(msg, r.skipped ? 'warning' : 'success');
      if (r.errors && r.errors.length) console.warn('[面单异常] 粘贴跳过：', r.errors);
      selCell = null;
      drafts = [{}]; ensureBlankRows(BLANK_ROWS);
      await loadData();
    } catch (e) { toast('粘贴失败：' + (e.message || e), 'error'); }
    finally { editing = false; }
  }

  // ---------- 批量编辑 ----------
  function updateBatchBar() {
    const bar = hostEl.querySelector('#weBatchBar');
    if (!bar) return;
    bar.style.display = selected.size ? 'flex' : 'none';
    const cnt = hostEl.querySelector('#weSelCount');
    if (cnt) cnt.textContent = '已选 ' + selected.size + ' 条';
  }
  async function applyBatch() {
    if (!selected.size) return;
    const field = hostEl.querySelector('#weBatchField').value;
    const value = hostEl.querySelector('#weBatchValue').value.trim();
    if (!field) return;
    try {
      editing = true;
      const r = await window.API.post('/waybill-exception/batch-update', { ids: Array.from(selected), fields: { [field]: value }, role });
      toast('✅ 批量更新 ' + r.changed + ' 条', 'success');
      selected.clear(); loadData();
    } catch (e) { toast('批量更新失败：' + (e.message || e), 'error'); }
    finally { editing = false; }
  }

  // ============================================================================
  // 实时轮询（8s，编辑中延迟刷新）
  // ============================================================================
  function startPolling() {
    stopPolling();
    pollTimer = setInterval(async () => {
      if (editing || rendering || !hostEl || !hostEl.isConnected) return;
      try {
        const res = await window.API.get('/waybill-exception/poll?since=' + encodeURIComponent(pollSince));
        pollSince = res.since || '';
        if (res.summary) {
          summary = res.summary;
          ['warning', 'overdue', 'tracking', 'doneToday'].forEach(k => {
            const el = hostEl && hostEl.querySelector('#weCard-' + k);
            if (el) el.textContent = summary[k] || 0;
          });
        }
        if ((res.rows || []).length) { loadData(); flashDot(); }
      } catch (e) { /* 静默 */ }
    }, 8000);
  }
  function stopPolling() { if (pollTimer) { clearInterval(pollTimer); pollTimer = null; } stopCountdown(); }
  function flashDot() {
    const dot = hostEl && hostEl.querySelector('#weLiveDot');
    if (!dot) return;
    dot.style.background = '#f56c6c';
    setTimeout(() => { dot.style.background = '#67c23a'; }, 1200);
  }

  window.addEventListener('beforeunload', stopPolling);
})();
