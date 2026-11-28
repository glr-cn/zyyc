// ============================================================
//  前端核心工具层（单一来源 · 消除 15 处重复实现）
//  - ERP.esc   HTML 转义（防 XSS）
//  - ERP.fmt   金额/工时统一格式化（三位小数，口径一致）
//  - ERP.today 本地日期 YYYY-MM-DD（无 UTC 时区陷阱）
//  在 app.html 中以 defer 最先加载；各页面模块用局部 esc() 委托本实现。
//  纯函数、无副作用，Node vm 加载各页面模块时通过 window.ERP 桩即可访问。
// ============================================================
(function (root) {
  root.ERP = root.ERP || {};

  // HTML 转义：与历史各文件逐字重复的 escapeHtml/esc 完全等价
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[c]));
  }

  // 金额/工时统一三位小数（替代散落各处的 num()/fmt3()，口径一致）
  function fmt(x, digits) {
    const d = digits == null ? 3 : digits;
    return (x == null || x === '' || isNaN(Number(x)) ? 0 : Number(x)).toFixed(d);
  }

  // 本地「今天」YYYY-MM-DD（不用 toISOString，避免 UTC 跨日）
  function today() {
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  }

  // ------------------------------------------------------------
  //  图片复制到剪贴板（跨浏览器，兼容 Mac Safari）
  //  Safari 限制：navigator.clipboard.write() 必须在用户手势(transient activation)
  //  内【同步发起】，且 ClipboardItem 只接受 Blob（不接受 Promise）。异步生成图片
  //  （await 加载库 + await toBlob）会耗尽手势 → 首次 write 被拒 NotAllowedError。
  //  writeImageToClipboard：常规写入，返回 {ok, reason}；
  //  writeImageInGesture  ：在用户手势同步栈里发起写入（供「再点一次」用，返回 Promise）；
  //  downloadBlob         ：兜底下载为 PNG。
  // ------------------------------------------------------------
  async function writeImageToClipboard(blob) {
    try {
      if (!root.navigator || !root.navigator.clipboard || typeof root.navigator.clipboard.write !== 'function' || !root.ClipboardItem) {
        return { ok: false, reason: 'unsupported' };
      }
      await root.navigator.clipboard.write([new root.ClipboardItem({ 'image/png': blob })]);
      return { ok: true, reason: 'ok' };
    } catch (e) {
      return { ok: false, reason: e && e.name === 'NotAllowedError' ? 'not-allowed' : 'error', error: e };
    }
  }
  function writeImageInGesture(blob) {
    // 必须在 click 处理器同步段调用（第一个 await 之前），Safari 才认可用户手势。
    return root.navigator.clipboard.write([new root.ClipboardItem({ 'image/png': blob })]);
  }
  function downloadBlob(blob, fileName) {
    // ★ 2026-11-24：所有导出统一带时间戳 YYMMDDHHMMSS（stampedName 幂等）
    const name = typeof stampedName === 'function' ? stampedName(fileName) : fileName;
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => { try { URL.revokeObjectURL(url); } catch (e) {} }, 0);
  }

  // 高危操作口令确认弹窗：任何人（含超管）执行「删除用户」「保存权限」前必须先输口令。
  // 返回 Promise<boolean>：输入正确 resolve(true)，取消/错误 resolve(false)。
  // ★ 前端只是体验层，后端会再次强校验同一口令，绕过前端也无法执行。
  function promptPassword(title) {
    return new Promise((resolve) => {
      const overlay = document.createElement('div');
      overlay.className = 'modal-overlay';
      overlay.innerHTML =
        '<div class="modal" style="max-width:380px">' +
          '<div class="modal-head"><span>' + esc(title || '高危操作确认') + '</span><button class="close" type="button">×</button></div>' +
          '<div class="modal-body">' +
            '<p style="color:#b45309;font-size:13px;margin:0 0 10px">此操作需要输入确认口令后才能继续。</p>' +
            '<label>确认口令<input id="opPwd" type="password" autocomplete="off" placeholder="请输入确认口令"></label>' +
            '<div style="font-size:12px;color:#909399;line-height:1.6;margin-top:8px">注：系统已升级安全策略，默认口令已作废，请向管理员获取新口令。</div>' +
            '<div id="opErr" class="err"></div>' +
          '</div>' +
          '<div class="modal-foot">' +
            '<button id="opOk" class="primary" type="button">确认</button>' +
            '<button class="close" type="button">取消</button>' +
          '</div>' +
        '</div>';
      document.body.appendChild(overlay);
      const close = (result) => { overlay.remove(); resolve(result); };
      overlay.querySelectorAll('.close').forEach((b) => (b.onclick = () => close(false)));
      const input = overlay.querySelector('#opPwd');
      const submit = () => {
        const v = input.value;
        if (!v) { overlay.querySelector('#opErr').textContent = '请输入确认口令'; return; }
        close(v); // 返回输入值，由调用方连同请求提交，后端校验
      };
      overlay.querySelector('#opOk').onclick = submit;
      input.onkeydown = (e) => { if (e.key === 'Enter') submit(); };
      setTimeout(() => input.focus(), 0);
    });
  }

  // 随机 4 位数字验证弹窗：用于部分「防误触」确认场景。
  //   系统生成 4 位随机数字并要求用户照抄输入，输入正确才 resolve(true)。
  //   ★ 这是体验层的防误触，不是安全边界——验证码不提交后端、直接构造请求可绕过，
  //     故不用于需要强校验的场景（强校验请用 promptPassword + 后端 opPassword）。
  //   返回 Promise<boolean>：验证通过 true；取消/关闭 false；输错留在弹窗内重试。
  function promptNumericCode(title, desc) {
    return new Promise((resolve) => {
      const code = String(Math.floor(1000 + Math.random() * 9000)); // 1000~9999
      const overlay = document.createElement('div');
      overlay.className = 'modal-overlay';
      overlay.innerHTML =
        '<div class="modal" style="max-width:400px">' +
          '<div class="modal-head"><span>' + esc(title || '随机数字验证') + '</span><button class="close" type="button">×</button></div>' +
          '<div class="modal-body">' +
            '<p style="color:#606266;font-size:13px;margin:0 0 10px">' + esc(desc || '请输入下方随机验证码以确认此操作。') + '</p>' +
            '<div style="background:#fdf6ec;border:1px solid #faecd8;border-radius:4px;padding:14px;margin-bottom:14px;text-align:center;">' +
              '<div style="font-size:12px;color:#909399;margin-bottom:6px;">请输入下方 4 位验证码</div>' +
              '<div style="font-size:28px;font-weight:bold;letter-spacing:12px;color:#e6a23c;font-family:monospace;">' + code + '</div>' +
            '</div>' +
            '<label>验证码<input id="numCode" type="text" maxlength="4" inputmode="numeric" autocomplete="off" placeholder="输入4位验证码" style="font-family:monospace;text-align:center;letter-spacing:4px;"></label>' +
            '<div id="numErr" class="err"></div>' +
          '</div>' +
          '<div class="modal-foot">' +
            '<button id="numOk" class="primary" type="button">确认</button>' +
            '<button class="close" type="button">取消</button>' +
          '</div>' +
        '</div>';
      document.body.appendChild(overlay);
      const close = (result) => { overlay.remove(); resolve(result); };
      overlay.querySelectorAll('.close').forEach((b) => (b.onclick = () => close(false)));
      const input = overlay.querySelector('#numCode');
      const submit = () => {
        const v = (input.value || '').trim();
        if (!/^\d{4}$/.test(v)) { overlay.querySelector('#numErr').textContent = '请输入 4 位数字验证码'; return; }
        if (v !== code) { overlay.querySelector('#numErr').textContent = '验证码错误，请重新输入'; input.select(); return; }
        close(true);
      };
      overlay.querySelector('#numOk').onclick = submit;
      input.onkeydown = (e) => { if (e.key === 'Enter') submit(); };
      setTimeout(() => input.focus(), 0);
    });
  }

  // 导出文件名时间戳：YYMMDDHHMMSS（12 位，本地时区，精确到秒）
  //   例：2026-11-24 16:26:45 → 261124162645
  function stamp() {
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    return String(d.getFullYear()).slice(-2) + p(d.getMonth() + 1) + p(d.getDate()) +
      p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
  }
  // 给导出文件名加时间戳后缀（扩展名前）；幂等：名字里已有 12 位时间戳则不重复加。
  function stampedName(name) {
    const n = String(name || 'download.xlsx');
    if (/\d{12}/.test(n)) return n; // 已带时间戳，避免重复
    const m = /\.[^.]+$/.exec(n);
    return (m ? n.slice(0, m.index) : n) + '_' + stamp() + (m ? n.slice(m.index) : '.xlsx');
  }

  // ★ 第四批：统一日期规范化 + 真实日历校验（与 src/utils/date.js 同口径）
  function normalizeYMD(v) {
    if (v == null) return '';
    let s = String(v).trim();
    if (!s) return '';
    s = s.replace(/[T\s].*$/, '');
    const m = s.match(/^(\d{4})\s*[年\-\/.]\s*(\d{1,2})\s*[月\-\/.]\s*(\d{1,2})\s*日?$/);
    if (m) return m[1] + '-' + String(m[2]).padStart(2, '0') + '-' + String(m[3]).padStart(2, '0');
    return s.replace(/[\/.]/g, '-');
  }
  function isValidYMD(s) {
    if (s == null || s === '') return false;
    const str = String(s).trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(str)) return false;
    const y = Number(str.slice(0, 4)), mo = Number(str.slice(5, 7)), d = Number(str.slice(8, 10));
    if (mo < 1 || mo > 12 || d < 1 || d > 31) return false;
    const dt = new Date(y, mo - 1, d);
    return dt.getFullYear() === y && dt.getMonth() === mo - 1 && dt.getDate() === d;
  }
  function validateYMD(v, label, opts) {
    const name = label || '日期';
    if (v == null || String(v).trim() === '') return (opts && opts.allowBlank) ? '' : (name + '不能为空');
    if (!isValidYMD(normalizeYMD(v))) return name + '格式不合法，应为 YYYY-MM-DD（如 2025-01-01）';
    return '';
  }

  root.ERP.stamp = stamp;
  root.ERP.stampedName = stampedName;
  root.ERP.promptPassword = promptPassword;
  root.ERP.promptNumericCode = promptNumericCode;
  root.ERP.esc = esc;
  root.ERP.escapeHtml = esc; // 第三批：纯别名，供各页面统一委托（与 esc 同一函数，零行为变化）
  root.ERP.normalizeYMD = normalizeYMD; // 第四批：统一日期口径
  root.ERP.isValidYMD = isValidYMD;
  root.ERP.validateYMD = validateYMD;
  root.ERP.fmt = fmt;
  root.ERP.today = today;
  root.ERP.writeImageToClipboard = writeImageToClipboard;
  root.ERP.writeImageInGesture = writeImageInGesture;
  root.ERP.downloadBlob = downloadBlob;
})(typeof window !== 'undefined' ? window : globalThis);
