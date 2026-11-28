// 登录逻辑
// 分享码固化：首次经分享链接进入时把 sharecode 存入 localStorage，
// 之后所有 API（含登录）自动附加该参数，不再依赖平台会过期的 __wb_rsc cookie。
(function () {
  const m = /[?&]sharecode=([^&]+)/.exec(location.search);
  if (m && m[1]) localStorage.setItem('erp_sharecode', decodeURIComponent(m[1]));
})();

function loginUrl() {
  const sc = localStorage.getItem('erp_sharecode');
  return '/api/auth/login' + (sc ? '?sharecode=' + encodeURIComponent(sc) : '');
}

// ★ 仅在 login.html 里绑定登录表单事件（app.html 里没有 loginForm 节点）
// auth.js 同时被 login.html（body 底部同步加载，loginForm 一定存在）和 app.html（head defer 加载，没有 loginForm）引用；
// 加 guard 避免 app.html 里 addEventListener(null, ...) 抛 TypeError 污染控制台。
document.addEventListener('DOMContentLoaded', () => {
  const form = document.getElementById('loginForm');
  if (!form) return;  // app.html 里没有登录表单 → 跳过
  form.addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target;
  const err = document.getElementById('err');
  err.textContent = '';
  try {
    const res = await fetch(loginUrl(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: f.username.value, password: f.password.value }),
    });
    // 网关拦截时返回 HTML（非 JSON），res.json() 会抛难懂的解析错误——给出明确指引
    const text = await res.text();
    let data = {};
    try { data = JSON.parse(text); } catch (e2) {
      throw new Error('访问链接已失效，请从分享链接重新打开本系统');
    }
    if (!res.ok) throw new Error(data.error || '登录失败');
    localStorage.setItem('erp_token', data.token);
    localStorage.setItem('erp_user', JSON.stringify(data.user));
    // ★ 2026-11-28 第三批：标记「首登必须改密」，供 app.html 启动时强制弹窗。
    //   仍跳 app.html（而不是登录页），由改密弹窗接管；改完会清 token 回登录页。
    if (data.user && Number(data.user.must_change_password) === 1) {
      localStorage.setItem('erp_must_change_pwd', '1');
    } else {
      localStorage.removeItem('erp_must_change_pwd');
    }
    // 登录会话戳：每次登录生成新的会话戳（刷新页面不变）。
    // 标签页管理器据此判断——同一会话（刷新）恢复上次打开的标签；
    // 新会话（重新登录）重置临时标签状态。
    localStorage.setItem('erp_login_stamp', Date.now() + '-' + Math.random().toString(36).slice(2));
    location.href = 'app.html';
  } catch (ex) {
    err.textContent = ex.message;
  }
});
});  // 闭合 DOMContentLoaded
