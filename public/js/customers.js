// 客户资料（重构）：三页工厂 + 18 字段表单 + 仓库 Tabs 多仓 LIKE + Excel 模板导入
// 三页各持独立 state/host，避免 keep-alive 同时打开时互相串写
(function () {
  const WAREHOUSES = ['龙湖仓', '佳新仓', '速远仓', '开元仓'];
  const COOP = ['合作中', '暂停', '终止'];
  const CONFIG = {
    cust_wh:      { type: '仓储客户', title: '仓储客户', withWarehouse: true },
    cust_shared:  { type: '共享单号', title: '共享单号', withWarehouse: false },
    cust_express: { type: '快运物流', title: '快运物流', withWarehouse: false },
  };

  // ★ C层：委托 core.js 的 ERP.esc（单一来源），保留等价 fallback
  function esc(s) {
    if (typeof window !== 'undefined' && window.ERP && window.ERP.esc) return window.ERP.esc(s);
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
  const num = (x) => (x == null ? 0 : Number(x)).toFixed(3);
  const opts = (arr, cur) => arr.map((x) => `<option value="${esc(x)}" ${x === cur ? 'selected' : ''}>${esc(x)}</option>`).join('');

  // 删除按钮 RBAC（前端展示控制）：仅 管理员/超级管理员 渲染「删除」。
  // 业务员/查看者不渲染该按钮；后端 roleGate 另有二次校验，防止绕过前端直调接口。
  function canDelete() {
    const role = (window.ERP_USER || {}).role;
    return role === '管理员' || role === '超级管理员';
  }

  // ★ 营业执照图片：后端 /customers/images/:id 受鉴权，<img src> 无法带 token，
  //   沿用充值凭证图范式：fetch + API.headers() → blob → objectURL。
  const _custImgCache = new Map(); // image_id -> objectURL（会话内复用）
  async function custImageUrl(imageId) {
    if (!imageId) return null;
    if (_custImgCache.has(imageId)) return _custImgCache.get(imageId);
    try {
      const res = await fetch(API.base + '/customers/images/' + encodeURIComponent(imageId) + '?t=' + Date.now(), {
        headers: API.headers(),
      });
      if (!res.ok) return null;
      const blob = await res.blob();
      if (!blob || blob.size === 0) return null;
      const url = URL.createObjectURL(blob);
      _custImgCache.set(imageId, url);
      return url;
    } catch (e) { return null; }
  }
  function hydrateCustImages(container) {
    if (!container) return;
    container.querySelectorAll('img[data-cust-img]').forEach(async (img) => {
      const url = await custImageUrl(img.dataset.custImg);
      if (url) img.src = url;
    });
  }

  // 列表全展开字段：编辑弹窗里的业务字段全部铺到表格（用户要求“都展现出来”）
  const FIELD_COLS = [
    { key: 'customer_code', label: '货主代码' },
    { key: 'company_name', label: '公司全称' },
    { key: 'warehouse', label: '所在仓库', wh: true },
    { key: 'short_name', label: '客户简称' },
    { key: 'contact_person', label: '联系人' },
    { key: 'phone', label: '联系电话' },
    { key: 'address', label: '客户地址' },
    { key: 'erp_version', label: 'ERP版本' },
    { key: 'product_type', label: '产品类型' },
    { key: 'ecommerce_platform', label: '电商平台' },
    { key: 'product_count', label: '商品种类数' },
    { key: 'payment_account', label: '打款账户' },
    { key: 'prepaid_price', label: '预充单价', num: true },
    { key: 'cutoff_time', label: '截单时间' },
    { key: 'logistics_control', label: '物流公司控制' },
    { key: 'expiry_mgmt', label: '效期管理' },
    { key: 'coop_status', label: '合作状态', badge: true },
    { key: 'remark', label: '备注' },
  ];
  const COOP_FILTERS = [['合作中', '合作中'], ['暂停', '暂停'], ['all', '全部']];

  function createPage(cfg) {
    const state = { page: 1, pages: 1, q: '', pageSize: 20, warehouse: WAREHOUSES[0], coop: '合作中' };
    let host = null;
    const $ = (id) => host && host.querySelector('#' + id);

    function query() {
      const p = new URLSearchParams({
        customer_type: cfg.type, q: state.q, page: state.page, pageSize: state.pageSize,
        coop_status: state.coop,
      });
      if (cfg.withWarehouse) p.set('warehouse', state.warehouse);  // 后端 LIKE '%仓名%'
      return '/customers?' + p.toString();
    }
    async function load() {
      const r = await API.get(query());
      render(r);
    }

    function render(r) {
      const rows = r.data || [];
      const total = r.total || 0;
      state.pages = Math.ceil(total / state.pageSize) || 1;
      const fields = FIELD_COLS.filter((f) => !f.wh || cfg.withWarehouse);
      // 仓储客户：每仓独立排序列，全部业务字段 + 分仓序号 + 操作
      const sortCols = cfg.withWarehouse
        ? WAREHOUSES.map((w) => ({ key: 'sort_' + w, label: w + '排序', whSort: w }))
        : [{ key: 'sort_order', label: '排序号', sort: true }];
      const cols = [...fields, ...sortCols, { key: 'ops', label: '操作' }];
      const colCount = cols.length;
      const wrapClass = cfg.withWarehouse ? 'cust-grid-wrap' : '';
      host.innerHTML = `
        ${cfg.withWarehouse ? `
        <div class="tabs wh-tabs" id="whTabs">
          ${WAREHOUSES.map((w) => `<div class="tab ${w === state.warehouse ? 'active' : ''}" data-wh="${w}">${w}</div>`).join('')}
        </div>` : ''}
        <div class="toolbar">
          <input id="searchInput" placeholder="搜索货主代码/公司全称/简称/联系人/电话" value="${esc(state.q)}">
          <button id="searchBtn">搜索</button>
          <label class="coop-filter">合作状态
            <select id="coopFilter">${COOP_FILTERS.map(([v, l]) => `<option value="${v}" ${state.coop === v ? 'selected' : ''}>${l}</option>`).join('')}</select>
          </label>
          <button id="addBtn" class="primary">+ 新增客户</button>
          <span class="toolbar-spacer"></span>
          <button id="exportBtn" class="ghost">⬇ 导出当前筛选</button>
          <button id="tplBtn">下载导入模板</button>
          <button id="importBtn">导入 Excel</button>
          <input type="file" id="fileInput" accept=".xlsx,.xls" hidden>
        </div>
        <div class="${wrapClass}">
        <table class="grid cust-grid${cfg.withWarehouse ? ' compact' : ''}">
          <thead><tr>${cols.map((c) => `<th>${esc(c.label)}</th>`).join('')}</tr></thead>
          <tbody>${rows.length ? rows.map((r) => rowHtml(r, fields, sortCols)).join('') : `<tr><td colspan="${colCount}" class="empty">暂无数据</td></tr>`}</tbody>
        </table>
        </div>
        <div class="pager" id="custPager"></div>`;
      bind();          // 事件必须在 DOM 渲染后绑定
      bindRows(rows);
      // 2026-11-29 分页标准化：统一公共分页组件
      ERP.renderPagination(host.querySelector('#custPager'), {
        page: state.page, pages: state.pages, total, pageSize: state.pageSize,
        onChange: (p, size) => {
          state.page = p;
          if (size !== state.pageSize) { state.pageSize = size; state.page = 1; }
          load();
        },
      });
    }

    function rowHtml(r, fields, sortCols) {
      // 删除按钮：仅管理员可见；后端 roleGate 另有二次校验，防止绕过前端直调接口
      const delBtn = canDelete()
        ? `<button id="del_${r.customer_id}" class="danger">删除</button>`
        : '';
      const cell = (f) => {
        const v = r[f.key];
        if (f.badge) return `<td>${v === '合作中'
          ? '<span class="badge ok">合作中</span>'
          : `<span class="badge off">${esc(v || '')}</span>`}</td>`;
        if (f.num) return `<td class="num">${num(v)}</td>`;
        return `<td>${esc(v == null ? '' : v)}</td>`;
      };
      const sortCell = (c) => {
        const so = c.whSort
          ? (r.warehouse_sorts && r.warehouse_sorts[c.whSort] != null ? r.warehouse_sorts[c.whSort] : (r.sort_order || 9999))
          : (r.sort_order || 9999);
        return `<td class="num">${so !== 9999 && so != null ? esc(so) : '<span style="color:#aaa">-</span>'}</td>`;
      };
      return `<tr>
        ${fields.map(cell).join('')}
        ${sortCols.map(sortCell).join('')}
        <td class="ops">
          <button id="edit_${r.customer_id}">编辑</button>
          <button id="toggle_${r.customer_id}">${r.coop_status === '合作中' ? '暂停' : '恢复'}</button>
          ${delBtn}
        </td>
      </tr>`;
    }

    function bind() {
      // 仓库 Tabs 联动：切仓重置分页 + 重新查询（后端按 COALESCE 自动分仓排序）
      if (cfg.withWarehouse && $('whTabs')) {
        $('whTabs').addEventListener('click', (e) => {
          const tab = e.target.closest('[data-wh]');
          if (!tab || tab.dataset.wh === state.warehouse) return;
          state.warehouse = tab.dataset.wh;
          state.page = 1;
          load();
        });
      }
      // 合作状态筛选：默认合作中，暂停客户默认隐藏；全部视图后端把暂停排最后
      if ($('coopFilter')) $('coopFilter').onchange = (e) => { state.coop = e.target.value; state.page = 1; load(); };
      $('searchBtn').onclick = () => { state.q = $('searchInput').value.trim(); state.page = 1; load(); };
      $('searchInput').onkeydown = (e) => {
        if (e.key === 'Enter') { state.q = e.target.value.trim(); state.page = 1; load(); }
      };
      $('addBtn').onclick = () => openModal('create', null);
      $('tplBtn').onclick = async () => {
        try { await API.download('/customers/template', cfg.title + '导入模板.xlsx'); }
        catch (ex) { alert(ex.message); }
      };
      $('importBtn').onclick = () => $('fileInput').click();
      $('fileInput').onchange = (e) => {
        const f = e.target.files[0];
        if (f) doImport(f);
        e.target.value = '';
      };
      // ---------- 导出当前筛选 ----------
      $('exportBtn').onclick = async () => {
        const loading = document.createElement('div');
        loading.className = 'page-loading';
        loading.innerHTML = '<div class="page-loading-inner">正在生成 Excel…</div>';
        document.body.appendChild(loading);
        try {
          const p = new URLSearchParams({ customer_type: cfg.type, coop_status: state.coop });
          if (cfg.withWarehouse) p.set('warehouse', state.warehouse);
          if (state.q) p.set('q', state.q);
          await API.download('/customers/export?' + p.toString(), `${cfg.title}_${state.warehouse || '全部'}_${new Date().toISOString().slice(0, 10)}.xlsx`);
        } catch (ex) {
          // API.download 内部已 _fail 弹窗，这里不再重复 alert；
          // 网络异常等非 HTTP 错误补一个兜底提示
          if (ex && ex.message && !ex.message.includes('下载失败')) {
            alert('导出失败：' + ex.message);
          }
        } finally {
          loading.remove();
        }
      };
    }

    function bindRows(rows) {
      rows.forEach((row) => {
        const ed = $('edit_' + row.customer_id);
        const tg = $('toggle_' + row.customer_id);
        const del = $('del_' + row.customer_id);
        if (ed) ed.onclick = () => openModal('edit', row);
        if (tg) tg.onclick = () => toggle(row);
        if (del) del.onclick = () => confirmDelete(row);
        // 注意：列表页 sort 单元格不再有行内编辑入口（编辑已收敛至详情页 openModal）
      });
    }

    // ---------- 删除：二次确认弹窗（关键防呆） ----------
    // 只有点击「确定删除」才发起 DELETE 请求；后端关联校验失败时把
    // 「该客户下存在历史订单或工时记录，严禁删除…」原样展示在弹窗内
    function confirmDelete(row) {
      const modal = document.createElement('div');
      modal.className = 'modal-overlay';
      modal.innerHTML = `
        <div class="modal">
          <div class="modal-head"><span>删除客户确认</span><button class="close" type="button">×</button></div>
          <div class="modal-body">
            <div class="del-warn">确定要删除客户 [${esc(row.company_name)}] 吗？删除后将不可恢复，且可能导致该客户的历史订单和工时数据无法追溯！</div>
            <div class="del-tip">若该客户存在历史订单或工时记录，系统将拒绝删除；建议改用「暂停 / 恢复」控制合作状态。</div>
            <div id="delErr" class="err" style="display:none"></div>
          </div>
          <div class="modal-foot">
            <button id="delOkBtn" class="danger" type="button">确定删除</button>
            <button class="close" type="button">取消</button>
          </div>
        </div>`;
      document.body.appendChild(modal);
      modal.querySelectorAll('.close').forEach((b) => (b.onclick = () => modal.remove()));
      modal.querySelector('#delOkBtn').onclick = async () => {
        const errEl = modal.querySelector('#delErr');
        try {
          await API.req('DELETE', '/customers/' + row.customer_id);
          modal.remove();
          load();
        } catch (ex) {
          errEl.style.display = 'block';
          errEl.textContent = ex.message;
        }
      };
    }

    // ---------- 手工表单：18 字段 + 分仓独立 sort_order（withWarehouse） ----------
    async function openModal(mode, row) {
      const isView = mode === 'view';
      const isEdit = mode === 'edit';
      let v = row || {};

      // ★ edit 时先拉详情 —— 列表返回的 row 没有 warehouse_sorts（所有仓的独立排序映射），
      // 只有 GET /customers/:id 详情接口才注入该字段
      if (isEdit && v.customer_id) {
        try {
          const detail = await API.get('/customers/' + v.customer_id);
          if (detail && detail.data) v = detail.data;
        } catch (e) { /* 拉不到就用列表数据降级 */ }
      }

      const d = isView ? 'disabled' : '';
      const curWh = String(v.warehouse || '').split(/[,，、]/).map((s) => s.trim());
      const wsMap = v.warehouse_sorts || {};  // 详情接口返回的 { '龙湖仓': 5, ... }

      // ★ withWarehouse 客户：每个仓独立 sort_order 输入；非 withWarehouse 或未勾选时保留全局 sort_order
      let sortSectionHtml;
      if (cfg.withWarehouse) {
        sortSectionHtml = `
          <div class="form-section">分仓独立排序（每个仓库可设不同序号，互不影响）</div>
          ${WAREHOUSES.map((wh) => {
            const checked = curWh.includes(wh);
            const curSo = wsMap[wh];  // null/undefined 表示未设置
            const soVal = (curSo != null && curSo !== '' && Number(curSo) !== 9999) ? curSo : '';
            const disabled = (!checked || isView) ? 'disabled' : '';
            return `<label class="field wh-sort-field" data-wh="${wh}">
              <span class="wh-sort-label">${esc(wh)}排序号</span>
              <input id="f_sort_${wh}" type="number" min="1" step="1"
                placeholder="留空则排最后"
                value="${soVal}" ${disabled}>
            </label>`;
          }).join('')}
        `;
      } else {
        const soVal = (v.sort_order != null && v.sort_order !== '' && Number(v.sort_order) !== 9999) ? v.sort_order : '';
        sortSectionHtml = `
          <div class="form-section">排序设置</div>
          <label class="field">排序号<input id="f_sort_order" type="number" min="1" step="1" placeholder="留空默认排最后" value="${soVal}" ${d}></label>
        `;
      }

      const modal = document.createElement('div');
      modal.className = 'modal-overlay';
      modal.innerHTML = `
        <div class="modal wide">
          <div class="modal-head"><span>${isView ? '查看' : isEdit ? '编辑' : '新增'}${cfg.title}</span><button class="close" type="button">×</button></div>
          <div class="modal-body">
            <div class="form-section">基础信息</div>
            <label class="field">货主代码<input id="f_code" value="${esc(v.customer_code || '')}" ${d}></label>
            <label class="field">公司全称*<input id="f_company" value="${esc(v.company_name || '')}" ${d}></label>
            <label class="field">客户简称<input id="f_short" value="${esc(v.short_name || '')}" ${d}></label>
            ${cfg.withWarehouse ? `
            <div class="field full"><span>所在仓库*（可多选）</span>
              <div class="multi-select" id="f_wh">
                ${WAREHOUSES.map((w) => `<label class="chk"><input type="checkbox" value="${w}" ${curWh.includes(w) ? 'checked' : ''} ${d}>${w}</label>`).join('')}
              </div>
            </div>` : ''}
            <label class="field">客户联系人<input id="f_contact" value="${esc(v.contact_person || '')}" ${d}></label>
            <label class="field">联系电话<input id="f_phone" value="${esc(v.phone || '')}" ${d}></label>
            <label class="field full">客户地址<input id="f_address" value="${esc(v.address || '')}" ${d}></label>
            <label class="field">ERP版本名称<input id="f_erp" value="${esc(v.erp_version || '')}" ${d}></label>
            <label class="field">产品类型<input id="f_product" value="${esc(v.product_type || '')}" ${d}></label>

            <div class="form-section">业务配置</div>
            <label class="field">电商平台<input id="f_platform" value="${esc(v.ecommerce_platform || '')}" ${d}></label>
            <label class="field">商品种类数<input id="f_count" type="number" min="0" step="1" value="${v.product_count != null ? v.product_count : 0}" ${d}></label>
            <label class="field">打款账户<input id="f_account" value="${esc(v.payment_account || '')}" ${d}></label>
            <label class="field">预充单价<input id="f_price" type="number" min="0" step="0.001" value="${v.prepaid_price != null ? v.prepaid_price : 0}" ${d}></label>
            <label class="field">截单时间<input id="f_cutoff" type="time" value="${esc(v.cutoff_time || '')}" ${d}></label>
            <label class="field">物流公司控制<input id="f_logistics" value="${esc(v.logistics_control || '')}" ${d}></label>
            <label class="field">效期管理<select id="f_expiry" ${d}>${opts(['是', '否'], v.expiry_mgmt || '否')}</select></label>
            <label class="field">合作状态<select id="f_coop" ${d}>${opts(COOP, v.coop_status || '合作中')}</select></label>

            ${sortSectionHtml}

            <label class="field full">备注<textarea id="f_remark" ${d}>${esc(v.remark || '')}</textarea></label>
            <div class="form-section full">营业执照 / 附件图片${v.customer_id ? '' : '（保存客户后可上传）'}</div>
            <div class="field full cust-images" id="custImages">
              <div class="cust-img-list" id="custImgList"></div>
              <label class="cust-upload" id="custUploadWrap" style="${v.customer_id ? '' : 'display:none'}">
                <input type="file" id="custImgInput" accept="image/*" multiple hidden>
                <button type="button" id="custImgAddBtn">+ 上传图片</button>
              </label>
            </div>
            <div id="f_err" class="err full"></div>
          </div>
          <div class="modal-foot">
            ${isView
              ? '<button class="close" type="button">关闭</button>'
              : '<button id="saveBtn" class="primary" type="button">保存</button><button class="close" type="button">取消</button>'}
          </div>
        </div>`;
      document.body.appendChild(modal);
      // 记录原全局排序号：withWarehouse 客户未显式设置某仓排序时，仍以它作为回退值
      modal.dataset.globalSort = String(v.sort_order != null && v.sort_order !== '' ? v.sort_order : 9999);
      modal.querySelectorAll('.close').forEach((b) => (b.onclick = () => modal.remove()));

      // ★ 仓库 checkbox 联动 sort_order 输入框启用/禁用
      if (cfg.withWarehouse && !isView) {
        const whBoxes = modal.querySelectorAll('#f_wh input[type="checkbox"]');
        whBoxes.forEach((cb) => {
          cb.addEventListener('change', () => {
            const soInput = modal.querySelector(`[id="f_sort_${cb.value}"]`);
            if (soInput) soInput.disabled = !cb.checked;
          });
        });
      }

      if (!isView) modal.querySelector('#saveBtn').onclick = () => save(mode, v.customer_id, modal);
      // 附件图片：异步渲染 + 上传/删除（仅已有客户；新增客户保存后重新打开即可上传）
      if (v.customer_id) {
        renderCustImages(modal, v.customer_id);
        const imgInput = modal.querySelector('#custImgInput');
        const addBtn = modal.querySelector('#custImgAddBtn');
        if (addBtn && imgInput) {
          addBtn.onclick = () => imgInput.click();
          imgInput.onchange = async () => {
            const files = Array.from(imgInput.files || []);
            imgInput.value = '';
            if (!files.length) return;
            const fd = new FormData();
            files.forEach((f) => fd.append('images', f));
            addBtn.disabled = true; addBtn.textContent = '上传中…';
            try {
              await API.upload('/customers/' + v.customer_id + '/images', fd);
              renderCustImages(modal, v.customer_id);
            } catch (ex) { alert('上传失败：' + ex.message); }
            finally { addBtn.disabled = false; addBtn.textContent = '+ 上传图片'; }
          };
        }
      }
    }

    async function renderCustImages(modal, customerId) {
      const list = modal.querySelector('#custImgList');
      if (!list) return;
      try {
        const r = await API.get('/customers/' + customerId + '/images');
        const imgs = r.data || [];
        list.innerHTML = imgs.length
          ? imgs.map((im) => `<div class="cust-img-item">
              <img data-cust-img="${esc(im.image_id)}" alt="${esc(im.image_name || '附件')}" title="${esc(im.image_name || '')}">
              <button type="button" class="cust-img-del" data-img-id="${esc(im.image_id)}" title="删除图片">×</button>
            </div>`).join('')
          : '<span class="muted">暂无附件图片</span>';
        hydrateCustImages(list);
        list.querySelectorAll('.cust-img-del').forEach((btn) => {
          btn.onclick = async () => {
            if (!confirm('确认删除该图片？')) return;
            try {
              await API.del('/customers/images/' + btn.dataset.imgId);
              renderCustImages(modal, customerId);
            } catch (ex) { alert('删除失败：' + ex.message); }
          };
        });
      } catch (ex) { list.innerHTML = '<span class="muted">图片加载失败</span>'; }
    }

    function collect(modal) {
      const val = (id) => {
        const el = modal.querySelector('#' + id);
        return el ? String(el.value || '').trim() : '';
      };
      const wh = cfg.withWarehouse
        ? Array.from(modal.querySelectorAll('#f_wh input[type="checkbox"]:checked')).map((x) => x.value)
        : [];
      const p = {
        customer_type: cfg.type,
        customer_code: val('f_code') || null,
        company_name: val('f_company'),
        short_name: val('f_short'),
        warehouse: wh,
        contact_person: val('f_contact'),
        phone: val('f_phone'),
        address: val('f_address'),
        erp_version: val('f_erp'),
        product_type: val('f_product'),
        ecommerce_platform: val('f_platform'),
        product_count: val('f_count') || 0,
        payment_account: val('f_account'),
        prepaid_price: val('f_price') || 0,
        cutoff_time: val('f_cutoff') || null,
        logistics_control: val('f_logistics'),
        expiry_mgmt: val('f_expiry'),
        coop_status: val('f_coop'),
        remark: val('f_remark'),
      };

      // ★ 分仓独立 sort_order 收集（withWarehouse 客户）
      if (cfg.withWarehouse && wh.length) {
        const ws = {};
        for (const checkedWh of wh) {
          const soVal = val('f_sort_' + checkedWh);
          if (soVal !== '' && soVal !== null && soVal !== undefined) {
            const so = Number(soVal);
            if (Number.isInteger(so) && so > 0) ws[checkedWh] = so;
          }
        }
        if (Object.keys(ws).length) p.warehouse_sorts = ws;
        // 保留客户原有全局排序号（未单独设置排序的仓库仍以它为回退值），不要清成 9999
        const keep = Number(modal.dataset.globalSort);
        p.sort_order = Number.isFinite(keep) && keep > 0 ? keep : 9999;
      } else {
        // 非 withWarehouse 或未选任何仓：走全局 sort_order
        const soVal = val('f_sort_order');
        p.sort_order = soVal === '' ? 9999 : Number(soVal);
      }
      return p;
    }

    async function save(mode, id, modal) {
      const p = collect(modal);
      const errEl = modal.querySelector('#f_err');
      if (!p.company_name) { errEl.textContent = '公司全称必填'; return; }
      if (cfg.withWarehouse && !p.warehouse.length) { errEl.textContent = '所在仓库至少选择一项'; return; }

      // ★ 分仓独立排序号校验
      if (p.warehouse_sorts) {
        for (const [wh, soVal] of Object.entries(p.warehouse_sorts)) {
          if (!Number.isInteger(soVal) || soVal <= 0) {
            errEl.textContent = `${wh}排序号必须为正整数`;
            return;
          }
        }
      }
      // 全局 sort_order 校验（非 withWarehouse 路径）
      if (!cfg.withWarehouse && p.sort_order !== 9999) {
        if (!Number.isInteger(p.sort_order) || p.sort_order <= 0) {
          errEl.textContent = '排序号必须为正整数（留空则排最后）';
          return;
        }
      }

      const saveBtn = modal.querySelector('#saveBtn');
      if (saveBtn) { saveBtn.disabled = true; saveBtn.textContent = '保存中…'; }
      try {
        if (mode === 'create') await API.post('/customers', p);
        else await API.put('/customers/' + id, p);
        modal.remove();
        load();
      } catch (ex) {
        errEl.textContent = ex.message;
        if (saveBtn) { saveBtn.disabled = false; saveBtn.textContent = '保存'; }
      }
    }

    async function toggle(row) {
      if (!confirm(`确认将「${row.company_name}」${row.coop_status === '合作中' ? '暂停合作' : '恢复合作'}？`)) return;
      try {
        await API.post('/customers/' + row.customer_id + '/toggle-status', {});
        load();
      } catch (ex) { alert(ex.message); }
    }

    // ---------- Excel 导入与结果弹窗 ----------
    async function doImport(file) {
      const fd = new FormData();
      fd.append('file', file);
      fd.append('customer_type', cfg.type);
      try {
        const r = await API.upload('/customers/import', fd);
        showImportResult(r);
        load();
      } catch (ex) {
        alert('导入失败：' + ex.message);
      }
    }

    function showImportResult(r) {
      const failures = r.failures || [];
      const modal = document.createElement('div');
      modal.className = 'modal-overlay';
      modal.innerHTML = `
        <div class="modal wide">
          <div class="modal-head"><span>导入结果</span><button class="close" type="button">×</button></div>
          <div class="modal-body import-result">
            <div class="result-ok">导入成功 ${r.success} 条（新增 ${r.created} / 更新 ${r.updated}）${failures.length ? `，失败 ${failures.length} 条` : ''}</div>
            ${failures.length ? `
            <div class="result-title">导入失败清单（已跳过，可修正后重新导入）</div>
            <table class="grid fail-grid">
              <thead><tr><th>Excel 行号</th><th>错误原因</th></tr></thead>
              <tbody>${failures.map((f) => `<tr><td>第 ${f.row} 行</td><td>${esc(f.reason)}</td></tr>`).join('')}</tbody>
            </table>` : ''}
          </div>
          <div class="modal-foot"><button class="close primary" type="button">关闭</button></div>
        </div>`;
      document.body.appendChild(modal);
      modal.querySelectorAll('.close').forEach((b) => (b.onclick = () => modal.remove()));
    }

    return function mount(pageHost) {
      host = pageHost;
      // 仓储客户：全展开字段多，页面加紧凑/禁换行类；加载慢时再逐档收紧（CSS 媒体查询按宽度）
      if (cfg.withWarehouse) host.classList.add('cust-wide-page');
      load();
    };
  }

  window.ERP_PAGES = window.ERP_PAGES || {};
  Object.keys(CONFIG).forEach((k) => { window.ERP_PAGES[k] = createPage(CONFIG[k]); });
  // 兼容旧持久化 Tab：独立实例，避免与其他页共享 host
  window.ERP_PAGES.customers = createPage(CONFIG.cust_wh);
})();
