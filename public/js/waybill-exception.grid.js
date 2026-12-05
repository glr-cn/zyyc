/* ============================================================
   面单异常 — RevoGrid 适配层（@revolist/revogrid v4.32.4, MIT）
   只负责：把「正式数据行 + 2000 空白网格行」交给 RevoGrid 渲染
   （虚拟滚动、Excel 式复制粘贴/区域选择/双击编辑/Delete 清空），
   并把编辑/粘贴结果转成宿主页 (waybill-exception.js) 的保存回调。
   ============================================================ */
(function () {
  'use strict';
  const BLANK_ROWS = 2000;
  // 系统计算列：只读（状态/倒计时/登记时间/更新时间/操作人均由后端计算，不参与手工编辑）
  const SYSTEM_COLS = ['status', 'remaining_text', 'registered_at', 'updated_at', 'operator'];
  // 业务身份列：Del 不清空文字，而是删除整行（在 waybill_no 列按 Del → onDeleteRows）
  const CLEAR_PROTECTED = ['waybill_no'];
  const OPTIONS = {
    exception_type: ['未揽收', '未中转'],
    // 2026-12-02 状态标卡：异常原因加「已揽收」→ 需跟踪路由；「自提」→ 自提卡（无需再查看）
    exception_reason: ['仓内拦截', '仓外拦截', '虚假路由', '已揽收', '自提'],
    // 跟踪路由二次复核（2026-12-05）：拦截入库转拦截件；换单补发弹窗录入新单号。
    secondary_review_status: ['', '拦截入库', '换单补发'],
    sign_status: ['待签收', '已签收', '拒收'],
    return_sign_status: ['待签收', '已签收', '拒收'],
  };
  // 顺序与后端 EXPORT_HEADER / 宿主页 COLS 一致
  const COLS = [
    ['waybill_no', '快递单号 *', 170], ['ship_time', '发货时间', 145],
    ['customer', '客户', 130], ['warehouse', '仓库', 110],
    ['carrier', '快递公司', 110], ['delivery_status', '派送状态', 110],
    ['exception_reason', '初步核实状态', 130], ['registered_at', '登记时间', 145],
    ['status', '当前状态', 130], ['remaining_text', 'SLA 倒计时', 150],
    ['inbound_no', '入库单号', 145], ['reship_no', '补发单号', 145],
    ['secondary_review_status', '二次复核状态', 150],
    ['return_reg_no', '退件登记号', 145], ['sign_status', '签收状态', 110],
    ['return_sign_status', '退件签收状态', 130], ['sign_time', '签收时间', 145],
    ['remark', '备注', 190], ['updated_at', '最后更新时间', 145], ['operator', '最后更新人', 100],
  ];
  const PROPS = COLS.map(c => c[0]);
  // 状态标卡切换时只显示相关列（动态列）；currentProps 始终是当前可见列，供选择/删除/粘贴定位使用。
  let currentProps = PROPS.slice();
  // remaining_text 是计算结果（库里无字段），不开放表头筛选；用预警卡片按 SLA 级别过滤。
  const NO_FILTER = ['remaining_text'];
  // 当前焦点单元格（列 prop 下标、行下标）；单击单元格触发 focuscell（不是 selectionchangeinit，
  // selectionchangeinit 只在区域拖拽/选区变化时触发），必须监听 focuscell 才能刷新高亮。
  let focusCellPos = null;
  // 有筛选值的列：表头黄底，方便一眼看出哪列正在筛选。
  const FILTERED_HEADER_STYLE = { background: '#fff3cd', color: '#856404', fontWeight: '700' };
  // 点击单元格：所在行/列淡蓝高亮。
  const FOCUS_ROW_COL_STYLE = { background: '#e6f4ff' };

  // RevoGrid 内置只有 TextEditor；下拉字段用轻量自定义编辑器
  function makeSelectEditor(options) {
    return function SelectEditor(data, save) {
      const self = this;
      this.editCell = void 0;
      this.getValue = function () { return self._sel ? self._sel.value : ''; };
      this.render = function (h) {
        const cur = String(data.val == null ? '' : data.val);
        const children = [h('option', { value: '' }, '')].concat(
          options.map(o => h('option', { value: o, selected: o === cur }, o))
        );
        return h('select', {
          style: { width: '100%', height: '100%', boxSizing: 'border-box' },
          ref: function (el) { self._sel = el; },
          onChange: function () { save(self.getValue()); },
          onKeyDown: function (e) { if (e.key === 'Enter') { e.preventDefault(); save(self.getValue(), true); } },
        }, children);
      };
    };
  }

  function mountGrid(host, opts) {
    const grid = document.createElement('revo-grid');
    grid.style.cssText = 'display:block;height:calc(100vh - 300px);min-height:420px;width:100%;';
    grid.setAttribute('range', 'true');          // Excel 式区域选择（默认 false，必须显式开）
    grid.setAttribute('filter', 'true');         // 表头筛选漏斗（Excel 式筛选）
    grid.setAttribute('row-headers', 'true');    // 行头（复选框 + 行号）
    // rowHeaders 是对象属性（不是布尔）：用自定义模板画勾选框。
    grid.setAttribute('resize', 'true');         // 列宽可拖拽
    grid.setAttribute('use-clipboard', 'true');  // 原生复制/粘贴（TSV）
    grid.setAttribute('hide-attribution', 'true');
    grid.setAttribute('theme', 'default');
    grid.setAttribute('frame-size', '42');
    grid.setAttribute('row-size', '34');
    host.appendChild(grid);

    // ---------- 行头复选框（勾选参与「批量提交」，不进数据列） ----------
    // rowHeaders 是对象属性：cellTemplate 画每行勾选框，columnTemplate 画表头全选框。
    // 复选状态存 checked Set<draftId>；draftId 由每行稳定键生成（waybill_no 或 _draftId），
    // 不依赖 source 数组下标，改单号/排序后仍定位到同一行。
    const checked = new Set();
    // 与宿主页 draftIdOf 同口径：id > no:<单号>；空白行没有稳定键，不画勾选框。
    const keyOf = (m) => !m ? '' : (m.id != null ? 'id:' + m.id : (m.waybill_no && String(m.waybill_no).trim() ? 'no:' + String(m.waybill_no).trim() : ''));
    const onRowCheckToggle = (rowIndex, isChecked) => {
      const key = keyOf((grid.source || [])[rowIndex]);
      if (!key) return;
      if (isChecked) checked.add(key); else checked.delete(key);
      if (opts.onRowCheckToggle) opts.onRowCheckToggle(key, isChecked);
    };
    const onCheckAll = (isChecked) => {
      checked.clear();
      if (isChecked) (grid.source || []).forEach(m => { const k = keyOf(m); if (k && m._saved) checked.add(k); });
      try { grid.refresh(); } catch (err) { /* ignore */ }
      if (opts.onCheckAll) opts.onCheckAll(isChecked);
    };
    function rowHeaderCellTemplate(h, props) {
      const rowIndex = props && props.rowIndex;
      const m = (grid.source || [])[rowIndex];
      const key = keyOf(m);
      if (!m || !m._saved || !key) return h('span', { style: { paddingLeft: '6px' } }, String(rowIndex + 1));
      return h('span', { style: { display: 'flex', alignItems: 'center', gap: '4px', paddingLeft: '2px' } }, [
        h('input', {
          type: 'checkbox', checked: checked.has(key),
          onMouseDown: (e) => e.stopPropagation(),
          onChange: (e) => onRowCheckToggle(rowIndex, e.target.checked),
        }),
        h('span', {}, String(rowIndex + 1)),
      ]);
    }
    function rowHeaderColumnTemplate(h) {
      return h('input', {
        type: 'checkbox',
        onMouseDown: (e) => e.stopPropagation(),
        onChange: (e) => onCheckAll(e.target.checked),
      });
    }
    grid.rowHeaders = { size: 56, cellTemplate: rowHeaderCellTemplate, columnTemplate: rowHeaderColumnTemplate };

    const editors = {};
    Object.keys(OPTIONS).forEach(k => { editors['sel_' + k] = makeSelectEditor(OPTIONS[k]); });
    grid.editors = editors;
    function refreshFocusStyles() {
      try { grid.refresh(); } catch (e) { /* ignore */ }
    }
    function onCellClickFocus(e) {
      const d = e && e.detail;
      // focuscell detail = { focus:{x,y}, end:{x,y}, ... }；x/y 与 cellProperties 的
      // rowIndex/colIndex 同为数据坐标（getSaveData(focus.y, focus.x)），可直接比较。
      const fp = d && (d.focus || (d.range && d.newRange) || d.range);
      if (!fp || !Number.isInteger(fp.x) || !Number.isInteger(fp.y)) return;
      focusCellPos = { x: fp.x, y: fp.y };
      refreshFocusStyles();
    }
    function refreshColumns() {
      // 按 currentProps 顺序重建列定义（不是 COLS 顺序）：
      // 状态标卡切换后 setColumns 会改 currentProps，可指定列顺序（如仓内拦截卡把入库单号放到异常原因前）。
      grid.columns = currentProps.map((prop) => {
        const col = COLS.find((c) => c[0] === prop);
        if (!col) return null;
        return {
          prop, name: col[1], size: col[2],
          // 二次复核结果列：显示「换单补发：单号」，编辑时仍用下拉选项值
          ...(prop === 'secondary_review_status' ? {
            cellTemplate: (h, c) => {
              const m = c && c.model;
              const txt = m && m._secondary_display ? m._secondary_display
                : String((m && m.secondary_review_status) || '');
              return h('span', { style: { display: 'block', padding: '0 4px' } }, txt);
            },
          } : {}),
          filter: NO_FILTER.indexOf(prop) < 0,      // 每列表头显示筛选漏斗（计算列除外）
          readonly: SYSTEM_COLS.indexOf(prop) >= 0, // 仅系统计算列只读；业务列全部可编辑
          editor: OPTIONS[prop] ? ('sel_' + prop) : undefined,
          // 有筛选值的列表头黄底 + 文字加粗（columnProperties 由 RevoGrid 表头渲染器合并到 class/style）
          columnProperties: () => {
            const vals = opts.getFilterValues && opts.getFilterValues(prop);
            return Array.isArray(vals) && vals.length ? { style: FILTERED_HEADER_STYLE } : undefined;
          },
          // 单元格内容按筛选值加粗：仅 exception_reason 选中「自提」时该列值加粗
          cellProperties: (c) => {
            const m = c && c.model;
            const rowIndex = c && c.rowIndex;
            // 点击单元格：当前行/列淡蓝高亮（与筛选加粗叠加）
            let style;
            if (focusCellPos) {
              const inCol = prop === currentProps[focusCellPos.x];
              const inRow = Number(rowIndex) === focusCellPos.y;
              if (inCol || inRow) style = Object.assign({}, FOCUS_ROW_COL_STYLE);
            }
            // 签收时间只在「需跟踪路由」行可填：其余状态行灰显，一眼看出不可编辑
            if (prop === 'sign_time' && m && m._saved && String(m.status || '').trim() !== '需跟踪路由') {
              return { style: Object.assign({}, style, { background: '#f5f5f5', color: '#c0c4cc' }) };
            }
            if (prop === 'exception_reason') {
              const vals = opts.getFilterValues && opts.getFilterValues(prop);
              const v = String((m && m.exception_reason) || '');
              if (Array.isArray(vals) && vals.indexOf('自提') >= 0 && v === '自提') {
                style = Object.assign({}, style, { fontWeight: '700' });
              }
            }
            return style ? { style } : undefined;
          },
        };
      }).filter(Boolean);
    }
    refreshColumns();

    // ---------- 保存：把 RevoGrid 改动同步回业务层 ----------
    let applying = false;
    // RevoGrid v4 的 afteredit detail 来自 getSaveData()：
    //   { prop, model, data, column, rowIndex, colIndex, colType, type, value, val }
    // 注意：字段名是 rowIndex / colIndex，没有 rgRow / rgCol。
    // 之前误用 detail.rgRow → model 永远是 undefined → 保存回调从未触发（改了格子的值却不落库）。
    function applyCellChange(detail) {
      if (applying || !detail || detail.prop == null) return;
      const key = String(detail.prop);
      if (!key || key === 'undefined' || key === 'null') return;
      const source = grid.source || [];
      const rowIndex = Number(detail.rowIndex != null ? detail.rowIndex : detail.rgRow);
      // detail.model 是 RevoGrid 内部该行的 model（与 source 行共享引用），优先使用最稳妥；
      // 排序/过滤后 rowIndex 与 source 下标可能不一致时也不会错位。
      const model = detail.model || (Number.isFinite(rowIndex) ? source[rowIndex] : null);
      if (!model) return;
      const val = detail.val;
      // detail.model 可能来自 RevoGrid 内部 dataStore 的副本，不带本次编辑值；
      // 合并本次 val 与 _saved 标记，确保空白行新建时能拿到刚填的单号/字段。
      model[key] = val;
      const srcModel = Number.isFinite(rowIndex) ? source[rowIndex] : null;
      if (srcModel && srcModel._saved) model._saved = true;
      if (model._saved) {
        applying = true;
        Promise.resolve(opts.onCellSave(model, key, val)).finally(() => { applying = false; });
      } else if (model.waybill_no && String(model.waybill_no).trim()) {
        // 空白网格行填了单号 → 整行新建
        applying = true;
        Promise.resolve(opts.onRowSave(model, Number.isFinite(rowIndex) ? rowIndex : 0)).finally(() => { applying = false; });
      }
      // 未填单号的空白行：值留在 RevoGrid source 本地，无需落库
    }
    function applyRangeChange(detail) {
      if (applying || !detail || !detail.data) return;
      const source = grid.source || [];
      const edits = [];
      Object.keys(detail.data).forEach(ri => {
        const idx = Number(ri);
        const model = source[idx] || (detail.models && detail.models[idx]);
        if (!model || !model._saved) return;
        const vals = detail.data[ri] || {};
        Object.keys(vals).forEach(prop => {
          if (currentProps.indexOf(prop) >= 0) edits.push({ model, prop, val: vals[prop] });
        });
      });
      if (!edits.length) return;
      applying = true;
      Promise.resolve(opts.onRangeSave(edits)).finally(() => { applying = false; });
    }
    // 签收时间仅在「需跟踪路由」行可填：其余状态行在编辑前就被拦下。
    // RevoGrid beforeedit 的 detail 来自 getSaveData()，含 model/prop；preventDefault 后不会写 source、不会触发 afteredit。
    grid.addEventListener('beforeedit', (e) => {
      const d = e.detail;
      if (!d || d.prop !== 'sign_time') return;
      const m = d.model || (Number.isFinite(d.rowIndex) ? (grid.source || [])[d.rowIndex] : null);
      if (!m || !m._saved) return; // 空白行可填（行还没状态）
      if (String(m.status || '').trim() === '需跟踪路由') return;
      if (typeof e.preventDefault === 'function') e.preventDefault();
      if (opts.onSignTimeBlocked) opts.onSignTimeBlocked(m);
    });

    grid.addEventListener('afteredit', (e) => {
      const d = e.detail;
      if (d && Array.isArray(d.models)) applyRangeChange(d);
      else applyCellChange(d);
    });

    // 选区变化 → 批量工具条（把选区中的正式行 id 交给宿主页）
    // 抽成函数，供 setCellsFocus（行/列整选）后手动同步——setCellsFocus 不触发 selectionchangeinit。
    function syncSelectionIds() {
      if (typeof grid.getSelectedRange !== 'function' || !opts.onSelectionChange) return;
      Promise.resolve(grid.getSelectedRange()).then(rg => {
        if (!rg) { opts.onSelectionChange([]); return; }
        const src = grid.source || [];
        const ids = [];
        const from = Math.max(0, rg.y), to = Math.min(rg.y1, src.length - 1);
        for (let i = from; i <= to; i++) {
          if (src[i] && src[i]._saved && src[i].id != null) ids.push(src[i].id);
        }
        opts.onSelectionChange(ids);
      }).catch(() => {});
    }
    grid.addEventListener('selectionchangeinit', syncSelectionIds);
    // 单击单元格只触发 focuscell；selectionchangeinit 只在区域/选区变化时触发。
    grid.addEventListener('focuscell', onCellClickFocus);

    // 表头筛选：不用 RevoGrid 原生「条件式」面板（用户要的是 Excel 式「按下方数据值多选」）。
    // 在 document 捕获阶段拦截点漏斗按钮的 headerclick：stopPropagation 阻止插件打开原生面板，
    // 改由宿主页弹出值勾选清单。必须在捕获阶段，才能不依赖插件与自写监听器的注册先后。
    const onHeaderClickCapture = (e) => {
      if (!e || e.type !== 'headerclick' || !grid.isConnected) return;
      const path = typeof e.composedPath === 'function' ? e.composedPath() : [];
      if (!path.length || path.indexOf(grid) < 0) return;
      const d = e.detail || {};
      const t = d.originalEvent && d.originalEvent.target;
      if (!t || typeof t.closest !== 'function') return;
      const btn = t.closest('.rv-filter');
      if (!btn || !d.prop) return; // 普通表头点击放行（行头整选等逻辑不受影响）
      if (typeof e.preventDefault === 'function') e.preventDefault();
      if (typeof e.stopPropagation === 'function') e.stopPropagation();
      const r = btn.getBoundingClientRect();
      // 取值来自宿主页缓存的「未筛选时完整列值」，避免筛选后弹窗只剩已筛出的值
      openFilterPopup(String(d.prop), { x: r.x, y: r.y + r.height });
    };
    document.addEventListener('headerclick', onHeaderClickCapture, true);

    // ---------- Excel 式值勾选弹窗（替换 RevoGrid 原生条件式面板） ----------
    // 原生面板是「条件组合」（None/Equal/Contains…），用户要的是列出该列出现的值、勾选多个。
    let filterPopup = null;
    let filterProps = '';
    let filterValues = [];
    let filterSelected = new Set();
    function closeFilterPopup() {
      if (filterPopup && filterPopup.parentNode) filterPopup.parentNode.removeChild(filterPopup);
      filterPopup = null;
      filterProps = '';
    }
    function openFilterPopup(prop, pos, values) {
      closeFilterPopup();
      filterProps = String(prop);
      // 未传值时向宿主页取「未筛选时完整列值」缓存（Excel 行为：筛选后仍显示全部可选项）
      if (!Array.isArray(values) && opts.getColumnValues) values = opts.getColumnValues(prop);
      filterValues = Array.isArray(values) ? values.slice() : [];
      filterSelected = new Set(Array.isArray(opts.getFilterValues && opts.getFilterValues(prop)) ? opts.getFilterValues(prop) : []);
      const pop = document.createElement('div');
      pop.style.cssText = 'position:fixed;z-index:99999;background:#fff;border:1px solid #dcdfe6;border-radius:6px;' +
        'box-shadow:0 4px 16px rgba(0,0,0,.18);padding:8px;width:360px;max-height:340px;overflow:auto;font-size:13px;';
      const label = (COLS.find(c => c[0] === prop) || [prop, prop])[1];
      const x = Math.max(4, Math.min(pos.x, window.innerWidth - 368));
      const y = Math.max(4, Math.min(pos.y, window.innerHeight - 348));
      pop.style.left = x + 'px'; pop.style.top = y + 'px';
      const head = document.createElement('div');
      head.style.cssText = 'font-weight:600;margin-bottom:6px;display:flex;justify-content:space-between;align-items:center;';
      head.innerHTML = '<span>' + escText(label) + '</span>';
      const allCb = document.createElement('input');
      allCb.type = 'checkbox'; allCb.checked = filterSelected.size === filterValues.length;
      allCb.title = '全选/清空';
      head.appendChild(allCb);
      pop.appendChild(head);
      const list = document.createElement('div');
      list.style.cssText = 'max-height:230px;overflow:auto;overflow-x:auto;white-space:nowrap;border-top:1px solid #eee;border-bottom:1px solid #eee;padding:4px 0;';
      if (!filterValues.length) {
        const em = document.createElement('div');
        em.style.cssText = 'color:#909399;padding:6px 2px;';
        em.textContent = '（该列暂无数据）';
        list.appendChild(em);
      }
      filterValues.forEach(v => {
        const row = document.createElement('label');
        row.style.cssText = 'display:flex;align-items:center;gap:6px;padding:3px 2px;cursor:pointer;white-space:nowrap;';
        const cb = document.createElement('input');
        cb.type = 'checkbox'; cb.checked = filterSelected.has(v);
        cb.style.flex = '0 0 auto';
        cb.addEventListener('change', () => {
          if (cb.checked) filterSelected.add(v); else filterSelected.delete(v);
          span.style.fontWeight = cb.checked ? '700' : '';
          allCb.checked = filterSelected.size === filterValues.length;
        });
        const span = document.createElement('span');
        // 已勾选的值加粗：一眼看出该列哪些值处于筛选状态（用户：自提加粗）
        span.style.cssText = 'white-space:nowrap;' + (filterSelected.has(v) ? 'font-weight:700;' : '');
        span.textContent = v === '' ? '（空白）' : v;
        row.appendChild(cb); row.appendChild(span); list.appendChild(row);
      });
      pop.appendChild(list);
      allCb.addEventListener('change', () => {
        filterSelected = new Set(allCb.checked ? filterValues.slice() : []);
        pop.querySelectorAll('input[type="checkbox"]').forEach((cb, i) => {
          if (i > 0) {
            cb.checked = allCb.checked;
            const sp = cb.parentNode && cb.parentNode.querySelector('span');
            if (sp) sp.style.fontWeight = cb.checked ? '700' : '';
          }
        });
      });
      const foot = document.createElement('div');
      foot.style.cssText = 'display:flex;gap:6px;margin-top:6px;justify-content:flex-end;';
      const btnClear = document.createElement('button');
      btnClear.type = 'button'; btnClear.className = 'st-btn ghost'; btnClear.textContent = '清除';
      const btnOk = document.createElement('button');
      btnOk.type = 'button'; btnOk.className = 'st-btn primary'; btnOk.textContent = '确定';
      btnClear.onclick = () => {
        closeFilterPopup();
        if (opts.onFilterValues) opts.onFilterValues(filterProps, []);
        refreshColumns(); // 清除后表头恢复
      };
      btnOk.onclick = () => {
        const prop = filterProps;
        const chosen = filterValues.filter(v => filterSelected.has(v));
        closeFilterPopup();
        if (opts.onFilterValues) opts.onFilterValues(prop, chosen);
      refreshColumns(); // 表头黄底/加粗随筛选值立即刷新
      };
      foot.appendChild(btnClear); foot.appendChild(btnOk); pop.appendChild(foot);
      document.body.appendChild(pop);
      filterPopup = pop;
      const outside = (e) => { if (filterPopup && !filterPopup.contains(e.target)) { closeFilterPopup(); document.removeEventListener('mousedown', outside, true); } };
      setTimeout(() => document.addEventListener('mousedown', outside, true), 0);
    }
    function escText(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }

    // ===== 点行号选整行（保留）、点列头不再整选 =====
    // 用户反馈：点「仓库」「异常类型」等列头被意外整选，按 Del 期望删记录却删不掉；
    //   因此取消 headerclick 整列选中。删记录用 Shift+点行号选多行 → Del（与 Excel 一致）。
    //   setCellsFocus(start,end,'rgCol','rgRow') 显式设置大范围选区。
    const onRowHeaderClick = (e) => {
      const path = typeof e.composedPath === 'function' ? e.composedPath() : [];
      if (!path.some(n => n && n.nodeName === 'REVOGR-ROW-HEADERS')) return;
      let cell = null;
      for (const n of path) {
        if (n && n.nodeType === 1 && n.classList && n.classList.contains('rgCell') && n.hasAttribute('data-rgrow')) {
          cell = n; break;
        }
      }
      if (!cell) return;
      const y = Number(cell.getAttribute('data-rgrow'));
      if (!Number.isInteger(y) || y < 0 || !currentProps.length) return;
      if (typeof e.preventDefault === 'function') e.preventDefault();
      Promise.resolve(grid.setCellsFocus({ x: 0, y }, { x: currentProps.length - 1, y }, 'rgCol', 'rgRow'))
        .then(syncSelectionIds).catch(() => {});
    };
    grid.addEventListener('click', onRowHeaderClick);

    // Del 完全接管（强力修复）：
    // 旧实现把 e.preventDefault() 写在 getSelectedRange() 的异步 then 里——等回调执行时
    // keydown 早已传播到 RevoGrid 在 shadow DOM 内的原生监听器，清空已发生；而 RevoGrid
    // 原生清空的 afteredit detail 在空值场景不可靠 → 保存回调没触发 → 8 秒轮询把旧值拉回
    // （用户看到"数据消失又回来"）。这里改为【同步】拦截，自己算选区、本地清空、落库。
    function onDeleteCapture(e) {
      if (e.key !== 'Delete' && e.key !== 'Del') return;
      if (!grid.isConnected) return;
      const path = typeof e.composedPath === 'function' ? e.composedPath() : [];
      if (!path.length || path.indexOf(grid) < 0) return;
      // 单元格正在编辑时按 Del 是删字符，交给原生输入框
      if (path.some(n => n && ['INPUT', 'TEXTAREA', 'SELECT'].indexOf(n.nodeName) >= 0)) return;
      // 必须在事件传播到 shadow DOM 内 RevoGrid 监听器【之前】同步阻止
      e.preventDefault();
      e.stopImmediatePropagation();
      Promise.all([
        typeof grid.getSelectedRange === 'function' ? grid.getSelectedRange() : null,
        typeof grid.getFocused === 'function' ? grid.getFocused() : null,
      ]).then(([rg, f]) => {
        const src = grid.source || [];
        if (!src.length) return;
        let x0, x1, y0, y1;
        if (rg && rg.y != null) {
          x0 = rg.x; x1 = rg.x1; y0 = rg.y; y1 = rg.y1;
        } else if (f && f.cell) {
          x0 = x1 = f.cell.x; y0 = y1 = f.cell.y;
        } else return;
        if (x0 == null || y0 == null) return;
        x0 = Math.max(0, x0); x1 = Math.min(currentProps.length - 1, x1 == null ? x0 : x1);
        y0 = Math.max(0, y0); y1 = Math.min(src.length - 1, y1 == null ? y0 : y1);
        // 删记录（有权限的才删）：整行选中（横跨当前可见列）或在快递单号列（第 1 列）按 Del。
        // 快递单号是业务唯一键，按 Del 不是清空文字而是删掉整行，与选中整行按 Del 一致。
        const wholeRow = x0 === 0 && x1 === currentProps.length - 1;
        const waybillCol = currentProps[0] === 'waybill_no' && x0 === 0 && x1 === 0;
        if ((wholeRow || waybillCol) && y0 <= y1) {
          const ids = [];
          for (let i = y0; i <= y1; i++) {
            const m = src[i];
            if (m && m._saved && m.id != null && m.can_delete !== false) ids.push(m.id);
          }
          if (ids.length && opts.onDeleteRows) {
            Promise.resolve(opts.onDeleteRows(ids)).catch(err => console.warn('[面单异常] Del 删除失败', err));
          }
          return;
        }
        // 普通单元格/区域 → 本地清空 + 落库（不依赖 RevoGrid afteredit）
        const edits = [];
        const next = src.slice();
        let protectedSkipped = false;
        for (let i = y0; i <= y1; i++) {
          const m = src[i];
          if (!m || !m._saved) continue;
          for (let j = x0; j <= x1; j++) {
            const prop = currentProps[j];
            if (!prop || SYSTEM_COLS.indexOf(prop) >= 0) continue;
            // 签收时间只允许「需跟踪路由」行填/清；其他状态行 Del 也跳过
            if (prop === 'sign_time' && m && m._saved && String(m.status || '').trim() !== '需跟踪路由') {
              if (opts.onSignTimeBlocked) opts.onSignTimeBlocked(m);
              continue;
            }
            // 快递单号是业务唯一键，禁止用 Del 清空（清空后无法定位该行）
            if (CLEAR_PROTECTED.indexOf(prop) >= 0) { protectedSkipped = true; continue; }
            edits.push({ model: m, prop, val: '' });
            next[i] = Object.assign({}, next[i], { [prop]: '' });
          }
        }
        if (protectedSkipped && opts.onProtectedClear) opts.onProtectedClear();
        if (!edits.length) return;
        grid.source = next;
        try { grid.refresh(); } catch (err) { /* ignore */ }
        const save = opts.onClearCells || opts.onRangeSave;
        if (save) Promise.resolve(save(edits)).catch(err => console.warn('[面单异常] Del 清空落库失败', err));
      }).catch(() => {});
    }
    document.addEventListener('keydown', onDeleteCapture, true);

    // 粘贴：RevoGrid 的 paste 监听在 shadow DOM 内；在 document 捕获阶段拦截，
    // 阻止其原生粘贴，交给宿主页按角色白名单 + Excel 式多行多列落库。
    function onPasteCapture(e) {
      if (!grid.isConnected) return;
      const path = typeof e.composedPath === 'function' ? e.composedPath() : [];
      if (!path.length || path.indexOf(grid) < 0) return;
      const text = e.clipboardData && e.clipboardData.getData ? e.clipboardData.getData('text/plain') : '';
      if (!text) return;
      e.preventDefault();
      e.stopPropagation();
      Promise.resolve(opts.onPaste(text)).catch(err => console.warn('[面单异常] 粘贴处理失败', err));
    }
    document.addEventListener('paste', onPasteCapture, true);

    let source = [];
    function setRows(rows) {
      source = (rows || []).map((r) => {
        const o = Object.assign({}, r, { _saved: true });
        // 二次复核「换单补发」：展示为「换单补发：单号」，编辑值仍是选项值。
        if (String(r && r.secondary_review_status || '').trim() === '换单补发'
          && String(r && r.reship_no || '').trim()) {
          Object.assign(o, { _secondary_display: '换单补发：' + String(r.reship_no).trim(), secondary_review_status: '换单补发' });
        }
        return o;
      });
      while (source.length < BLANK_ROWS) source.push({ _saved: false });
      grid.source = source.slice();
      refreshColumns();
    }
    async function getFocus() {
      if (typeof grid.getFocused !== 'function') return null;
      const f = await grid.getFocused();
      if (!f) return null;
      return {
        row: f.cell ? f.cell.y : null,
        prop: f.column ? f.column.prop : null,
      };
    }
    async function getRange() {
      if (typeof grid.getSelectedRange !== 'function') return null;
      return await grid.getSelectedRange();
    }
    function updateCells(updates) {
      if (!updates || !updates.length) return;
      const s = (grid.source || []).slice();
      updates.forEach(u => {
        if (s[u.row]) s[u.row] = Object.assign({}, s[u.row], { [u.prop]: u.val });
      });
      grid.source = s;
      try { grid.refresh(); } catch (e) { /* ignore */ }
    }
    function destroy() {
      document.removeEventListener('keydown', onDeleteCapture, true);
      document.removeEventListener('paste', onPasteCapture, true);
      grid.removeEventListener('click', onRowHeaderClick);
      grid.removeEventListener('selectionchangeinit', syncSelectionIds);
      grid.removeEventListener('focuscell', onCellClickFocus);
      document.removeEventListener('headerclick', onHeaderClickCapture, true);
      if (filterPopup && filterPopup.parentNode) filterPopup.parentNode.removeChild(filterPopup);
      if (grid.parentNode) grid.parentNode.removeChild(grid);
    }
    return {
      grid, setRows, destroy, getFocus, getRange, updateCells,
      closeFilterPopup,
      /** 筛选值在外部被清空（如切换标卡）时刷新表头黄底/加粗。 */
      refreshFilterStyles: refreshColumns,
      /** 状态标卡切换时只显示指定 prop 列；传 null 恢复全部列。 */
      setColumns: (props) => {
        currentProps = Array.isArray(props) ? props.slice() : PROPS.slice();
        refreshColumns();
      },
      /** 从后端字典刷新「初步核实状态」下拉选项（内置项 + 自定义项）。 */
      setReasonOptions: (values) => {
        if (!Array.isArray(values) || !values.length) return;
        OPTIONS.exception_reason = values.slice();
        editors.sel_exception_reason = makeSelectEditor(OPTIONS.exception_reason);
        grid.editors = editors;
        refreshColumns();
      },
      propAt: (i) => currentProps[i],
    };
  }

  window.WaybillExceptionGrid = { mountGrid, BLANK_ROWS, SYSTEM_COLS, CLEAR_PROTECTED, COLS, OPTIONS };
})();
