// ============================================================================
//  盘点归档独立列表页 · v200
//  ----------------------------------------------------------------------------
//  四个新需求：① 数据来源列 + 筛选；② 盘点方式列；③ 日期范围（默认最近7天，有数据日期标绿）；
//  ④ 分页（20/30/50/100/200/500，默认20）。
// ============================================================================

(function () {
  const PAGE = 'stocktake_archive';
  const API_BASE = '/stocktakes';

  let host = null;
  let archives = [];
  let total = 0;
  let filter = { startDate: '', endDate: '', owner: '', source: '' };
  let page = 0;         // 当前页（从 0 起）
  let pageSize = 20;
  let returnFocus = null; // ★ 2026-11-28：从详情「返回录入」携带的上下文（本次访问内用于定位/高亮）
  let drp = null;         // 日期范围选择器（按日；有数据日期标绿）

  // ★ 2026-12-02：默认最近 7 天（含今天），与工时汇总「最近7天」口径一致
  function defaultRange() {
    // 无本地时间工具时自算，避开 util.iso() 的 UTC 偏移（toISOString 会把本地日期错后一天）
    const pad = (x) => String(x).padStart(2, '0');
    const fmt = (d) => d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
    const t = new Date();
    return { startDate: fmt(new Date(t.getFullYear(), t.getMonth(), t.getDate() - 6)), endDate: fmt(t) };
  }

  function esc(s) {
    if (typeof window !== 'undefined' && window.ERP && window.ERP.escapeHtml) return window.ERP.escapeHtml(s);
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  function toast(msg, kind) {
    if (typeof ERP !== 'undefined' && ERP.toast) ERP.toast(msg, kind || 'info');
    else alert(msg);
  }
  // ★ 2026-11-27：录入状态 → 徽章（红/黄/绿）
  function statusBadge(s) {
    if (s === 'complete') return '<span class="st-status st-status-ok">全部录入</span>';
    if (s === 'partial') return '<span class="st-status st-status-warn">部分录入</span>';
    return '<span class="st-status st-status-err">未录入</span>';
  }

  function filterBar() {
    const opts = '<option value="">全部</option>' +
      '<option value="bests"' + (filter.source === 'bests' ? ' selected' : '') + '>百世WMS</option>' +
      '<option value="wdt"' + (filter.source === 'wdt' ? ' selected' : '') + '>旺店通WMS</option>';
    return '<div class="st-arch-filter">' +
      '<label>日期范围：<span id="stArchDrpSlot"></span></label>' +
      '<label>客户名称：<input type="text" id="stArchOwner" value="' + esc(filter.owner) + '" placeholder="按货主/客户名称筛选" style="width:160px;"></label>' +
      '<label>来源：<select id="stArchSource">' + opts + '</select></label>' +
      '<button id="stArchFilterBtn" class="st-btn small" type="button">🔍 筛选</button>' +
      '<button id="stArchFilterReset" class="st-btn small ghost" type="button">重置</button>' +
    '</div>';
  }

  // 日期范围选择器：固定按日（只按日查询）；有归档数据的日期在日历里标绿
  function initDateRange() {
    const slot = host && host.querySelector('#stArchDrpSlot');
    if (!slot || !window.DateRangePicker) return;
    if (drp && drp.destroy) { drp.destroy(); drp = null; }
    drp = new window.DateRangePicker({
      mount: slot,
      mode: 'day',
      startDate: filter.startDate,
      endDate: filter.endDate,
      coverageProvider: (range) => API.get(API_BASE + '/archives/day-coverage', {
        startDate: range.startDate,
        endDate: range.endDate,
      }),
      onChange: (v) => {
        filter.startDate = v.startDate;
        filter.endDate = v.endDate;
        page = 0;
        loadArchives();
      },
    });
    // 用户要求「只按日查询」：隐藏维度下拉，禁止切到按周/按月
    const sel = slot.querySelector('.drp-mode');
    if (sel) sel.style.display = 'none';
  }

  function paginationBar() {
    // 2026-11-29 分页标准化：占位容器，事件渲染在 bind() 里由公共组件接管
    return '<div class="st-arch-pager" id="stArchPager"></div>';
  }

  function archiveTable() {
    if (!archives.length && total === 0) {
      return filterBar() + '<p class="st-empty">暂无盘点结果（可调整筛选条件）。</p>';
    }
    // ★ 2026-11-28：从详情「返回录入」时携带的上下文——定位/高亮刚才操作的批次
    const focusId = returnFocus ? Number(returnFocus.archive_id) : 0;
    const trs = archives.map((a) =>
      '<tr' + (focusId && Number(a.archive_id) === focusId ? ' class="st-focus-row" data-focus="1"' : '') + '>' +
      '<td>' + esc(a.archive_time || '') + '</td>' +
      '<td>' + esc(a.owner_name || a.archive_name) + '</td>' +
      '<td>' + esc(a.source_label || (a.source === 'wdt' ? '旺店通WMS' : '百世WMS')) + '</td>' +
      '<td>' + esc(a.mode_label || (a.stocktake_mode === 'goods' ? '货品盘点' : '库位盘点')) + '</td>' +
      '<td>' + esc(a.stocktotal) + '</td>' +
      '<td>' + esc(a.avail_total) + '</td>' +
      '<td>' + esc(a.created_by || '') + '</td>' +
      // ★ 2026-11-28：录入人（报告创建人；未录入为空）
      '<td>' + (a.entry_by ? esc(a.entry_by) : '<span style="color:#9ca3af;">—</span>') + '</td>' +
      '<td>' + statusBadge(a.entry_status) + '</td>' +
      '<td class="st-remark-cell" title="' + esc(a.remark || '点击填写备注') + '">' +
        (a.remark ? esc(a.remark) : '<span style="color:#9ca3af;">—</span>') +
      '</td>' +
      '<td>' +
        '<button class="st-link st-view" data-id="' + a.archive_id + '">查看</button>' +
        // ★ 2026-11-28：已有录入结果且非录入人（超管除外）→ 不显示「录入盘点结果」按钮
        (a.can_entry !== false
          ? ' <button class="st-link st-entry" data-id="' + a.archive_id + '">录入盘点结果</button>'
          : ' <span class="st-link-disabled" title="仅录入人本人或超级管理员可继续编辑">录入盘点结果</span>') +
        ' <button class="st-link st-arch-export" data-id="' + a.archive_id + '">导出</button>' +
        ' <button class="st-link st-remark" data-id="' + a.archive_id + '">备注</button>' +
        (a.can_delete ? ' <button class="st-link st-del" data-id="' + a.archive_id + '">删除</button>' : '') +
      '</td></tr>').join('');
    return filterBar() +
      '<table class="st-table"><thead><tr>' +
      ['时间', '货主名称', '数据来源', '盘点方式', '库存数量', '可用库存数量', '归档人', '录入人', '状态', '备注', '操作'].map((h) => '<th>' + h + '</th>').join('') +
      '</tr></thead><tbody>' + trs + '</tbody></table>' +
      paginationBar();
  }

  async function loadArchives() {
    try {
      const params = {
        startDate: filter.startDate || '',
        endDate: filter.endDate || '',
        owner_name: filter.owner || '',
        source: filter.source || '',
        limit: pageSize,
        offset: page * pageSize,
      };
      const r = await API.get(API_BASE, params);
      archives = (r && r.data) || [];
      total = (r && r.total) || 0;
    } catch (e) {
      archives = []; total = 0;
      if (window.ERP && ERP.toast) ERP.toast('归档加载失败：' + (e.message || e), 'error');
    }
    // ★ 2026-11-28：从详情「返回录入」——若目标归档不在当前筛选结果里，单独拉取并置顶，确保一定能看到
    await pinReturnFocus();
    if (host) host.innerHTML = '<div class="st-archives">' + archiveTable() + '</div>';
    bind();
    initDateRange();
    // 滚动到高亮行
    const focusEl = host && host.querySelector('tr[data-focus="1"]');
    if (focusEl && typeof focusEl.scrollIntoView === 'function') {
      try { focusEl.scrollIntoView({ block: 'center' }); } catch (e) { focusEl.scrollIntoView(); }
    }
  }

  // ★ 2026-11-28：把「返回录入」携带的归档置顶显示（即使被当前日期/来源筛选排除）
  async function pinReturnFocus() {
    if (!returnFocus) return;
    const fid = Number(returnFocus.archive_id);
    if (!fid) return;
    const inList = archives.some((a) => Number(a.archive_id) === fid);
    if (inList) return;
    try {
      const one = await API.get(API_BASE + '/' + fid);
      if (one && one.data && one.data.archive_id) {
        archives.unshift(one.data); // 置顶
        total += 0;
      }
    } catch (e) { /* 拉取失败不影响列表 */ }
  }

  function bind() {
    if (!host) return;
    // 筛选（日期由 DateRangePicker 的 onChange 直接生效，这里只处理客户/来源）
    const fbtn = host.querySelector('#stArchFilterBtn');
    if (fbtn) fbtn.onclick = () => {
      filter.owner  = (host.querySelector('#stArchOwner') && host.querySelector('#stArchOwner').value.trim()) || '';
      const srcSel = host.querySelector('#stArchSource');
      filter.source = srcSel ? srcSel.value : '';
      page = 0;
      loadArchives();
    };
    const rbtn = host.querySelector('#stArchFilterReset');
    if (rbtn) rbtn.onclick = () => {
      const def = defaultRange();
      filter = { startDate: def.startDate, endDate: def.endDate, owner: '', source: '' };
      page = 0; pageSize = 20;
      loadArchives();
    };
    const ownerInp = host.querySelector('#stArchOwner');
    if (ownerInp && fbtn) ownerInp.onkeydown = (e) => { if (e.key === 'Enter') fbtn.click(); };

    // 分页（2026-11-29 分页标准化：公共组件；内部 page 从 0 起 → 组件用 1 起）
    const pagerHost = host.querySelector('#stArchPager');
    if (pagerHost) {
      ERP.renderPagination(pagerHost, {
        page: page + 1, pages: Math.max(1, Math.ceil(total / pageSize)), total, pageSize,
        onChange: (p, size) => {
          page = p - 1;
          if (size !== pageSize) { pageSize = size; page = 0; }
          loadArchives();
        },
      });
    }

    // 操作
    host.querySelectorAll('.st-view').forEach((el) => el.onclick = () => openDetail(Number(el.dataset.id), 'view'));
    host.querySelectorAll('.st-entry').forEach((el) => el.onclick = () => openDetail(Number(el.dataset.id), 'entry'));
    host.querySelectorAll('.st-arch-export').forEach((el) => el.onclick = () => exportArchive(Number(el.dataset.id)));
    host.querySelectorAll('.st-remark').forEach((el) => el.onclick = () => openRemark(Number(el.dataset.id)));
    host.querySelectorAll('.st-del').forEach((el) => el.onclick = () => delArchive(Number(el.dataset.id)));
  }

  function openDetail(id, mode) {
    if (typeof ERP === 'undefined' || !ERP.tabs) { toast('详情页需 ERP 环境', 'error'); return; }
    const DETAIL_PAGE = 'stocktake_detail';
    if (typeof ERP.tabs.open === 'function') ERP.tabs.open(DETAIL_PAGE);
    if (typeof ERP._go === 'function') ERP._go(DETAIL_PAGE);
    setTimeout(() => {
      if (typeof window !== 'undefined' && window.ERP_STOCKTAKE_DETAIL_RELOAD) {
        window.ERP_STOCKTAKE_DETAIL_RELOAD(id, mode);
      }
    }, 100);
  }

  async function exportArchive(id) {
    try {
      // ★ 修复 404：后端导出路由是 GET /report/:reportId/export（见 src/routes/stocktakes.js:439），
      //   需要 report_id 而非 archive_id；原代码拼成 /<archiveId>/report/export，段顺序也反了。
      //   正确做法与主页面 stocktake.js:exportArchive 一致：先按 archive_id 取报告列表，
      //   取最新一份的 report_id 再导出（/:id/reports 已按 report_id DESC 排序）。
      const rr = await API.get(API_BASE + '/' + id + '/reports');
      const reports = (rr && rr.data) || [];
      if (!reports.length) { toast('该归档尚未录入盘点，请先「录入盘点结果」生成报告', 'error'); return; }
      const rid = reports[0].report_id;
      const r = await API.get(API_BASE + '/' + id);
      const a = r.data || {};
      const name = a.archive_name || a.owner_name || '盘点归档';
      const url = API_BASE + '/report/' + rid + '/export';
      if (typeof API !== 'undefined' && API.download) {
        await API.download(url, name + '.xlsx');
      } else {
        const w = window.open(url, '_blank');
        if (!w) toast('请允许弹窗后再试', 'error');
      }
    } catch (e) { toast('导出失败：' + e.message, 'error'); }
  }

  function openRemark(id) {
    const a = archives.find((x) => String(x.archive_id) === String(id)) || {};
    const v = prompt('填写归档备注：', a.remark || '');
    if (v === null) return;
    API.put(API_BASE + '/' + id + '/remark', { remark: v })
      .then(() => { toast('备注已更新', 'success'); loadArchives(); })
      .catch((e) => toast('更新失败：' + e.message, 'error'));
  }

  async function delArchive(id) {
    const ok = window.ERP && ERP.promptNumericCode
      ? await ERP.promptNumericCode('删除归档 · 随机数字验证', '此操作不可恢复，请输入下方随机验证码确认删除。')
      : confirm('确定删除这条归档记录吗？此操作不可恢复。');
    if (!ok) return;
    try {
      await API.del(API_BASE + '/' + id);
      toast('已删除', 'success');
      await loadArchives();
    } catch (e) { toast('删除失败：' + e.message, 'error'); }
  }

  // keep-alive：每次打开归档记录都重新拉取（可能刚归档/刚删除）
  // ★ 2026-11-28：消费详情「返回录入」携带的上下文并（重新）加载列表
  //   供首次 mount 与 keep-alive 缓存标签的 reload hook 共用
  function reloadWithFocus() {
    if (typeof window !== 'undefined' && window.__STOCKTAKE_RETURN_FOCUS__) {
      returnFocus = window.__STOCKTAKE_RETURN_FOCUS__;
      window.__STOCKTAKE_RETURN_FOCUS__ = null; // 消费一次
      page = 0;
    }
    if (!filter.startDate && !filter.endDate) {
      const def = defaultRange();
      filter.startDate = def.startDate;
      filter.endDate = def.endDate;
    }
    loadArchives();
  }

  const mount = function (pageHost) {
    host = pageHost;
    reloadWithFocus();
  };

  // keep-alive：缓存标签重新打开时由「返回录入」按钮显式调用（首次 mount 不重复消费）
  if (typeof window !== 'undefined') window.ERP_STOCKTAKE_ARCHIVE_RELOAD = reloadWithFocus;

  if (typeof window !== 'undefined') {
    window.ERP_PAGES = window.ERP_PAGES || {};
    window.ERP_PAGES[PAGE] = mount;
  }
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = function () { return mount; };
  }
})();
