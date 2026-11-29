// =========================================================================
// pagination.js · 公共分页组件（2026-11-29 分页标准化改造）
// 用法：ERP.renderPagination(container, opts)
//   container: 已在 DOM 中的元素（或 id 字符串），分页栏 innerHTML 渲染进去
//   opts = {
//     page:       当前页（1 起）
//     pages:      总页数
//     total:      总条数（展示用）
//     pageSize:   当前每页条数
//     onChange:   (page, pageSize) => void   —— 点上一页/下一页/跳页/改条数都会回调
//   }
// 渲染内容（全系统统一规范）：
//   [20/30/50/100/200/500/1000 条/页▾] [← 上一页] 第 x / y 页（共 N 条）[下一页 →] 跳至 [__] 页 [跳转]
//   · 条数变化 → 回调 (1, newSize)（自动重置第 1 页）
//   · 跳页 → 输入框回车或点按钮；输入越界自动夹紧到 [1, pages]
// 样式：自带注入（幂等，__erp_pgn_style），与各页浅色风格一致
// =========================================================================
(function () {
  'use strict';

  const SIZES = [20, 30, 50, 100, 200, 500, 1000];

  function ensureCss() {
    if (document.getElementById('__erp_pgn_style')) return;
    const s = document.createElement('style');
    s.id = '__erp_pgn_style';
    s.textContent = [
      '.erp-pgn{display:flex;align-items:center;gap:8px;font-size:13px;color:#606266;flex-wrap:wrap;margin-top:10px;}',
      '.erp-pgn b{color:#303133;}',
      '.erp-pgn select,.erp-pgn input{padding:4px 6px;border:1px solid #dcdfe6;border-radius:4px;font-size:13px;background:#fff;}',
      '.erp-pgn input{width:56px;text-align:center;}',
      '.erp-pgn button{padding:4px 12px;border:1px solid #dcdfe6;border-radius:4px;background:#fff;cursor:pointer;font-size:13px;color:#606266;}',
      '.erp-pgn button:hover:not(:disabled){color:#409eff;border-color:#c6e2ff;background:#ecf5ff;}',
      '.erp-pgn button:disabled{cursor:not-allowed;opacity:.45;}',
    ].join('');
    document.head.appendChild(s);
  }

  window.ERP = window.ERP || {};

  /**
   * 渲染统一分页栏到 container（innerHTML 全量替换）。
   * container 可传元素或元素 id；opts 见文件头注释。
   */
  ERP.renderPagination = function (container, opts) {
    const host = typeof container === 'string' ? document.getElementById(container) : container;
    if (!host) return;
    opts = opts || {};
    const page = Math.max(1, Number(opts.page) || 1);
    const pages = Math.max(1, Number(opts.pages) || 1);
    const total = Number(opts.total) || 0;
    const pageSize = Number(opts.pageSize) || 20;
    const onChange = typeof opts.onChange === 'function' ? opts.onChange : function () {};
    ensureCss();

    const cur = Math.min(page, pages);
    const sizeOpts = SIZES.slice();
    if (SIZES.indexOf(pageSize) < 0) sizeOpts.push(pageSize); // 兼容历史遗留非标条数
    sizeOpts.sort(function (a, b) { return a - b; });

    host.innerHTML = [
      '<div class="erp-pgn">',
      '<select data-pgn="size">',
      sizeOpts.map(function (n) {
        return '<option value="' + n + '"' + (n === pageSize ? ' selected' : '') + '>' + n + ' 条/页</option>';
      }).join(''),
      '</select>',
      '<button data-pgn="prev"' + (cur <= 1 ? ' disabled' : '') + '>← 上一页</button>',
      '<span>第 <b>' + cur + '</b> / <b>' + pages + '</b> 页（共 <b>' + total.toLocaleString() + '</b> 条）</span>',
      '<button data-pgn="next"' + (cur >= pages ? ' disabled' : '') + '>下一页 →</button>',
      '<span style="margin-left:8px;">跳至</span>',
      '<input data-pgn="jump" type="number" min="1" max="' + pages + '" placeholder="' + cur + '">',
      '<button data-pgn="go">跳转</button>',
      '</div>',
    ].join('');

    const sel = host.querySelector('[data-pgn="size"]');
    const inp = host.querySelector('[data-pgn="jump"]');
    // ★ 2026-11-29 判空兜底：host.innerHTML 渲染后节点理论上必在，
    //   但异常环境下（扩展/DOM 被外部改写）不得抛 null 异常中断页面
    if (!sel || !inp) return;

    sel.onchange = function () { onChange(1, Number(sel.value)); }; // 条数变化 → 重置第 1 页
    const prevBtn = host.querySelector('[data-pgn="prev"]');
    const nextBtn = host.querySelector('[data-pgn="next"]');
    const goBtn = host.querySelector('[data-pgn="go"]');
    if (prevBtn) prevBtn.onclick = function () { if (cur > 1) onChange(cur - 1, pageSize); };
    if (nextBtn) nextBtn.onclick = function () { if (cur < pages) onChange(cur + 1, pageSize); };
    if (goBtn) goBtn.onclick = doJump;
    inp.addEventListener('keydown', function (e) { if (e.key === 'Enter') doJump(); });

    function doJump() {
      const v = Math.floor(Number(inp.value));
      if (!v || v < 1 || v > pages) return; // 非法输入忽略（不误触）
      inp.value = '';
      onChange(Math.min(pages, Math.max(1, v)), pageSize);
    }
  };
})();
