// ============================================================
//  充值记录（顶级直达主菜单）：快递充值 + 客户充值（单页双 Tab）
//  ------------------------------------------------------------
//  ★ 快照原则：单价取录入时的当前单价（可人工调整），折算单号=floor(金额/单价)；
//    记录保存后单价与折算锁定，编辑仅改金额/备注/截图，历史不随单价变更重算。
//  ★ 图片：input=file → FileReader 预览 → FormData multipart 上传 → 后端 BLOB 存储；
//    列表缩略图走带鉴权的 /api/recharge/image/:id。
//  ★ OCR 预留：识别按钮暂不显示，后端预留接口即可；当前金额人工录入与校验。
// ============================================================
(function () {
  'use strict';
  const PAGE = 'recharge_records';
  const BASE = '/recharge';
  const $ = (host, id) => host.querySelector('#' + String(id).replace(/^#/, ''));
  const esc = (s) => (window.ERP && typeof ERP.esc === 'function')
    ? ERP.esc(s) : String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  // ★ 第四批：提交前统一日历校验（datetime-local 的日期部分），错误文案与后端一致
  function timeCalendarError(v) {
    const d = String(v || '').slice(0, 10);
    if (!d) return '';
    if (typeof window !== 'undefined' && window.ERP && typeof window.ERP.validateYMD === 'function') return window.ERP.validateYMD(d, '时间');
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(d);
    if (!m) return '时间格式应为 YYYY-MM-DD HH:mm';
    const dt = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    return (dt.getFullYear() === Number(m[1]) && dt.getMonth() === Number(m[2]) - 1 && dt.getDate() === Number(m[3]))
      ? '' : '时间格式应为 YYYY-MM-DD HH:mm';
  }
  function toast(msg, kind) {
    if (window.ERP && typeof ERP.toast === 'function') ERP.toast(msg, kind);
    else alert(msg);
  }
  function num(x, d) {
    const n = Number(x);
    return isFinite(n) ? n.toFixed(d == null ? 2 : d) : '0';
  }
  function nowLocal() {
    const d = new Date();
    const pad = (x) => String(x).padStart(2, '0');
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + 'T' + pad(d.getHours()) + ':' + pad(d.getMinutes());
  }

  let host = null;
  const mounted = {};
  let activeTab = 'express';

  // ---------- 通用：状态化分页列表渲染 ----------
  function pager(page, pages, total, ids) {
    return '<div class="pager">'
      + '<button id="' + ids.prev + '" ' + (page <= 1 ? 'disabled' : '') + '>上一页</button>'
      + '<span>第 ' + page + ' / ' + pages + ' 页（共 ' + total + ' 条）</span>'
      + '<button id="' + ids.next + '" ' + (page >= pages ? 'disabled' : '') + '>下一页</button>'
      + '</div>';
  }

  // ============================================================
  //  模块一：快递充值
  // ============================================================
  function createExpress(hostEl) {
    const st = { companies: [], q: '', dateFrom: '', dateTo: '', companyId: '', page: 1, pageSize: 20, total: 0 };

    function shell() {
      hostEl.innerHTML = ''
        + '<div class="rc-section-head"><h3>快递充值</h3><span class="hint">我们向快递公司购买/充值的记录 · 单价变更实时生效，历史记录不重算</span></div>'
        + '<div class="toolbar">'
        + '<button id="expAddCompany" class="primary">+ 快递公司</button>'
        + '<button id="expAddRecord">+ 充值记录</button>'
        + '<span class="toolbar-spacer"></span>'
        + '<button id="expExport" class="ghost">导出 Excel</button>'
        + '</div>'
        + '<div class="rc-block"><div class="rc-block-head"><b>快递公司档案</b><span class="hint">当前充值单价 · 点击「单价历史」查看变更记录</span></div><div id="expCompanyList"></div></div>'
        + '<div class="rc-filter" id="expFilter">'
        + '<label>快递公司 <select id="expFCompany"><option value="">全部</option></select></label>'
        + '<label>充值时间 <input type="date" id="expFFrom"> 至 <input type="date" id="expFTo"></label>'
        + '<label>关键字 <input id="expFQ" placeholder="公司/备注"></label>'
        + '<button id="expSearch">查询</button><button id="expReset" class="ghost">重置</button>'
        + '</div>'
        + '<div id="expRecords"></div>';
      bind();
      loadCompanies();
      loadRecords();
    }

    function bind() {
      $(hostEl, 'expAddCompany').onclick = () => companyForm(null);
      $(hostEl, 'expAddRecord').onclick = () => recordForm(null);
      $(hostEl, 'expSearch').onclick = () => {
        st.companyId = $(hostEl, 'expFCompany').value;
        st.dateFrom = $(hostEl, 'expFFrom').value;
        st.dateTo = $(hostEl, 'expFTo').value;
        st.q = $(hostEl, 'expFQ').value.trim();
        st.page = 1; loadRecords();
      };
      $(hostEl, 'expReset').onclick = () => {
        st.companyId = ''; st.dateFrom = ''; st.dateTo = ''; st.q = ''; st.page = 1;
        $(hostEl, 'expFCompany').value = ''; $(hostEl, 'expFFrom').value = '';
        $(hostEl, 'expFTo').value = ''; $(hostEl, 'expFQ').value = '';
        loadRecords();
      };
      $(hostEl, 'expExport').onclick = async () => {
        try {
          const p = new URLSearchParams({ scope: 'express' });
          if (st.companyId) p.set('company_id', st.companyId);
          if (st.dateFrom) p.set('dateFrom', st.dateFrom);
          if (st.dateTo) p.set('dateTo', st.dateTo);
          if (st.q) p.set('q', st.q);
          await API.download(BASE + '/records/export?' + p.toString(), '快递充值记录.xlsx');
        } catch (e) { toast(e.message || '导出失败', 'error'); }
      };
    }

    async function loadCompanies() {
      try {
        const r = await API.get(BASE + '/companies');
        st.companies = r.data || [];
        const sel = $(hostEl, 'expFCompany');
        if (sel) {
          sel.innerHTML = '<option value="">全部</option>' + st.companies.map((c) =>
            '<option value="' + c.company_id + '">' + esc(c.company_name) + '</option>').join('');
          sel.value = st.companyId;
        }
        const box = $(hostEl, 'expCompanyList');
        if (!box) return;
        if (!st.companies.length) { box.innerHTML = '<div class="empty">暂无快递公司，请点击「+ 快递公司」新增</div>'; return; }
        box.innerHTML = '<table class="grid"><thead><tr><th>快递公司</th><th>当前单价</th><th>单价变更次数</th><th>备注</th><th style="width:220px">操作</th></tr></thead><tbody>'
          + st.companies.map((c) => '<tr>'
            + '<td>' + esc(c.company_name) + '</td>'
            + '<td class="num">¥' + num(c.current_price, 4) + '</td>'
            + '<td class="num">' + c.price_history_count + '</td>'
            + '<td>' + esc(c.remark) + '</td>'
            + '<td class="ops"><button class="mini" data-act="edit" data-id="' + c.company_id + '">编辑</button>'
            + '<button class="mini" data-act="history" data-id="' + c.company_id + '">单价历史</button>'
            + '<button class="mini danger" data-act="del" data-id="' + c.company_id + '">删除</button></td>'
            + '</tr>').join('') + '</tbody></table>';
        box.querySelectorAll('button[data-act]').forEach((b) => {
          b.onclick = () => {
            const id = b.dataset.id;
            const c = st.companies.find((x) => x.company_id === Number(id));
            if (b.dataset.act === 'edit') companyForm(c);
            else if (b.dataset.act === 'history') priceHistory('express', id);
            else if (b.dataset.act === 'del') delConfirm('快递公司「' + c.company_name + '」', BASE + '/companies/' + id, loadCompanies);
          };
        });
      } catch (e) { toast(e.message || '加载快递公司失败', 'error'); }
    }

    async function loadRecords() {
      try {
        const p = new URLSearchParams({ scope: 'express', page: st.page, pageSize: st.pageSize });
        if (st.companyId) p.set('company_id', st.companyId);
        if (st.dateFrom) p.set('dateFrom', st.dateFrom);
        if (st.dateTo) p.set('dateTo', st.dateTo);
        if (st.q) p.set('q', st.q);
        const r = await API.get(BASE + '/records?' + p.toString());
        st.total = r.total || 0;
        const pages = Math.max(1, Math.ceil(st.total / st.pageSize));
        const box = $(hostEl, 'expRecords');
        if (!box) return;
        let html = '<div class="rc-block-head" style="margin-top:14px"><b>充值记录</b><span class="hint">共 ' + st.total + ' 条</span></div>';
        if (!r.data || !r.data.length) html += '<div class="empty">暂无充值记录</div>';
        else {
          html += '<table class="grid"><thead><tr><th>充值时间</th><th>快递公司</th><th class="num">金额</th><th class="num">单价(快照)</th>'
            + '<th class="num">折算单号</th><th>截图</th><th>备注</th><th>录入人</th><th style="width:130px">操作</th></tr></thead><tbody>'
            + r.data.map((x) => '<tr>'
              + '<td>' + esc(x.recharge_time) + '</td>'
              + '<td>' + esc(x.company_name) + '</td>'
              + '<td class="num">¥' + num(x.amount) + '</td>'
              + '<td class="num">¥' + num(x.unit_price, 4) + '</td>'
              + '<td class="num">' + x.waybill_count + '</td>'
              + '<td>' + (x.image_mime ? '<img class="rc-thumb" src="' + BASE + '/image/' + x.record_id + '" data-full="' + BASE + '/image/' + x.record_id + '" alt="截图">' : '—') + '</td>'
              + '<td>' + esc(x.remark) + '</td>'
              + '<td>' + esc(x.created_by) + '</td>'
              + '<td class="ops"><button class="mini" data-rec="' + x.record_id + '">编辑</button>'
              + '<button class="mini danger" data-del="' + x.record_id + '">删除</button></td>'
              + '</tr>').join('') + '</tbody></table>';
        }
        html += pager(st.page, pages, st.total, { prev: 'expPrev', next: 'expNext' });
        box.innerHTML = html;
        const pv = $(hostEl, 'expPrev'), nx = $(hostEl, 'expNext');
        if (pv) pv.onclick = () => { if (st.page > 1) { st.page--; loadRecords(); } };
        if (nx) nx.onclick = () => { if (st.page < pages) { st.page++; loadRecords(); } };
        box.querySelectorAll('button[data-rec]').forEach((b) => {
          b.onclick = () => recordForm(r.data.find((x) => x.record_id === Number(b.dataset.rec)));
        });
        box.querySelectorAll('button[data-del]').forEach((b) => {
          b.onclick = () => delConfirm('该充值记录', BASE + '/records/' + b.dataset.del, loadRecords);
        });
        box.querySelectorAll('img.rc-thumb').forEach((img) => {
          img.onclick = () => viewImage(img.dataset.full);
        });
      } catch (e) { toast(e.message || '加载充值记录失败', 'error'); }
    }

    shell();
    return shell; // 返回重新渲染入口（供刷新）
  }

  // ============================================================
  //  模块二：客户充值（含面单领用 + 库存统计）
  // ============================================================
  function createCustomer(hostEl) {
    const st = { links: [], customers: [], q: '', dateFrom: '', dateTo: '', customerId: '', linkId: '', page: 1, pageSize: 20, total: 0 };
    const sub = { tab: 'recharge', issuePage: 1, issueTotal: 0 };

    function shell() {
      hostEl.innerHTML = ''
        + '<div class="rc-section-head"><h3>客户充值</h3><span class="hint">客户来自基础资料 → 客户资料 · 按「客户+快递」独立维护单价与库存</span></div>'
        + '<div class="toolbar">'
        + '<button id="cusAddLink" class="primary">+ 客户快递配置</button>'
        + '<button id="cusAddRecord">+ 充值记录</button>'
        + '<button id="cusAddIssue">+ 面单领用</button>'
        + '<span class="toolbar-spacer"></span>'
        + '<button id="cusExport" class="ghost">导出充值记录</button>'
        + '</div>'
        + '<div class="rc-block"><div class="rc-block-head"><b>客户 + 快递单价配置</b><span class="hint">同一客户下每个快递独立单价，变更实时生效</span></div><div id="cusLinkList"></div></div>'
        + '<div class="tabs rc-subtabs">'
        + '<button class="tab active" data-sub="recharge">充值记录</button>'
        + '<button class="tab" data-sub="issue">面单领用记录</button>'
        + '<button class="tab" data-sub="stock">库存统计</button>'
        + '</div>'
        + '<div id="cusSubRecharge" class="rc-panel">'
        + '<div class="rc-filter">'
        + '<label>客户 <select id="cusFCustomer"><option value="">全部</option></select></label>'
        + '<label>快递 <select id="cusFLink"><option value="">全部</option></select></label>'
        + '<label>充值时间 <input type="date" id="cusFFrom"> 至 <input type="date" id="cusFTo"></label>'
        + '<label>关键字 <input id="cusFQ" placeholder="客户/快递/备注"></label>'
        + '<button id="cusSearch">查询</button><button id="cusReset" class="ghost">重置</button>'
        + '</div><div id="cusRecords"></div></div>'
        + '<div id="cusSubIssue" class="rc-panel" style="display:none;">'
        + '<div class="rc-filter">'
        + '<label>客户 <select id="issFCustomer"><option value="">全部</option></select></label>'
        + '<label>快递 <input id="issFCarrier" placeholder="快递名称"></label>'
        + '<label>领用时间 <input type="date" id="issFFrom"> 至 <input type="date" id="issFTo"></label>'
        + '<button id="issSearch">查询</button><button id="issReset" class="ghost">重置</button>'
        + '<span class="toolbar-spacer"></span><button id="issExport" class="ghost">导出</button>'
        + '</div><div id="cusIssues"></div></div>'
        + '<div id="cusSubStock" class="rc-panel" style="display:none;">'
        + '<div class="rc-filter">'
        + '<label>客户 <select id="stkFCustomer"><option value="">全部</option></select></label>'
        + '<label>快递 <input id="stkFCarrier" placeholder="快递名称"></label>'
        + '<button id="stkSearch">查询</button><button id="stkExport" class="ghost">导出库存统计</button>'
        + '</div><div id="cusStock"></div></div>';
      bind();
      Promise.all([loadCustomers(), loadLinks()]).then(() => { loadRecords(); loadIssues(); loadStock(); });
    }

    function bind() {
      hostEl.querySelectorAll('.rc-subtabs .tab').forEach((t) => {
        t.onclick = () => {
          sub.tab = t.dataset.sub;
          hostEl.querySelectorAll('.rc-subtabs .tab').forEach((x) => x.classList.toggle('active', x === t));
          ['recharge', 'issue', 'stock'].forEach((k) => {
            const p = $(hostEl, 'cusSub' + k.charAt(0).toUpperCase() + k.slice(1));
            if (p) p.style.display = k === sub.tab ? 'block' : 'none';
          });
        };
      });
      $(hostEl, 'cusAddLink').onclick = () => linkForm(null);
      $(hostEl, 'cusAddRecord').onclick = () => recordForm(null);
      $(hostEl, 'cusAddIssue').onclick = () => issueForm(null);
      $(hostEl, 'cusSearch').onclick = () => {
        st.customerId = $(hostEl, 'cusFCustomer').value;
        st.linkId = $(hostEl, 'cusFLink').value;
        st.dateFrom = $(hostEl, 'cusFFrom').value;
        st.dateTo = $(hostEl, 'cusFTo').value;
        st.q = $(hostEl, 'cusFQ').value.trim();
        st.page = 1; loadRecords();
      };
      $(hostEl, 'cusReset').onclick = () => {
        st.customerId = ''; st.linkId = ''; st.dateFrom = ''; st.dateTo = ''; st.q = ''; st.page = 1;
        ['cusFCustomer', 'cusFLink', 'cusFFrom', 'cusFTo', 'cusFQ'].forEach((id) => { const e = $(hostEl, id); if (e) e.value = ''; });
        loadRecords();
      };
      $(hostEl, 'cusExport').onclick = async () => {
        try {
          const p = new URLSearchParams({ scope: 'customer' });
          if (st.customerId) p.set('customer_id', st.customerId);
          if (st.linkId) p.set('link_id', st.linkId);
          if (st.dateFrom) p.set('dateFrom', st.dateFrom);
          if (st.dateTo) p.set('dateTo', st.dateTo);
          if (st.q) p.set('q', st.q);
          await API.download(BASE + '/records/export?' + p.toString(), '客户充值记录.xlsx');
        } catch (e) { toast(e.message || '导出失败', 'error'); }
      };
      $(hostEl, 'issSearch').onclick = () => { sub.issuePage = 1; loadIssues(); };
      $(hostEl, 'issReset').onclick = () => {
        ['issFCustomer', 'issFCarrier', 'issFFrom', 'issFTo'].forEach((id) => { const e = $(hostEl, id); if (e) e.value = ''; });
        sub.issuePage = 1; loadIssues();
      };
      $(hostEl, 'issExport').onclick = async () => {
        try {
          const m = new URLSearchParams();
          const cid = $(hostEl, 'issFCustomer').value; if (cid) m.set('customer_id', cid);
          const car = $(hostEl, 'issFCarrier').value.trim(); if (car) m.set('carrier', car);
          const f = $(hostEl, 'issFFrom').value; if (f) m.set('dateFrom', f);
          const t = $(hostEl, 'issFTo').value; if (t) m.set('dateTo', t);
          await API.download(BASE + '/issues/export?' + m.toString(), '面单领用记录.xlsx');
        } catch (e) { toast(e.message || '导出失败', 'error'); }
      };
      $(hostEl, 'stkSearch').onclick = () => loadStock();
      $(hostEl, 'stkExport').onclick = async () => {
        try {
          const m = new URLSearchParams();
          const cid = $(hostEl, 'stkFCustomer').value; if (cid) m.set('customer_id', cid);
          const car = $(hostEl, 'stkFCarrier').value.trim(); if (car) m.set('carrier', car);
          await API.download(BASE + '/stock/export?' + m.toString(), '充值库存统计.xlsx');
        } catch (e) { toast(e.message || '导出失败', 'error'); }
      };
    }

    async function loadCustomers() {
      try {
        const r = await API.get(BASE + '/customers');
        st.customers = r.data || [];
        const opts = '<option value="">全部</option>' + st.customers.map((c) =>
          '<option value="' + c.customer_id + '">' + esc(c.company_name) + '</option>').join('');
        ['cusFCustomer', 'issFCustomer', 'stkFCustomer'].forEach((id) => {
          const e = $(hostEl, id); if (e) { e.innerHTML = opts; e.value = (id === 'cusFCustomer' ? st.customerId : ''); }
        });
      } catch (e) { toast(e.message || '加载客户失败', 'error'); }
    }

    async function loadLinks() {
      try {
        const r = await API.get(BASE + '/links');
        st.links = r.data || [];
        const sel = $(hostEl, 'cusFLink');
        if (sel) {
          sel.innerHTML = '<option value="">全部</option>' + st.links.map((l) =>
            '<option value="' + l.link_id + '">' + esc(l.customer_name) + ' · ' + esc(l.carrier) + '</option>').join('');
          sel.value = st.linkId;
        }
        const box = $(hostEl, 'cusLinkList');
        if (!box) return;
        if (!st.links.length) { box.innerHTML = '<div class="empty">暂无配置，请点击「+ 客户快递配置」</div>'; return; }
        box.innerHTML = '<table class="grid"><thead><tr><th>客户</th><th>快递</th><th class="num">当前单价</th><th>单价变更次数</th><th>备注</th><th style="width:220px">操作</th></tr></thead><tbody>'
          + st.links.map((l) => '<tr>'
            + '<td>' + esc(l.customer_name) + '</td><td>' + esc(l.carrier) + '</td>'
            + '<td class="num">¥' + num(l.current_price, 4) + '</td>'
            + '<td class="num">' + l.price_history_count + '</td>'
            + '<td>' + esc(l.remark) + '</td>'
            + '<td class="ops"><button class="mini" data-act="edit" data-id="' + l.link_id + '">编辑</button>'
            + '<button class="mini" data-act="history" data-id="' + l.link_id + '">单价历史</button>'
            + '<button class="mini danger" data-act="del" data-id="' + l.link_id + '">删除</button></td>'
            + '</tr>').join('') + '</tbody></table>';
        box.querySelectorAll('button[data-act]').forEach((b) => {
          b.onclick = () => {
            const l = st.links.find((x) => x.link_id === Number(b.dataset.id));
            if (b.dataset.act === 'edit') linkForm(l);
            else if (b.dataset.act === 'history') priceHistory('customer', b.dataset.id);
            else delConfirm('客户快递配置「' + l.customer_name + ' · ' + l.carrier + '」', BASE + '/links/' + b.dataset.id, loadLinks);
          };
        });
      } catch (e) { toast(e.message || '加载客户快递配置失败', 'error'); }
    }

    async function loadRecords() {
      try {
        const p = new URLSearchParams({ scope: 'customer', page: st.page, pageSize: st.pageSize });
        if (st.customerId) p.set('customer_id', st.customerId);
        if (st.linkId) p.set('link_id', st.linkId);
        if (st.dateFrom) p.set('dateFrom', st.dateFrom);
        if (st.dateTo) p.set('dateTo', st.dateTo);
        if (st.q) p.set('q', st.q);
        const r = await API.get(BASE + '/records?' + p.toString());
        st.total = r.total || 0;
        const pages = Math.max(1, Math.ceil(st.total / st.pageSize));
        const box = $(hostEl, 'cusRecords');
        if (!box) return;
        let html = '<div class="rc-block-head" style="margin-top:14px"><b>客户充值记录</b><span class="hint">共 ' + st.total + ' 条</span></div>';
        if (!r.data || !r.data.length) html += '<div class="empty">暂无客户充值记录</div>';
        else {
          html += '<table class="grid"><thead><tr><th>充值时间</th><th>客户</th><th>快递</th><th class="num">金额</th><th class="num">单价(快照)</th>'
            + '<th class="num">折算单号</th><th>截图</th><th>备注</th><th style="width:130px">操作</th></tr></thead><tbody>'
            + r.data.map((x) => '<tr>'
              + '<td>' + esc(x.recharge_time) + '</td><td>' + esc(x.customer_name) + '</td><td>' + esc(x.carrier) + '</td>'
              + '<td class="num">¥' + num(x.amount) + '</td><td class="num">¥' + num(x.unit_price, 4) + '</td>'
              + '<td class="num">' + x.waybill_count + '</td>'
              + '<td>' + (x.image_mime ? '<img class="rc-thumb" src="' + BASE + '/image/' + x.record_id + '" data-full="' + BASE + '/image/' + x.record_id + '" alt="截图">' : '—') + '</td>'
              + '<td>' + esc(x.remark) + '</td>'
              + '<td class="ops"><button class="mini" data-rec="' + x.record_id + '">编辑</button>'
              + '<button class="mini danger" data-del="' + x.record_id + '">删除</button></td>'
              + '</tr>').join('') + '</tbody></table>';
        }
        html += pager(st.page, pages, st.total, { prev: 'cusPrev', next: 'cusNext' });
        box.innerHTML = html;
        const pv = $(hostEl, 'cusPrev'), nx = $(hostEl, 'cusNext');
        if (pv) pv.onclick = () => { if (st.page > 1) { st.page--; loadRecords(); } };
        if (nx) nx.onclick = () => { if (st.page < pages) { st.page++; loadRecords(); } };
        box.querySelectorAll('button[data-rec]').forEach((b) => {
          b.onclick = () => recordForm(r.data.find((x) => x.record_id === Number(b.dataset.rec)));
        });
        box.querySelectorAll('button[data-del]').forEach((b) => {
          b.onclick = () => delConfirm('该充值记录', BASE + '/records/' + b.dataset.del, loadRecords);
        });
        box.querySelectorAll('img.rc-thumb').forEach((img) => { img.onclick = () => viewImage(img.dataset.full); });
      } catch (e) { toast(e.message || '加载客户充值记录失败', 'error'); }
    }

    async function loadIssues() {
      try {
        const m = new URLSearchParams({ page: sub.issuePage, pageSize: st.pageSize });
        const cid = $(hostEl, 'issFCustomer').value; if (cid) m.set('customer_id', cid);
        const car = $(hostEl, 'issFCarrier').value.trim(); if (car) m.set('carrier', car);
        const f = $(hostEl, 'issFFrom').value; if (f) m.set('dateFrom', f);
        const t = $(hostEl, 'issFTo').value; if (t) m.set('dateTo', t);
        const r = await API.get(BASE + '/issues?' + m.toString());
        sub.issueTotal = r.total || 0;
        const pages = Math.max(1, Math.ceil(sub.issueTotal / st.pageSize));
        const box = $(hostEl, 'cusIssues');
        if (!box) return;
        let html = '<div class="rc-block-head"><b>面单领用记录</b><span class="hint">共 ' + sub.issueTotal + ' 条</span></div>';
        if (!r.data || !r.data.length) html += '<div class="empty">暂无面单领用记录</div>';
        else {
          html += '<table class="grid"><thead><tr><th>领用时间</th><th>客户</th><th>快递</th><th class="num">领用数量</th><th>备注</th><th>录入人</th><th style="width:130px">操作</th></tr></thead><tbody>'
            + r.data.map((x) => '<tr><td>' + esc(x.issue_time) + '</td><td>' + esc(x.customer_name) + '</td><td>' + esc(x.carrier) + '</td>'
              + '<td class="num">' + x.quantity + '</td><td>' + esc(x.remark) + '</td><td>' + esc(x.created_by) + '</td>'
              + '<td class="ops"><button class="mini" data-iedit="' + x.issue_id + '">编辑</button>'
              + '<button class="mini danger" data-idel="' + x.issue_id + '">删除</button></td></tr>').join('') + '</tbody></table>';
        }
        html += pager(sub.issuePage, pages, sub.issueTotal, { prev: 'issPrev', next: 'issNext' });
        box.innerHTML = html;
        const pv = $(hostEl, 'issPrev'), nx = $(hostEl, 'issNext');
        if (pv) pv.onclick = () => { if (sub.issuePage > 1) { sub.issuePage--; loadIssues(); } };
        if (nx) nx.onclick = () => { if (sub.issuePage < pages) { sub.issuePage++; loadIssues(); } };
        box.querySelectorAll('button[data-iedit]').forEach((b) => {
          b.onclick = () => issueForm(r.data.find((x) => x.issue_id === Number(b.dataset.iedit)));
        });
        box.querySelectorAll('button[data-idel]').forEach((b) => {
          b.onclick = () => delConfirm('该领用记录', BASE + '/issues/' + b.dataset.idel, () => { loadIssues(); loadStock(); });
        });
      } catch (e) { toast(e.message || '加载领用记录失败', 'error'); }
    }

    async function loadStock() {
      try {
        const m = new URLSearchParams();
        const cid = $(hostEl, 'stkFCustomer').value; if (cid) m.set('customer_id', cid);
        const car = $(hostEl, 'stkFCarrier').value.trim(); if (car) m.set('carrier', car);
        const r = await API.get(BASE + '/stock?' + m.toString());
        const box = $(hostEl, 'cusStock');
        if (!box) return;
        let html = '<div class="rc-block-head"><b>库存统计（客户 + 快递）</b><span class="hint">实时汇总：累计充值 − 累计领用，共 ' + (r.total || 0) + ' 组</span></div>';
        if (!r.data || !r.data.length) html += '<div class="empty">暂无库存数据</div>';
        else {
          html += '<table class="grid"><thead><tr><th>客户</th><th>快递</th><th class="num">累计充值单号</th><th class="num">累计领用单号</th><th class="num">剩余库存</th></tr></thead><tbody>'
            + r.data.map((x) => '<tr><td>' + esc(x.customer_name) + '</td><td>' + esc(x.carrier) + '</td>'
              + '<td class="num">' + x.total_recharge + '</td><td class="num">' + x.total_issued + '</td>'
              + '<td class="num"' + (x.remaining < 0 ? ' style="color:#d9534f;font-weight:600"' : '') + '>' + x.remaining + '</td></tr>').join('') + '</tbody></table>';
        }
        box.innerHTML = html;
      } catch (e) { toast(e.message || '加载库存统计失败', 'error'); }
    }

    shell();
    return shell;
  }

  // ============================================================
  //  弹窗：快递公司 / 客户快递配置 / 单价历史
  // ============================================================
  function modal(title, bodyHtml, onSave) {
    const el = document.createElement('div');
    el.className = 'modal-overlay';
    el.innerHTML = '<div class="modal"><div class="modal-head"><span>' + esc(title) + '</span><button class="close" type="button">×</button></div>'
      + '<div class="modal-body">' + bodyHtml + '<div class="err full" style="display:none"></div></div>'
      + '<div class="modal-foot"><button class="primary" type="button">保存</button><button class="close" type="button">取消</button></div></div>';
    document.body.appendChild(el);
    el.querySelectorAll('.close').forEach((b) => { b.onclick = () => el.remove(); });
    const errEl = el.querySelector('.err');
    const saveBtn = el.querySelector('.modal-foot .primary');
    saveBtn.onclick = async () => {
      errEl.style.display = 'none';
      saveBtn.disabled = true; saveBtn.textContent = '保存中…';
      try { await onSave(el, errEl); el.remove(); }
      catch (e) { errEl.textContent = e.message || '保存失败'; errEl.style.display = 'block'; saveBtn.disabled = false; saveBtn.textContent = '保存'; }
    };
    return el;
  }
  function field(label, inner) { return '<label class="field">' + label + inner + '</label>'; }
  function val(el, id) { const e = el.querySelector('#' + id); return e ? e.value.trim() : ''; }

  function companyForm(c) {
    modal(c ? '编辑快递公司' : '新增快递公司',
      field('公司名称*', '<input id="f_name" value="' + esc(c ? c.company_name : '') + '">')
      + field('当前充值单价*', '<input id="f_price" type="number" step="0.0001" min="0.0001" value="' + (c ? c.current_price : '') + '" placeholder="如 0.85">')
      + '<div class="hint full">修改单价将实时生效，历史充值记录不重算；变更自动留痕。</div>'
      + field('备注', '<textarea id="f_remark">' + esc(c ? c.remark : '') + '</textarea>'),
      async (el, errEl) => {
        const name = val(el, 'f_name'); const price = val(el, 'f_price');
        if (!name) throw new Error('公司名称必填');
        if (!(Number(price) > 0)) throw new Error('单价必须大于 0');
        const body = { company_name: name, current_price: price, remark: val(el, 'f_remark') };
        if (c) await API.put(BASE + '/companies/' + c.company_id, body);
        else await API.post(BASE + '/companies', body);
        activeRefresh(); toast('已保存');
      });
  }

  function linkForm(l) {
    modal(l ? '编辑客户快递配置' : '新增客户快递配置',
      (l ? '<div class="hint full">客户：' + esc(l.customer_name) + ' · 快递：' + esc(l.carrier) + '</div>'
        : field('客户*', '<select id="f_customer"><option value="">请选择</option>' + (window.__rcCustomers || []).map((c) =>
          '<option value="' + c.customer_id + '">' + esc(c.company_name) + '</option>').join('') + '</select>')
        + field('快递名称*', '<input id="f_carrier" placeholder="如 中通快递">'))
      + field('当前充值单价*', '<input id="f_price" type="number" step="0.0001" min="0.0001" value="' + (l ? l.current_price : '') + '">')
      + '<div class="hint full">同一客户下每个快递独立单价；修改单价实时生效，历史不重算。</div>'
      + field('备注', '<textarea id="f_remark">' + esc(l ? l.remark : '') + '</textarea>'),
      async (el, errEl) => {
        let body;
        if (l) {
          const price = val(el, 'f_price');
          if (!(Number(price) > 0)) throw new Error('单价必须大于 0');
          body = { current_price: price, remark: val(el, 'f_remark') };
          await API.put(BASE + '/links/' + l.link_id, body);
        } else {
          const cid = val(el, 'f_customer'), carrier = val(el, 'f_carrier'), price = val(el, 'f_price');
          if (!cid || !carrier) throw new Error('请选择客户并填写快递名称');
          if (!(Number(price) > 0)) throw new Error('单价必须大于 0');
          body = { customer_id: cid, carrier, current_price: price, remark: val(el, 'f_remark') };
          await API.post(BASE + '/links', body);
        }
        activeRefresh(); toast('已保存');
      });
  }

  async function priceHistory(scope, id) {
    try {
      const url = scope === 'express' ? BASE + '/companies/' + id + '/history' : BASE + '/links/' + id + '/history';
      const r = await API.get(url);
      const rows = r.data || [];
      const html = rows.length
        ? '<table class="grid"><thead><tr><th>生效时间</th><th class="num">旧单价</th><th class="num">新单价</th><th>操作人</th></tr></thead><tbody>'
          + rows.map((h) => '<tr><td>' + esc(h.effective_at) + '</td><td class="num">' + num(h.old_price, 4) + '</td>'
            + '<td class="num">' + num(h.new_price, 4) + '</td><td>' + esc(h.operator) + '</td></tr>').join('') + '</tbody></table>'
        : '<div class="empty">暂无单价变更记录</div>';
      const el = document.createElement('div');
      el.className = 'modal-overlay';
      el.innerHTML = '<div class="modal wide"><div class="modal-head"><span>单价变更历史</span><button class="close" type="button">×</button></div>'
        + '<div class="modal-body" style="display:block">' + html + '</div>'
        + '<div class="modal-foot"><button class="close" type="button">关闭</button></div></div>';
      document.body.appendChild(el);
      el.querySelectorAll('.close').forEach((b) => { b.onclick = () => el.remove(); });
    } catch (e) { toast(e.message || '加载单价历史失败', 'error'); }
  }

  // ============================================================
  //  弹窗：充值记录录入/编辑（FormData + 图片预览 + 金额校验）
  // ============================================================
  async function recordForm(rec) {
    const scope = rec ? rec.scope : activeTab;
    try {
      let optionsHtml;
      if (scope === 'express') {
        const r = await API.get(BASE + '/companies');
        optionsHtml = (r.data || []).map((c) => '<option value="' + c.company_id + '" data-price="' + c.current_price + '">'
          + esc(c.company_name) + '（当前 ¥' + num(c.current_price, 4) + '）</option>').join('');
      } else {
        const r = await API.get(BASE + '/links');
        window.__rcCustomers = (await API.get(BASE + '/customers')).data || [];
        optionsHtml = (r.data || []).map((l) => '<option value="' + l.link_id + '" data-price="' + l.current_price + '">'
          + esc(l.customer_name) + ' · ' + esc(l.carrier) + '（当前 ¥' + num(l.current_price, 4) + '）</option>').join('');
      }
      const isCustomer = scope === 'customer';
      const selId = isCustomer ? 'f_link' : 'f_company';
      const selLabel = isCustomer ? '客户+快递*' : '快递公司*';
      const selOptions = rec ? '' : optionsHtml; // 编辑时不允许改主体（快照）
      let imgHtml = '';
      if (rec && rec.image_mime) imgHtml = '<div class="hint full"><img class="rc-thumb" src="' + BASE + '/image/' + rec.record_id + '" alt="当前截图"> 当前截图（上传新图将替换）</div>';

      const el = document.createElement('div');
      el.className = 'modal-overlay';
      el.innerHTML = '<div class="modal"><div class="modal-head"><span>' + (rec ? '编辑充值记录' : '录入充值记录') + ' · ' + (isCustomer ? '客户充值' : '快递充值') + '</span><button class="close" type="button">×</button></div>'
        + '<div class="modal-body">'
        + (rec ? '<div class="hint full">' + esc(rec.company_name) + (isCustomer ? ' · ' + esc(rec.carrier) : '') + ' · 单价锁定 ¥' + num(rec.unit_price, 4) + '（快照不可改）</div>'
          : field(selLabel, '<select id="' + selId + '"><option value="">请选择</option>' + selOptions + '</select>'))
        + field('充值时间*', '<input id="f_time" type="datetime-local" value="' + (rec ? esc(rec.recharge_time.replace(' ', 'T')) : nowLocal()) + '">')
        + field('充值金额*', '<input id="f_amount" type="number" step="0.01" min="0.01" value="' + (rec ? rec.amount : '') + '" placeholder="请填写实际打款金额">')
        + (rec ? '' : field('单价（可调整）', '<input id="f_price" type="number" step="0.0001" min="0.0001" placeholder="默认取当前单价，留空则自动取">'))
        + '<div class="rc-calc full">折算单号数 = floor(充值金额 / 单价) = <b id="f_calc">0</b></div>'
        + field('打款截图', '<input id="f_image" type="file" accept="image/jpeg,image/png,image/gif,image/webp,image/bmp">')
        + '<div class="rc-preview full" id="f_preview">' + imgHtml + '</div>'
        + field('备注', '<textarea id="f_remark">' + esc(rec ? rec.remark : '') + '</textarea>')
        + '<div class="err full" style="display:none"></div></div>'
        + '<div class="modal-foot"><button class="primary" type="button">保存</button><button class="close" type="button">取消</button></div></div>';
      document.body.appendChild(el);
      el.querySelectorAll('.close').forEach((b) => { b.onclick = () => el.remove(); });

      const amountEl = el.querySelector('#f_amount');
      const priceEl = el.querySelector('#f_price');
      const selEl = el.querySelector('#' + selId);
      const calcEl = el.querySelector('#f_calc');
      const preview = el.querySelector('#f_preview');
      const errEl = el.querySelector('.err');
      function currentPrice() {
        if (rec) return Number(rec.unit_price);
        if (priceEl && priceEl.value.trim()) return Number(priceEl.value);
        if (selEl && selEl.selectedOptions[0]) return Number(selEl.selectedOptions[0].dataset.price || 0);
        return 0;
      }
      function recalc() {
        const a = Number(amountEl.value), p = currentPrice();
        calcEl.textContent = (a > 0 && p > 0) ? String(Math.floor(a / p)) : '0';
      }
      amountEl.oninput = recalc;
      if (priceEl) priceEl.oninput = recalc;
      if (selEl) selEl.onchange = () => { if (priceEl && priceEl.selectedIndex === 0) priceEl.placeholder = '自动取 ¥' + num(currentPrice(), 4); recalc(); };
      const imgInput = el.querySelector('#f_image');
      imgInput.onchange = () => {
        const f = imgInput.files && imgInput.files[0];
        preview.innerHTML = imgHtml;
        if (!f) return;
        if (!/^image\/(jpeg|png|gif|webp|bmp)$/.test(f.type)) {
          errEl.textContent = '图片格式不支持，请选择 JPG/PNG/GIF/WEBP/BMP'; errEl.style.display = 'block'; imgInput.value = ''; return;
        }
        if (f.size > 5 * 1024 * 1024) {
          errEl.textContent = '图片不能超过 5MB'; errEl.style.display = 'block'; imgInput.value = ''; return;
        }
        errEl.style.display = 'none';
        const reader = new FileReader();
        reader.onload = () => {
          const img = document.createElement('img');
          img.className = 'rc-thumb'; img.src = reader.result; img.alt = '预览';
          preview.appendChild(img);
        };
        reader.readAsDataURL(f);
      };

      el.querySelector('.modal-foot .primary').onclick = async () => {
        errEl.style.display = 'none';
        const amount = amountEl.value.trim();
        const price = currentPrice();
        const time = (el.querySelector('#f_time').value || '').replace('T', ' ');
        if (!(Number(amount) > 0)) { errEl.textContent = '充值金额必须大于 0'; errEl.style.display = 'block'; return; }
        if (!(price > 0)) { errEl.textContent = '请先选择' + (isCustomer ? '客户快递配置' : '快递公司') + '，或手动填写大于 0 的单价'; errEl.style.display = 'block'; return; }
        if (!time) { errEl.textContent = '请填写充值时间'; errEl.style.display = 'block'; return; }
        const tErr = timeCalendarError(time);
        if (tErr) { errEl.textContent = tErr; errEl.style.display = 'block'; el.querySelector('#f_time').classList.add('st-qty-invalid'); return; }
        // OCR 识别预留：识别失败/金额不一致时仍允许手动录入保存，不阻断兜底。
        const fd = new FormData();
        fd.append('scope', scope);
        if (rec) fd.append('amount', amount);
        else {
          fd.append(isCustomer ? 'link_id' : 'company_id', selEl.value);
          fd.append('amount', amount);
          fd.append('unit_price', priceEl && priceEl.value.trim() ? priceEl.value.trim() : '');
        }
        fd.append('recharge_time', time);
        fd.append('remark', el.querySelector('#f_remark').value.trim());
        if (imgInput.files && imgInput.files[0]) fd.append('image', imgInput.files[0]);
        const btn = el.querySelector('.modal-foot .primary');
        btn.disabled = true; btn.textContent = '保存中…';
        try {
          if (rec) await API.upload(BASE + '/records/' + rec.record_id, fd, { method: 'PUT' });
          else await API.upload(BASE + '/records', fd);
          el.remove(); activeRefresh(); toast('已保存，折算 ' + calcEl.textContent + ' 个单号');
        } catch (e) {
          errEl.textContent = e.message || '保存失败'; errEl.style.display = 'block';
          btn.disabled = false; btn.textContent = '保存';
        }
      };
    } catch (e) { toast(e.message || '打开表单失败', 'error'); }
  }

  // ============================================================
  //  弹窗：面单领用
  // ============================================================
  function issueForm(issue) {
    const links = window.__rcLinks || [];
    modal(issue ? '编辑面单领用' : '录入面单领用',
      (issue ? '<div class="hint full">' + esc(issue.customer_name) + ' · ' + esc(issue.carrier) + '</div>'
        : field('客户+快递*', '<select id="f_link"><option value="">请选择</option>'
          + links.map((l) => '<option value="' + l.link_id + '">' + esc(l.customer_name) + ' · ' + esc(l.carrier) + '</option>').join('') + '</select>'))
      + field('领用时间*', '<input id="f_time" type="datetime-local" value="' + (issue ? esc(issue.issue_time.replace(' ', 'T')) : nowLocal()) + '">')
      + field('领用单号数量*', '<input id="f_qty" type="number" step="1" min="1" value="' + (issue ? issue.quantity : '') + '">')
      + field('备注', '<textarea id="f_remark">' + esc(issue ? issue.remark : '') + '</textarea>'),
      async (el) => {
        const qty = val(el, 'f_qty'); const time = (val(el, 'f_time') || '').replace('T', ' ');
        if (!(Number.isInteger(Number(qty)) && Number(qty) > 0)) throw new Error('领用数量必须为正整数');
        if (!time) throw new Error('请填写领用时间');
        const tErr = timeCalendarError(time);
        if (tErr) throw new Error(tErr);
        const body = { quantity: qty, issue_time: time, remark: val(el, 'f_remark') };
        if (issue) await API.put(BASE + '/issues/' + issue.issue_id, body);
        else {
          const lid = val(el, 'f_link'); if (!lid) throw new Error('请选择客户+快递');
          body.link_id = lid;
          await API.post(BASE + '/issues', body);
        }
        activeRefresh(); toast('已保存');
      });
  }

  // ---------- 通用：删除确认 / 大图查看 ----------
  function delConfirm(label, url, refresh) {
    const el = document.createElement('div');
    el.className = 'modal-overlay';
    el.innerHTML = '<div class="modal"><div class="modal-head"><span>确认删除</span><button class="close" type="button">×</button></div>'
      + '<div class="modal-body" style="display:block"><p>确定要删除 ' + esc(label) + ' 吗？此操作不可撤销，将留审计日志。</p></div>'
      + '<div class="modal-foot"><button class="danger" type="button">删除</button><button class="close" type="button">取消</button></div></div>';
    document.body.appendChild(el);
    el.querySelectorAll('.close').forEach((b) => { b.onclick = () => el.remove(); });
    el.querySelector('.modal-foot .danger').onclick = async () => {
      try { await API.del(url); el.remove(); refresh(); toast('已删除'); }
      catch (e) { toast(e.message || '删除失败', 'error'); }
    };
  }
  function viewImage(src) {
    const el = document.createElement('div');
    el.className = 'modal-overlay';
    el.innerHTML = '<div class="modal wide" style="width:auto;max-width:92vw"><div class="modal-head"><span>打款截图</span><button class="close" type="button">×</button></div>'
      + '<div class="modal-body" style="display:block;text-align:center"><img src="' + src + '" style="max-width:88vw;max-height:74vh" alt="打款截图"></div></div>';
    document.body.appendChild(el);
    el.querySelectorAll('.close').forEach((b) => { b.onclick = () => el.remove(); });
  }

  // ---------- 刷新当前激活模块 ----------
  function activeRefresh() {
    if (activeTab === 'express' && expressReload) expressReload();
    else if (activeTab === 'customer' && customerReload) customerReload();
  }
  let expressReload = null, customerReload = null;

  function mount(pageHost) {
    host = pageHost;
    // 页内主 Tab（快递充值 / 客户充值）
    host.innerHTML = '<div class="tabs rc-maintabs" style="margin-bottom:14px">'
      + '<button class="tab active" data-main="express">📦 快递充值</button>'
      + '<button class="tab" data-main="customer">👥 客户充值</button></div>'
      + '<div id="rcPaneExpress" class="rc-mainpanel"></div>'
      + '<div id="rcPaneCustomer" class="rc-mainpanel" style="display:none"></div>';
    host.querySelectorAll('.rc-maintabs .tab').forEach((t) => {
      t.onclick = () => {
        activeTab = t.dataset.main;
        host.querySelectorAll('.rc-maintabs .tab').forEach((x) => x.classList.toggle('active', x === t));
        host.querySelector('#rcPaneExpress').style.display = activeTab === 'express' ? 'block' : 'none';
        host.querySelector('#rcPaneCustomer').style.display = activeTab === 'customer' ? 'block' : 'none';
        if (activeTab === 'customer') {
          // 缓存客户/配置列表供弹窗使用
          Promise.all([API.get(BASE + '/customers'), API.get(BASE + '/links')]).then(([c, l]) => {
            window.__rcCustomers = c.data || []; window.__rcLinks = l.data || [];
          }).catch(() => {});
        }
      };
    });
    expressReload = createExpress(host.querySelector('#rcPaneExpress'));
    customerReload = createCustomer(host.querySelector('#rcPaneCustomer'));
  }

  window.ERP_PAGES = window.ERP_PAGES || {};
  window.ERP_PAGES[PAGE] = mount;
  if (typeof module !== 'undefined' && module.exports) module.exports = { mount, PAGE };
})();
