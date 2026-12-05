// ---------- 重页面 JS 懒加载（性能优化）----------
// 原理：28 个 <script> 同步阻塞首屏 → 改为核心脚本加 defer + 重页面脚本在 tabs.open() 首次调用时才注入
// 覆盖：customers, orders, inventory, workhours(4仓),
//       charts, analytics, dashboard, users, roles, logistics-quotes,
//       smart-quote, smart-quote-history, tools-*, permission-tree,
//       log-center(6页), menu-sort
// 用法：tabs.js open() 里 await ERP.ensurePageScript(pageId)
(function () {
  // pageId → JS 文件（相对路径，挂在 head）
  // 同一文件可能注册多个 pageId（如 customers.js 同时注册 customers/cust_wh/cust_shared/cust_express）
  const MAP = {
    // 看板 + 图表
    dashboard:      'js/dashboard.js',
    // 看板子菜单（工时汇总复用 dashboard.js，快递分析独立文件）
    dash_wh_summary:'js/dashboard.js',
    dash_express:   'js/express-analysis.js',
    // 出库（2026-11-19 已移除：orders/inventory 菜单已删）
    // orders:         'js/orders.js',
    // inventory:      'js/inventory.js',
    // 订单导入 + 数据看板（2026-11-19 新增 · docs/单据 子菜单，共用 orders-module.js）
    order_import:     'js/orders-module.js',
    order_dashboard:  'js/orders-module.js',
    // 独立订单导入分析模块（新）
    oih_import:       'js/order-import-hub.js',
    // 单据 · 调拨单（在线表格）
    transfer_note:    'js/transfer-notes.js',
    // 顶级直达主菜单：盘点单（已上线：导入清洗→A4打印→归档）/ 西玛京东单（占位）
    stocktake:        'js/stocktake.js',
    stocktake_wdt:    'js/stocktake.js', // 复用同一份脚本（同一文件只加载一次）
    stocktake_archive: 'js/stocktake-archive.js', // 2026-11-26 独立归档列表页
    stocktake_detail: 'js/stocktake.js', // 内部详情标签，与主页面共用脚本（同一文件只加载一次）
    sima_jd:          'js/sima-jd.js',
    ocean_crab:       'js/ocean-crab.js',
    waybill_exception: 'js/waybill-exception.js', // 面单异常（容器父级，可直达）
    // 工时（4 个仓 pageId 共用同一 workhours.js）
    wh_lh:          'js/workhours.js',
    wh_jx:          'js/workhours.js',
    wh_sy:          'js/workhours.js',
    wh_ky:          'js/workhours.js',
    wh_return_wh:   'js/workhours.js', // ★ 退货仓（第5仓，仅退货工时）
    // 基础资料子页
    customers:      'js/customers.js',
    cust_wh:        'js/customers.js',
    cust_shared:    'js/customers.js',
    cust_express:   'js/customers.js',
    // 工时汇总（用 charts.js 里的图表）
    // analytics（工时模块下的工时汇总）复用 dashboard.js，确保三个入口数据一致
    analytics:      'js/dashboard.js',
    // 用户/角色/权限树
    users:          'js/users.js',
    roles:          'js/roles.js',
    // 物流报价
    logi_quotes:    'js/logistics-quotes.js',
    shops:          'js/shops.js',
    // 智能测算（依赖 smart-quote-history.js）
    smart_quote:    'js/smart-quote.js',
    smart_quote_history: 'js/smart-quote-history.js',
    // 快捷工具
    tool_split_no:  'js/tools-split-no.js',
    tool_barcode:   'js/tools-barcode-embed.js',
    // 日志中心（6 个 pageId 共用 log-center.js）
    log_customer:   'js/log-center.js',
    log_workhours:  'js/log-center.js',
    log_logistics:  'js/log-center.js',
    log_smartquote: 'js/log-center.js',
    log_system:     'js/log-center.js',
    log_all:        'js/log-center.js',
    // 系统专用（仅 super_admin）
    menu_sort:      'js/menu-sort.js',
    // 系统设置（物流映射配置等）
    settings:       'js/settings.js',
    // 回收站（删除留档 / 恢复 / 彻底删除）
    recycle_bin:    'js/recycle-bin.js',
    // 充值记录（快递充值 + 客户充值，单页双 Tab）
    recharge_records: 'js/recharge-records.js',
  };

  // 已加载的脚本文件集合（按文件路径去重，同一文件多 pageId 只加载一次）
  const _loaded = new Set();
  // 加载中的 Promise（避免并发点同一文件时发两次请求）
  const _promises = {};

  window.ERP = window.ERP || {};
  ERP._PAGE_SCRIPT_MAP = MAP;

  // 版本号：配合 Express 静态资源 Cache-Control: public, max-age=86400, immutable
  // 版本不变 → 浏览器 24h disk cache；版本变 → URL 变浏览器自动下载
  const BUILD_VERSION = 'v=340'; // 2026-12-05 → 面单异常：已有值改动/删除加随机4位验证码（空白格/Excel导入不校验）

  // 返回 Promise：该 page 对应的 JS 文件已注入并执行完毕
  // 面单异常页依赖 RevoGrid（ESM Web Component）：先加载适配器注册 <revo-grid>，再加载页面脚本
  const PRELOAD = {
    'js/waybill-exception.js': [
      ['js/vendor/revogrid-adapter.js?v=340', 'module'],
      ['js/waybill-exception.grid.js?v=340', 'script'],
    ],
  };

  ERP.ensurePageScript = function (pageId) {
    const src = MAP[pageId];
    if (!src) return Promise.resolve();        // 核心脚本（tabs/app/menu/api/auth/drp）不走这里
    if (_loaded.has(src)) return Promise.resolve();
    if (_promises[src]) return _promises[src];  // 加载中，直接复用 Promise
    const version = src === 'js/workhours.js' ? 'v=47' : BUILD_VERSION;
    const deps = PRELOAD[src] || [];
    const loadOne = (s, type) => {
      if (_loaded.has(s)) return Promise.resolve();
      if (_promises[s]) return _promises[s];
      _promises[s] = new Promise((res, rej) => {
        const el = document.createElement('script');
        el.src = s;
        el.dataset.pageSrc = s;
        if (type === 'module') el.type = 'module';
        el.async = true;
        el.onload = () => { _loaded.add(s); res(); };
        el.onerror = () => rej(new Error('依赖脚本加载失败：' + s));
        document.head.appendChild(el);
      }).finally(() => { delete _promises[s]; });
      return _promises[s];
    };
    _promises[src] = Promise.all(deps.map(d => loadOne(d[0], d[1]))).then(() => new Promise((resolve, reject) => {
      const el = document.createElement('script');
      el.src = src + '?' + version;
      el.dataset.pageSrc = src;
      el.async = true;
      el.onload = () => { _loaded.add(src); resolve(); };
      el.onerror = () => reject(new Error('页面脚本加载失败：' + src));
      document.head.appendChild(el);
    }));
    return _promises[src];
  };
})();
