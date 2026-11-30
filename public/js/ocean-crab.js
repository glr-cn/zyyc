/* ============================================================
   海洋演义蟹卡 — 前端页面（布局参考盘点单 stocktake.js）
   ============================================================ */
(function () {
  const PAGE = 'ocean_crab';

  function esc(s) {
    if (typeof window !== 'undefined' && window.ERP && window.ERP.escapeHtml) return window.ERP.escapeHtml(s);
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => (
      { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
    ));
  }
  function toast(msg, kind) {
    if (window.ERP && typeof window.ERP.toast === 'function') window.ERP.toast(msg, kind);
    else alert(msg);
  }
  // ★ 高危删除/清空：统一口令弹窗（委托 core.js 的 ERP.promptPassword），返回口令字符串；
  //   取消返回 falsy。后端会再次强校验，前端只是体验层。
  function askOpPwd(title) {
    if (window.ERP && typeof window.ERP.promptPassword === 'function') return window.ERP.promptPassword(title);
    return Promise.resolve(prompt('请输入确认口令：') || '');
  }

  // ---------- 全局状态 ----------
  let tab = 'pending';        // pending 未归档 / archived 已归档 / inventory 库存
  let orders = [];
  let invSummary = [];
  let inventoryList = [];
  let archiverList = [];
  let selectedOrders = new Set();
  let selectedArchiveIds = new Set();

  // ============================================================================
  // 挂载入口
  // ============================================================================
  window.ERP_PAGES = window.ERP_PAGES || {};
  window.ERP_PAGES[PAGE] = function mount(host) {
    host.innerHTML = render();
    bindEvents(host);
    loadData();
  };

  // Tab 切换按钮（用 .st-btn 风格）
  function tabBtn(key, label) {
    const active = tab === key;
    return '<button id="ocTab_' + key + '" class="st-btn' + (active ? ' primary' : ' ghost') + '" type="button">' + label + '</button>';
  }

  function render() {
    return (
      '<div class="st-page">' +
        // ===== 顶栏工具栏（参考盘点单 .st-toolbar flex 横排）=====
        '<div class="st-toolbar">' +
          // 主操作按钮
          '<label class="st-btn st-file-btn" style="cursor:pointer;background:#67c23a;border-color:#67c23a;color:#fff;">⬆ 导入订单 Excel' +
            '<input type="file" id="ocFileImport" accept=".xlsx,.xls" style="display:none;">' +
          '</label>' +
          '<button id="ocBtnAssign" class="st-btn" type="button">🔢 分配卡号</button>' +
          '<button id="ocBtnArchive" class="st-btn" type="button">💾 归档</button>' +
          '<span class="st-sep"></span>' +
          '<button id="ocBtnClear" class="st-btn ghost" type="button">🗑 清空</button>' +
          '<button id="ocBtnHistory" class="st-btn ghost" type="button">📂 归档记录</button>' +
          '<button id="ocBtnInventory" class="st-btn" type="button">📦 蟹卡库存明细</button>' +
          // 右侧 Tab 切换
          '<span style="flex:1;"></span>' +
          '<span class="st-label">视图：</span>' +
          tabBtn('pending', '待归档订单') +
          tabBtn('archived', '已归档订单') +
        '</div>' +
        // ===== 汇总行 =====
        '<div id="ocSummary" class="st-summary">加载中...</div>' +
        // ===== 表格区 =====
        '<div id="ocPreview" class="st-preview"></div>' +
      '</div>'
    );
  }

  function bindEvents(host) {
    // Tab 切换
    host.querySelector('#ocTab_pending').onclick = () => { tab = 'pending'; selectedOrders.clear(); refresh(); };
    host.querySelector('#ocTab_archived').onclick = () => { tab = 'archived'; selectedOrders.clear(); refresh(); };

    // 文件选择
    host.querySelector('#ocFileImport').onchange = (e) => handleImportOrder(e.target.files[0], e.target);

    // 按钮
    host.querySelector('#ocBtnAssign').onclick = handleAssign;
    host.querySelector('#ocBtnClear').onclick = handleClear;
    host.querySelector('#ocBtnArchive').onclick = handleArchive;
    host.querySelector('#ocBtnHistory').onclick = openArchiveModal;
    host.querySelector('#ocBtnInventory').onclick = openInventoryModal;
  }

  // ============================================================================
  // 导入 / 分配 / 清空 / 归档
  // ============================================================================
  async function handleImportOrder(file, input) {
    if (!file) return;
    try {
      const fd = new FormData();
      fd.append('file', file);
      const res = await window.API.upload('/ocean-crab/orders/import', fd);
      toast('✅ 导入 ' + res.imported + ' 条订单' + (res.skippedSleeve > 0 ? `，跳过卡套 ${res.skippedSleeve} 条` : ''), 'success');
      refresh();
    } catch (e) {
      toast('❌ 导入失败：' + (e.message || e), 'error');
    }
    input.value = '';
  }

  async function handleImportInventory(file, input) {
    if (!file) return;
    try {
      const fd = new FormData();
      fd.append('file', file);
      const res = await window.API.upload('/ocean-crab/inventory/import', fd);
      toast('✅ 导入 ' + res.added + ' 条卡号' + (res.dup > 0 ? `，重复 ${res.dup} 条已跳过` : ''), 'success');
      // 重新加载并刷新库存弹窗（保持弹窗打开）
      await loadInventoryData();
      renderInventoryModal();
    } catch (e) {
      toast('❌ 导入失败：' + (e.message || e), 'error');
    }
    if (input) input.value = '';
  }

  async function handleAssign() {
    if (selectedOrders.size === 0) { toast('请先勾选订单', 'warning'); return; }
    try {
      const res = await window.API.post('/ocean-crab/assign', { order_ids: [...selectedOrders] });
      let msg = '✅ 已分配 ' + res.totalAssigned + ' 张卡号';
      if (res.insufficient > 0) msg += '\n⚠️ ' + res.insufficient + ' 个订单库存不足';
      if (res.details) msg += '\n\n' + res.details.map(d => `${d.so_no}: 需要${d.need}，分配${d.got}，缺${d.short}`).join('\n');
      toast(msg, res.insufficient > 0 ? 'warning' : 'success');
      refresh();
    } catch (e) {
      toast('❌ 分配失败：' + (e.message || e), 'error');
    }
  }

  async function handleClear() {
    // ★ 随机4位数字验证（防误触）：验证通过才清空未归档订单
    const ok = window.ERP && typeof window.ERP.promptNumericCode === 'function'
      ? await window.ERP.promptNumericCode('清空未归档订单 · 随机数字验证', '清空后不可恢复。请输入下方随机验证码确认。')
      : confirm('确认清空未归档订单？此操作不可恢复。');
    if (!ok) return;
    try {
      const res = await window.API.del('/ocean-crab/orders', { scope: 'pending' });
      toast('✅ 已删除 ' + res.deleted + ' 条未归档订单', 'success');
      selectedOrders.clear();
      refresh();
    } catch (e) {
      toast('❌ 清空失败：' + (e.message || e), 'error');
    }
  }

  async function handleArchive() {
    if (selectedOrders.size === 0) { toast('请先勾选订单', 'warning'); return; }
    if (!confirm(`确认归档 ${selectedOrders.size} 条订单？归档后不可编辑。`)) return;
    try {
      const res = await window.API.post('/ocean-crab/archive', { order_ids: [...selectedOrders] });
      let msg = '✅ 归档成功：' + res.archive_name + '（' + res.orderCount + '单 / ' + res.cardCount + '张卡）';
      if (res.skippedCount > 0) msg += '\n⚠️ ' + res.skippedCount + ' 条未分配卡号的订单未归档，仍留在待分配界面';
      toast(msg, res.skippedCount > 0 ? 'warning' : 'success');
      selectedOrders.clear();
      refresh();
    } catch (e) {
      toast('❌ 归档失败：' + (e.message || e), 'error');
    }
  }

  // ============================================================================
  // 加载数据
  // ============================================================================
  async function loadData() {
    const preview = document.querySelector('#ocPreview');
    const summary = document.querySelector('#ocSummary');
    if (!preview) return;
    preview.innerHTML = '<p class="st-empty">加载中...</p>';
    if (summary) summary.textContent = '加载中...';
    try {
      let res;
      if (tab === 'pending') {
        res = await window.API.get('/ocean-crab/orders', { archived: 0 });
        orders = res.rows;
      } else if (tab === 'archived') {
        res = await window.API.get('/ocean-crab/orders', { archived: 1 });
        orders = res.rows;
      }
      renderTable();
    } catch (e) {
      preview.innerHTML = '<div style="color:#f00; padding:20px;">加载失败：' + esc(e.message || e) + '</div>';
      if (summary) summary.textContent = '加载失败';
    }
  }

  function refresh() {
    // 重渲染工具栏 Tab 高亮 + 重载数据
    const pendingBtn = document.querySelector('#ocTab_pending');
    const archivedBtn = document.querySelector('#ocTab_archived');
    if (pendingBtn) pendingBtn.className = 'st-btn' + (tab === 'pending' ? ' primary' : ' ghost');
    if (archivedBtn) archivedBtn.className = 'st-btn' + (tab === 'archived' ? ' primary' : ' ghost');
    loadData();
  }

  // ============================================================================
  // 渲染表格（复用 .st-table class）
  // ============================================================================
  function renderTable() {
    return renderOrders();
  }

  // ============ 蟹卡库存明细弹窗（分页20条/页 + 服务端搜索）============
  let invFilterCode = '';   // 搜索关键字（卡号/货物代码/货物名称）
  let invSelectedCode = ''; // 汇总表选中的货物代码（空=全部）
  let invPage = 1;          // 当前页码
  let invPageSize = 20; // 每页条数（2026-11-29 分页标准化：支持条数下拉 20~1000）
  let invTotal = 0;         // 总条数（后端返回）
  let invDateRange = null;  // 入库时间范围 {startDate,endDate}（null=不限）
  let invDrp = null;        // 库存明细的 DateRangePicker 实例

  // 拉取一页卡号：status=状态筛选, keyword=搜索, page=页码, product_code=代码筛选, 日期范围
  async function loadInventoryData(opts) {
    opts = opts || {};
    const params = new URLSearchParams();
    params.set('page', opts.page || invPage || 1);
    params.set('pageSize', invPageSize);
    if (opts.status && opts.status !== 'all') params.set('status', opts.status);
    if (opts.keyword) params.set('keyword', opts.keyword);
    if (opts.product_code) params.set('product_code', opts.product_code);
    if (opts.startDate) params.set('startDate', opts.startDate);
    if (opts.endDate) params.set('endDate', opts.endDate);
    const res = await window.API.get('/ocean-crab/inventory?' + params.toString());
    inventoryList = res.rows;        // 当前页数据（20条）
    invTotal = res.total || 0;       // 全量总数
    invPage = res.page || 1;
    const s = await window.API.get('/ocean-crab/inventory/summary');
    invSummary = s.rows;
  }

  async function openInventoryModal() {
    try {
      // 打开弹窗时默认「仅可用」状态 + 第 1 页 + 未选代码 + 不限日期
      invFilterCode = '';
      invSelectedCode = '';
      invStatusFilter = 'available';
      invPage = 1;
      invDateRange = null;
      selectedInvIds.clear();
      await loadInventoryData({ status: invStatusFilter, keyword: '', product_code: '', page: 1 });
    } catch (e) {
      toast('加载库存失败：' + (e.message || e), 'error');
      return;
    }
    renderInventoryModal();
  }

  function renderInventoryModal() {
    // 汇总表：按货物代码维度，每个代码一行，代码前有单选框可筛选下方明细
    // ★ 2026-11-30 盘盈盘亏：新增 序号 / 盘盈 / 盘亏 / 操作(编辑) 列
    //   可用列显示"账面可用"= 原可用 + 盘盈 - 盘亏（CSS title 里给出拆解）
    // ★ 排版优化（2026-11-30）：所有 <th> 居中、所有 <td> 靠左
    const summaryTable = '<table class="st-table crab-table" data-summary="1" style="margin-bottom:12px;font-size:12px;">' +
      '<thead><tr style="background:#f5f7fa;">' +
        '<th style="text-align:center;padding:6px 6px;border-bottom:2px solid #ebeef5;white-space:nowrap;width:32px;"></th>' +
        '<th style="text-align:center;padding:6px 8px;border-bottom:2px solid #ebeef5;white-space:nowrap;width:44px;">序号</th>' +
        '<th style="text-align:center;padding:6px 10px;border-bottom:2px solid #ebeef5;white-space:nowrap;">货物代码</th>' +
        '<th style="text-align:center;padding:6px 10px;border-bottom:2px solid #ebeef5;white-space:nowrap;">总数</th>' +
        '<th style="text-align:center;padding:6px 10px;border-bottom:2px solid #ebeef5;white-space:nowrap;">可用</th>' +
        '<th style="text-align:center;padding:6px 10px;border-bottom:2px solid #ebeef5;white-space:nowrap;color:#67c23a;">盘盈</th>' +
        '<th style="text-align:center;padding:6px 10px;border-bottom:2px solid #ebeef5;white-space:nowrap;color:#f56c6c;">盘亏</th>' +
        '<th style="text-align:center;padding:6px 10px;border-bottom:2px solid #ebeef5;white-space:nowrap;">已分配</th>' +
        '<th style="text-align:center;padding:6px 10px;border-bottom:2px solid #ebeef5;white-space:nowrap;">已归档</th>' +
        '<th style="text-align:center;padding:6px 10px;border-bottom:2px solid #ebeef5;white-space:nowrap;">货物名称</th>' +
        '<th style="text-align:center;padding:6px 10px;border-bottom:2px solid #ebeef5;white-space:nowrap;">操作</th>' +
      '</tr></thead><tbody>' +
      (invSummary.length === 0
        ? '<tr><td colspan="11" style="text-align:left;padding:10px;color:#909399;">暂无库存</td></tr>'
        : invSummary.map((s, idx) => {
            const bookAvail = Number(s.book_available != null ? s.book_available : s.available);
            const availColor = bookAvail > 0 ? '#67c23a' : '#f56c6c';
            const checked = invSelectedCode === s.product_code ? ' checked' : '';
            const surplus = Number(s.surplus || 0);
            const deficit = Number(s.deficit || 0);
            const tip = '原可用 ' + s.available + ' + 盘盈 ' + surplus + ' − 盘亏 ' + deficit + ' = 账面可用 ' + bookAvail;
            return '<tr style="border-bottom:1px solid #ebeef5; cursor:pointer;" data-code="' + esc(s.product_code) + '">' +
              '<td style="padding:6px 6px;text-align:left;white-space:nowrap;"><input type="radio" name="ocInvCodeSelect" value="' + esc(s.product_code) + '"' + checked + ' style="accent-color:#409eff;"></td>' +
              '<td style="padding:6px 8px;text-align:left;white-space:nowrap;color:#909399;">' + (idx + 1) + '</td>' +
              '<td style="padding:6px 10px;text-align:left;white-space:nowrap;font-weight:500;">' + esc(s.product_code || '未分类') + '</td>' +
              '<td style="padding:6px 10px;text-align:left;white-space:nowrap;">' + s.total + '</td>' +
              '<td style="padding:6px 10px;text-align:left;white-space:nowrap;color:' + availColor + ';font-weight:600;" title="' + esc(tip) + '">' + bookAvail + '</td>' +
              '<td style="padding:6px 10px;text-align:left;white-space:nowrap;color:#67c23a;">' + (surplus > 0 ? '+' + surplus : '0') + '</td>' +
              '<td style="padding:6px 10px;text-align:left;white-space:nowrap;color:#f56c6c;">' + (deficit > 0 ? '−' + deficit : '0') + '</td>' +
              '<td style="padding:6px 10px;text-align:left;white-space:nowrap;">' + s.assigned + '</td>' +
              '<td style="padding:6px 10px;text-align:left;white-space:nowrap;">' + s.archived + '</td>' +
              '<td style="padding:6px 10px;text-align:left;white-space:nowrap;color:#606266;">' + esc(s.product_name || '-') + '</td>' +
              '<td style="padding:6px 10px;text-align:left;white-space:nowrap;">' +
                '<button class="st-btn small ghost oc-adj-edit" data-code="' + esc(s.product_code) + '" data-name="' + esc(s.product_name || '') + '" type="button">✏️ 编辑</button>' +
              '</td>' +
            '</tr>';
          }).join('')) +
      '</tbody></table>';

    const body =
      '<div style="margin-bottom:12px; display:flex; gap:8px; align-items:center; flex-wrap:wrap;">' +
        '<label class="st-btn primary st-file-btn" style="cursor:pointer;">⬆ 导入卡号' +
          '<input type="file" id="ocInvFile" accept=".xlsx,.xls" style="display:none;">' +
        '</label>' +
        '<button id="ocInvTpl" class="st-btn ghost" type="button">📥 下载模板</button>' +
        '<span style="flex:1;"></span>' +
        '<button id="ocInvRefresh" class="st-btn ghost" type="button">🔄 刷新</button>' +
        '<button id="ocInvClose" class="st-btn ghost" type="button">✕ 关闭</button>' +
      '</div>' +
      '<div style="margin-bottom:10px; padding:8px 12px; background:#fafbfc; border:1px solid #ebeef5; border-radius:4px; display:flex; gap:16px; align-items:center;">' +
        '<span style="color:#606266;font-weight:500;">状态筛选：</span>' +
        '<label style="display:flex;align-items:center;gap:4px;cursor:pointer;font-size:13px;color:#606266;"><input type="radio" name="ocInvStatus" value="available"' + (invStatusFilter==='available'?' checked':'') + ' style="accent-color:#409eff;"> 仅可用</label>' +
        '<label style="display:flex;align-items:center;gap:4px;cursor:pointer;font-size:13px;color:#606266;"><input type="radio" name="ocInvStatus" value="archived"' + (invStatusFilter==='archived'?' checked':'') + ' style="accent-color:#409eff;"> 仅已归档</label>' +
        '<label style="display:flex;align-items:center;gap:4px;cursor:pointer;font-size:13px;color:#606266;"><input type="radio" name="ocInvStatus" value="all"' + (invStatusFilter==='all'?' checked':'') + ' style="accent-color:#409eff;"> 全部</label>' +
      '</div>' +
      summaryTable +
      '<div style="margin-bottom:10px; display:flex; gap:8px; align-items:center; flex-wrap:wrap;">' +
        '<button id="ocInvExport" class="st-btn ghost" type="button" style="background:#e1f3d8;border-color:#a3d977;color:#529b2e;">⬇ 导出（按查询条件）</button>' +
        '<span style="flex:1;"></span>' +
        '<label style="font-size:13px;color:#606266;">入库时间：</label>' +
        '<div id="ocInvDrpSlot" style="display:inline-block;"></div>' +
        '<label for="ocInvCode" style="font-size:13px;color:#606266;">搜索：</label>' +
        '<input type="text" id="ocInvCode" class="st-input" placeholder="卡号/货物代码/名称" value="' + esc(invFilterCode) + '" style="padding:5px 8px; width:180px;">' +
        '<button id="ocInvSearch" class="st-btn" type="button">🔍 查询</button>' +
      '</div>' +
      '<div id="ocInvList" style="max-height:420px; overflow:auto;"></div>' +
      '<div id="ocInvPager" style="margin-top:10px; padding:8px 12px; background:#f5f7fa; border-radius:4px; display:flex; gap:12px; align-items:center; justify-content:center;"></div>';

    const modal = openModal('📦 蟹卡库存明细', body, true);
    // ★ 让 DateRangePicker 日历浮层不被弹窗底部裁剪（与归档记录弹窗同款方案）
    modal.style.overflow = 'visible';
    modal.style.maxHeight = '94vh';

    // ★ 入库时间范围选择器（与归档记录完全一致：今天/昨天快捷 + 日/周/月切换）
    const drpSlot = modal.querySelector('#ocInvDrpSlot');
    if (window.DateRangePicker && drpSlot) {
      invDrp = new window.DateRangePicker({
        mount: drpSlot,
        mode: 'day',
        startDate: '',
        endDate: '',
        onChange: (v) => {
          invDateRange = (v.startDate && v.endDate) ? { startDate: v.startDate, endDate: v.endDate } : null;
          invPage = 1;  // ★ 切换日期范围 → 重置第 1 页
          selectedInvIds.clear();
          reloadInvList();
        },
      });
      const panel = drpSlot.querySelector('.drp-panel');
      if (panel) panel.style.zIndex = '200';
    }

    modal.querySelector('#ocInvFile').onchange = (e) => handleImportInventory(e.target.files[0], e.target);
    modal.querySelector('#ocInvTpl').onclick = downloadInventoryTemplate;
    // 汇总表代码筛选：点击行或 radio 均触发
    modal.querySelectorAll('[name="ocInvCodeSelect"]').forEach(r => {
      r.onchange = () => {
        invSelectedCode = r.value;
        invPage = 1; selectedInvIds.clear(); reloadInvList();
      };
    });
    modal.querySelectorAll('tr[data-code]').forEach(tr => {
      tr.onclick = (e) => {
        // ★ 点「编辑」按钮时不要触发行筛选
        if (e.target.closest('.oc-adj-edit')) return;
        const code = tr.getAttribute('data-code');
        if (code === invSelectedCode) {
          invSelectedCode = '';  // 再点一次取消筛选
        } else {
          invSelectedCode = code;
        }
        invPage = 1; selectedInvIds.clear();
        modal.querySelectorAll('[name="ocInvCodeSelect"]').forEach(r => {
          r.checked = (r.value === invSelectedCode);
        });
        reloadInvList();
      };
    });
    // ★ 盘盈盘亏「编辑」按钮：打开调整弹窗
    modal.querySelectorAll('.oc-adj-edit').forEach(b => {
      b.onclick = (e) => {
        e.stopPropagation();
        const code = b.getAttribute('data-code');
        const name = b.getAttribute('data-name');
        const s = invSummary.find(x => x.product_code === code) || {};
        openAdjustModal({
          product_code: code,
          product_name: name,
          available: s.available != null ? s.available : 0,
          surplus: s.surplus != null ? s.surplus : 0,
          deficit: s.deficit != null ? s.deficit : 0,
          book_available: s.book_available != null ? s.book_available : (s.available || 0),
        });
      };
    });
    const doSearch = async () => {
      invFilterCode = (modal.querySelector('#ocInvCode').value || '').trim();
      // 读取日期组件当前值（点查询时也同步一次，防止组件值变化未触发 onChange）
      if (invDrp) {
        const v = invDrp.getValue();
        invDateRange = (v.startDate && v.endDate) ? { startDate: v.startDate, endDate: v.endDate } : null;
      }
      invPage = 1;  // 搜索 / 筛选变化时回到第 1 页
      selectedInvIds.clear();
      await reloadInvList();
    };
    modal.querySelector('#ocInvSearch').onclick = doSearch;
    modal.querySelector('#ocInvCode').onkeydown = (e) => { if (e.key === 'Enter') doSearch(); };
    modal.querySelector('#ocInvRefresh').onclick = async () => {
      invFilterCode = ''; invPage = 1; invDateRange = null;
      modal.querySelector('#ocInvCode').value = '';
      if (invDrp) invDrp.setValue({ startDate: '', endDate: '', mode: 'day' }, true);
      await reloadInvList();
    };
    modal.querySelector('#ocInvClose').onclick = () => {
      if (invDrp && invDrp.destroy) invDrp.destroy();
      invDrp = null;
      closeModal();
    };
    modal.querySelector('#ocInvExport').onclick = async () => {
      try {
        const p = new URLSearchParams();
        if (invStatusFilter && invStatusFilter !== 'all') p.set('status', invStatusFilter);
        if (invFilterCode) p.set('keyword', invFilterCode);
        if (invSelectedCode) p.set('product_code', invSelectedCode);
        if (invDateRange) { p.set('startDate', invDateRange.startDate); p.set('endDate', invDateRange.endDate); }
        const url = '/ocean-crab/inventory/export' + (p.toString() ? '?' + p.toString() : '');
        toast('⏳ 正在导出，请稍候...', 'info');
        await window.API.download(url);
        toast('✅ 导出完成', 'success');
      } catch (e) { toast('导出失败：' + (e.message || e), 'error'); }
    };
    modal.querySelectorAll('input[name="ocInvStatus"]').forEach(r => {
      r.onchange = async () => {
        invStatusFilter = r.value;
        invPage = 1;   // 状态变化时回到第 1 页
        selectedInvIds.clear();
        await reloadInvList();
      };
    });
    reloadInvList();
  }

  // ============================================================================
  // 盘盈盘亏调整弹窗（2026-11-30）
  // 交互三防线：① 两个互斥输入框（盘盈/盘亏）② 实时预览调整后账面可用
  //             ③ 提交前复述完整操作 + 原因必填 + 操作口令后端强校验
  // ============================================================================
  // ★ 2026-11-30 业务精简：移除「运输损耗」「其他」，保留 入库差异/盘点差异/退货补入/其他（自定义）…
  const ADJ_REASONS = ['入库差异', '盘点差异', '退货补入'];
  function openAdjustModal(info) {
    const { product_code, product_name, available, surplus, deficit, book_available } = info;
    const reasonOpts = ADJ_REASONS.map(r => '<option value="' + esc(r) + '">' + esc(r) + '</option>').join('') +
      '<option value="__custom__">其他（自定义）…</option>';

    const html =
      '<div style="font-size:13px;color:#606266;line-height:1.8;">' +
        '<p style="margin:0 0 12px;">货物代码：<b>' + esc(product_code) + '</b>　货物名称：' + esc(product_name || '-') + '</p>' +
        '<div style="padding:10px 12px;background:#f5f7fa;border-radius:4px;margin-bottom:14px;">' +
          '当前账面可用 <b style="color:#409eff;font-size:15px;" id="ocAdjBase">' + book_available + '</b>' +
          ' <span id="ocAdjBreakdown" style="color:#909399;">（原可用 ' + available + ' + 盘盈 ' + surplus + ' − 盘亏 ' + deficit + '）</span>' +
        '</div>' +
        '<div style="display:flex;gap:12px;margin-bottom:10px;">' +
          '<label style="flex:1;color:#67c23a;font-weight:500;">↑ 盘盈数量（实物多了）' +
            '<input type="number" id="ocAdjSurplus" min="1" step="1" placeholder="填正数，如 5" ' +
            'style="display:block;width:100%;margin-top:4px;padding:6px 8px;border:1px solid #dcdfe6;border-radius:4px;color:#67c23a;"></label>' +
          '<label style="flex:1;color:#f56c6c;font-weight:500;">↓ 盘亏数量（实物少了）' +
            '<input type="number" id="ocAdjDeficit" min="1" step="1" placeholder="填正数，如 3" ' +
            'style="display:block;width:100%;margin-top:4px;padding:6px 8px;border:1px solid #dcdfe6;border-radius:4px;color:#f56c6c;"></label>' +
        '</div>' +
        '<div style="padding:10px 12px;background:#fdf6ec;border:1px solid #faecd8;border-radius:4px;margin-bottom:12px;">' +
          '调整后账面可用：<b id="ocAdjPreview" style="font-size:16px;color:#409eff;">' + book_available + '</b>' +
        '</div>' +
        '<div style="margin-bottom:12px;">' +
          '<label style="display:block;margin-bottom:4px;">调整原因 <span style="color:#f56c6c;">*</span></label>' +
          '<select id="ocAdjReason" style="width:100%;padding:6px 8px;border:1px solid #dcdfe6;border-radius:4px;">' + reasonOpts + '</select>' +
          '<input type="text" id="ocAdjReasonCustom" placeholder="请输入具体原因" ' +
            'style="display:none;width:100%;margin-top:6px;padding:6px 8px;border:1px solid #dcdfe6;border-radius:4px;">' +
        '</div>' +
        '<div id="ocAdjSummary" style="padding:10px 12px;background:#ecf5ff;border:1px solid #d9ecff;border-radius:4px;color:#606266;line-height:1.7;"></div>' +
        // ★ 内联二次确认（不依赖全局 prompt，避免被 .erp-modal 高 z-index 遮挡）：
        //   盘亏时显示随机 4 位验证码（防填反/误触）。2026-11-30 移除操作口令（业务反馈繁琐）
        '<div id="ocAdjVerifyBox" style="display:none;margin-top:12px;padding:10px 12px;background:#fdf6ec;border:1px solid #faecd8;border-radius:4px;">' +
          '<div style="font-size:12px;color:#8a6d3b;margin-bottom:6px;">盘亏二次确认 · 请输入下方 4 位验证码</div>' +
          '<div id="ocAdjCode" style="font-size:26px;font-weight:bold;letter-spacing:12px;color:#e6a23c;font-family:monospace;text-align:center;margin-bottom:8px;">0000</div>' +
          '<input type="text" id="ocAdjCodeInput" maxlength="4" inputmode="numeric" placeholder="输入4位验证码" ' +
            'style="width:100%;padding:6px 8px;border:1px solid #dcdfe6;border-radius:4px;text-align:center;letter-spacing:4px;font-family:monospace;">' +
        '</div>' +
        '<div id="ocAdjErr" style="color:#f56c6c;font-size:12px;min-height:14px;margin-top:6px;"></div>' +
        '<div style="margin-top:8px;display:flex;gap:8px;justify-content:flex-end;">' +
          '<button class="st-btn ghost" type="button" id="ocAdjCancel">取消</button>' +
          '<button class="st-btn primary" type="button" id="ocAdjSubmit">确认调整</button>' +
        '</div>' +
        // ★ 历史调整流水（2026-11-30）：每条后带 [撤销] 按钮，删除后账面可用自动重算
        '<div style="margin-top:18px;border-top:1px solid #ebeef5;padding-top:14px;">' +
          '<div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:8px;">' +
            '<b style="color:#303133;font-size:13px;">历史调整流水</b>' +
            '<button class="st-btn small ghost" type="button" id="ocAdjReloadFlow">🔄 刷新</button>' +
          '</div>' +
          '<div id="ocAdjFlowList" style="max-height:220px;overflow:auto;">' +
            '<div style="color:#909399;font-size:12px;text-align:center;padding:12px;">加载中…</div>' +
          '</div>' +
        '</div>' +
      '</div>';

    // ★ 独立堆叠弹窗：不能复用 openModal()（它会 closeModal() 清掉所有 .erp-modal，
    //   连同父级「库存明细」弹窗一起销毁）。这里自建 overlay，仅移除自身。
    const overlay = document.createElement('div');
    overlay.className = 'erp-modal oc-adj-modal';
    overlay.style.cssText = 'position:fixed;top:0;left:0;right:0;bottom:0;background:rgba(0,0,0,0.45);display:flex;align-items:center;justify-content:center;z-index:100000;padding-left:calc(var(--sb-w, 200px) + 4px);box-sizing:border-box;';
    overlay.innerHTML = '<div style="background:#fff;border-radius:8px;padding:20px;width:620px;max-width:calc(100vw - var(--sb-w, 200px) - 32px);max-height:88vh;overflow:auto;position:relative;">' +
      '<h3 style="margin:0 0 16px;color:#303133;">盘盈盘亏调整</h3>' + html + '</div>';
    document.body.appendChild(overlay);
    const modal = overlay;
    const closeAdj = () => { overlay.remove(); };
    overlay.addEventListener('click', (e) => { if (e.target === overlay) closeAdj(); });
    const $ = (id) => modal.querySelector('#' + id);
    let base = Number(book_available);
    const sIn = $('ocAdjSurplus'), dIn = $('ocAdjDeficit');
    const reasonSel = $('ocAdjReason'), reasonCustom = $('ocAdjReasonCustom');
    const preview = $('ocAdjPreview'), summary = $('ocAdjSummary');
    const verifyBox = $('ocAdjVerifyBox'), codeEl = $('ocAdjCode'), codeInput = $('ocAdjCodeInput');
    const errEl = $('ocAdjErr');
    let shownCode = '';

    // ① 两个输入框互斥：填一个自动清空另一个；盘亏时显示内联验证码
    sIn.oninput = () => { if (Number(sIn.value) > 0) { dIn.value = ''; refreshVerify(); } update(); };
    dIn.oninput = () => { if (Number(dIn.value) > 0) { sIn.value = ''; refreshVerify(); } update(); };
    reasonSel.onchange = () => {
      reasonCustom.style.display = reasonSel.value === '__custom__' ? 'block' : 'none';
      update();
    };
    reasonCustom.oninput = update;

    function refreshVerify() {
      const c = calc();
      if (c.type === 'deficit') {
        shownCode = String(Math.floor(1000 + Math.random() * 9000));
        codeEl.textContent = shownCode;
        codeInput.value = '';
        verifyBox.style.display = 'block';
      } else {
        verifyBox.style.display = 'none';
        shownCode = '';
      }
    }

    function calc() {
      const s = Math.max(0, parseInt(sIn.value, 10) || 0);
      const d = Math.max(0, parseInt(dIn.value, 10) || 0);
      return { type: s > 0 ? 'surplus' : (d > 0 ? 'deficit' : ''), qty: s > 0 ? s : d, after: base + s - d };
    }
    function update() {
      const c = calc();
      preview.textContent = c.after;
      preview.style.color = c.after < 0 ? '#f56c6c' : '#409eff';
      if (!c.type) {
        summary.innerHTML = '<span style="color:#909399;">请填写盘盈或盘亏数量（二选一），并选好原因。</span>';
        return;
      }
      const reason = reasonSel.value === '__custom__'
        ? (reasonCustom.value.trim() || '（未填写）') : reasonSel.value;
      const verb = c.type === 'surplus' ? '盘盈 +' + c.qty : '盘亏 −' + c.qty;
      const warn = c.after < 0 ? ' <b style="color:#f56c6c;">⚠️ 调整后为负，不允许提交！</b>' : '';
      summary.innerHTML = '即将提交：货物代码 <b>' + esc(product_code) + '</b>　' + verb +
        '　账面可用 <b>' + base + '</b> → <b style="color:#409eff;">' + c.after + '</b>　原因：' + esc(reason) + warn;
    }

    $('ocAdjCancel').onclick = closeAdj;
    $('ocAdjSubmit').onclick = async () => {
      errEl.textContent = '';
      const c = calc();
      if (!c.type) { errEl.textContent = '请填写盘盈或盘亏数量（二选一）'; return; }
      if (c.after < 0) { errEl.textContent = '盘亏不能大于当前账面可用'; return; }
      // ★ 选「其他（自定义）…」时，具体原因为必填
      let reason = reasonSel.value === '__custom__' ? reasonCustom.value.trim() : reasonSel.value;
      if (!reason) {
        errEl.textContent = reasonSel.value === '__custom__' ? '请填写具体原因（必填）' : '请填写调整原因';
        if (reasonSel.value === '__custom__') reasonCustom.focus();
        return;
      }
      // 盘亏：校验内联随机验证码（口令已移除）
      if (c.type === 'deficit') {
        if (!/^\d{4}$/.test(codeInput.value.trim()) || codeInput.value.trim() !== shownCode) {
          errEl.textContent = '验证码错误，请重新输入 4 位验证码'; codeInput.select(); return;
        }
      }
      try {
        const res = await window.API.post('/ocean-crab/adjustments', {
          product_code, product_name, adjust_type: c.type, qty: c.qty, reason,
        });
        toast('✅ 调整成功，账面可用 ' + res.book_available, 'success');
        closeAdj();
        // 盘盈/盘亏改变的是汇总表数据，必须重新拉 summary 并重建整个库存弹窗
        // （reloadInvList 只刷新明细表，汇总表的 盘盈/盘亏/可用 列会陈旧）
        await loadInventoryData({ status: invStatusFilter, keyword: invFilterCode, product_code: invSelectedCode, page: invPage });
        renderInventoryModal();
      } catch (e) {
        errEl.textContent = '调整失败：' + (e.message || e);
      }
    };
    // 回车键快捷提交
    [sIn, dIn, codeInput].forEach(inp => {
      inp.onkeydown = (e) => { if (e.key === 'Enter') $('ocAdjSubmit').click(); };
    });

    // ---------- 历史调整流水：加载 / 渲染 / 撤销 ----------
    async function loadFlowList() {
      const box = $('ocAdjFlowList');
      try {
        const res = await window.API.get('/ocean-crab/adjustments', { product_code });
        const rows = res.rows || [];
        if (!rows.length) {
          box.innerHTML = '<div style="color:#909399;font-size:12px;text-align:center;padding:14px;">该 SKU 暂无调整流水</div>';
          return;
        }
        box.innerHTML = '<table style="width:100%;border-collapse:collapse;font-size:12px;">' +
          '<thead><tr style="background:#f5f7fa;color:#606266;">' +
            '<th style="padding:6px 8px;text-align:left;">类型</th>' +
            '<th style="padding:6px 8px;text-align:center;">数量</th>' +
            '<th style="padding:6px 8px;text-align:left;">原因</th>' +
            '<th style="padding:6px 8px;text-align:left;">操作人</th>' +
            '<th style="padding:6px 8px;text-align:left;">时间</th>' +
            '<th style="padding:6px 8px;text-align:center;">操作</th>' +
          '</tr></thead><tbody>' +
          rows.map(r => {
            const isSurplus = r.adjust_type === 'surplus';
            return '<tr style="border-bottom:1px solid #f0f2f5;">' +
              '<td style="padding:6px 8px;color:' + (isSurplus ? '#67c23a' : '#f56c6c') + ';">' + (isSurplus ? '↑盘盈' : '↓盘亏') + '</td>' +
              '<td style="padding:6px 8px;text-align:center;font-weight:600;">' + (isSurplus ? '+' : '−') + r.qty + '</td>' +
              '<td style="padding:6px 8px;">' + esc(r.reason || '-') + '</td>' +
              '<td style="padding:6px 8px;color:#909399;">' + esc(r.operator || '-') + '</td>' +
              '<td style="padding:6px 8px;color:#909399;font-size:11px;">' + esc(r.created_at || '') + '</td>' +
              '<td style="padding:6px 8px;text-align:center;"><button class="st-btn small ghost oc-adj-del" data-id="' + r.id + '" style="color:#f56c6c;">撤销</button></td>' +
            '</tr>';
          }).join('') +
          '</tbody></table>';
        // 绑定撤销按钮
        box.querySelectorAll('.oc-adj-del').forEach(b => {
          b.onclick = () => {
            const rec = rows.find(r => r.id === Number(b.dataset.id));
            revokeAdjust(rec || { id: Number(b.dataset.id) });
          };
        });
      } catch (e) {
        box.innerHTML = '<div style="color:#f56c6c;font-size:12px;text-align:center;padding:14px;">加载流水失败：' + esc(e.message || e) + '</div>';
      }
    }

    // ★ 删除流水二次确认：随机 4 位数字验证码（自建高层级弹窗，避免被 .erp-modal 遮挡）
    function confirmRevoke(rec) {
      return new Promise((resolve) => {
        const code = String(Math.floor(1000 + Math.random() * 9000));
        const desc = rec && rec.adjust_type
          ? (rec.adjust_type === 'surplus' ? '盘盈 +' : '盘亏 −') + rec.qty + '（原因：' + esc(rec.reason || '-') + '）'
          : '这条调整流水';
        const ov = document.createElement('div');
        ov.className = 'oc-adj-revoke-modal';
        ov.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.5);display:flex;align-items:center;justify-content:center;z-index:100001;padding-left:calc(var(--sb-w, 200px) + 4px);box-sizing:border-box;';
        ov.innerHTML =
          '<div style="background:#fff;border-radius:8px;padding:20px;width:400px;max-width:94vw;box-shadow:0 12px 40px rgba(0,0,0,.3);">' +
            '<div style="font-size:15px;font-weight:600;color:#303133;margin-bottom:12px;">撤销流水 · 随机数字验证</div>' +
            '<p style="color:#606266;font-size:13px;line-height:1.7;margin:0 0 12px;">即将撤销：' + desc + '<br>撤销后账面可用将自动重算，请输入下方验证码确认。</p>' +
            '<div style="background:#fdf6ec;border:1px solid #faecd8;border-radius:4px;padding:14px;text-align:center;margin-bottom:14px;">' +
              '<div style="font-size:12px;color:#909399;margin-bottom:6px;">请输入下方 4 位验证码</div>' +
              '<div style="font-size:28px;font-weight:bold;letter-spacing:12px;color:#e6a23c;font-family:monospace;">' + code + '</div>' +
            '</div>' +
            '<input type="text" id="ocRvCode" maxlength="4" inputmode="numeric" placeholder="输入4位验证码" ' +
              'style="width:100%;padding:8px 10px;border:1px solid #dcdfe6;border-radius:4px;text-align:center;letter-spacing:4px;font-family:monospace;">' +
            '<div id="ocRvErr" style="color:#f56c6c;font-size:12px;min-height:16px;margin-top:6px;"></div>' +
            '<div style="display:flex;gap:8px;justify-content:flex-end;margin-top:8px;">' +
              '<button class="st-btn ghost" type="button" id="ocRvCancel">取消</button>' +
              '<button class="st-btn primary" type="button" id="ocRvOk">确认撤销</button>' +
            '</div>' +
          '</div>';
        document.body.appendChild(ov);
        const close = (v) => { ov.remove(); resolve(v); };
        ov.querySelector('#ocRvCancel').onclick = () => close(false);
        ov.addEventListener('click', (e) => { if (e.target === ov) close(false); });
        const input = ov.querySelector('#ocRvCode');
        const submit = () => {
          const v = (input.value || '').trim();
          if (!/^\d{4}$/.test(v)) { ov.querySelector('#ocRvErr').textContent = '请输入 4 位数字验证码'; return; }
          if (v !== code) { ov.querySelector('#ocRvErr').textContent = '验证码错误，请重新输入'; input.select(); return; }
          close(true);
        };
        ov.querySelector('#ocRvOk').onclick = submit;
        input.onkeydown = (e) => { if (e.key === 'Enter') submit(); };
        setTimeout(() => input.focus(), 0);
      });
    }

    async function revokeAdjust(rec) {
      const ok = await confirmRevoke(rec);
      if (!ok) return;
      try {
        const res = await window.API.del('/ocean-crab/adjustments/' + rec.id);
        toast('✅ 已撤销，账面可用 ' + res.book_available, 'success');
        // ★ 就地刷新汇总表数字（不重建库存弹窗，否则会连带销毁当前调整弹窗，
        //   无法连续撤销多条）。loadInventoryData 会刷新全局 invSummary。
        await loadInventoryData({ status: invStatusFilter, keyword: invFilterCode, product_code: invSelectedCode, page: invPage });
        // 同步弹窗内 base 及显示文字
        const s2 = (invSummary || []).find(x => x.product_code === product_code);
        if (s2) {
          base = Number(s2.book_available != null ? s2.book_available : s2.available);
          const baseEl = $('ocAdjBase'); if (baseEl) baseEl.textContent = base;
          const bdEl = $('ocAdjBreakdown');
          if (bdEl) bdEl.textContent = '（原可用 ' + s2.available + ' + 盘盈 ' + (s2.surplus||0) + ' − 盘亏 ' + (s2.deficit||0) + '）';
          update();
        }
        patchSummaryCells();
        await loadFlowList();
      } catch (e) {
        toast('❌ 撤销失败：' + (e.message || e), 'error');
      }
    }

    // 就地更新汇总表的 可用/盘盈/盘亏 三列（保持弹窗不关闭）
    function patchSummaryCells() {
      const table = document.querySelector('.erp-modal .crab-table[data-summary="1"]');
      if (!table) return;
      const s = (invSummary || []).find(x => x.product_code === product_code);
      if (!s) return;
      // 汇总表列顺序：0 radio / 1 序号 / 2 货物代码 / 3 总数 / 4 可用 / 5 盘盈 / 6 盘亏 / 7 已分配 / 8 已归档 / 9 名称 / 10 操作
      const row = Array.from(table.querySelectorAll('tbody tr')).find(tr => tr.getAttribute('data-code') === product_code);
      if (!row) return;
      const tds = row.querySelectorAll('td');
      const bookAvail = Number(s.book_available != null ? s.book_available : s.available);
      const surplus = Number(s.surplus || 0), deficit = Number(s.deficit || 0);
      if (tds[4]) { tds[4].textContent = bookAvail; tds[4].style.color = bookAvail > 0 ? '#67c23a' : '#f56c6c'; }
      if (tds[5]) tds[5].textContent = surplus > 0 ? '+' + surplus : '0';
      if (tds[6]) tds[6].textContent = deficit > 0 ? '−' + deficit : '0';
    }

    $('ocAdjReloadFlow').onclick = loadFlowList;
    loadFlowList();
    update();
    setTimeout(() => sIn.focus(), 0);
  }

  // 重新加载并渲染当前页（搜索 / 筛选 / 翻页共用）
  async function reloadInvList() {
    try {
      await loadInventoryData({
        status: invStatusFilter, keyword: invFilterCode, product_code: invSelectedCode,
        startDate: invDateRange && invDateRange.startDate, endDate: invDateRange && invDateRange.endDate,
        page: invPage,
      });
      renderInvList();
      // 更新汇总表 radio 的选中状态（不重建整个 modal body）
      const radios = document.querySelectorAll('[name="ocInvCodeSelect"]');
      radios.forEach(r => { r.checked = (r.value === invSelectedCode); });
    } catch (e) { toast('加载库存失败：' + (e.message || e), 'error'); }
  }

  // 下载卡号库存导入模板（表头与库存一致）
  async function downloadInventoryTemplate() {
    try {
      if (!window.ERP || typeof window.ERP.ensureXlsx !== 'function') throw new Error('Excel 组件未就绪，请刷新重试');
      await window.ERP.ensureXlsx();
      const XLSX = window.XLSX;
      // 表头 = 库存字段：卡号（溯源码）、货物代码、货物名称
      const aoa = [
        ['卡号', '货物代码', '货物名称'],
        ['示例：1234567890123456', '示例：2600845', '示例：海洋演义-蟹卡 1088型'],
      ];
      const ws = XLSX.utils.aoa_to_sheet(aoa);
      ws['!cols'] = [{ wch: 24 }, { wch: 16 }, { wch: 40 }];
      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, ws, '卡号库存');
      const d = new Date();
      const p = (n) => String(n).padStart(2, '0');
      const fname = '蟹卡卡号库存模板_' + d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '.xlsx';
      XLSX.writeFile(wb, fname);
      toast('✅ 已下载模板：' + fname, 'success');
    } catch (e) { toast('下载模板失败：' + (e.message || e), 'error'); }
  }

  let selectedInvIds = new Set();
  let invStatusFilter = 'available'; // available / archived / all

  function renderInvList() {
    const box = document.querySelector('#ocInvList');
    if (!box) return;

    // inventoryList 已经是后端按 status + keyword + pageSize 过滤并分页好的结果
    const list = inventoryList || [];

    if (!list.length) {
      const emptyTip = invStatusFilter === 'available' ? '暂无可用卡号'
        : invStatusFilter === 'archived' ? '暂无已归档卡号' : '暂无卡号明细';
      box.innerHTML = '<p class="st-empty">' + (invFilterCode ? '未找到匹配「' + esc(invFilterCode) + '」的卡号' : emptyTip) + '</p>';
      renderInvPager();
      return;
    }
    const head = [
      '<th style="width:30px;"><input type="checkbox" id="ocInvCheckAll"></th>',
      '<th>序号</th>', '<th>卡号（溯源码）</th>', '<th>货物代码</th>', '<th>货物名称</th>',
      '<th>状态</th>', '<th>入库时间</th>', '<th style="text-align:center;">操作</th>'
    ].join('');
    // 序号 = (当前页-1) * PAGE_SIZE + i + 1，这样翻页后序号连续递增
    const rows = list.map((r, i) => {
      const canEdit = r.status === 'available';
      const isArchivedOrAssigned = r.status === 'archived' || r.status === 'assigned';
      return '<tr>' +
        '<td style="text-align:center;"><input type="checkbox" class="oc-inv-check" data-id="' + r.id + '"' +
          (selectedInvIds.has(r.id) ? ' checked' : '') + (canEdit ? '' : ' disabled') + '></td>' +
        '<td style="color:#888;">' + ((invPage - 1) * invPageSize + i + 1) + '</td>' +
        '<td style="font-family:monospace;">' + esc(r.card_no) + '</td>' +
        '<td>' + esc(r.product_code) + '</td>' +
        '<td>' + esc(r.product_name) + '</td>' +
        '<td style="text-align:center;">' + statusBadge(r.status) + '</td>' +
        '<td style="font-size:12px;color:#888;">' + esc(r.created_at) + '</td>' +
        '<td style="text-align:center;white-space:nowrap;">' +
          (canEdit
            ? '<button class="st-btn small ghost oc-inv-edit" data-id="' + r.id + '">✏️ 编辑</button> ' +
              '<button class="st-btn small ghost oc-inv-del" data-id="' + r.id + '" style="color:#f56c6c;">🗑 删除</button>'
            : isArchivedOrAssigned
              ? '<button class="st-btn small ghost oc-inv-view" data-id="' + r.id + '">👁 查看</button>'
              : '<span style="color:#c0c4cc;font-size:12px;">不可操作</span>') +
        '</td>' +
      '</tr>';
    }).join('');

    box.innerHTML = '<div style="margin-bottom:8px;display:flex;gap:8px;align-items:center;">' +
        '<button id="ocInvBatchDel" class="st-btn" style="background:#f56c6c;border-color:#f56c6c;color:#fff;" type="button">🗑 批量删除</button>' +
        '<span style="color:#888;font-size:12px;">仅可操作「可用」状态的卡号；分配/归档后不可删改</span>' +
      '</div>' +
      '<table class="st-table crab-table" style="table-layout:auto; font-size:12px;"><thead><tr>' + head + '</tr></thead><tbody>' + rows + '</tbody></table>';

    // 全选 / 反选（只对可编辑行）
    const all = box.querySelector('#ocInvCheckAll');
    if (all) {
      all.onchange = () => {
        box.querySelectorAll('.oc-inv-check:not(:disabled)').forEach(c => {
          c.checked = all.checked;
          if (all.checked) selectedInvIds.add(Number(c.dataset.id));
          else selectedInvIds.delete(Number(c.dataset.id));
        });
      };
    }
    box.querySelectorAll('.oc-inv-check').forEach(c => {
      c.onchange = () => {
        const id = Number(c.dataset.id);
        if (c.checked) selectedInvIds.add(id); else selectedInvIds.delete(id);
      };
    });
    // 单行编辑 / 删除
    box.querySelectorAll('.oc-inv-edit').forEach(b => {
      b.onclick = () => editInvCard(Number(b.dataset.id));
    });
    box.querySelectorAll('.oc-inv-del').forEach(b => {
      b.onclick = () => deleteInvCards([Number(b.dataset.id)]);
    });
    box.querySelectorAll('.oc-inv-view').forEach(b => {
      b.onclick = () => viewInvCardDetail(Number(b.dataset.id));
    });
    // 批量删除
    const batchBtn = box.querySelector('#ocInvBatchDel');
    if (batchBtn) batchBtn.onclick = () => {
      if (selectedInvIds.size === 0) { toast('请先勾选要删除的卡号', 'warning'); return; }
      deleteInvCards([...selectedInvIds]);
    };

    // 渲染分页控件
    renderInvPager();
  }

  // 底部分页条（2026-11-29 分页标准化：统一公共分页组件）
  function renderInvPager() {
    const pager = document.querySelector('#ocInvPager');
    if (!pager) return;
    const totalPages = Math.max(1, Math.ceil(invTotal / invPageSize));
    ERP.renderPagination(pager, {
      page: invPage, pages: totalPages, total: invTotal, pageSize: invPageSize,
      onChange: async (p, size) => { invPage = p; if (size !== invPageSize) { invPageSize = size; invPage = 1; } await reloadInvList(); },
    });
  }

  async function editInvCard(id) {
    const r = inventoryList.find(x => x.id === id);
    if (!r) return;
    const newNo = prompt('修改卡号（溯源码）：', r.card_no);
    if (newNo == null) return;
    const newCode = prompt('修改货物代码：', r.product_code);
    if (newCode == null) return;
    const newName = prompt('修改货物名称：', r.product_name);
    if (newName == null) return;
    try {
      await window.API.put('/ocean-crab/inventory/' + id, {
        card_no: newNo.trim(), product_code: newCode.trim(), product_name: newName.trim(),
      });
      toast('✅ 已保存', 'success');
      await loadInventoryData();
      renderInventoryModal();
    } catch (e) { toast('编辑失败：' + (e.message || e), 'error'); }
  }

  async function deleteInvCards(ids) {
    if (!confirm(`确认删除选中的 ${ids.length} 条卡号？此操作不可恢复。`)) return;
    // ★ 高危删除：须输入确认口令，后端会再次强校验
    const pwd = await askOpPwd('删除卡号 · 口令确认');
    if (!pwd) return;
    try {
      const res = await window.API.post('/ocean-crab/inventory/batch-delete', { ids, opPassword: pwd });
      toast(`✅ 已删除 ${res.deleted} 条` + (res.skipped > 0 ? `，跳过 ${res.skipped} 条（已分配/归档）` : ''), 'success');
      selectedInvIds.clear();
      await loadInventoryData();
      renderInventoryModal();
    } catch (e) { toast('删除失败：' + (e.message || e), 'error'); }
  }

  // 查看已归档/已分配卡号的快递单号信息
  async function viewInvCardDetail(id) {
    try {
      const res = await window.API.get('/ocean-crab/inventory/' + id);
      const r = res.row;
      let html =
        '<div style="padding:4px 0 12px 0; border-bottom:1px solid #ebeef5; margin-bottom:12px;">' +
          '<b style="font-size:15px;">卡号详情</b> · <span style="color:#888;font-family:monospace;">' + esc(r.card_no) + '</span>' +
        '</div>';
      // 基础信息
      html +=
        '<div style="display:grid; grid-template-columns:110px 1fr; gap:8px 16px; margin-bottom:14px;">' +
          '<div style="color:#909399;">卡号（溯源码）</div><div style="font-family:monospace;">' + esc(r.card_no) + '</div>' +
          '<div style="color:#909399;">货物代码</div><div>' + esc(r.product_code) + '</div>' +
          '<div style="color:#909399;">货物名称</div><div>' + esc(r.product_name) + '</div>' +
          '<div style="color:#909399;">状态</div><div>' + statusBadge(r.status) + '</div>' +
          '<div style="color:#909399;">入库时间</div><div style="color:#888;">' + esc(r.created_at) + '</div>' +
        '</div>';
      // 关联订单（快递单号）
      if (r.order_id) {
        const carrierTag = r.carrier === 'SF' ? '(顺丰)' : '';
        html +=
          '<div style="background:#ecf5ff; border:1px solid #d9ecff; border-radius:4px; padding:12px; margin-bottom:12px;">' +
            '<b style="color:#409eff;">📦 关联订单 · 快递单号信息</b>' +
            '<div style="display:grid; grid-template-columns:110px 1fr; gap:8px 16px; margin-top:10px;">' +
              '<div style="color:#909399;">订单ID</div><div>' + r.order_id + '</div>' +
              (r.grid_order ? '<div style="color:#909399;">格子顺序</div><div>' + esc(r.grid_order) + '</div>' : '') +
              '<div style="color:#909399;">SO单号</div><div style="font-family:monospace;">' + esc(r.so_no) + '</div>' +
              '<div style="color:#909399;">承运商</div><div>' + esc(r.carrier) + ' ' + carrierTag + '</div>' +
              '<div style="color:#909399;">运单号（快递单号）</div><div style="font-family:monospace; font-weight:600; color:#409eff;">' + esc(r.tracking_no) + '</div>' +
              '<div style="color:#909399;">订单货物代码</div><div>' + esc(r.order_product_code) + '</div>' +
              '<div style="color:#909399;">订单货物名称</div><div>' + esc(r.order_product_name) + '</div>' +
            '</div>' +
          '</div>';
      } else {
        html += '<p style="color:#909399;font-size:13px;">此卡号尚未分配订单，无快递单号信息</p>';
      }
      openModal('📋 卡号详情', html, true);
    } catch (e) { toast('查看失败：' + (e.message || e), 'error'); }
  }

  function renderOrders() {
    const preview = document.querySelector('#ocPreview');
    const summary = document.querySelector('#ocSummary');
    const isPending = tab === 'pending';

    if (orders.length === 0) {
      preview.innerHTML = '<p class="st-empty">暂无数据' +
        (isPending ? '，请先点击「⬆ 导入订单 Excel」' : '') + '</p>';
      summary.textContent = '';
      return;
    }

    // 汇总
    const total = orders.length;
    const assignedOk = orders.filter(o => o.expected_qty === o.assigned_qty).length;
    const expectedSum = orders.reduce((s, o) => s + Number(o.expected_qty || 0), 0);
    const assignedSum = orders.reduce((s, o) => s + Number(o.assigned_qty || 0), 0);
    const tabLabel = isPending ? '待归档' : '已归档';
    summary.innerHTML = `📋 ${tabLabel}订单：共 ${total} 单 | 已分配完 <b>${assignedOk}</b> 单 | 预计 <b>${expectedSum}</b> 张 / 已分配 <b>${assignedSum}</b> 张`;

    // 表头（★ 修复：每个列名必须用 <th> 包裹，否则浏览器把裸文本挤成一行，表头不显示）
    const head = [];
    if (isPending) head.push('<th style="width:30px;"><input type="checkbox" id="ocCheckAll"></th>');
    ['格子顺序', 'SO单号', '客户单号', '承运商', '运单号', '货物代码', '货物名称', '预期数量', '已分配', '状态', '操作']
      .forEach(label => head.push('<th>' + label + '</th>'));

    const rows = orders.map(o => {
      const done = Number(o.expected_qty) === Number(o.assigned_qty);
      const cells = [];
      if (isPending) {
        cells.push('<td style="text-align:center;"><input type="checkbox" class="oc-row-check" data-id="' + o.id + '"' +
          (selectedOrders.has(o.id) ? ' checked' : '') + '></td>');
      }
      cells.push(
        '<td style="font-family:monospace; color:#409eff; font-weight:600;">' + esc(o.grid_order || '-') + '</td>',
        '<td style="font-family:monospace;">' + esc(o.so_no) + '</td>',
        // ★ 客户单号（销售/平台单号）：与回传数据导出的「客户单号」列同源 o.customer_no，空值显示 —
        '<td style="font-family:monospace;">' + (o.customer_no ? esc(o.customer_no) : '—') + '</td>',
        '<td>' + esc(o.carrier) + '</td>',
        '<td style="font-family:monospace;">' + esc(o.tracking_no) + '</td>',
        '<td>' + esc(o.product_code) + '</td>',
        '<td>' + esc(o.product_name) + '</td>',
        '<td style="text-align:center;">' + o.expected_qty + '</td>',
        '<td style="text-align:center;color:' + (done ? '#67c23a' : '#f56c6c') + ';">' + o.assigned_qty + '</td>',
        '<td style="text-align:center;">' +
          (o.archived ? '<span style="color:#909399;">已归档</span>'
            : done ? '<span style="color:#67c23a;">✅ 已分配</span>'
            : '<span style="color:#f56c6c;">⚠️ 待分配</span>') +
        '</td>',
        '<td style="text-align:center;"><button class="st-btn small ghost oc-view-btn" data-id="' + o.id + '">🔍 卡号</button></td>'
      );
      return '<tr data-id="' + o.id + '">' + cells.join('') + '</tr>';
    }).join('');

    preview.innerHTML = '<table class="st-table"><thead><tr>' +
      head.join('') +
      '</tr></thead><tbody>' + rows + '</tbody></table>';

    // 全选 / 行勾选
    if (isPending) {
      const all = preview.querySelector('#ocCheckAll');
      if (all) {
        all.onchange = () => {
          preview.querySelectorAll('.oc-row-check').forEach(c => {
            c.checked = all.checked;
            if (all.checked) selectedOrders.add(Number(c.dataset.id));
            else selectedOrders.delete(Number(c.dataset.id));
          });
        };
      }
      preview.querySelectorAll('.oc-row-check').forEach(c => {
        c.onchange = () => {
          const id = Number(c.dataset.id);
          if (c.checked) selectedOrders.add(id); else selectedOrders.delete(id);
        };
      });
    }

    // 查看卡号
    preview.querySelectorAll('.oc-view-btn').forEach(b => {
      b.onclick = () => viewOrderCards(Number(b.dataset.id));
    });
  }

  function statusBadge(s) {
    const map = {
      available: '<span style="color:#67c23a;">可用</span>',
      assigned:  '<span style="color:#e6a23c;">已分配</span>',
      archived:  '<span style="color:#909399;">已归档</span>',
    };
    return map[s] || esc(s);
  }

  // ============================================================================
  // 查看订单卡号
  // ============================================================================
  async function viewOrderCards(orderId) {
    try {
      const res = await window.API.get('/ocean-crab/orders/' + orderId);
      const { order, cards } = res;
      openModal(order.so_no + ' · 卡号详情',
        '<div style="margin-bottom:12px;">' +
          '<b>SO单号</b>：' + esc(order.so_no) + ' &nbsp;|&nbsp; ' +
          '<b>承运商</b>：' + esc(order.carrier) + ' &nbsp;|&nbsp; ' +
          '<b>运单号</b>：' + esc(order.tracking_no) + ' &nbsp;|&nbsp; ' +
          '<b>数量</b>：' + order.expected_qty + '（已分配 ' + order.assigned_qty + '）' +
        '</div>' +
        '<div style="font-family:monospace; line-height:1.8;">' +
          (cards.length > 0
            ? cards.map((c, i) => (i + 1) + '. ' + esc(c.card_no)).join('<br>')
            : '<span style="color:#999;">尚未分配卡号</span>') +
        '</div>'
      );
    } catch (e) {
      toast('加载失败：' + e.message, 'error');
    }
  }

  // ============================================================================
  // 归档记录弹窗
  // ============================================================================
  function todayStr() {
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
  }

  async function openArchiveModal() {
    // ★ 2026-11-30 重大升级：日期改用 DateRangePicker（与工时登记一致，日历标绿）
    //   默认选中今天；有归档数据的日期在日历里标绿（day-coverage 接口）
    const today = todayStr();
    let curRange = { startDate: today, endDate: today };
    let isAll = false;
    let drp = null;

    // reload：根据 curRange 拉归档列表并渲染
    async function reload() {
      try {
        const q = isAll ? {} : { startDate: curRange.startDate, endDate: curRange.endDate };
        const res = await window.API.get('/ocean-crab/archives', q);
        archiverList = res.rows || [];
      } catch (e) {
        console.error('[归档记录] reload 失败:', e);
        archiverList = [];
      }
      selectedArchiveIds.clear();
      const bodyBox = document.querySelector('#ocArcTableBox');
      if (!bodyBox) return;
      bodyBox.innerHTML = archiverList.length === 0
        ? '<p class="st-empty">暂无归档记录</p>'
        : '<table class="st-table" style="table-layout:auto; font-size:12px; white-space:nowrap;"><thead><tr>' +
            '<th style="width:30px;"><input type="checkbox" id="ocArcCheckAll"></th>' +
            '<th>归档名称</th><th style="text-align:center;">订单数</th><th style="text-align:center;">卡数</th>' +
            '<th>归档人</th><th>时间</th><th style="text-align:center;">操作</th>' +
          '</tr></thead><tbody>' +
          archiverList.map(a =>
            '<tr>' +
              '<td style="text-align:center;"><input type="checkbox" class="oc-arc-check" data-id="' + a.id + '"></td>' +
              '<td>' + esc(a.archive_name) + '</td>' +
              '<td style="text-align:center;">' + a.order_count + '</td>' +
              '<td style="text-align:center;">' + a.card_count + '</td>' +
              '<td>' + esc(a.operator) + '</td>' +
              '<td style="font-size:12px;color:#888;">' + esc(a.created_at) + '</td>' +
              '<td style="text-align:center;">' +
                '<button class="st-btn small ghost" data-act="wms" data-id="' + a.id + '">下载WMS</button> ' +
                '<button class="st-btn small ghost" data-act="detail" data-id="' + a.id + '">详情</button> ' +
                '<button class="st-btn small ghost" data-act="del" data-id="' + a.id + '" style="color:#f56c6c;">删除</button>' +
              '</td>' +
            '</tr>'
          ).join('') +
          '</tbody></table>';
      bodyBox.querySelectorAll('.oc-arc-check').forEach(c => {
        c.onchange = () => {
          const id = Number(c.dataset.id);
          if (c.checked) selectedArchiveIds.add(id); else selectedArchiveIds.delete(id);
        };
      });
      const checkAll = bodyBox.querySelector('#ocArcCheckAll');
      if (checkAll) checkAll.onchange = () => {
        bodyBox.querySelectorAll('.oc-arc-check').forEach(c => {
          c.checked = checkAll.checked;
          if (checkAll.checked) selectedArchiveIds.add(Number(c.dataset.id));
          else selectedArchiveIds.delete(Number(c.dataset.id));
        });
      };
      bodyBox.querySelectorAll('button[data-act]').forEach(b => {
        b.onclick = () => {
          const act = b.dataset.act;
          const id = Number(b.dataset.id);
          if (act === 'wms') downloadWms(id);
          else if (act === 'detail') viewArchiveDetail(id);
          else if (act === 'del') { deleteArchive(id); }
        };
      });
    }

    // 先建 modal（含 drpSlot + 空表格盒），再初始化组件 / reload
    const modal = openModal('📋 归档记录',
      '<div style="margin-bottom:12px; display:flex; gap:8px; align-items:center; flex-wrap:wrap;">' +
        '<label style="margin:0;">时间：</label>' +
        '<div id="ocArcDrpSlot" style="display:inline-block;"></div>' +
        '<button id="ocArcAll" class="st-btn ghost" type="button">全部</button>' +
        '<span style="flex:1;"></span>' +
        '<button id="ocArcExportReturn" class="st-btn primary" type="button" style="background:#67c23a;border-color:#67c23a;color:#fff;">📦 回传数据</button>' +
        '<button id="ocCloseModal" class="st-btn ghost">✕ 关闭</button>' +
      '</div>' +
      '<div id="ocArcTableBox" style="max-height:56vh; overflow:auto;"></div>',
      true
    );

    // ★ 修复日历被弹窗底部边界遮挡：
    //   .drp-panel 是向下绝对定位的浮层，父 box 的 overflow:auto 会裁剪它（z-index 无效）。
    //   归档弹窗改为 overflow:visible + min-height，表格自身仍独立滚动，浮层不再被切。
    modal.style.overflow = 'visible';
    modal.style.minHeight = 'min(600px, 86vh)';
    modal.style.maxHeight = '94vh';

    // DateRangePicker：mode=day，默认今天，日历标绿
    const slot = modal.querySelector('#ocArcDrpSlot');
    if (window.DateRangePicker && slot) {
      drp = new window.DateRangePicker({
        mount: slot,
        mode: 'day',
        startDate: today,
        endDate: today,
        // 有归档数据的日期标绿（组件按可见两个月区间拉取）
        coverageProvider: (range) => window.API.get('/ocean-crab/archives/day-coverage', {
          startDate: range.startDate,
          endDate: range.endDate,
        }),
        onChange: (v) => {
          isAll = false;
          curRange = { startDate: v.startDate, endDate: v.endDate };
          reload();
        },
      });
      // 日历浮层 z-index 提到表格 sticky 表头之上，确保完整可见
      const panel = slot.querySelector('.drp-panel');
      if (panel) panel.style.zIndex = '200';
    }

    await reload();

    // "全部"：清空日期筛选
    modal.querySelector('#ocArcAll').onclick = async () => {
      isAll = true;
      if (drp) drp.setValue({ startDate: '', endDate: '', mode: 'day' }, true);
      await reload();
    };
    // 回传数据导出：按当前筛选条件（日期范围或全部）
    modal.querySelector('#ocArcExportReturn').onclick = async () => {
      try {
        const p = new URLSearchParams();
        if (!isAll && curRange.startDate && curRange.endDate) {
          p.set('startDate', curRange.startDate);
          p.set('endDate', curRange.endDate);
        }
        // 后端 export-return-data 支持 startDate/endDate 或 date；这里传范围
        const url = '/ocean-crab/archives/export-return-data' + (p.toString() ? '?' + p.toString() : '');
        // ★ 文件名规范（2026-11-30）：YYYYMMDD-蟹卡.xlsx，日期取当前选中日期（全部时取今天）
        const datePart = (!isAll && curRange.startDate)
          ? String(curRange.startDate).replace(/-/g, '')
          : todayStr().replace(/-/g, '');
        const name = datePart + '-蟹卡.xlsx';
        toast('⏳ 正在导出回传数据...', 'info');
        await window.API.download(url, name, true);
        toast('✅ 导出完成', 'success');
      } catch (e) { toast('导出失败：' + (e.message || e), 'error'); }
    };
    modal.querySelector('#ocCloseModal').onclick = () => {
      if (drp && drp.destroy) drp.destroy();
      closeModal();
    };
  }

  // YYYYMMDDHHmm 格式化（当前本地时间，精确到分钟）
  function stampMinute() {
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    return String(d.getFullYear()) + p(d.getMonth() + 1) + p(d.getDate()) + p(d.getHours()) + p(d.getMinutes());
  }
  async function downloadWms(id) {
    // ★ 文件名规范（2026-11-30）：蟹卡-YYYYMMDDHHmm-{单量}单.xlsx，单量取归档批次真实订单数
    try {
      const arc = archiverList.find(a => Number(a.id) === Number(id));
      const orderCount = arc ? (arc.order_count || 0) : 0;
      const name = '蟹卡-' + stampMinute() + '-' + orderCount + '单.xlsx';
      // 第三参 skipStamp=true：名字已含 12 位时间戳，跳过 API.download 的自动加戳
      await window.API.download('/ocean-crab/archives/' + id + '/export-wms', name, true);
    } catch (e) { toast('导出 WMS 模板失败：' + e.message, 'error'); }
  }

  async function downloadReturn(ids) {
    try {
      await window.API.download('/ocean-crab/archives/export-return?ids=' + ids.join(','));
    } catch (e) { toast('导出失败：' + e.message, 'error'); }
  }

  async function deleteArchive(id) {
    // ★ 随机 4 位数字验证（防误触）：验证通过才删除归档（归档 + 订单 + 卡关联级联删除）
    const ok = window.ERP && typeof window.ERP.promptNumericCode === 'function'
      ? await window.ERP.promptNumericCode('删除归档 · 随机数字验证', '删除后订单和卡号库存将恢复，不可撤销。请输入下方随机验证码确认。')
      : confirm('删除归档后订单和卡号库存将恢复，不可撤销。确定继续吗？');
    if (!ok) return;
    try {
      await window.API.del('/ocean-crab/archives/' + id);
      toast('已删除', 'success');
      closeModal();
      openArchiveModal();
    } catch (e) { toast('删除失败：' + e.message, 'error'); }
  }

  async function viewArchiveDetail(id) {
    try {
      const res = await window.API.get('/ocean-crab/archives/' + id);
      const { archive, orders } = res;
      const html =
        '<div style="margin-bottom:12px; padding:8px; background:#f5f7fa; border-radius:4px;">' +
          '<b>' + esc(archive.archive_name) + '</b> | ' + archive.order_count + '单 / ' + archive.card_count + '张卡 | ' +
          '归档人：' + esc(archive.operator) + ' | ' + esc(archive.created_at) +
        '</div>' +
        '<div style="max-height:70vh; overflow:auto;">' +
          '<table class="st-table" style="table-layout:auto; font-size:12px; white-space:nowrap;"><thead><tr>' +
            '<th>SO单号</th><th>承运商</th><th>运单号</th><th style="text-align:center;">数量</th><th>分配卡号</th>' +
          '</tr></thead><tbody>' +
          orders.map(o =>
            '<tr>' +
              '<td style="font-family:monospace;">' + esc(o.so_no) + '</td>' +
              '<td>' + esc(o.carrier) + '</td>' +
              '<td style="font-family:monospace;">' + esc(o.tracking_no) + '</td>' +
              '<td style="text-align:center;">' + o.expected_qty + '</td>' +
              '<td style="font-family:monospace; font-size:12px;">' + esc(o.cards || '') + '</td>' +
            '</tr>'
          ).join('') +
          '</tbody></table>' +
        '</div>';
      openModal('归档详情', html, true);
      // 注入关闭按钮
      const closeBtn = document.createElement('button');
      closeBtn.className = 'st-btn ghost';
      closeBtn.textContent = '✕ 关闭';
      closeBtn.style.cssText = 'position:absolute; top:10px; right:10px;';
      closeBtn.onclick = closeModal;
      const modalBox = document.querySelector('.erp-modal > div');
      if (modalBox) modalBox.appendChild(closeBtn);
    } catch (e) { toast('加载失败：' + e.message, 'error'); }
  }

  // ============================================================================
  // 通用弹窗
  // ============================================================================
  function openModal(title, bodyHtml, wide) {
    closeModal();
    const m = document.createElement('div');
    m.className = 'erp-modal';
    // ★ 与全局 .modal-overlay 对齐：左侧 padding 给 sidebar(200px) 让位，
    //   弹窗中心在"内容区"而非整屏，不占左侧菜单栏。box-sizing 让 padding 计入宽度。
    m.style.cssText = 'position:fixed; top:0; left:0; right:0; bottom:0; background:rgba(0,0,0,0.4); display:flex; align-items:center; justify-content:center; z-index:99999; padding-left: calc(var(--sb-w, 200px) + 4px); box-sizing: border-box;';
    // wide=true：宽表弹窗，自适应内容大小（max-width 不越内容区）；普通弹窗固定 780px
    const contentW = 'calc(100vw - var(--sb-w, 200px) - 32px)';
    const boxStyle = wide
      ? 'background:#fff; border-radius:8px; padding:16px; max-width:' + contentW + '; width:fit-content; min-width:min(800px,' + contentW + '); max-height:94vh; overflow:auto; position:relative; font-size:12px;'
      : 'background:#fff; border-radius:8px; padding:20px; max-width:min(780px,' + contentW + '); width:780px; max-height:85vh; overflow:auto; position:relative;';
    m.innerHTML = '<div style="' + boxStyle + '">' +
      '<h3 style="margin:0 0 16px; color:#303133;">' + esc(title) + '</h3>' +
      bodyHtml +
    '</div>';
    document.body.appendChild(m);
    m.addEventListener('click', (e) => { if (e.target === m) closeModal(); });
    return m.querySelector('div');
  }
  function closeModal() {
    document.querySelectorAll('.erp-modal').forEach(el => el.remove());
  }

})();
