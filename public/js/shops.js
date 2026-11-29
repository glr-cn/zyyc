// 店铺管理（基础资料 → 店铺）：带边框表格 / 新增 / 编辑 / 删除 / 进入
// ★ 密码 AES 加密入库、列表脱敏显示；「进入」受浏览器跨域限制无法代填别的网站表单，
//   因此：新标签打开链接 + 弹出凭证面板（账号/密码一键复制），由使用者粘贴完成登录。
(function () {
  const PAGE = 'shops';

  function esc(s) {
    if (typeof window !== 'undefined' && window.ERP && window.ERP.esc) return window.ERP.esc(s);
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => (
      { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
    ));
  }
  function canWrite() {
    const role = (window.ERP_USER || {}).role;
    return role === '管理员' || role === '超级管理员';
  }
  async function copyText(text) {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text); return true;
      }
    } catch (e) { /* 降级 */ }
    try {
      const ta = document.createElement('textarea');
      ta.value = text; ta.style.cssText = 'position:fixed;left:-9999px';
      document.body.appendChild(ta); ta.select();
      const ok = document.execCommand('copy'); ta.remove(); return ok;
    } catch (e) { return false; }
  }
  function toast(msg) {
    if (window.ERP && typeof window.ERP.toast === 'function') window.ERP.toast(msg);
    else alert(msg);
  }

  function createPage() {
    const state = { q: '', page: 1, pageSize: 20 };
    let host = null;
    const $ = (id) => host && host.querySelector('#' + id);

    async function load() {
      try {
        const r = await API.get('/shops?page=' + state.page + '&pageSize=' + state.pageSize + (state.q ? '&q=' + encodeURIComponent(state.q) : ''));
        render(r.data || [], r);
      } catch (e) {
        host.innerHTML = '<div class="empty">加载失败：' + esc(e.message) +
          ' <a href="#" id="shopRetry">重试</a></div>';
        const rt = host.querySelector('#shopRetry');
        if (rt) rt.onclick = (ev) => { ev.preventDefault(); load(); };
      }
    }

    function render(rows, meta) {
      const total = (meta && meta.total) != null ? meta.total : rows.length;
      const pages = (meta && meta.pages) || Math.max(1, Math.ceil(total / state.pageSize));
      host.innerHTML = `
        <div class="toolbar">
          <input id="shopSearch" placeholder="搜索平台 / 店铺名称 / 账号" value="${esc(state.q)}">
          <button id="shopSearchBtn">搜索</button>
          ${canWrite() ? '<button id="shopAdd" class="primary">+ 新增店铺</button>' : ''}
        </div>
        <table class="grid shop-grid">
          <thead><tr>
            <th>平台</th><th>店铺名称</th><th>账号</th><th>密码</th>
            <th>联系人</th><th>联系人手机号</th><th>备注</th><th>链接</th><th>进入</th>
            ${canWrite() ? '<th>操作</th>' : ''}
          </tr></thead>
          <tbody id="shopBody">
            ${rows.length ? rows.map(rowHtml).join('') : '<tr><td colspan="' + (canWrite() ? 10 : 9) + '" class="empty">暂无店铺</td></tr>'}
          </tbody>
        </table>
        <div id="shopPager"></div>`;
      const searchGo = () => { state.q = $('shopSearch').value.trim(); state.page = 1; load(); }; // ★ 查询重置回第 1 页
      $('shopSearchBtn').onclick = searchGo;
      $('shopSearch').onkeydown = (e) => { if (e.key === 'Enter') searchGo(); };
      const add = $('shopAdd'); if (add) add.onclick = () => openModal(null);
      // ★ 2026-11-29 分页标准化：公共分页组件（条数 20~1000 + 上一页/下一页 + 跳至 N 页）
      if (window.ERP && ERP.renderPagination) {
        ERP.renderPagination($('shopPager'), {
          page: state.page, pages, total, pageSize: state.pageSize,
          onChange: (p, size) => { state.page = p; if (size !== state.pageSize) { state.pageSize = size; state.page = 1; } load(); },
        });
      }
      rows.forEach((s) => {
        const enter = $('enter_' + s.shop_id);
        if (enter) enter.onclick = () => openEnter(s.shop_id);
        const ed = $('edit_' + s.shop_id);
        if (ed) ed.onclick = () => openModal(s.shop_id);
        const del = $('del_' + s.shop_id);
        if (del) del.onclick = () => doDelete(s.shop_id, s.shop_name);
        const cp = $('copyacc_' + s.shop_id);
        if (cp) cp.onclick = () => copyAccount(s.shop_id);
      });
    }

    function rowHtml(s) {
      const link = s.link || '';
      return `<tr>
        <td>${esc(s.platform)}</td>
        <td>${esc(s.shop_name)}</td>
        <td>${esc(s.account)}</td>
        <td>${s.password_masked ? '<span class="shop-pwd">' + esc(s.password_masked) + '</span>' : '<span class="muted">—</span>'}</td>
        <td>${esc(s.contact)}</td>
        <td>${esc(s.contact_phone)}</td>
        <td>${esc(s.remark)}</td>
        <td class="shop-link-cell" title="${esc(link)}">${link ? '<span class="shop-link-txt">' + esc(link) + '</span>' : '<span class="muted">—</span>'}</td>
        <td><button id="enter_${s.shop_id}" class="primary shop-enter-btn">进入</button></td>
        ${canWrite() ? `<td class="ops">
          <button id="edit_${s.shop_id}">编辑</button>
          <button id="del_${s.shop_id}">删除</button>
        </td>` : ''}
      </tr>`;
    }

    async function copyAccount(id) {
      try {
        const d = await API.get('/shops/' + id);
        const ok = await copyText(d.account || '');
        toast(ok ? '账号已复制' : '复制失败，请手动选择');
      } catch (e) { toast(e.message); }
    }

    /** 进入（★ 2026-11-24 最终版，用户 m07760：取消店铺助手/登录隔离方案）：
     *  同浏览器新标签页直接打开店铺网址，并把账号、密码自动复制到剪贴板——
     *  到登录页 Ctrl+V 粘贴账号、再 Ctrl+V 粘贴密码即可（第二次复制覆盖剪贴板）。
     *  简单直接：同一个浏览器标签操作，无任何外部组件。 */
    async function openEnter(id) {
      let d;
      try { d = await API.get('/shops/' + id); } catch (e) { toast(e.message); return; }
      const link = (d.link || '').trim();
      if (!link) { toast('该店铺未填写链接，请先到「编辑」补充'); return; }

      // 登记进入记录（失败不阻断）
      try { await API.post('/shops/' + id + '/enter', {}); } catch (e) { /* 静默 */ }

      // 自动复制账号 → 新标签页打开店铺 → 再复制密码（覆盖剪贴板，密码在栈顶）
      let copied = '';
      try {
        await copyText(d.account || '');
        copied = '账号';
        await copyText(d.password || '');   // 详情接口已按角色解密；无权角色为空串则跳过
        copied = (d.password || '') ? '账号+密码' : copied;
      } catch (e) { /* 剪贴板权限失败不阻断打开 */ }

      window.open(link, '_blank');   // 同浏览器新标签页
      toast(copied
        ? '已打开「' + d.shop_name + '」新标签页，' + copied + '已复制到剪贴板（粘贴密码请尽快，粘贴后自动清空）'
        : '已打开「' + d.shop_name + '」新标签页');
      // 密码经剪贴板属敏感信息：30s 后若剪贴板还是密码则尝试清空（写空串），降低残留风险
      if (d.password) {
        setTimeout(async () => {
          try {
            const cur = await navigator.clipboard.readText().catch(() => '');
            if (cur === d.password) { await copyText(''); }
          } catch (e) { /* 权限不足则忽略 */ }
        }, 30000);
      }
    }

    function showEmbedded(d, link) {
      // 关闭已有面板
      const old = document.querySelector('.shop-embed');
      if (old) old.remove();
      const panel = document.createElement('div');
      panel.className = 'shop-embed';
      panel.innerHTML = `
        <div class="shop-embed-bar">
          <span class="shop-embed-title">店铺 · ${esc(d.shop_name)}</span>
          <span class="shop-embed-hint" id="shopEmbedHint">若下方空白（平台禁止内嵌），请点「新窗口打开」</span>
          <div class="shop-embed-ops">
            <button type="button" id="seCopyAcc">复制账号</button>
            <button type="button" id="seCopyPwd">复制密码</button>
            <button type="button" id="seRefresh">刷新</button>
            <button type="button" class="primary" id="seNewWin">新窗口打开</button>
            <button type="button" id="seClose">关闭 ✕</button>
          </div>
        </div>
        <iframe class="shop-embed-frame" id="shopEmbedFrame" src="${esc(link)}"
          referrerpolicy="no-referrer" title="店铺 · ${esc(d.shop_name)}"></iframe>`;
      document.body.appendChild(panel);
      const frame = panel.querySelector('#shopEmbedFrame');
      panel.querySelector('#seClose').onclick = () => panel.remove();
      panel.querySelector('#seRefresh').onclick = () => { try { frame.src = link; } catch (e) {} };
      panel.querySelector('#seNewWin').onclick = () => window.open(link, '_blank', 'noopener,noreferrer');
      panel.querySelector('#seCopyAcc').onclick = async () => toast(await copyText(d.account || '') ? '账号已复制' : '复制失败');
      panel.querySelector('#seCopyPwd').onclick = async () => toast(await copyText(d.password || '') ? '密码已复制' : '复制失败');
      // load 事件只能说明"加载完成"，跨域无法读内容判断是否白屏；仅隐藏提示，避免误导
      frame.addEventListener('load', () => {
        const hint = panel.querySelector('#shopEmbedHint');
        if (hint) hint.classList.add('shop-embed-hint-dim');
      });
    }

    function showCredentials(d, opened) {
      const modal = document.createElement('div');
      modal.className = 'modal-overlay';
      modal.innerHTML = `
        <div class="modal" style="max-width:460px">
          <div class="modal-head"><span>进入店铺 · ${esc(d.shop_name)}</span><button class="close" type="button">×</button></div>
          <div class="modal-body shop-cred">
            ${!d.link ? '<div class="shop-cred-warn">该店铺未填写链接，请先到「编辑」补充。</div>' : ''}
            <label>平台<input value="${esc(d.platform)}" readonly></label>
            <label>账号
              <div class="shop-cred-line"><input id="credAcc" value="${esc(d.account)}" readonly>
                <button type="button" id="credCopyAcc">复制</button></div>
            </label>
            <label>密码
              <div class="shop-cred-line"><input id="credPwd" type="text" value="${esc(d.password || '')}" readonly>
                <button type="button" id="credCopyPwd">复制</button></div>
            </label>
            <div class="shop-cred-tip">${opened ? '已在新标签打开店铺链接。' : ''}浏览器安全限制无法自动填入其它网站，请复制账号密码粘贴登录。</div>
          </div>
          <div class="modal-foot"><button class="close primary" type="button">知道了</button></div>
        </div>`;
      document.body.appendChild(modal);
      modal.querySelectorAll('.close').forEach((b) => (b.onclick = () => modal.remove()));
      modal.querySelector('#credCopyAcc').onclick = async () => toast(await copyText(d.account || '') ? '账号已复制' : '复制失败');
      modal.querySelector('#credCopyPwd').onclick = async () => toast(await copyText(d.password || '') ? '密码已复制' : '复制失败');
    }

    async function doDelete(id, name) {
      // ★ 随机 4 位数字验证（防误触）：验证通过才删除
      const ok = window.ERP && ERP.promptNumericCode
        ? await ERP.promptNumericCode('删除店铺 · 随机数字验证', '即将删除店铺「' + name + '」，请输入下方随机验证码确认。')
        : window.confirm('确认删除店铺「' + name + '」？');
      if (!ok) return;
      try {
        await API.req('DELETE', '/shops/' + id);
        toast('已删除'); load();
      } catch (e) { toast(e.message); }
    }

    function openModal(id) {
      const edit = id != null;
      const p = edit ? API.get('/shops/' + id).catch(() => ({})) : Promise.resolve({});
      p.then((d) => {
        const s = d && d.shop_id ? d : {};
        const modal = document.createElement('div');
        modal.className = 'modal-overlay';
        modal.innerHTML = `
          <div class="modal" style="max-width:560px">
            <div class="modal-head"><span>${edit ? '编辑店铺' : '新增店铺'}</span><button class="close" type="button">×</button></div>
            <div class="modal-body shop-form">
              <label>平台<input id="f_platform" value="${esc(s.platform)}" placeholder="如 淘宝 / 拼多多 / 抖店"></label>
              <label>店铺名称*<input id="f_shop_name" value="${esc(s.shop_name)}"></label>
              <label>账号<input id="f_account" value="${esc(s.account)}"></label>
              <label>密码<input id="f_password" type="text" value="${edit ? esc(s.password || '') : ''}" placeholder="${edit ? '留空=不改动' : '店铺登录密码'}"></label>
              <label>联系人<input id="f_contact" value="${esc(s.contact)}"></label>
              <label>联系人手机号<input id="f_contact_phone" value="${esc(s.contact_phone)}"></label>
              <label>备注<input id="f_remark" value="${esc(s.remark)}"></label>
              <label>链接<input id="f_link" value="${esc(s.link)}" placeholder="https://..."></label>
              <div id="f_err" class="err"></div>
            </div>
            <div class="modal-foot">
              <button id="f_save" class="primary" type="button">保存</button>
              <button class="close" type="button">取消</button>
            </div>
          </div>`;
        document.body.appendChild(modal);
        modal.querySelectorAll('.close').forEach((b) => (b.onclick = () => modal.remove()));
        modal.querySelector('#f_save').onclick = async () => {
          const payload = {
            platform: modal.querySelector('#f_platform').value.trim(),
            shop_name: modal.querySelector('#f_shop_name').value.trim(),
            account: modal.querySelector('#f_account').value.trim(),
            password: modal.querySelector('#f_password').value,
            contact: modal.querySelector('#f_contact').value.trim(),
            contact_phone: modal.querySelector('#f_contact_phone').value.trim(),
            remark: modal.querySelector('#f_remark').value.trim(),
            link: modal.querySelector('#f_link').value.trim(),
          };
          if (!payload.shop_name) { modal.querySelector('#f_err').textContent = '店铺名称必填'; return; }
          try {
            if (edit) await API.put('/shops/' + id, payload);
            else await API.post('/shops', payload);
            modal.remove(); toast('已保存'); load();
          } catch (e) { modal.querySelector('#f_err').textContent = e.message; }
        };
      });
    }

    return function mount(pageHost) {
      host = pageHost;
      load();
    };
  }

  window.ERP_PAGES = window.ERP_PAGES || {};
  window.ERP_PAGES[PAGE] = createPage();
})();
