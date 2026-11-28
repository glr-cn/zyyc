// ============================================================
//  快捷工具 → 条码设计（内置标签设计器 · qrlayout）
//  ------------------------------------------------------------
//  2026-11-26 起，原 vendored ZPLab（public/zplab/，源码已删、页面失效）
//  升级为基于 qrlayout-ui + qrlayout-core 的完整标签设计器：
//    - 页面产物：public/label-designer/（静态，无构建依赖）
//    - 上游项目：https://github.com/shashi089/qr-code-label-designer（MIT）
//    - 支持：文本/二维码/条码拖拽排版、ZPL/PDF/PNG 导出、批量数据绑定、
//            模板存档（SQLite，见 /api/label-templates）
//  本文件只负责在 ERP 页面容器内挂载全屏 iframe；
//  菜单、权限、Tab 标题与路由仍由 menus / tabs.js 管理，保持不变。
// ============================================================
(function () {
  const PAGE = 'tool_barcode';
  const SRC = 'label-designer/index.html';

  function mount(host) {
    host.innerHTML =
      '<div class="zplab-wrap">' +
        '<iframe class="zplab-frame" src="' + SRC + '" title="标签设计" ' +
        'allow="clipboard-read; clipboard-write"></iframe>' +
      '</div>';
  }

  window.ERP_PAGES = window.ERP_PAGES || {};
  window.ERP_PAGES[PAGE] = mount;
})();
