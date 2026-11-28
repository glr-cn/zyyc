// 占位页：盘点单 / 西玛京东单（顶级直达主菜单）
// 需求（用户 m08822）：两个功能后续均为「导入表格 → 数据清洗 → 调用打印机打印（A4）」，
//   要求页码支持、打印时间支持、表头自定义（每张都有）。当前先建占位页，功能待后续实现。
(function () {
  const PAGES = {
    stocktake: {
      title: '盘点单',
      desc: '导入盘点表格 → 数据清洗 → A4 打印（页码 / 打印时间 / 自定义表头）',
    },
    sima_jd: {
      title: '西玛京东单',
      desc: '导入西玛京东表格 → 数据清洗 → A4 打印（页码 / 打印时间 / 自定义表头）',
    },
  };

  function esc(s) {
    if (typeof window !== 'undefined' && window.ERP && window.ERP.esc) return window.ERP.esc(s);
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => (
      { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
    ));
  }

  window.ERP_PAGES = window.ERP_PAGES || {};
  Object.keys(PAGES).forEach((key) => {
    const cfg = PAGES[key];
    window.ERP_PAGES[key] = function (host) {
      host.innerHTML =
        '<div class="placeholder-page">' +
          '<div class="placeholder-card">' +
            '<div class="placeholder-icon">🚧</div>' +
            '<h2>' + esc(cfg.title) + '</h2>' +
            '<p class="placeholder-lead">功能建设中</p>' +
            '<p class="placeholder-desc">' + esc(cfg.desc) + '</p>' +
            '<ul class="placeholder-list">' +
              '<li>① 导入 Excel 表格</li>' +
              '<li>② 数据清洗（字段整理与校验）</li>' +
              '<li>③ A4 打印：页码、打印时间、自定义表头（每张都有）</li>' +
            '</ul>' +
            '<p class="placeholder-note">具体导入模板与清洗规则确认后即可上线。</p>' +
          '</div>' +
        '</div>';
    };
  });
})();
