// 回收站（顶级直达）：所有用户主动删除的数据在此留档 30 天，可恢复 / 彻底删除 / 查看将过期提醒
// 路由键 = menus.path = ERP.PAGE_META 键 = window.ERP_PAGES 键（见 src/db/menu_seed.sql / public/js/tabs.js）
(function () {
  window.ERP_PAGES = window.ERP_PAGES || {};

  function esc(s) {
    if (window.ERP && typeof window.ERP.esc === 'function') return window.ERP.esc(s);
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => (
      { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
    ));
  }
  function toast(msg, type) {
    if (window.ERP && typeof window.ERP.toast === 'function') return window.ERP.toast(msg, type);
    alert(msg);
  }
  function canWrite() {
    const u = window.ERP_USER || {};
    // 只读角色无写权限（后端 readonlyGate 也会二次拦截）
    return !u.is_readonly && u.role !== '查看者';
  }
  function fmtDate(s) {
    if (!s) return '—';
    // deleted_at 形如 '2026-11-26 18:00:00'（本地时间），直接展示，避免时区偏移
    return String(s).replace('T', ' ').slice(0, 19);
  }
  function daysLeft(expiresAt) {
    if (!expiresAt) return null;
    const ms = new Date(String(expiresAt).replace(' ', 'T')).getTime() - Date.now();
    if (!isFinite(ms)) return null;
    return Math.ceil(ms / 86400000);
  }

  window.ERP_PAGES.recycle_bin = function createPage(el) {
    const state = { module: '', includeRestored: false, list: [], stats: null };
    let host = el;
    const $ = (id) => host.querySelector('#' + id);

    async function load() {
      try {
        const params = {};
        if (state.module) params.module = state.module;
        if (state.includeRestored) params.includeRestored = 1;
        const [listRes, statsRes] = await Promise.all([
          API.get('/recycle-bin/list', params),
          API.get('/recycle-bin/stats'),
        ]);
        state.list = listRes.list || [];
        state.stats = statsRes;
        render();
      } catch (e) {
        host.innerHTML = '<div class="empty">加载失败：' + esc(e.message) +
          ' <a href="#" id="rbRetry">重试</a></div>';
        const rt = host.querySelector('#rbRetry');
        if (rt) rt.onclick = (ev) => { ev.preventDefault(); load(); };
      }
    }

    function render() {
      const st = state.stats || {};
      const modules = (st.byModule || []).map((x) => x.module).filter(Boolean);
      const rows = state.list;
      const retention = st.retentionDays || 30;
      host.innerHTML = `
        <div class="rb-toolbar">
          <div class="rb-stats">
            <span class="rb-stat">🗑️ 待恢复 <b>${Number(st.active) || 0}</b> 条</span>
            <span class="rb-stat">⏳ ${retention} 天内自动清理</span>
            ${Number(st.expiringSoon) > 0 ? '<span class="rb-stat rb-warn">⚠️ 3 天内到期 ' + st.expiringSoon + ' 条</span>' : ''}
          </div>
          <div class="rb-filters">
            <select id="rbModule">
              <option value="">全部模块</option>
              ${modules.map((m) => `<option value="${esc(m)}"${state.module === m ? ' selected' : ''}>${esc(m)}</option>`).join('')}
            </select>
            <label class="rb-check"><input type="checkbox" id="rbInclude"${state.includeRestored ? ' checked' : ''}> 显示已恢复</label>
            <button id="rbRefresh">🔄 刷新</button>
          </div>
        </div>
        <div class="rb-note">删除的数据保留 ${retention} 天，到期后系统自动清理。恢复会把数据放回原模块；彻底删除不可找回。</div>
        <table class="grid rb-grid">
          <thead><tr>
            <th>模块</th><th>数据</th><th>删除人</th><th>删除时间</th><th>剩余</th><th>状态</th><th>操作</th>
          </tr></thead>
          <tbody>
            ${rows.length ? rows.map(rowHtml).join('') : '<tr><td colspan="7" class="empty">回收站是空的</td></tr>'}
          </tbody>
        </table>`;
      $('rbModule').onchange = (e) => { state.module = e.target.value; load(); };
      $('rbInclude').onchange = (e) => { state.includeRestored = e.target.checked; load(); };
      $('rbRefresh').onclick = () => load();
      rows.forEach((r) => {
        const btnR = host.querySelector('#rbRestore_' + r.id);
        if (btnR) btnR.onclick = () => doRestore(r);
        const btnD = host.querySelector('#rbPurge_' + r.id);
        if (btnD) btnD.onclick = () => doPurge(r);
      });
    }

    function rowHtml(r) {
      const left = r.restoredAt ? null : daysLeft(r.expiresAt);
      const leftText = left == null ? '—' : (left <= 0 ? '<span class="rb-warn">已到期</span>' : left + ' 天');
      const status = r.restoredAt
        ? '<span class="rb-ok">已恢复 ' + fmtDate(r.restoredAt) + '</span>'
        : '<span class="rb-pending">待恢复</span>';
      return `<tr>
        <td>${esc(r.module)}</td>
        <td title="${esc(r.note || '')}">${esc(r.label || (r.tableName + '#' + r.recordId))}${r.note ? '<div class="rb-sub">' + esc(r.note) + '</div>' : ''}</td>
        <td>${esc(r.deletedBy || '—')}</td>
        <td>${fmtDate(r.deletedAt)}</td>
        <td>${leftText}</td>
        <td>${status}</td>
        <td class="rb-actions">
          ${!r.restoredAt && canWrite() ? `<button id="rbRestore_${r.id}" class="rb-btn rb-restore">恢复</button>` : ''}
          ${canWrite() ? `<button id="rbPurge_${r.id}" class="rb-btn rb-purge">彻底删除</button>` : ''}
        </td>
      </tr>`;
    }

    async function doRestore(r) {
      if (!confirm(`确定恢复「${r.label || r.recordId}」吗？数据会放回原模块。`)) return;
      try {
        const res = await API.post('/recycle-bin/' + r.id + '/restore', {});
        toast('已恢复：' + (res.restoredTables || []).join('、') || '恢复成功');
        load();
      } catch (e) { toast('恢复失败：' + e.message, 'error'); }
    }

    async function doPurge(r) {
      if (!confirm(`彻底删除「${r.label || r.recordId}」的快照？此操作不可找回！`)) return;
      try {
        await API.del('/recycle-bin/' + r.id, {});
        toast('已彻底删除');
        load();
      } catch (e) { toast('删除失败：' + e.message, 'error'); }
    }

    load();
    return host;
  };
})();
