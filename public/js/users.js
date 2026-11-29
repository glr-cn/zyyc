// 用户管理页（仅管理员/超管）：列表 / 新增 / 修改（账号+密码+角色）/ 删除
// ★ 密码留空一律默认 zyyc1234；「重置密码」按钮已移除，统一收敛到「修改」弹窗。
window.ERP_PAGES = window.ERP_PAGES || {};
window.ERP_PAGES.users = function (host) {
  const c = host;
  const $ = (id) => c.querySelector("#" + id);
  c.innerHTML = `
    <div class="toolbar">
      <button id="addBtn" class="primary">+ 新增用户</button>
      <span class="muted" style="margin-left:10px">密码留空将自动设为默认密码 zyyc1234</span>
    </div>
    <table class="grid">
      <thead><tr><th>用户名</th><th>显示名</th><th>角色</th><th>创建时间</th><th>最后登录时间</th><th>操作</th></tr></thead>
      <tbody id="userBody"><tr><td colspan="6" class="empty">加载中…</td></tr></tbody>
    </table>
    <div id="userPager"></div>`;

  // ★ 2026-11-29 分页标准化：公共分页组件（条数 20~1000 + 上一页/下一页 + 跳至 N 页）
  // ★ v=219 修复：pagerState 必须在 load() 调用之前声明——原写在 load() 之后触发 TDZ（暂时性死区）ReferenceError
  const pagerState = { page: 1, pageSize: 20 };

  $('addBtn').onclick = () => openModal(null);
  load();

  async function load() {
    const r = await API.get('/users?page=' + pagerState.page + '&pageSize=' + pagerState.pageSize);
    const body = $('userBody');
    const rows = r.data || [];
    const total = r.total != null ? r.total : rows.length;
    const pages = r.pages || Math.max(1, Math.ceil(total / pagerState.pageSize));
    body.innerHTML = rows.length
      ? rows.map(rowHtml).join('')
      : '<tr><td colspan="6" class="empty">暂无用户</td></tr>';
    rows.forEach((u) => {
      const eb = $('edit_' + u.user_id);
      const db = $('del_' + u.user_id);
      if (eb) eb.onclick = () => openModal(u);
      if (db) db.onclick = () => del(u.user_id);
    });
    if (window.ERP && ERP.renderPagination) {
      ERP.renderPagination($('userPager'), {
        page: pagerState.page, pages, total, pageSize: pagerState.pageSize,
        onChange: (p, size) => { pagerState.page = p; if (size !== pagerState.pageSize) { pagerState.pageSize = size; pagerState.page = 1; } load(); },
      });
    }
  }

  function rowHtml(u) {
    const isSelf = window.ERP_USER && u.user_id === window.ERP_USER.user_id;
    return `<tr>
      <td>${escapeHtml(u.username)}</td>
      <td>${escapeHtml(u.display_name)}</td>
      <td>${escapeHtml(u.role_name)}</td>
      <td>${escapeHtml(u.created_at)}</td>
      <td>${u.last_login_at ? escapeHtml(u.last_login_at) : '<span class="muted">—</span>'}</td>
      <td class="ops">
        <button id="edit_${u.user_id}">修改</button>
        <button id="del_${u.user_id}" ${isSelf ? 'disabled' : ''}>删除</button>
      </td>
    </tr>`;
  }

  async function del(id) {
    if (!confirm('确认删除该用户？')) return;
    // ★ 高危操作：任何人（含超管）须输入确认口令（BEST），后端会再次强校验
    const pwd = window.ERP && ERP.promptPassword
      ? await ERP.promptPassword('删除用户 · 口令确认')
      : prompt('请输入确认口令：');
    if (!pwd) return; // 取消
    try {
      await API.req('DELETE', '/users/' + id, { opPassword: pwd });
      load();
    } catch (e) { alert(e.message); }
  }

  // 打开新增/修改弹窗：u 为空=新增，否则回填该用户
  function openModal(u) {
    API.get('/roles/options').then((r) => {
      const roles = r.data || [];
      const opts = roles
        .map((x) => '<option value="' + escapeHtml(x.role_name) + '"' +
          (u && u.role_name === x.role_name ? ' selected' : '') + '>' + escapeHtml(x.role_name) + '</option>')
        .join('');
      openModalWith(opts, u);
    }).catch(() => {
      const opts = '<option value="业务员">业务员</option><option value="查看者">查看者</option>';
      openModalWith(opts, u);
    });
  }

  function openModalWith(roleOptions, u) {
    const editing = !!u;
    const modal = document.createElement('div');
    modal.className = 'modal-overlay';
    modal.innerHTML = `
      <div class="modal">
        <div class="modal-head"><span>${editing ? '修改用户' : '新增用户'}</span><button class="close" type="button">×</button></div>
        <div class="modal-body">
          <label>用户名*<input id="f_user" placeholder="登录账号" value="${editing ? escapeHtml(u.username) : ''}"></label>
          <label>显示名<input id="f_disp" value="${editing ? escapeHtml(u.display_name) : ''}"></label>
          <label>角色*
            <select id="f_role">${roleOptions}</select>
          </label>
          <label>${editing ? '密码' : '初始密码'}<input id="f_pwd" type="text" placeholder="留空默认 zyyc1234"></label>
          <div class="hint">${editing ? '修改账号/角色立即生效；密码留空将重置为 zyyc1234，该用户下次登录须先改密' : '密码留空将自动设为默认密码 zyyc1234，该用户首次登录须先改密'}</div>
          <div id="f_err" class="err"></div>
        </div>
        <div class="modal-foot">
          <button id="saveBtn" class="primary" type="button">${editing ? '保存修改' : '创建'}</button>
          <button class="close" type="button">取消</button>
        </div>
      </div>`;
    document.body.appendChild(modal);
    modal.querySelectorAll('.close').forEach((b) => (b.onclick = () => modal.remove()));
    modal.querySelector('#saveBtn').onclick = async () => {
      const errEl = modal.querySelector('#f_err');
      const payload = {
        username: modal.querySelector('#f_user').value.trim(),
        display_name: modal.querySelector('#f_disp').value.trim(),
        role_name: modal.querySelector('#f_role').value,
        password: modal.querySelector('#f_pwd').value, // 留空 → 后端默认 zyyc1234
      };
      if (!payload.username) { errEl.textContent = '用户名必填'; return; }
      try {
        if (editing) await API.put('/users/' + u.user_id, payload);
        else await API.post('/users', payload);
        modal.remove();
        load();
      } catch (e) { errEl.textContent = e.message; }
    };
  }

  // ★ C层：委托 core.js 的 ERP.esc（单一来源），保留等价 fallback
  function escapeHtml(s) {
    if (typeof window !== 'undefined' && window.ERP && window.ERP.esc) return window.ERP.esc(s);
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }
};
