/* ============================================================
   面单异常 — 三角色协作实时表格（客服/仓库/退货）
   业务唯一键：快递单号（幂等）；Excel 式操作：筛选/排序/冻结表头/列宽/复制粘贴/批量编辑/导出/8s轮询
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

  // ---------- 本地弹窗（与蟹卡一致：给 sidebar 让位，不占左侧菜单） ----------
  function openModal(title, bodyHtml) {
    closeModal();
    const m = document.createElement('div');
    m.className = 'erp-modal';
    m.style.cssText = 'position:fixed;top:0;left:0;right:0;bottom:0;background:rgba(0,0,0,0.4);display:flex;align-items:center;justify-content:center;z-index:99999;padding-left:calc(var(--sb-w, 200px) + 4px);box-sizing:border-box;';
    const contentW = 'calc(100vw - var(--sb-w, 200px) - 32px)';
    m.innerHTML = '<div style="background:#fff;border-radius:8px;padding:20px;max-width:min(640px,' + contentW + ');width:640px;max-height:85vh;overflow:auto;position:relative;">' +
      '<h3 style="margin:0 0 16px;color:#303133;">' + esc(title) + '</h3>' + bodyHtml + '</div>';
    document.body.appendChild(m);
    m.addEventListener('click', (e) => { if (e.target === m) closeModal(); });
    return m.querySelector('div');
  }
  function closeModal() {
    document.querySelectorAll('.erp-modal').forEach(el => el.remove());
  }

  // ---------- 角色字段权限矩阵 ----------
  const ROLE_FIELDS = {
    客服: ['ship_time', 'customer', 'warehouse', 'carrier', 'status', 'sign_time', 'sign_status', 'remark'],
    仓库: ['customer', 'warehouse', 'carrier', 'inbound_no', 'status', 'remark', 'pending_wh'],
    退货: ['return_reg_no', 'return_sign_status', 'sign_time', 'remark'],
  };
  const COLS = [
    { key: 'ship_time', label: '发货时间', w: 150 },
    { key: 'customer', label: '客户', w: 130 },
    { key: 'warehouse', label: '仓库', w: 110 },
    { key: 'carrier', label: '快递公司', w: 110 },
    { key: 'waybill_no', label: '快递单号', w: 180 },
    { key: 'inbound_no', label: '入库单号', w: 150 },
    { key: 'status', label: '当前状态', w: 120 },
    { key: 'return_reg_no', label: '退件登记号', w: 150 },
    { key: 'sign_status', label: '退件签收状态', w: 130 },
    { key: 'sign_time', label: '签收时间', w: 150 },
    { key: 'remark', label: '备注', w: 200 },
    { key: 'updated_at', label: '更新时间', w: 150 },
    { key: 'operator', label: '操作人', w: 100 },
  ];
  const STATUS_OPTIONS = ['仓内拦截', '已入库', '已揽收', '出仓拦截中', '客户正常签收', '拦截失败', '退件签收'];
  const LS_KEY = 'waybill_exception_colwidths';

  // ---------- 全局状态 ----------
  let role = '客服';
  let rows = [];
  let selected = new Set();       // 勾选的行 id
  let selCell = null;             // 当前选中单元格 {id, key}
  let keyword = '', statusFilter = '';
  let sortCol = 'updated_at', sortOrder = 'DESC';
  let page = 1, pageSize = 50, total = 0;
  let colWidths = loadWidths();
  let pollSince = '', pollTimer = null, editing = false;
  let hostEl = null;

  function loadWidths() {
    try { return JSON.parse(localStorage.getItem(LS_KEY) || '{}'); } catch (e) { return {}; }
  }
  function saveWidths() {
    try { localStorage.setItem(LS_KEY, JSON.stringify(colWidths)); } catch (e) { /* ignore */ }
  }
  function editable(key) { return (ROLE_FIELDS[role] || []).includes(key); }

  // ============================================================================
  // 挂载入口
  // ============================================================================
  window.ERP_PAGES = window.ERP_PAGES || {};
  window.ERP_PAGES[PAGE] = function mount(host) {
    hostEl = host;
    host.innerHTML = renderShell();
    bindShell(host);
    loadData();
    startPolling();
  };

  function renderShell() {
    return (
      '<div class="st-page" style="padding:12px;">' +
        '<div style="display:flex;align-items:center;gap:10px;margin-bottom:10px;flex-wrap:wrap;">' +
          '<h2 style="margin:0;font-size:18px;">📋 面单异常</h2>' +
          '<span style="color:#909399;font-size:12px;">业务唯一键：快递单号 · 数据实时合并 · 8秒自动刷新</span>' +
          '<span style="flex:1;"></span>' +
          '<span id="weLiveDot" title="实时连接" style="width:8px;height:8px;border-radius:50%;background:#67c23a;display:inline-block;"></span>' +
        '</div>' +
        // 角色 Tab
        '<div style="display:flex;gap:6px;margin-bottom:10px;border-bottom:2px solid #e4e7ed;">' +
          ['客服', '仓库', '退货'].map(r =>
            '<button class="we-role-tab st-btn' + (r === role ? ' primary' : ' ghost') + '" data-role="' + r + '" type="button" ' +
            'style="border-radius:0;border-bottom:2px solid ' + (r === role ? '#409eff' : 'transparent') + ';">' + r + '视图</button>'
          ).join('') +
        '</div>' +
        // 工具栏
        '<div style="display:flex;gap:8px;align-items:center;margin-bottom:10px;flex-wrap:wrap;">' +
          '<button id="weImport" class="st-btn primary" type="button">⬆ 导入Excel（客服）</button>' +
          '<label class="st-btn ghost st-file-btn" style="cursor:pointer;">📥 下载模板' +
            '<input type="file" id="weImportFile" accept=".xlsx,.xls" style="display:none;"></label>' +
          '<span style="width:10px;"></span>' +
          '<button id="weWhEntry" class="st-btn ghost" type="button" style="background:#ecf5ff;border-color:#b3d8ff;color:#409eff;">🏭 仓库录入拦截单</button>' +
          '<button id="weReturnReg" class="st-btn ghost" type="button" style="background:#fdf6ec;border-color:#f5dab1;color:#e6a23c;">↩ 退货登记</button>' +
          '<span style="flex:1;"></span>' +
          '<input type="text" id="weKeyword" class="st-input" placeholder="搜索单号/客户/仓库/入库单号" value="' + esc(keyword) + '" style="width:220px;padding:5px 8px;">' +
          '<select id="weStatus" class="st-input" style="width:130px;padding:5px;">' +
            '<option value="">全部状态</option>' +
            STATUS_OPTIONS.map(s => '<option value="' + s + '"' + (s === statusFilter ? ' selected' : '') + '>' + s + '</option>').join('') +
          '</select>' +
          '<button id="weSearch" class="st-btn" type="button">🔍 查询</button>' +
          '<button id="weExport" class="st-btn ghost" type="button" style="background:#e1f3d8;border-color:#a3d977;color:#529b2e;">⬇ 导出Excel</button>' +
        '</div>' +
        // 批量编辑工具条
        '<div id="weBatchBar" style="display:none;gap:8px;align-items:center;margin-bottom:10px;padding:8px 12px;background:#f4f4f5;border-radius:4px;">' +
          '<span id="weSelCount" style="font-weight:500;color:#409eff;">已选 0 条</span>' +
          '<span style="color:#606266;font-size:12px;">批量设置：</span>' +
          '<input type="text" id="weBatchValue" class="st-input" placeholder="输入新值" style="width:180px;padding:5px;">' +
          '<select id="weBatchField" class="st-input" style="width:150px;padding:5px;">' +
            (ROLE_FIELDS[role] || []).map(k => {
              const col = COLS.find(c => c.key === k);
              return '<option value="' + k + '">' + (col ? col.label : k) + '</option>';
            }).join('') +
          '</select>' +
          '<button id="weBatchApply" class="st-btn primary" type="button">应用</button>' +
          '<button id="weBatchClear" class="st-btn ghost" type="button">取消选择</button>' +
        '</div>' +
        // 表格容器（sticky 冻结表头 + 横向滚动）
        '<div id="weTableBox" style="overflow:auto;max-height:calc(100vh - 300px);border:1px solid #ebeef5;border-radius:4px;background:#fff;"></div>' +
        // 分页
        '<div id="wePager" style="margin-top:10px;display:flex;gap:12px;align-items:center;justify-content:center;"></div>' +
      '</div>'
    );
  }

  // ============================================================================
  // 表格渲染
  // ============================================================================
  function renderTable() {
    const box = hostEl.querySelector('#weTableBox');
    if (!box) return;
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
    const body = rows.map(r => {
      const sel = selected.has(r.id);
      return '<tr data-id="' + r.id + '" style="background:' + (sel ? '#ecf5ff' : '') + ';">' +
        '<td style="position:sticky;left:0;z-index:2;background:' + (sel ? '#ecf5ff' : '#fff') + ';"><input type="checkbox" class="we-check" data-id="' + r.id + '"' + (sel ? ' checked' : '') + '></td>' +
        COLS.map(c => {
          let v = r[c.key] == null ? '' : String(r[c.key]);
          if (c.key === 'status') {
            const color = { '仓内拦截': '#e6a23c', '已入库': '#67c23a', '已揽收': '#409eff', '出仓拦截中': '#f56c6c', '客户正常签收': '#67c23a', '拦截失败': '#f56c6c', '退件签收': '#909399' }[v] || '#606266';
            v = '<span style="color:' + color + ';font-weight:500;">' + esc(v) + '</span>';
          } else if (c.key === 'sign_status' && v.includes('签收')) {
            v = '<span style="color:#67c23a;">' + esc(v) + '</span>';
          } else {
            v = esc(v);
          }
          const isSel = selCell && selCell.id === r.id && selCell.key === c.key;
          const ed = editable(c.key);
          let cellCls = 'we-cell' + (ed ? ' we-editable' : ' we-readonly') + (isSel ? ' we-selected' : '');
          return '<td class="' + cellCls + '" data-id="' + r.id + '" data-key="' + c.key + '" ' +
            'style="max-width:' + (colWidths[c.key] || c.w) + 'px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;' +
            (ed ? 'background:#fffdf0;' : '') + (isSel ? 'outline:2px solid #409eff;outline-offset:-2px;' : '') + '">' +
            v + (ed ? '' : '') + '</td>';
        }).join('') + '</tr>';
    }).join('');
    box.innerHTML = '<table class="st-table" style="border-collapse:collapse;width:max-content;min-width:100%;font-size:12px;">' + head + '<tbody>' +
      (body || '<tr><td colspan="' + (COLS.length + 1) + '" style="text-align:center;padding:40px;color:#909399;">暂无数据</td></tr>') +
      '</tbody></table>';
    box.scrollTop = scrollTop; box.scrollLeft = scrollLeft;
    renderPager();
    bindTable(box);
  }

  function renderPager() {
    const pages = Math.max(1, Math.ceil(total / pageSize));
    const el = hostEl.querySelector('#wePager');
    if (!el) return;
    el.innerHTML =
      '<button class="st-btn ghost" id="wePrev" type="button"' + (page <= 1 ? ' disabled' : '') + '>上一页</button>' +
      '<span>第 ' + page + ' / ' + pages + ' 页 · 共 ' + total + ' 条</span>' +
      '<button class="st-btn ghost" id="weNext" type="button"' + (page >= pages ? ' disabled' : '') + '>下一页</button>' +
      '<select id="wePageSize" class="st-input" style="padding:4px;">' +
        [20, 50, 100, 200, 500].map(n => '<option value="' + n + '"' + (n === pageSize ? ' selected' : '') + '>' + n + ' 条/页</option>').join('') +
      '</select>';
    el.querySelector('#wePrev').onclick = () => { if (page > 1) { page--; loadData(); } };
    el.querySelector('#weNext').onclick = () => { if (page < pages) { page++; loadData(); } };
    el.querySelector('#wePageSize').onchange = (e) => { pageSize = Number(e.target.value); page = 1; loadData(); };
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
      const res = await window.API.get('/waybill-exception/list?' + p.toString());
      rows = res.rows || []; total = res.total || 0;
      renderTable();
      updateBatchBar();
    } catch (e) { toast('加载失败：' + (e.message || e), 'error'); }
  }

  // ============================================================================
  // 事件绑定
  // ============================================================================
  function bindShell(host) {
    // 角色 Tab
    host.querySelectorAll('.we-role-tab').forEach(b => {
      b.onclick = () => {
        role = b.dataset.role; page = 1; selCell = null; selected.clear();
        host.querySelectorAll('.we-role-tab').forEach(x => {
          const active = x.dataset.role === role;
          x.className = 'we-role-tab st-btn ' + (active ? 'primary' : 'ghost');
          x.style.borderBottom = '2px solid ' + (active ? '#409eff' : 'transparent');
        });
        // 重建批量字段下拉
        const sel = host.querySelector('#weBatchField');
        if (sel) sel.innerHTML = (ROLE_FIELDS[role] || []).map(k => {
          const col = COLS.find(c => c.key === k);
          return '<option value="' + k + '">' + (col ? col.label : k) + '</option>';
        }).join('');
        loadData();
      };
    });
    host.querySelector('#weImport').onclick = () => host.querySelector('#weImportFile').click();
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
    host.querySelector('#weWhEntry').onclick = openWhEntry;
    host.querySelector('#weReturnReg').onclick = openReturnReg;
    host.querySelector('#weSearch').onclick = () => { keyword = host.querySelector('#weKeyword').value.trim(); statusFilter = host.querySelector('#weStatus').value; page = 1; loadData(); };
    host.querySelector('#weKeyword').onkeydown = (e) => { if (e.key === 'Enter') host.querySelector('#weSearch').click(); };
    host.querySelector('#weExport').onclick = async () => {
      try {
        const p = new URLSearchParams();
        if (keyword) p.set('keyword', keyword);
        if (statusFilter) p.set('status', statusFilter);
        if (role === '客服') p.set('role', 'cs');
        toast('⏳ 导出中...', 'info');
        await window.API.download('/waybill-exception/export' + (p.toString() ? '?' + p.toString() : ''));
        toast('✅ 导出完成', 'success');
      } catch (e) { toast('导出失败：' + (e.message || e), 'error'); }
    };
    host.querySelector('#weBatchApply').onclick = applyBatch;
    host.querySelector('#weBatchClear').onclick = () => { selected.clear(); selCell = null; renderTable(); };
  }

  function bindTable(box) {
    // 全选
    const all = box.querySelector('#weCheckAll');
    if (all) all.onchange = () => {
      rows.forEach(r => { if (all.checked) selected.add(r.id); else selected.delete(r.id); });
      renderTable(); updateBatchBar();
    };
    // 行勾选
    box.querySelectorAll('.we-check').forEach(c => {
      c.onchange = () => {
        const id = Number(c.dataset.id);
        if (c.checked) selected.add(id); else selected.delete(id);
        renderTable(); updateBatchBar();
      };
    });
    // 表头排序
    box.querySelectorAll('.we-th').forEach(th => {
      th.onclick = (e) => {
        if (e.target.classList.contains('we-resize')) return;
        const key = th.dataset.key;
        if (sortCol === key) sortOrder = sortOrder === 'ASC' ? 'DESC' : 'ASC';
        else { sortCol = key; sortOrder = 'ASC'; }
        page = 1; loadData();
      };
    });
    // 列宽拖拽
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
    // 单元格点击选中
    box.querySelectorAll('.we-cell').forEach(cell => {
      cell.onclick = () => {
        box.querySelectorAll('.we-cell').forEach(c => c.classList.remove('we-selected'));
        cell.classList.add('we-selected');
        selCell = { id: Number(cell.dataset.id), key: cell.dataset.key };
      };
      // 双击编辑（可编辑字段）
      cell.ondblclick = () => {
        if (!editable(cell.dataset.key)) return;
        inlineEdit(cell);
      };
    });
    // Excel 式复制/粘贴
    box.oncopy = (e) => {
      if (!selCell) return;
      const r = rows.find(x => x.id === selCell.id);
      if (!r) return;
      e.clipboardData.setData('text/plain', String(r[selCell.key] == null ? '' : r[selCell.key]));
      e.preventDefault();
    };
    box.onpaste = async (e) => {
      if (!selCell) return;
      if (!editable(selCell.key)) { toast('该字段当前角色只读，无法粘贴', 'warning'); return; }
      const text = e.clipboardData.getData('text/plain');
      if (!text) return;
      e.preventDefault();
      await applyCellEdit(selCell.id, selCell.key, text.split('\n')[0].trim());
    };
  }

  // ---------- 单元格编辑 ----------
  function inlineEdit(cell) {
    const key = cell.dataset.key, id = Number(cell.dataset.id);
    const r = rows.find(x => x.id === id);
    if (!r) return;
    const col = COLS.find(c => c.key === key);
    let input;
    if (key === 'status' || key === 'sign_status') {
      input = document.createElement('select');
      const opts = key === 'status' ? STATUS_OPTIONS : ['待签收', '已签收', '拒收'];
      opts.forEach(o => {
        const op = document.createElement('option'); op.value = o; op.textContent = o;
        if (o === String(r[key] || '')) op.selected = true;
        input.appendChild(op);
      });
    } else {
      input = document.createElement('input');
      input.type = 'text'; input.value = String(r[key] == null ? '' : r[key]);
    }
    input.className = 'st-input';
    input.style.cssText = 'width:100%;padding:2px 4px;';
    cell.innerHTML = ''; cell.appendChild(input);
    input.focus(); if (input.select) input.select();
    const commit = async () => {
      await applyCellEdit(id, key, input.value);
    };
    input.onblur = commit;
    input.onkeydown = (ev) => {
      if (ev.key === 'Enter') { ev.preventDefault(); input.blur(); }
      if (ev.key === 'Escape') { input.value = String(r[key] == null ? '' : r[key]); input.blur(); }
    };
  }

  async function applyCellEdit(id, key, value) {
    editing = true;
    try {
      await window.API.put('/waybill-exception/' + id, { _role: role, [key]: value });
      const r = rows.find(x => x.id === id);
      if (r) r[key] = value;
      renderTable();
      toast('已保存', 'success');
    } catch (e) { toast('保存失败：' + (e.message || e), 'error'); }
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
      const r = await window.API.post('/waybill-exception/batch-update', {
        ids: Array.from(selected), fields: { [field]: value }, role,
      });
      toast('✅ 批量更新 ' + r.changed + ' 条', 'success');
      selected.clear(); loadData();
    } catch (e) { toast('批量更新失败：' + (e.message || e), 'error'); }
    finally { editing = false; }
  }

  // ---------- 弹窗：仓库录入 ----------
  function openWhEntry() {
    const html =
      '<div style="display:flex;flex-direction:column;gap:10px;padding:4px;">' +
        '<label>快递单号 *<input id="weInNo" class="st-input" style="width:100%;margin-top:4px;" placeholder="揽收时剔除的拦截单号"></label>' +
        '<div style="display:flex;gap:10px;">' +
          '<label style="flex:1;">客户<input id="weInCust" class="st-input" style="width:100%;margin-top:4px;"></label>' +
          '<label style="flex:1;">仓库<input id="weInWh" class="st-input" style="width:100%;margin-top:4px;"></label>' +
        '</div>' +
        '<div style="display:flex;gap:10px;">' +
          '<label style="flex:1;">快递公司<input id="weInCarrier" class="st-input" style="width:100%;margin-top:4px;"></label>' +
          '<label style="flex:1;">ASN入库单号<input id="weInBound" class="st-input" style="width:100%;margin-top:4px;" placeholder="可留空，后续登记"></label>' +
        '</div>' +
        '<label>备注<input id="weInRemark" class="st-input" style="width:100%;margin-top:4px;"></label>' +
        '<div style="text-align:right;margin-top:6px;">' +
          '<button id="weInCancel" class="st-btn ghost" type="button">取消</button> ' +
          '<button id="weInSave" class="st-btn primary" type="button">保存</button>' +
        '</div>' +
      '</div>';
    const modal = openModal('仓库录入 · 拦截单号', html);
    modal.querySelector('#weInCancel').onclick = closeModal;
    modal.querySelector('#weInSave').onclick = async () => {
      const no = modal.querySelector('#weInNo').value.trim();
      if (!no) { toast('请填写快递单号', 'warning'); return; }
      try {
        await window.API.post('/waybill-exception/warehouse-entry', {
          waybill_no: no, customer: modal.querySelector('#weInCust').value.trim(),
          warehouse: modal.querySelector('#weInWh').value.trim(), carrier: modal.querySelector('#weInCarrier').value.trim(),
          inbound_no: modal.querySelector('#weInBound').value.trim(), remark: modal.querySelector('#weInRemark').value.trim(),
        });
        closeModal(); toast('✅ 录入成功', 'success'); loadData();
      } catch (e) { toast('录入失败：' + (e.message || e), 'error'); }
    };
  }

  // ---------- 弹窗：退货登记 ----------
  function openReturnReg() {
    const html =
      '<div style="display:flex;flex-direction:column;gap:10px;padding:4px;">' +
        '<div style="color:#e6a23c;font-size:12px;">退货登记必须关联「出仓拦截中」的快递单号</div>' +
        '<label>关联快递单号 *<input id="weRtNo" class="st-input" style="width:100%;margin-top:4px;"></label>' +
        '<div style="display:flex;gap:10px;">' +
          '<label style="flex:1;">退件签收状态<select id="weRtStatus" class="st-input" style="width:100%;margin-top:4px;">' +
            '<option>待签收</option><option>已签收</option><option>拒收</option></select></label>' +
          '<label style="flex:1;">签收时间<input id="weRtTime" class="st-input" style="width:100%;margin-top:4px;" placeholder="YYYY-MM-DD"></label>' +
        '</div>' +
        '<label>备注<input id="weRtRemark" class="st-input" style="width:100%;margin-top:4px;"></label>' +
        '<div style="text-align:right;margin-top:6px;">' +
          '<button id="weRtCancel" class="st-btn ghost" type="button">取消</button> ' +
          '<button id="weRtSave" class="st-btn primary" type="button">登记</button>' +
        '</div>' +
      '</div>';
    const modal = openModal('退货登记 · 退件签收', html);
    modal.querySelector('#weRtCancel').onclick = closeModal;
    modal.querySelector('#weRtSave').onclick = async () => {
      const no = modal.querySelector('#weRtNo').value.trim();
      if (!no) { toast('请填写关联快递单号', 'warning'); return; }
      try {
        const r = await window.API.post('/waybill-exception/return-register', {
          waybill_no: no, sign_status: modal.querySelector('#weRtStatus').value,
          sign_time: modal.querySelector('#weRtTime').value.trim(), remark: modal.querySelector('#weRtRemark').value.trim(),
        });
        closeModal(); toast('✅ 登记成功，退件登记号：' + r.reg_no, 'success'); loadData();
      } catch (e) { toast('登记失败：' + (e.message || e), 'error'); }
    };
  }

  // ============================================================================
  // 实时轮询（8s，复用调拨单模式；编辑中延迟刷新）
  // ============================================================================
  function startPolling() {
    stopPolling();
    pollTimer = setInterval(async () => {
      if (editing || !hostEl || !hostEl.isConnected) return;
      try {
        const res = await window.API.get('/waybill-exception/poll?since=' + encodeURIComponent(pollSince));
        pollSince = res.since || '';
        const changed = res.rows || [];
        if (changed.length) {
          // 有变更 → 重新拉当前页（保留筛选/排序/分页）
          loadData();
          flashDot();
        }
      } catch (e) { /* 轮询失败静默 */ }
    }, 8000);
  }
  function stopPolling() { if (pollTimer) { clearInterval(pollTimer); pollTimer = null; } }
  function flashDot() {
    const dot = hostEl && hostEl.querySelector('#weLiveDot');
    if (!dot) return;
    dot.style.background = '#f56c6c';
    setTimeout(() => { dot.style.background = '#67c23a'; }, 1200);
  }

  // 页面卸载时清理定时器（若框架提供钩子）
  window.addEventListener('beforeunload', stopPolling);
})();
