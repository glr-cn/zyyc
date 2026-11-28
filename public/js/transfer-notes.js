// 调拨单（单据 → 调拨单）：在线表格，登记仓内调拨（出库货主/单号 ↔ 入库货主/单号）
// ★ 货主关联「基础资料 → 仓储客户」（datalist 关键字搜索，指定货主置顶）；
// ★ 保存=归档（当前未归档视图不再显示，与工时管理一致）；修改=撤回重新编辑；
// ★ 日期范围查询（日/月）；8s 轮询实时同步；行级权限：仅填写人本人 + 超管可改删。
(function () {
  const PAGE = 'transfer_note';
  const POLL_MS = 8000;

  // ★ 置顶货主（用户指定，线上 customers.company_name 精确匹配；其余货主排后面）
  const PRIORITY_OWNERS = [
    '佐雍西玛直销厂直渠道', '佐雍西玛',
    '西子电商', '铭晟云仓',
    '华尊（临沂）电子商务有限公司', '青岛爱淘者电子商务有限公司', '青岛鑫盛向荣商贸有限公司',
    '文多多文化传媒（临沂）有限公司',
  ];

  function esc(s) {
    if (typeof window !== 'undefined' && window.ERP && window.ERP.esc) return window.ERP.esc(s);
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => (
      { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
    ));
  }
  function toast(msg) {
    if (window.ERP && typeof window.ERP.toast === 'function') window.ERP.toast(msg);
    else alert(msg);
  }
  function today() {
    const d = new Date();
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  }

  function createPage() {
    let host = null;
    let rows = [];
    let customers = [];       // 货主列表（已按置顶排序）
    let pollTimer = null;
    let pendingRefresh = false;
    let saving = new Set();
    let drp = null;
    const state = { q: '', status: 'pending', dateFrom: '', dateTo: '', dateMode: 'day' };

    // ★ 防御：helper 自动去掉 # 前缀，避免 ##id 非法选择器（历史 bug）
    const $ = (id) => host ? host.querySelector('#' + String(id).replace(/^#+/, '')) : null;

    const FIELDS = [
      { key: 'transfer_date', label: '日期', type: 'date', width: '125px', required: true },
      { key: 'out_owner', label: '出库货主', type: 'owner', width: '180px', required: true },
      { key: 'out_no', label: '出库单号', width: '170px', required: true },
      { key: 'in_owner', label: '入库货主', type: 'owner', width: '180px', required: true },
      { key: 'in_no', label: '入库单号', width: '170px', required: true },
      { key: 'pieces', label: '件数', width: '80px' }, // 选填
    ];

    function signature(list) {
      return JSON.stringify(list.map((r) => [
        r.transfer_id, r.transfer_date, r.out_owner, r.out_no, r.in_owner, r.in_no, r.pieces,
        r.filled_by, r.status, r.submitter, r.updated_at,
      ]));
    }
    function queryString() {
      const p = new URLSearchParams({ status: state.status });
      if (state.q) p.set('q', state.q);
      if (state.dateFrom) p.set('dateFrom', state.dateFrom);
      if (state.dateTo) p.set('dateTo', state.dateTo);
      return p.toString();
    }

    async function loadCustomers() {
      try {
        // ★ excludeDeleted=1：已删除货主不参与关联；历史归档行存的是文本快照，照常展示不受影响。
        const r = await API.get('/customers/options?customer_type=' + encodeURIComponent('仓储客户') + '&excludeDeleted=1');
        const all = (r.data || []).map((c) => ({ id: c.customer_id, name: c.owner_name || c.company_name, status: c.status }));
        // 置顶：按 PRIORITY_OWNERS 顺序；其余排后（保持接口原顺序）
        const idx = (name) => PRIORITY_OWNERS.indexOf(name);
        all.sort((a, b) => {
          const ia = idx(a.name), ib = idx(b.name);
          if (ia >= 0 && ib >= 0) return ia - ib;
          if (ia >= 0) return -1;
          if (ib >= 0) return 1;
          return 0;
        });
        customers = all;
      } catch (e) { customers = []; }
    }

    function datalistHtml() {
      const opts = customers.map((c) => {
        const suffix = c.status === '已删除' ? ' (已删除)' : c.status === '停用' ? ' (已停用)' : '';
        return '<option value="' + esc(c.name) + '" data-cid="' + c.id + '" label="' + esc(c.name + suffix) + '"></option>';
      }).join('');
      return '<datalist id="tnOwners">' + opts + '</datalist>';
    }

    async function load(silent) {
      try {
        const r = await API.get('/transfer-notes?' + queryString());
        rows = r.data || [];
        render();
        pendingRefresh = false;
      } catch (e) {
        if (!silent) {
          host.innerHTML = '<div class="empty">加载失败：' + esc(e.message) +
            ' <a href="#" id="tnRetry">重试</a></div>';
          const rt = $('tnRetry');
          if (rt) rt.onclick = (ev) => { ev.preventDefault(); load(); };
        }
      }
    }

    async function poll() {
      if (!host || !host.isConnected) return;
      const editing = host.querySelector('.tn-input:focus');
      try {
        const r = await API.get('/transfer-notes/poll?' + queryString());
        const fresh = r.data || [];
        if (signature(fresh) === signature(rows)) return;
        if (editing) { pendingRefresh = true; showPending(); return; }
        rows = fresh;
        render();
        toast('调拨单已更新（其他人的填写已同步）');
      } catch (e) { /* 轮询失败静默 */ }
    }

    function showPending() {
      let bar = $('tnPending');
      if (!bar) {
        bar = document.createElement('div');
        bar.id = 'tnPending';
        bar.className = 'tn-pending';
        bar.textContent = '有新数据更新，完成当前编辑后自动显示';
        host.insertBefore(bar, host.firstChild);
      }
      bar.style.display = 'block';
    }
    function hidePending() {
      const bar = $('tnPending');
      if (bar) bar.style.display = 'none';
    }

    function isEditable(r) {
      return r.can_modify && r.status !== 'archived';
    }
    function cellHtml(r, f) {
      const v = r[f.key] == null ? '' : r[f.key];
      if (isEditable(r)) {
        if (f.type === 'owner') {
          return '<input class="tn-input tn-owner" list="tnOwners" data-id="' + r.transfer_id +
            '" data-key="' + f.key + '" type="text" value="' + esc(v) +
            '" placeholder="' + (f.required ? '* 输入货主' : '输入关键字搜索货主') + '" autocomplete="off">' +
            (f.required && !v ? '<span class="tn-req">*</span>' : '');
        }
        return '<input class="tn-input" data-id="' + r.transfer_id + '" data-key="' + f.key +
          '" type="' + (f.type || 'text') + '" value="' + esc(v) + '" ' +
          (f.type === 'date' ? '' : 'placeholder="' + (f.required ? '* 必填' : (f.key === 'pieces' ? '选填' : '—')) + '"') + '>' +
          (f.required && !v ? '<span class="tn-req">*</span>' : '');
      }
      return '<span class="tn-ro">' + (v ? esc(v) : '<span class="muted">—</span>') + '</span>';
    }

    function rowOps(r) {
      const id = r.transfer_id;
      // ★ 按「每行自己的状态」判断操作，而非当前选中的视图状态——
      //   「全部」视图里已归档行也必须显示「修改(撤回)」而不是「保存」。
      if (r.status === 'archived') {
        // 已归档行：修改=撤回重新编辑（归档人/填写人/超管）；删除（填写人/超管）
        const me = window.ERP_USER || {};
        const myName = me.display_name || me.username || '';
        const canWithdraw = r.can_modify || (myName && r.submitter === myName);
        let h = canWithdraw
          ? '<button class="tn-edit" data-id="' + id + '" title="撤回该行，回到未归档重新编辑">修改</button>'
          : '<span class="muted" title="仅归档人、填写人或超级管理员可撤回">只读</span>';
        if (r.can_modify) h += ' <button class="tn-del" data-id="' + id + '">删除</button>';
        return h;
      }
      // 未归档行：保存归档 + 删除（仅填写人/超管）
      if (r.can_modify) {
        return '<button class="tn-save" data-id="' + id + '" title="保存并归档，归档后从本页消失">保存</button>' +
          ' <button class="tn-del" data-id="' + id + '">删除</button>';
      }
      return '<span class="muted" title="仅填写人本人或超级管理员可操作">只读</span>';
    }

    function render() {
      hidePending();
      const cols = FIELDS.map((f) => '<col style="width:' + f.width + '">').join('') +
        '<col style="width:90px"><col style="width:80px"><col style="width:150px">';
      const thead = FIELDS.map((f) => '<th>' + esc(f.label) + (f.required ? ' <span class="tn-req">*</span>' : '') + '</th>').join('') +
        '<th>填写人</th><th>状态</th><th>操作</th>';
      const tbody = rows.length ? rows.map((r) => {
        const archived = r.status === 'archived';
        return '<tr data-id="' + r.transfer_id + '">' +
          FIELDS.map((f) => '<td>' + cellHtml(r, f) + '</td>').join('') +
          '<td>' + esc(r.filled_by || '—') + '</td>' +
          '<td>' + (archived
            ? '<span class="tn-st-arch">已归档</span><br><span class="muted tn-st-by">' + esc(r.submitter || '') + (r.submit_time ? ' · ' + esc(r.submit_time) : '') + '</span>'
            : '<span class="tn-st-pend">未归档</span>') + '</td>' +
          '<td class="ops">' + rowOps(r) + '</td></tr>';
      }).join('') : '<tr><td colspan="' + (FIELDS.length + 3) + '" class="empty">暂无记录，点「+ 新增行」开始登记</td></tr>';

      host.innerHTML =
        '<div class="tn-bar">' +
          '<span class="tn-desc">仓内调拨登记 · 货主关联仓储客户（关键字搜索，常用货主置顶）· 有权限的行可直接编辑，保存后归档</span>' +
          '<span class="tn-actions">' +
            '<button id="tnAdd" class="primary">+ 新增行</button>' +
            '<button id="tnTpl">下载模板</button>' +
            '<button id="tnImport">导入 Excel</button>' +
            '<input type="file" id="tnImportFile" accept=".xlsx,.xls" hidden>' +
            '<button id="tnExport">导出 Excel</button>' +
            '<button id="tnRefresh">刷新</button>' +
          '</span>' +
        '</div>' +
        '<div class="toolbar tn-toolbar">' +
          '<label class="tn-status-label">状态 <select id="tnStatus">' +
            '<option value="pending"' + (state.status === 'pending' ? ' selected' : '') + '>未归档</option>' +
            '<option value="archived"' + (state.status === 'archived' ? ' selected' : '') + '>已归档</option>' +
            '<option value="all"' + (state.status === 'all' ? ' selected' : '') + '>全部</option>' +
          '</select></label>' +
          '<span id="tnDrpSlot"></span>' +
          '<input id="tnQ" placeholder="搜索货主 / 单号" value="' + esc(state.q) + '">' +
          '<button id="tnQry" class="primary">查询</button>' +
          '<button id="tnReset">重置</button>' +
        '</div>' +
        datalistHtml() +
        '<div class="tn-table-wrap"><table class="grid tn-table">' +
          '<colgroup>' + cols + '</colgroup>' +
          '<thead><tr>' + thead + '</tr></thead>' +
          '<tbody id="tnBody">' + tbody + '</tbody>' +
        '</table></div>';

      bindEvents();
    }

    function bindEvents() {
      host.querySelectorAll('.tn-input').forEach((inp) => {
        inp.addEventListener('change', () => saveField(inp));
        inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') inp.blur(); });
      });
      host.querySelectorAll('.tn-del').forEach((btn) => { btn.onclick = () => doDelete(btn.dataset.id); });
      host.querySelectorAll('.tn-save').forEach((btn) => { btn.onclick = () => doSubmit(btn.dataset.id); });
      host.querySelectorAll('.tn-edit').forEach((btn) => { btn.onclick = () => doWithdraw(btn.dataset.id); });
      $('tnAdd').onclick = addRow;
      $('tnTpl').onclick = () => {
        API.download('/transfer-notes/template', '调拨单导入模板.xlsx').catch((e) => toast('下载模板失败：' + e.message));
      };
      $('tnImport').onclick = () => { $('tnImportFile').click(); };
      $('tnImportFile').onchange = () => {
        const f = $('tnImportFile').files && $('tnImportFile').files[0];
        if (!f) return;
        doImport(f);
        $('tnImportFile').value = '';
      };
      $('tnExport').onclick = () => {
        API.download('/transfer-notes/export?' + queryString(), '调拨单.xlsx').catch((e) => toast(e.message));
      };
      $('tnRefresh').onclick = () => load();
      $('tnStatus').onchange = (e) => { state.status = e.target.value; load(); };
      $('tnQry').onclick = doQuery;
      $('tnQ').onkeydown = (e) => { if (e.key === 'Enter') doQuery(); };
      $('tnReset').onclick = () => {
        state.q = '';
        if (drp && drp.setValue) drp.setValue({ mode: state.dateMode, startDate: '', endDate: '' }, true);
        state.dateFrom = ''; state.dateTo = '';
        load();
      };
      initDateRange();
    }

    function doQuery() {
      state.q = $('tnQ').value.trim();
      if (drp) { const v = drp.getValue(); state.dateFrom = v.startDate; state.dateTo = v.endDate; state.dateMode = v.mode || state.dateMode; }
      load();
    }
    function initDateRange() {
      const slot = $('tnDrpSlot');
      if (!slot || !window.DateRangePicker) return;
      if (drp && drp.destroy) drp.destroy();
      drp = new window.DateRangePicker({
        mount: slot, mode: state.dateMode, startDate: state.dateFrom, endDate: state.dateTo,
        onChange: (v) => { state.dateFrom = v.startDate; state.dateTo = v.endDate; state.dateMode = v.mode || state.dateMode; },
      });
    }

    // 字段失焦自动保存（仅未归档有权限行）
    async function saveField(inp) {
      const id = inp.dataset.id;
      const key = inp.dataset.key;
      const row = rows.find((r) => String(r.transfer_id) === String(id));
      if (!row || !isEditable(row)) return;
      const val = inp.value.trim();
      if (String(row[key] || '') === val) return;
      const ck = id + key;
      if (saving.has(ck)) return;
      saving.add(ck);
      inp.disabled = true;
      try {
        const body = {};
        FIELDS.forEach((f) => { body[f.key] = row[f.key] || ''; });
        body[key] = val;
        const res = await API.put('/transfer-notes/' + id, body);
        if (res && res.data) Object.assign(row, res.data);
        toast('已保存');
      } catch (e) {
        toast('保存失败：' + e.message);
        inp.value = row[key] || '';
      } finally {
        saving.delete(ck);
        inp.disabled = false;
        if (pendingRefresh && !host.querySelector('.tn-input:focus')) load(true);
      }
    }

    async function addRow() {
      try {
        const res = await API.post('/transfer-notes', { transfer_date: today() });
        rows.unshift(res.data);
        render();
        const first = host.querySelector('.tn-input[data-key="out_owner"]');
        if (first) first.focus();
        toast('已新增一行，填写后点「保存」归档');
      } catch (e) { toast('新增失败：' + e.message); }
    }

    // 保存归档：先确保当前行所有字段已落库（读 DOM 最新值 PUT），再 POST submit
    async function doSubmit(id) {
      const tr = host.querySelector('tr[data-id="' + id + '"]');
      const row = rows.find((r) => String(r.transfer_id) === String(id));
      if (!row || !tr) return;
      if (!confirm('确认保存并归档这条调拨记录？归档后将从当前未归档页面消失。')) return;
      try {
        // 收集 DOM 最新值（含尚未 change 的输入）
        const body = {};
        FIELDS.forEach((f) => {
          const inp = tr.querySelector('.tn-input[data-key="' + f.key + '"]');
          const val = inp ? inp.value.trim() : (row[f.key] || '');
          body[f.key] = val;
        });
        // ★ 前端必填校验：日期/出库货主/出库单号/入库货主/入库单号（件数选填）
        const miss = FIELDS.filter((f) => f.required && !body[f.key]);
        if (miss.length) {
          toast('请填写必填项：' + miss.map((f) => f.label).join('、'));
          return;
        }
        await API.put('/transfer-notes/' + id, body);
        await API.post('/transfer-notes/' + id + '/submit', {});
        toast('已保存并归档');
        load();
      } catch (e) { toast('保存归档失败：' + e.message); }
    }

    async function doWithdraw(id) {
      if (!confirm('确认撤回该行？撤回后回到「未归档」可重新编辑。')) return;
      try {
        await API.post('/transfer-notes/' + id + '/withdraw', {});
        toast('已撤回，现在可以直接编辑了');
        // 保持当前视图（未归档视图下撤回行会继续显示；已归档视图下撤回行会消失——符合预期）
        load();
      } catch (e) { toast('撤回失败：' + e.message); }
    }

    async function doDelete(id) {
      if (!confirm('确认删除这条调拨记录？')) return;
      try {
        await API.del('/transfer-notes/' + id);
        rows = rows.filter((r) => String(r.transfer_id) !== String(id));
        render();
        toast('已删除');
      } catch (e) { toast('删除失败：' + e.message); }
    }

    // Excel 批量导入：FormData POST /transfer-notes/import → 返回 {success, created, failed, failures}
    // 用 API.upload 自动带 token + sharecode + 统一 401 处理；导入期间 setBusy 防偶发 401 弹阻塞式 confirm
    async function doImport(file) {
      const fd = new FormData();
      fd.append('file', file);
      API.setBusy(true);
      try {
        const data = await API.upload('/transfer-notes/import', fd);
        const msg = `导入完成：成功 ${data.created || data.success || 0} 条` + (data.failed ? `，失败 ${data.failed} 条` : '');
        if (data.failed && data.failures && data.failures.length) {
          const detail = data.failures.slice(0, 10).map((f) => '第 ' + f.row + ' 行：' + f.reason).join('\n');
          alert(msg + '\n\n失败明细（前 10 条）：\n' + detail + (data.failures.length > 10 ? '\n...（另有 ' + (data.failures.length - 10) + ' 条未显示）' : ''));
        } else {
          toast(msg);
        }
        load();
      } catch (e) { toast('导入失败：' + e.message); }
      finally { API.setBusy(false); }
    }

    function startPoll() { stopPoll(); pollTimer = setInterval(poll, POLL_MS); }
    function stopPoll() { if (pollTimer) { clearInterval(pollTimer); pollTimer = null; } }

    return function mount(pageHost) {
      host = pageHost;
      Promise.all([loadCustomers(), load()]).then(() => { startPoll(); });
      const mo = new MutationObserver(() => {
        if (!host.isConnected || host.style.display === 'none') stopPoll();
        else if (host.style.display === 'block') startPoll();
      });
      mo.observe(host, { attributes: true, attributeFilter: ['style'] });
    };
  }

  window.ERP_PAGES = window.ERP_PAGES || {};
  window.ERP_PAGES[PAGE] = createPage();
})();
