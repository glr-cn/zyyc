// ============================================================
//  充值记录（顶级直达主菜单）：快递充值 + 客户充值（单页双 Tab）
//  ------------------------------------------------------------
//  ★ UI：向 workhours.js 看齐——顶部标准 Tab + 右上固定操作按钮 +
//        查询区 .card 包裹 + DateRangePicker 日期组件 + 空状态美化 +
//        表格末尾「操作」列（编辑/删除/查看凭证图）。
//  ★ 快照：录入单号数（正整数），单价快照带出（只读可解锁手改），金额=单号×单价后端反算快照；
//        编辑单号需二次确认（会改变库存），按原快照单价反算金额。
//  ★ 图片：点击/粘贴/拖拽三入口，仅凭证留存预览（OCR 已按业务精简移除）。
//  ★ 图片：FormData 上传 → BLOB 入库；列表缩略图走带鉴权 /image/:id。
// ============================================================
(function () {
  'use strict';
  const PAGE = 'recharge_records';
  const BASE = '/recharge';
  const $ = (host, id) => host.querySelector('#' + String(id).replace(/^#/, ''));
  const esc = (s) => (window.ERP && typeof ERP.esc === 'function')
    ? ERP.esc(s) : String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  function toast(msg, kind) {
    if (window.ERP && typeof ERP.toast === 'function') ERP.toast(msg, kind);
    else alert(msg);
  }
  function num(x, d) {
    const n = Number(x);
    return isFinite(n) ? n.toFixed(d == null ? 2 : d) : '0';
  }
  // 金额统一 1 位小数（行金额/合计/流水金额列/月报金额/toast，2026-11-29 财务口径）
  function amt(x) { const n = Number(x); return isFinite(n) ? n.toFixed(1) : '0.0'; }
  // ★ 凭证图加载（2026-11-30 根治 404 裂图）：
  //   后端 /api/recharge/image/:id 受 auth 保护（X-ERP-Token header），<img src> 原生请求无法带鉴权头，
  //   且 BASE='/recharge' 直连路径根本不存在 → 必 404。改为 fetch 带鉴权头取 blob → objectURL 给 <img>。
  //   与项目 API.download/core.downloadBlob 同一范式（api.js:254 / core.js:59）。
  const _imgBlobCache = new Map(); // record_id -> objectURL（会话内复用，避免重复请求）
  async function fetchImageUrl(recordId) {
    if (!recordId) return null;
    if (_imgBlobCache.has(recordId)) return _imgBlobCache.get(recordId);
    try {
      const res = await fetch(API.base + BASE + '/image/' + recordId + '?t=' + Date.now(), {
        headers: API.headers(),
      });
      if (!res.ok) return null; // 404/401 → 视为无图，前端隐藏
      const blob = await res.blob();
      if (!blob || blob.size === 0) return null;
      const url = URL.createObjectURL(blob);
      _imgBlobCache.set(recordId, url);
      return url;
    } catch (e) { return null; }
  }
  // 把已渲染的 <img data-img-rid> 逐个填充 blob URL（异步，失败则移除图片节点显示 —）
  function hydrateImages(container) {
    if (!container) return;
    container.querySelectorAll('img[data-img-rid]').forEach(async (img) => {
      const url = await fetchImageUrl(img.dataset.imgRid);
      if (url) img.src = url;
      else { img.style.display = 'none'; }
    });
  }
  function nowLocal() {
    const d = new Date();
    const pad = (x) => String(x).padStart(2, '0');
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + 'T' + pad(d.getHours()) + ':' + pad(d.getMinutes());
  }
  // ★ m05596/m05626 时间值统一归一：T→空格 + 斜杠→连字符（regex 全局版，兼容一切浏览器——
  //   replaceAll 是 ES2021，旧 WebView 无此方法会运行时抛错）。
  //   datetime-local 规范 value 是 yyyy-MM-ddTHH:mm，但部分浏览器/输入法环境下
  //   读取 .value 会得到本地化斜杠（2026/11/29 23:21），后端严格校验直接拦截。
  function normalizeTime(t) {
    return String(t || '').replace(/[/T]/g, (m) => (m === 'T' ? ' ' : '-')).trim();
  }
  // ★ m05626 根治：日期输入框 onblur 归一——光标离开时把斜杠本地化值当场改回标准格式，
  //   用户肉眼可见地看到格式已纠正，而不是等到点提交才报红字。
  function bindTimeBlur(input) {
    if (!input) return;
    input.addEventListener('blur', function () {
      const v = this.value;
      if (v && /[/T]/.test(v)) this.value = normalizeTime(v);
    });
  }
  // ---------- 通用：防抖（即选即搜关键字输入，2026-11-29 交互升级） ----------
  // 返回防抖后的函数；表单销毁时调用 .cancel() 清掉挂起的定时器，避免对已卸载 DOM 发请求
  function debounce(fn, wait) {
    let t = null;
    const d = function () { const args = arguments, self = this; clearTimeout(t); t = setTimeout(() => fn.apply(self, args), wait); };
    d.cancel = () => clearTimeout(t);
    return d;
  }
  // ★ m06303 竞态拦截：模块级请求序号表。每个异步加载函数在发请求前 nextSeq(key)，
  //   await 回来后 isCurrent(key, seq) 校验——只有最后一次请求才允许渲染，旧响应直接丢弃。
  //   解决 debounce 无 AbortController 导致的"后发先至"列表错乱，以及 loadBoundShops 局部 loadSeq 恒 1 的无效保护。
  const _seqMap = new Map();
  function nextSeq(key) { const n = (_seqMap.get(key) || 0) + 1; _seqMap.set(key, n); return n; }
  function isCurrent(key, seq) { return _seqMap.get(key) === seq; }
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

  // ---------- 通用：空状态 / 分页 / 日期组件 ----------
  function emptyState(text, actionText) {
    return '<div class="rc-empty">'
      + '<div class="rc-empty-icon">🗂️</div>'
      + '<div class="rc-empty-text">' + esc(text || '暂无数据') + '</div>'
      + (actionText ? '<div class="rc-empty-hint">' + esc(actionText) + '</div>' : '')
      + '</div>';
  }

  function makeDrp(slot, state, onChange) {
    if (!slot || !window.DateRangePicker) return null;
    return new window.DateRangePicker({
      mount: slot,
      mode: state.dateMode || 'day',
      startDate: state.dateFrom || '',
      endDate: state.dateTo || '',
      onChange: (v) => {
        state.dateFrom = v.startDate;
        state.dateTo = v.endDate;
        state.dateMode = v.mode || state.dateMode || 'day';
        if (onChange) onChange();
      },
    });
  }
  // 注入本页样式（幂等，与 workhours 自注入风格一致）
  function ensureCss() {
    if (document.getElementById('__rc_style')) return;
    const s = document.createElement('style');
    s.id = '__rc_style';
    s.textContent = [
      '.rc-page-head{display:flex;align-items:center;gap:10px;margin-bottom:10px;}',
      '.rc-page-head h2{font-size:18px;font-weight:600;margin:0;flex:1;}',
      '.rc-maintabs{margin-bottom:10px;}',
      // ★ 2026-11-29 紧凑化（用户反馈：页面留白太多）——卡片间距 14→10、内边距 16→12
      '.rc-card{background:var(--panel);border:1px solid var(--line);border-radius:8px;padding:12px;margin-bottom:10px;}',
      '.rc-card-title{font-weight:600;color:var(--text);margin-bottom:10px;display:flex;align-items:center;gap:8px;}',
      '.rc-card-title .hint{font-weight:400;color:var(--muted);font-size:13px;}',
      '.rc-filter{display:flex;gap:12px;flex-wrap:wrap;align-items:flex-end;}',
      '.rc-filter label{display:flex;flex-direction:column;gap:5px;font-size:13px;color:var(--muted);}',
      '.rc-filter input,.rc-filter select{padding:7px 10px;border:1px solid var(--line);border-radius:6px;min-width:150px;}',
      '.rc-filter .drp-wrap{min-width:250px;}',
      '.rc-empty{padding:18px 12px;text-align:center;color:var(--muted);}',
      '.rc-empty-icon{font-size:30px;line-height:1;margin-bottom:6px;opacity:.65;}',
      '.rc-empty-text{font-size:14px;color:var(--text);margin-bottom:4px;}',
      '.rc-empty-hint{font-size:13px;color:var(--muted);}',
      '.rc-ops{white-space:nowrap;}',
      '.rc-ops button{margin-right:5px;}',
      // ★ 截图缩略图调大（用户 2026-11-29：预览要能看清单据金额），列表与表单预览共用
      '.rc-thumb{width:72px;height:72px;object-fit:cover;border-radius:6px;cursor:zoom-in;border:1px solid var(--line);}',
      '.rc-subtabs{margin-bottom:10px;}',
      '.mg-toolbar{display:flex;justify-content:flex-end;margin-bottom:10px;gap:8px;align-items:center;flex-wrap:wrap;}',
      // ★ 2026-11-29 录入状态强反馈（用户痛点：展开后界面变化不明显看漏）——
      //   更深浅蓝底 + 左侧 3px 强调边 + 外阴影；配合 .rc-entering 闪烁红点 Badge
      '.rc-inline-card{background:#e8f1ff;border:1px solid #91caff;border-left:3px solid #1890ff;border-radius:10px;padding:14px 14px 10px;margin:0 0 10px;box-shadow:0 2px 12px rgba(24,144,255,.18);}',
      '.rc-inline-card .rc-entering{display:inline-flex;align-items:center;gap:5px;background:#fff1f0;border:1px solid #ffa39e;color:#cf1322;font-size:12px;font-weight:600;border-radius:999px;padding:2px 10px;margin-left:8px;}',
      '.rc-inline-card .rc-entering::before{content:"";width:7px;height:7px;border-radius:50%;background:#cf1322;animation:rcBlink 1s ease-in-out infinite;}',
      '@keyframes rcBlink{0%,100%{opacity:1}50%{opacity:.25}}',
      '.rc-warn{background:#fff7e6;border:1px solid #ffd591;color:#ad4e00;border-radius:6px;padding:9px 11px;font-size:13px;margin:8px 0;}',
      '.rc-field{display:flex;flex-direction:column;gap:4px;margin-bottom:9px;}',
      '.rc-field>span{font-size:13px;color:var(--muted);}',
      '.rc-field input,.rc-field select,.rc-field textarea{padding:8px 10px;border:1px solid var(--line);border-radius:6px;}',
      '.rc-calc{padding:9px 11px;background:#f0f6ff;border-radius:6px;color:#2f6fed;font-size:13px;}',
      // ★ 充值单号口径：单价只读提示
      '.rc-price-hint{font-size:12px;color:var(--muted);margin-top:4px;}',
      // ★ 充值表单交互升级：快递公司 chips 单选 + 图片粘贴/拖拽虚线框
      '.rc-chips{display:flex;flex-wrap:wrap;gap:6px;}',
      '.rc-chip{padding:5px 12px;border:1.5px solid var(--line);border-radius:999px;background:var(--panel);cursor:pointer;font-size:13px;color:var(--text);user-select:none;transition:all .15s;}',
      '.rc-chip:hover{border-color:var(--primary);}',
      // ★ 选中 Chip 强高亮（与录入卡阴影同色系，强化「填写中」状态）
      '.rc-chip.active{border-color:#1890ff;background:#1890ff;color:#fff;font-weight:600;box-shadow:0 0 0 3px rgba(24,144,255,.22);}',
      '.rc-chip .rc-chip-price{opacity:.75;font-size:12px;margin-left:4px;}',
      // ★ 上传区矮横条（用户 2026-11-29：原虚线框太高浪费屏幕空间；提示居中，高约 80px）
      '.rc-dropzone{margin-top:6px;padding:14px 12px;border:2px dashed var(--line);border-radius:8px;text-align:center;color:var(--muted);font-size:13px;cursor:pointer;transition:all .15s;background:#fafbfc;min-height:80px;display:flex;flex-direction:column;justify-content:center;box-sizing:border-box;}',
      '.rc-dropzone:hover{border-color:var(--primary);color:var(--primary);}',
      '.rc-dropzone.dragover{border-color:var(--primary);background:#f0f6ff;color:var(--primary);border-style:solid;}',
      '.rc-dropzone .rc-dz-icon{font-size:18px;line-height:1;margin-bottom:4px;}',
      '.rc-dropzone .rc-dz-main{color:var(--text);margin:0;}',
      '.rc-dropzone .rc-dz-sub{font-size:12px;opacity:.8;margin-top:2px;}',
      // ★ 数据面板分隔线（查询筛选 ↑ / 数据列表 ↓ 合并在同一卡片内）
      '.rc-sep{border:none;border-top:1px solid var(--line);margin:10px 0;}',
      '.rc-multi-price{color:#fa8c16;font-weight:600;}',
      'td.num b{font-size:13px;}',
      // ★ m05402 客户快递明细弹窗排版：表头不换行/列宽分配/操作按钮横排
      '.lgd-table{table-layout:fixed;width:100%;}',
      '.lgd-table th{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;padding:8px 10px;}',
      '.lgd-table td{vertical-align:middle;padding:8px 10px;word-break:break-all;}',
      '.lgd-table .lgd-carry{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-weight:600;}',
      '.lgd-table .lgd-ops{white-space:nowrap;text-align:left;}',
      '.lgd-table .lgd-ops .mini{display:inline-block;margin-right:8px;flex:0 0 auto;}',
      // ★ 2026-11-29 即选即搜改造：筛选区=数据工具栏（贴表头，去大标题）；分隔线贴近表格
      '.rc-toolbar{display:flex;gap:12px;flex-wrap:wrap;align-items:flex-end;margin-bottom:8px;}',
      '.rc-toolbar .rc-sep{width:100%;margin:4px 0 8px;}',
      '.rc-toolbar .hint-sp{flex:1;}',
      // ★ 表格融入卡片外壳（2026-11-29 视觉双卡修复）：.grid 自带外框+圆角，
      //   套在 rc-card 内形成"卡中卡"双线缝隙 —— 卡内一律去自身外框
      '.rc-card .grid{border:none;border-radius:0;background:transparent;}',
      // ★ 紧凑化：表格行高缩小（全局 .grid td/th padding:10px 12px → 本页 6px 10px，只影响充值记录页）
      '.rc-card .grid th,.rc-card .grid td{padding:6px 10px;}',
      // ★ 表头强制不换行（2026-11-30：快递公司/充值时间/录入人被挤成竖排）——
      //   th nowrap + 关键列最小宽度，表格改为 auto 布局自然撑开，不再压缩文字。
      '.rc-card .grid th{font-size:13px;white-space:nowrap;}',
      '.rc-card .grid th:nth-child(1),.rc-card .grid td:nth-child(1){min-width:130px;}', // 充值时间
      '.rc-card .grid th:nth-child(2),.rc-card .grid td:nth-child(2){min-width:120px;}', // 快递公司/客户
      '.rc-card .grid th:nth-child(3),.rc-card .grid td:nth-child(3){min-width:110px;}', // 店铺/快递
      '.rc-card .grid th.ops-head{white-space:nowrap;}',
      // ★ 数据面板内的列表标题去掉卡片默认下边距（压缩标题与表格间距）
      '.rc-card .rc-card-title{margin-bottom:10px;}',
      // ★ 批量录入（快递充值按店铺拆分）：行网格 + 行头 + 合计区
      '.rc-batch-head,.rc-batch-row{display:grid;grid-template-columns:minmax(150px,1.6fr) minmax(110px,1fr) minmax(110px,1fr) minmax(120px,1fr) 34px;gap:8px;align-items:center;}',
      '.rc-batch-head{font-size:12px;color:var(--muted);padding:0 2px 4px;}',
      '.rc-batch-row{background:#fff;border:1px solid var(--line);border-radius:8px;padding:6px 8px;margin-bottom:6px;}',
      '.rc-batch-row input{padding:6px 9px;border:1px solid var(--line);border-radius:6px;width:100%;box-sizing:border-box;}',
      '.rc-batch-row .rc-bshop{font-size:13px;color:var(--text);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}',
      '.rc-batch-row .rc-bprice{font-size:12px;color:var(--muted);}',
      '.rc-batch-row .rc-bamount{font-size:13px;color:#2f6edb;font-weight:600;}',
      '.rc-batch-row .rc-del{border:1px solid var(--line);background:#fff;border-radius:6px;cursor:pointer;color:#e05353;height:32px;font-size:15px;line-height:1;}',
      '.rc-batch-row .rc-del:hover{border-color:#e05353;color:#e05353;}',
      // ★ 汇总行 Footer（2026-11-29）：与表头 .rc-batch-head 同 grid 模板严格列对齐，浅灰底加粗
      '.rc-batch-footer{display:grid;grid-template-columns:minmax(150px,1.6fr) minmax(110px,1fr) minmax(110px,1fr) minmax(120px,1fr) 34px;gap:8px;align-items:center;'
        + 'background:#f9f9f9;border:1px solid var(--line);border-radius:8px;padding:7px 8px;margin-top:2px;font-weight:600;font-size:13px;color:#333;}',
      '.rc-batch-footer b{font-size:14px;}',
      // ★ 汇总行 Footer（2026-11-29）：与表头 .rc-batch-head 同 grid 模板严格列对齐，浅灰底加粗
      '.rc-batch-footer{display:grid;grid-template-columns:minmax(150px,1.6fr) minmax(110px,1fr) minmax(110px,1fr) minmax(120px,1fr) 34px;gap:8px;align-items:center;'
        + 'background:#f9f9f9;border:1px solid var(--line);border-radius:8px;padding:7px 8px;margin-top:2px;font-weight:600;font-size:13px;color:#333;}',
      '.rc-batch-footer b{font-size:14px;}',
      '.rc-chip.multi{position:relative;}',
      '.rc-chip.multi.active::after{content:"✓";position:absolute;top:-6px;right:-4px;background:#2f6edb;color:#fff;border-radius:50%;width:16px;height:16px;font-size:11px;line-height:16px;text-align:center;}',
      // ★ 绑定店铺多选（快递公司维护弹窗）
      '.rc-shop-list{max-height:220px;overflow-y:auto;border:1px solid var(--line);border-radius:6px;padding:6px;display:grid;grid-template-columns:repeat(auto-fill,minmax(180px,1fr));gap:2px;}',
      '.rc-shop-pick{display:flex;align-items:center;gap:6px;padding:4px 6px;border-radius:4px;font-size:13px;cursor:pointer;}',
      '.rc-shop-pick:hover{background:#f0f6ff;}',
      '.rc-shop-pick input{accent-color:#2f6edb;}',
    ].join('\n');
    document.head.appendChild(s);
  }

  // ============================================================
  //  模块一：快递充值
  // ============================================================
  function createExpress(hostEl) {
    const st = { companies: [], shops: [], q: '', dateFrom: '', dateTo: '', dateMode: 'day', companyId: '', shopId: '', page: 1, pageSize: 20, total: 0 };
    let drp = null;
    let expQDeb = null; // 关键字防抖句柄（shell 重绘时 cancel 旧定时器）

    function shell() {
      hostEl.innerHTML = ''
        + '<div class="rc-card"><div class="rc-card-title">📦 快递充值 <span class="hint">我们向快递公司购买/充值的记录 · 单价变更实时生效，历史不重算</span></div>'
        + '<div class="toolbar">'
        + '<span class="toolbar-spacer"></span>'
        + '<button id="expAddPlatform" class="ghost">🏪 平台与店铺维护</button>'
        + '<button id="expAddCompany" class="ghost">⚙️ 快递公司维护</button>'
        + '<button id="expExport" class="ghost">导出 Excel</button>'
        + '</div></div>'
        + '<div class="rc-card"><div class="rc-card-title">🎯 选择快递公司 <span class="hint">点击快递公司即展开录入卡（再点收起）；右上角可维护平台店铺 / 快递公司</span>'
        + '<button id="expAddPlatformSub" class="ghost" style="margin-left:auto">🏪 平台与店铺</button>'
        + '<button id="expAddCompanySub" class="ghost" style="margin-left:6px">⚙️ 快递公司</button></div>'
        + '<div class="rc-chips" id="expQuickChips"></div></div>'
        + '<div id="rcInlineForm"></div>'
        // ★ 2026-11-29 即选即搜：去「查询筛选」大标题，筛选控件=表格顶部数据工具栏；
        //   去「查询」按钮（select change / 日期联动 / 关键字 400ms 防抖实时刷新），仅留重置与导出
        + '<div class="rc-card">'
        + '<div class="rc-toolbar">'
        + '<label>快递公司 <select id="expFCompany"><option value="">全部</option></select></label>'
        + '<label>店铺 <select id="expFShop"><option value="">全部</option><option value="none">未指定</option></select></label>'
        + '<label>充值时间 <span class="drp-wrap" id="expDrpSlot"></span></label>'
        + '<label>关键字 <input id="expFQ" placeholder="公司/备注（输入后自动搜索）"></label>'
        + '<span class="hint-sp"></span>'
        + '<button id="expReset" class="ghost">重置</button><button id="expExport" class="ghost">导出 Excel</button>'
        + '<hr class="rc-sep">'
        + '</div>'
        + '<div class="rc-card-title" style="margin-bottom:8px">充值记录 <span class="hint" id="expCount"></span></div>'
        + '<div id="expRecords"></div></div>';
      bind();
      if (drp && drp.destroy) drp.destroy();
      drp = makeDrp($(hostEl, 'expDrpSlot'), st, () => { st.page = 1; loadRecords(); });
      loadCompanies();
      loadShops();
      loadRecords();
    }

    function bind() {
      $(hostEl, 'expAddPlatform').onclick = () => platformManager();
      $(hostEl, 'expAddCompany').onclick = () => companyManager();
      // ★ 快捷卡标题上的第二组维护按钮（原与 toolbar 重复 id，querySelector 只绑到第一个，第二组点了没反应）
      const subPf = $(hostEl, 'expAddPlatformSub'); if (subPf) subPf.onclick = () => platformManager();
      const subMg = $(hostEl, 'expAddCompanySub'); if (subMg) subMg.onclick = () => companyManager();
      // ★ 快捷选择 chips → 即点即录（2026-11-29 极简流程）：点公司 chip 高亮并直接展开批量录入卡；
      //   再点同一 chip 收起录入卡；点其他 chip 录入卡切换到该公司
      const expQuick = $(hostEl, 'expQuickChips');
      let inlineCompanyId = null; // 当前录入卡对应的快递公司
      expQuick.onclick = (ev) => {
        const chip = ev.target.closest('.rc-chip');
        if (!chip) return;
        const id = chip.dataset.id;
        if (inlineCompanyId === id) { // 再点收起
          chip.classList.remove('active');
          inlineCompanyId = null;
          $(hostEl, 'rcInlineForm').innerHTML = '';
          return;
        }
        expQuick.querySelectorAll('.rc-chip.active').forEach((c) => c.classList.remove('active'));
        chip.classList.add('active');
        inlineCompanyId = id;
        recordInlineBatch();
      };
      // ★ 即选即搜（2026-11-29）：select change 直接刷新；关键字 400ms 防抖；
      //   任何条件变更页码强制回第 1 页；原「查询」按钮已删除
      const expFCompany = $(hostEl, 'expFCompany');
      if (expFCompany) expFCompany.onchange = () => { st.companyId = expFCompany.value; st.page = 1; loadRecords(); };
      const expFShop = $(hostEl, 'expFShop');
      if (expFShop) expFShop.onchange = () => { st.shopId = expFShop.value; st.page = 1; loadRecords(); };
      if (expQDeb) expQDeb.cancel();
      expQDeb = debounce(() => { st.q = ($(hostEl, 'expFQ').value || '').trim(); st.page = 1; loadRecords(); }, 400);
      const expFQ = $(hostEl, 'expFQ');
      if (expFQ) expFQ.oninput = expQDeb;
      $(hostEl, 'expReset').onclick = () => {
        st.companyId = ''; st.shopId = ''; st.dateFrom = ''; st.dateTo = ''; st.q = ''; st.page = 1;
        $(hostEl, 'expFCompany').value = ''; $(hostEl, 'expFShop').value = ''; $(hostEl, 'expFQ').value = '';
        if (drp) drp.setValue({ startDate: '', endDate: '', mode: 'day' }, true);
        loadRecords();
      };
      $(hostEl, 'expExport').onclick = () => doExport({
        scope: 'express', company_id: st.companyId, shop_id: st.shopId, dateFrom: st.dateFrom, dateTo: st.dateTo, q: st.q,
      }, 'records/export', '快递充值记录.xlsx');
    }

    async function loadCompanies() {
      const seq = nextSeq('expCompanies');
      try {
        const r = await API.get(BASE + '/companies');
        if (!isCurrent('expCompanies', seq)) return;
        st.companies = r.data || [];
        const sel = $(hostEl, 'expFCompany');
        if (sel) {
          sel.innerHTML = '<option value="">全部</option>' + st.companies.map((c) =>
            '<option value="' + c.company_id + '">' + esc(c.company_name) + '</option>').join('');
          sel.value = st.companyId;
        }
        // 🎯 主界面快捷选择 chips（与筛选下拉共用 st.companies，维护弹窗保存后经本函数联动刷新）
        const quick = $(hostEl, 'expQuickChips');
        if (quick) {
          const activeId = quick.querySelector('.rc-chip.active') ? Number(quick.querySelector('.rc-chip.active').dataset.id) : null;
          quick.innerHTML = st.companies.map((c) => '<button type="button" class="rc-chip' + (c.company_id === activeId ? ' active' : '') + '" data-id="' + c.company_id + '" data-price="' + c.current_price + '" data-name="' + esc(c.company_name) + '">'
            + esc(c.company_name) + '<span class="rc-chip-price">¥' + num(c.current_price, 4) + '</span></button>').join('')
            || emptyState('暂无快递公司', '点击「⚙️ 快递公司维护」新增');
        }
        window.__rcMgReload && window.__rcMgReload();
      } catch (e) { toast(e.message || '加载快递公司失败', 'error'); }
    }

    // 店铺下拉数据（独立 rc_shops）：筛选 + 批量录入共用；display_name=平台-店铺名
    async function loadShops() {
      const seq = nextSeq('expShops');
      try {
        const r = await API.get(BASE + '/shops');
        if (!isCurrent('expShops', seq)) return;
        st.shops = r.data || [];
        const sel = $(hostEl, 'expFShop');
        if (sel) {
          const cur = sel.value;
          sel.innerHTML = '<option value="">全部</option><option value="none">未指定</option>'
            + st.shops.map((c) => '<option value="' + c.shop_id + '">' + esc(c.display_name) + '</option>').join('');
          sel.value = cur;
        }
        window.__rcShopsReload && window.__rcShopsReload();
      } catch (e) { /* 店铺加载失败不阻塞主流程 */ }
    }

    // ⚙️ 平台与店铺维护弹窗（独立账本：左平台列表 / 右该平台下店铺）
    function platformManager() {
      const el = document.createElement('div');
      el.className = 'modal-overlay';
      el.innerHTML = '<div class="modal wide" style="display:block">'
        + '<div class="modal-head"><span>🏪 平台与店铺维护</span><button class="modal-x">×</button></div>'
        + '<div class="modal-body" style="display:flex;gap:14px;align-items:stretch">'
        + '  <div style="flex:1;min-width:0">'
        + '    <div class="mg-toolbar"><input id="pfQ" class="input" placeholder="搜索平台" style="flex:1">'
        + '      <button id="pfAdd" class="primary">+ 新增平台</button></div>'
        + '    <div id="pfList" style="max-height:380px;overflow:auto"></div>'
        + '  </div>'
        + '  <div style="flex:1.2;min-width:0;border-left:1px solid #e5eaf0;padding-left:14px">'
        + '    <div class="mg-toolbar"><span id="pfShopTitle" style="font-weight:600">未选择平台</span>'
        + '      <button id="pfAddShop" class="primary" disabled>+ 新增店铺</button></div>'
        + '    <div id="pfShopList" style="max-height:380px;overflow:auto">' + emptyState('请先选择左侧平台') + '</div>'
        + '  </div>'
        + '</div>'
        + '</div>';
      document.body.appendChild(el);
      let curPlatform = null;
      const close = () => { el.remove(); document.removeEventListener('keydown', escClose); loadShops(); loadShopsForCompany(); };
      function escClose(ev) { if (ev.key === 'Escape') close(); }
      el.querySelector('.modal-x').onclick = close;
      document.addEventListener('keydown', escClose);
      el.addEventListener('click', (ev) => { if (ev.target === el) close(); });

      async function renderPlatforms() {
        const q = el.querySelector('#pfQ').value.trim();
        const r = await API.get(BASE + '/platforms?q=' + encodeURIComponent(q));
        const box = el.querySelector('#pfList');
        if (!(r.data || []).length) { box.innerHTML = emptyState('暂无平台，点击右上角新增'); return; }
        box.innerHTML = r.data.map((p) => '<div class="card" data-id="' + p.platform_id + '" data-name="' + esc(p.platform_name)
          + '" style="display:flex;justify-content:space-between;align-items:center;padding:8px 12px;margin-bottom:8px;cursor:pointer;'
          + (curPlatform === p.platform_id ? 'border-color:#3b82f6;background:#f0f7ff;' : '')
          + '"><div><b>' + esc(p.platform_name) + '</b> <span style="color:#94a3b8;font-size:12px">共 ' + p.shop_count + ' 家店铺</span></div>'
          + '<div><button class="ghost" data-act="ren">改名</button> <button class="ghost" data-act="del">删除</button></div></div>').join('');
        box.querySelectorAll('.card').forEach((c) => {
          c.onclick = (ev) => {
            const act = ev.target.dataset && ev.target.dataset.act;
            const id = Number(c.dataset.id);
            if (act === 'ren') return platformForm({ platform_id: id, platform_name: c.dataset.name });
            if (act === 'del') {
              confirmDialog('删除平台「' + c.dataset.name + '」？（需先删除其下所有店铺）').then(async (ok) => {
                if (!ok) return;
                try { await API.del(BASE + '/platforms/' + id); toast('已删除'); renderPlatforms(); }
                catch (e) { toast(e.message, 'error'); }
              });
              return;
            }
            curPlatform = id;
            el.querySelector('#pfShopTitle').textContent = '📦 ' + c.dataset.name;
            el.querySelector('#pfAddShop').disabled = false;
            renderShops();
            renderPlatforms();
          };
        });
      }
      async function renderShops() {
        const box = el.querySelector('#pfShopList');
        if (!curPlatform) return;
        const r = await API.get(BASE + '/shops?platform_id=' + curPlatform);
        if (!(r.data || []).length) { box.innerHTML = emptyState('该平台下暂无店铺'); return; }
        box.innerHTML = r.data.map((s) => '<div class="card" style="display:flex;justify-content:space-between;align-items:center;padding:8px 12px;margin-bottom:8px">'
          + '<div>' + esc(s.shop_name) + '</div>'
          + '<div><button class="ghost" data-id="' + s.shop_id + '" data-name="' + esc(s.shop_name) + '" data-act="ren">改名</button> '
          + '<button class="ghost" data-id="' + s.shop_id + '" data-name="' + esc(s.shop_name) + '" data-act="del">删除</button></div></div>').join('');
        box.querySelectorAll('button').forEach((b) => {
          b.onclick = async () => {
            if (b.dataset.act === 'ren') return shopForm({ shop_id: Number(b.dataset.id), shop_name: b.dataset.name, platform_id: curPlatform });
            confirmDialog('删除店铺「' + b.dataset.name + '」？').then(async (ok) => {
              if (!ok) return;
              try { await API.del(BASE + '/shops/' + b.dataset.id); toast('已删除'); renderShops(); renderPlatforms(); }
              catch (e) { toast(e.message, 'error'); }
            });
          };
        });
      }
      function platformForm(p) {
        const name = prompt(p ? '修改平台名称' : '新增平台', p ? p.platform_name : '');
        if (name === null) return;
        const v = name.trim();
        if (!v) return toast('平台名称必填', 'error');
        const req = p ? API.put(BASE + '/platforms/' + p.platform_id, { platform_name: v })
          : API.post(BASE + '/platforms', { platform_name: v });
        req.then(() => { toast('已保存'); renderPlatforms(); }).catch((e) => toast(e.message, 'error'));
      }
      function shopForm(s) {
        const name = prompt(s && s.shop_id ? '修改店铺名称' : '新增店铺', s ? s.shop_name : '');
        if (name === null) return;
        const v = name.trim();
        if (!v) return toast('店铺名称必填', 'error');
        const req = s && s.shop_id ? API.put(BASE + '/shops/' + s.shop_id, { shop_name: v, platform_id: s.platform_id })
          : API.post(BASE + '/shops', { shop_name: v, platform_id: curPlatform });
        req.then(() => { toast('已保存'); renderShops(); renderPlatforms(); }).catch((e) => toast(e.message, 'error'));
      }
      el.querySelector('#pfAdd').onclick = () => platformForm(null);
      el.querySelector('#pfAddShop').onclick = () => { if (curPlatform) shopForm(null); };
      el.querySelector('#pfQ').oninput = renderPlatforms;
      renderPlatforms();
    }

    // ⚙️ 快递公司维护弹窗（基础配置移出主界面，主界面专注流水）
    function companyManager() {
      const el = document.createElement('div');
      el.className = 'modal-overlay';
      el.innerHTML = '<div class="modal wide" style="display:block">'
        + '<div class="modal-head"><span>⚙️ 快递公司维护</span><button class="modal-x">×</button></div>'
        + '<div class="modal-body" style="display:block">'
        + '<div class="mg-toolbar"><button id="mgAddCompany" class="primary">+ 新增公司</button></div>'
        + '<div id="mgCompanyList"></div>'
        + '</div>'
        + '<div class="modal-foot"><button class="ghost" data-close>关 闭</button></div>'
        + '</div>';
      document.body.appendChild(el);
      const close = () => { el.remove(); delete window.__rcMgReload; };
      el.querySelector('.modal-x').onclick = close;
      el.querySelector('[data-close]').onclick = close;

      function render() {
        const box = el.querySelector('#mgCompanyList');
        if (!st.companies.length) {
          box.innerHTML = emptyState('暂无快递公司档案', '点击「+ 新增公司」建档');
          return;
        }
        box.innerHTML = '<table class="grid"><thead><tr><th>快递公司</th><th class="num">当前单价</th><th class="num">变更次数</th><th>备注</th><th style="width:210px" class="ops-head">操作</th></tr></thead><tbody>'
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
            else delConfirm('快递公司「' + c.company_name + '」', BASE + '/companies/' + id,
              () => { loadCompanies(); });
          };
        });
      }

      el.querySelector('#mgAddCompany').onclick = () => companyForm(null);
      window.__rcMgReload = render;
      render();
    }

    async function loadRecords() {
      const seq = nextSeq('expRecords');
      try {
        const p = buildParams({ scope: 'express', page: st.page, pageSize: st.pageSize,
          company_id: st.companyId, shop_id: st.shopId, dateFrom: st.dateFrom, dateTo: st.dateTo, q: st.q });
        const r = await API.get(BASE + '/records?' + p.toString());
        if (!isCurrent('expRecords', seq)) return; // 过期响应丢弃，防后发先至
        st.total = r.total || 0;
        const pages = Math.max(1, Math.ceil(st.total / st.pageSize));
        const box = $(hostEl, 'expRecords');
        const cnt = $(hostEl, 'expCount');
        if (cnt) cnt.textContent = '共 ' + st.total + ' 条';
        if (!box) return;
        let html = '';
        if (!r.data || !r.data.length) {
          html = emptyState('暂无充值记录', '点击顶部快递公司 chip 即选即录');
        } else {
          // ★ 批次合并流水（2026-11-29）：同一「确认添加」批次合并一行汇总（r.data=批次对象，
          //   含 records[] 明细）；「明细」打开批内弹窗可编辑/删单行，「删除」= 整批删除（红色警告）。
          html = '<table class="grid"><thead><tr><th>充值时间</th><th>快递公司</th><th>店铺</th><th class="num">总金额</th><th class="num">单价</th>'
            + '<th class="num">充值单号</th><th>截图</th><th>备注</th><th>录入人</th><th style="width:290px" class="ops-head">操作</th></tr></thead><tbody>'
            + r.data.map((x) => {
              const isMulti = x.record_count > 1;
              const shopTxt = x.shop_count > 1
                ? '<b>' + x.shop_count + '</b> 家店铺'
                : esc((x.shop_names && x.shop_names[0]) || '未指定');
              const priceTxt = x.unit_price != null ? '¥' + num(x.unit_price, 4) : '<span class="rc-multi-price">多价</span>';
              const imgRid = x.image_record_id;
              return '<tr>'
                + '<td>' + esc(x.recharge_time) + '</td>'
                + '<td>' + esc(x.company_name) + '</td>'
                + '<td>' + shopTxt + '</td>'
                + '<td class="num"><b>¥' + amt(x.amount) + '</b></td>'
                + '<td class="num">' + priceTxt + '</td>'
                + '<td class="num">' + x.waybill_count + '</td>'
                + '<td>' + (imgRid ? '<img class="rc-thumb" data-img-rid="' + imgRid + '" data-cname="' + esc(x.customer_name || x.company_name || '') + '" alt="截图">' : '—') + '</td>'
                + '<td>' + esc(x.remark) + '</td>'
                + '<td>' + esc(x.created_by) + '</td>'
                + '<td class="ops"><button class="mini" data-batch="' + esc(x.batch_id) + '">明细(' + x.record_count + ')</button>'
                + '<button class="mini" data-bcopy="' + esc(x.batch_id) + '">复制</button>'
                + (imgRid ? '<button class="mini" data-view="' + imgRid + '">查看凭证图</button>' : '')
                + '<button class="mini danger" data-bdel="' + esc(x.batch_id) + '" data-blabel="' + esc(x.company_name) + '" data-bamount="' + amt(x.amount) + '" data-bcount="' + x.waybill_count + '" data-brows="' + x.record_count + '">删除</button></td>'
                + '</tr>';
            }).join('') + '</tbody></table>'
            + '<div data-rc-pager="exp"></div>';
        }
        box.innerHTML = html;
        hydrateImages(box); // 带鉴权头加载缩略图 blob（<img src> 直连会 404）
        // 2026-11-29 分页标准化：统一公共分页组件（渲染进表格 html 内的专用 pager 容器，
        // 与客户侧 cus/iss 一致；直接传 box 会被 pagination innerHTML 覆盖表格）
        const expPager = box.querySelector('[data-rc-pager="exp"]');
        if (expPager) ERP.renderPagination(expPager, {
          page: st.page, pages, total: st.total, pageSize: st.pageSize,
          onChange: (p, size) => {
            st.page = p;
            if (size !== st.pageSize) { st.pageSize = size; st.page = 1; }
            loadRecords();
          },
        });
        bindRecordOps(box, r.data, loadRecords);
      } catch (e) { toast(e.message || '加载充值记录失败', 'error'); }
    }

    shell();
    return loadRecords;
  }

  // ============================================================
  //  模块二：客户充值（含面单领用 + 库存统计）
  // ============================================================
  function createCustomer(hostEl) {
    const st = { links: [], customers: [], q: '', dateFrom: '', dateTo: '', dateMode: 'day', customerId: '', linkId: '', page: 1, pageSize: 20, total: 0, wh: '', whCustomer: null };
    const sub = {
      tab: 'recharge',
      stock: { customerId: '', carrier: '' },
      monthly: { mode: 'month', month: '', dateFrom: '', dateTo: '', dateMode: 'day', dim: 'customer' },
    };
    let recDrp = null, mDrp = null;
    let cusQDeb = null, stkCarDeb = null; // 关键字/快递输入防抖句柄

    function shell() {
      hostEl.innerHTML = ''
        + '<div class="rc-card"><div class="rc-card-title">👥 客户充值 <span class="hint">客户来自基础资料 → 客户资料 · 按「客户+快递」独立维护单价与库存</span></div>'
        + '<div class="toolbar">'
        + '<span class="toolbar-spacer"></span>'
        + '<button id="cusAddLink" class="ghost">⚙️ 客户快递配置</button>'
        + '<button id="cusExport" class="ghost">导出充值记录</button>'
        + '</div></div>'
        + '<div class="rc-card"><div class="rc-card-title">🏢 选择仓库与客户 <span class="hint">先选仓库（共享单号仓需再选快递），搜索客户点击即展开录入卡</span></div>'
        + '<div class="rc-chips" id="cusWhChips">'
        + ['龙湖仓', '佳新仓', '速远仓', '开元仓'].map((w) => '<button type="button" class="rc-chip" data-wh="' + w + '">🏬 ' + w + '</button>').join('')
        + '<button type="button" class="rc-chip" data-wh="__shared">📦 共享单号</button>'
        + '</div>'
        + '<div class="rc-field" id="cusSearchWrap" style="display:none;position:relative">'
        + '<span>搜索客户</span>'
        + '<input id="cusSearch" placeholder="输入客户名称 / 简称，实时搜索" autocomplete="off">'
        + '<div id="cusSearchList" style="position:absolute;left:0;right:0;top:100%;z-index:30;max-height:260px;overflow:auto;background:#fff;border:1px solid #d9e6f2;border-radius:8px;box-shadow:0 4px 14px rgba(0,0,0,.12);display:none"></div>'
        + '</div></div>'
        + '<div class="tabs rc-subtabs">'
        + '<button class="tab active" data-sub="recharge">充值记录</button>'
        + '<button class="tab" data-sub="stock">库存统计</button>'
        + '</div>'
        + '<div id="cusSubRecharge" class="rc-panel">'
        // ★ 2026-11-29 即选即搜：去「查询筛选」大标题与「查询」按钮，筛选控件=数据工具栏
        + '<div class="rc-card">'
        + '<div class="rc-toolbar">'
        + '<label>客户 <select id="cusFCustomer"><option value="">全部</option></select></label>'
        + '<label>快递 <select id="cusFLink"><option value="">全部</option></select></label>'
        + '<label>充值时间 <span class="drp-wrap" id="cusDrpSlot"></span></label>'
        + '<label>关键字 <input id="cusFQ" placeholder="客户/快递/备注（输入后自动搜索）"></label>'
        + '<span class="hint-sp"></span>'
        + '<button id="cusReset" class="ghost">重置</button><button id="cusExport" class="ghost">导出充值记录</button>'
        + '<hr class="rc-sep">'
        + '</div>'
        + '<div id="rcInlineFormCus"></div>'
        + '<div class="rc-card-title" style="margin-bottom:8px">客户充值记录 <span class="hint" id="cusCount"></span></div><div id="cusRecords"></div></div>'
        + '</div>'
        + '<div id="cusSubStock" class="rc-panel" style="display:none;">'
        + '<div class="rc-card">'
        + '<div class="rc-toolbar">'
        + '<label>客户 <select id="stkFCustomer"><option value="">全部</option></select></label>'
        + '<label>快递 <input id="stkFCarrier" placeholder="快递名称（输入后自动搜索）"></label>'
        + '<span class="hint-sp"></span>'
        + '<button id="stkReset" class="ghost">重置</button><button id="stkExport" class="ghost">导出库存统计</button>'
        + '<hr class="rc-sep">'
        + '</div>'
        + '<div class="rc-card-title" style="margin-bottom:8px">库存统计（客户 + 快递） <span class="hint">实时汇总：累计充值 − 累计领用</span></div><div id="cusStock"></div></div>'
        + '<div class="rc-card"><div class="rc-card-title">📅 按月对账报表 <span class="hint">财务结账：期初结余 / 本月充值 / 本月领用 / 期末结余 · 选定区间自动生成</span></div>'
        + '<div class="rc-filter">'
        + '<label>对账月份 <input id="mnMonth" type="month" value="' + (sub.monthly.month || '') + '"></label>'
        + '<label>或时间段 <span class="drp-wrap" id="mnDrpSlot"></span></label>'
        + '<label>维度 <select id="mnDim"><option value="customer">客户 + 快递</option><option value="express">快递公司流水</option></select></label>'
        + '<button id="mnExport" class="ghost">导出 Excel</button>'
        + '</div><div class="hint" style="margin-top:8px">💡 选择「对账月份」按月结账；或用「时间段」自定义，选定后自动生成。快递公司无领用记录，仅看充值金额流水。</div>'
        + '<div id="mnResult" style="margin-top:12px"></div></div>'
        + '</div>';
      bind();
      if (recDrp && recDrp.destroy) recDrp.destroy();
      if (mDrp && mDrp.destroy) mDrp.destroy();
      recDrp = makeDrp($(hostEl, 'cusDrpSlot'), st, () => { st.page = 1; loadRecords(); });
      mDrp = makeDrp($(hostEl, 'mnDrpSlot'), sub.monthly, () => { syncMonthlyInputs(); loadMonthly(); }); // ★ 日期选定自动生成对账
      // ★ 领用弹窗保存后刷新库存表（issueForm/issueHistoryModal 经 loadStockFromModal 回调）
      window.__rcStockHost = hostEl;
      window.__rcStockReload = loadStock;
      Promise.all([loadCustomers(), loadLinks()]).then(() => { loadRecords(); loadStock(); });
      const mnBox = $(hostEl, 'mnResult');
      if (mnBox) mnBox.innerHTML = emptyState('请选择对账月份或时间段', '选择后点击「生成对账」，财务可导出 Excel 直接发送');
    }

    function bind() {
      hostEl.querySelectorAll('.rc-subtabs .tab').forEach((t) => {
        t.onclick = () => {
          sub.tab = t.dataset.sub;
          hostEl.querySelectorAll('.rc-subtabs .tab').forEach((x) => x.classList.toggle('active', x === t));
          ['recharge', 'stock'].forEach((k) => {
            const p = $(hostEl, 'cusSub' + k.charAt(0).toUpperCase() + k.slice(1));
            if (p) p.style.display = k === sub.tab ? 'block' : 'none';
          });
        };
      });
      $(hostEl, 'cusAddLink').onclick = () => linkManager();
      // ★ 仓库化（2026-11-29）：仓库单选 chips → 客户搜索 → 点选展开录入卡
      //   常规仓（龙湖/佳新/速远/开元）= 共享额度池录入（pool=1，不选快递）；
      //   共享单号仓 = 分快递录入（选客户后再选快递，link_id 维护不变）
      const whChips = $(hostEl, 'cusWhChips');
      whChips.onclick = (ev) => {
        const chip = ev.target.closest('.rc-chip');
        if (!chip) return;
        const wh = chip.dataset.wh;
        if (st.wh === wh) { // 再点同一仓收起
          chip.classList.remove('active');
          st.wh = '';
          st.whCustomer = null;
          if (window.__rcCusClear) window.__rcCusClear();
          const sw = $(hostEl, 'cusSearchWrap');
          if (sw) sw.style.display = 'none';
          const c = $(hostEl, 'rcInlineFormCus');
          if (c) c.innerHTML = '';
          return;
        }
        whChips.querySelectorAll('.rc-chip.active').forEach((c) => c.classList.remove('active'));
        chip.classList.add('active');
        st.wh = wh;
        st.whCustomer = null;
        if (window.__rcCusClear) window.__rcCusClear();
        const sw = $(hostEl, 'cusSearchWrap');
        if (sw) sw.style.display = 'block';
        const inp = $(hostEl, 'cusSearch');
        if (inp) { inp.value = ''; inp.focus(); }
        const list = $(hostEl, 'cusSearchList');
        if (list) { list.style.display = 'none'; list.innerHTML = ''; }
        const c = $(hostEl, 'rcInlineFormCus');
        if (c) c.innerHTML = ''; // 换仓收起旧录入卡
      };
      // 客户实时搜索（400ms 防抖）→ 下拉列表 → 点选展开录入卡
      let cusSearchDeb = null;
      if (cusSearchDeb) cusSearchDeb.cancel();
      cusSearchDeb = debounce(() => searchCustomers(), 400);
      const searchInp = $(hostEl, 'cusSearch');
      if (searchInp) searchInp.oninput = cusSearchDeb;
      const searchList = $(hostEl, 'cusSearchList');
      if (searchList) {
        searchList.onclick = (ev) => {
          const item = ev.target.closest('.rc-cus-item');
          if (!item) return;
          pickCustomer({
            customer_id: Number(item.dataset.cid),
            company_name: item.dataset.name,
            short_name: item.dataset.short || '',
          });
        };
      }
      document.addEventListener('click', onDocClickCloseCusList);
      // 收起录入卡/换仓时清掉全局状态，防悬空闭包读到旧客户
      window.__rcCusClear = () => { window.__rcCusState = null; };
      // ★ 即选即搜（2026-11-29）：select change 直接刷新；关键字 400ms 防抖；页码强制回 1
      const cusFCustomer = $(hostEl, 'cusFCustomer');
      if (cusFCustomer) cusFCustomer.onchange = () => { st.customerId = cusFCustomer.value; st.page = 1; loadRecords(); };
      const cusFLink = $(hostEl, 'cusFLink');
      if (cusFLink) cusFLink.onchange = () => { st.linkId = cusFLink.value; st.page = 1; loadRecords(); };
      if (cusQDeb) cusQDeb.cancel();
      cusQDeb = debounce(() => { st.q = ($(hostEl, 'cusFQ').value || '').trim(); st.page = 1; loadRecords(); }, 400);
      const cusFQ = $(hostEl, 'cusFQ');
      if (cusFQ) cusFQ.oninput = cusQDeb;
      $(hostEl, 'cusReset').onclick = () => {
        st.customerId = ''; st.linkId = ''; st.dateFrom = ''; st.dateTo = ''; st.q = ''; st.page = 1;
        ['cusFCustomer', 'cusFLink', 'cusFQ'].forEach((id) => { const e = $(hostEl, id); if (e) e.value = ''; });
        if (recDrp) recDrp.setValue({ startDate: '', endDate: '', mode: 'day' }, true);
        loadRecords();
      };
      $(hostEl, 'cusExport').onclick = () => doExport({
        scope: 'customer', customer_id: st.customerId, link_id: st.linkId,
        dateFrom: st.dateFrom, dateTo: st.dateTo, q: st.q,
      }, 'records/export', '客户充值记录.xlsx');
      const stkFCustomer = $(hostEl, 'stkFCustomer');
      if (stkFCustomer) stkFCustomer.onchange = () => loadStock(); // 库存无分页，无页码重置
      if (stkCarDeb) stkCarDeb.cancel();
      stkCarDeb = debounce(() => loadStock(), 400);
      const stkFCarrier = $(hostEl, 'stkFCarrier');
      if (stkFCarrier) stkFCarrier.oninput = stkCarDeb;
      $(hostEl, 'stkReset').onclick = () => {
        const a = $(hostEl, 'stkFCustomer'); if (a) a.value = '';
        const b = $(hostEl, 'stkFCarrier'); if (b) b.value = '';
        loadStock();
      };
      $(hostEl, 'stkExport').onclick = () => doExport({
        customer_id: $(hostEl, 'stkFCustomer').value, carrier: $(hostEl, 'stkFCarrier').value.trim(),
      }, 'stock/export', '充值库存统计.xlsx');
      // ★ 2026-11-29 即选即搜：月份/维度/日期切换自动生成对账（原「生成对账」按钮已删除）
      const mnMonth = $(hostEl, 'mnMonth');
      if (mnMonth) mnMonth.onchange = () => { syncMonthlyInputs(); loadMonthly(); };
      const mnDim = $(hostEl, 'mnDim');
      if (mnDim) mnDim.onchange = () => { syncMonthlyInputs(); loadMonthly(); };
      $(hostEl, 'mnExport').onclick = () => {
        syncMonthlyInputs();
        doExport(monthlyParams(), 'stock/monthly/export',
          '按月对账_' + (sub.monthly.month || (sub.monthly.dateFrom + '~' + sub.monthly.dateTo)) + '.xlsx');
      };
    }
    function syncMonthlyInputs() {
      sub.monthly.month = ($(hostEl, 'mnMonth').value || '').trim();
      sub.monthly.dim = $(hostEl, 'mnDim').value;
    }
    function monthlyParams() {
      const m = sub.monthly;
      const cid = $(hostEl, 'stkFCustomer') ? $(hostEl, 'stkFCustomer').value : '';
      return buildParams(m.month
        ? { month: m.month, customer_id: cid }
        : { dateFrom: m.dateFrom, dateTo: m.dateTo, customer_id: cid });
    }

    async function loadCustomers() {
      const seq = nextSeq('cusCustomers');
      try {
        const r = await API.get(BASE + '/customers');
        if (!isCurrent('cusCustomers', seq)) return;
        st.customers = r.data || [];
        const opts = '<option value="">全部</option>' + st.customers.map((c) =>
          '<option value="' + c.customer_id + '">' + esc(c.company_name) + '</option>').join('');
        ['cusFCustomer', 'stkFCustomer'].forEach((id) => {
          const e = $(hostEl, id); if (e) { e.innerHTML = opts; e.value = (id === 'cusFCustomer' ? st.customerId : ''); }
        });
      } catch (e) { toast(e.message || '加载客户失败', 'error'); }
    }

    async function loadLinks() {
      const seq = nextSeq('cusLinks');
      try {
        const r = await API.get(BASE + '/links');
        if (!isCurrent('cusLinks', seq)) return;
        st.links = r.data || [];
        window.__rcLinks = st.links;
        const sel = $(hostEl, 'cusFLink');
        if (sel) {
          sel.innerHTML = '<option value="">全部</option>' + st.links.map((l) =>
            '<option value="' + l.link_id + '">' + esc(l.customer_name) + ' · ' + esc(l.carrier) + '</option>').join('');
          sel.value = st.linkId;
        }
        // 🎯 仓库化：主界面 chips 已废弃（由 仓库 chips + 客户搜索 替代），此处仅刷新配置数据
        window.__rcLkReload && window.__rcLkReload();
      } catch (e) { toast(e.message || '加载客户快递配置失败', 'error'); }
    }

    // ★ 仓库化辅助：客户实时搜索下拉 / 点选展开录入卡
    function onDocClickCloseCusList(ev) {
      if (!hostEl.contains(ev.target)) {
        const list = $(hostEl, 'cusSearchList');
        if (list) list.style.display = 'none';
      }
    }
    async function searchCustomers() {
      const list = $(hostEl, 'cusSearchList');
      if (!list || !st.wh) return;
      const seq = nextSeq('cusSearch');
      const kw = (($(hostEl, 'cusSearch') || {}).value || '').trim();
      const isShared = st.wh === '__shared';
      const params = { pageSize: 30 };
      if (isShared) params.customer_type = '共享单号';
      else params.warehouse = st.wh;
      if (kw) params.q = kw;
      try {
        const r = await API.get(BASE + '/customers?' + buildParams(params));
        if (!isCurrent('cusSearch', seq)) return; // 过期响应丢弃
        const rows = r.data || [];
        list.innerHTML = rows.length ? rows.map((c) =>
          '<div class="rc-cus-item" data-cid="' + c.customer_id + '" data-name="' + esc(c.company_name) + '" data-short="' + esc(c.short_name || '') + '" style="padding:8px 12px;cursor:pointer;border-bottom:1px solid #f0f4f8">'
          + '<b>' + esc(c.company_name) + '</b>'
          + (c.short_name ? ' <span class="hint">（' + esc(c.short_name) + '）</span>' : '')
          + ' <span class="hint">' + esc(c.customer_code || '') + '</span></div>').join('')
          : '<div style="padding:12px" class="hint">未找到客户（' + esc(kw || '空关键字') + '）</div>';
        list.style.display = 'block';
        list.querySelectorAll('.rc-cus-item').forEach((item) => {
          item.onmouseenter = () => item.style.background = '#f0f7ff';
          item.onmouseleave = () => item.style.background = '#fff';
        });
      } catch (e) { toast(e.message || '搜索客户失败', 'error'); }
    }
    function pickCustomer(c) {
      st.whCustomer = c;
      window.__rcCusState = { wh: st.wh, customer: c }; // recordInline('customer') 读取
      const list = $(hostEl, 'cusSearchList');
      if (list) list.style.display = 'none';
      const inp = $(hostEl, 'cusSearch');
      if (inp) inp.value = c.company_name;
      recordInline('customer');
    }

    // ⚙️ 客户快递配置维护弹窗（基础配置移出主界面，主界面专注流水）
    // ★ m05229 拍板深度重构：列表按客户 GROUP BY 合并（一客户一行/快递逗号拼接/多价标记）
    //   + 明细弹窗编辑具体某条 + [＋新增该客户快递] + 筛选栏（客户名模糊/快递下拉）
    function linkManager() {
      const el = document.createElement('div');
      el.className = 'modal-overlay';
      el.innerHTML = '<div class="modal wide" style="display:block">'
        + '<div class="modal-head"><span>⚙️ 客户快递配置</span><button class="modal-x">×</button></div>'
        + '<div class="modal-body" style="display:block">'
        + '<div class="mg-toolbar">'
        + '<input id="mgQ" type="text" placeholder="搜索客户名称…" style="flex:1;min-width:150px">'
        + '<select id="mgCarrier" style="max-width:160px"><option value="">全部快递</option></select>'
        + '<button id="mgAddLink" class="primary">+ 新增配置</button>'
        + '</div>'
        + '<div id="mgLinkList"></div>'
        + '<div id="mgPager"></div>'
        + '</div>'
        + '<div class="modal-foot"><button class="ghost" data-close>关 闭</button></div>'
        + '</div>';
      document.body.appendChild(el);
      const close = () => { el.remove(); delete window.__rcLkReload; };
      el.querySelector('.modal-x').onclick = close;
      el.querySelector('[data-close]').onclick = close;
      const lst = { page: 1, pageSize: 20, q: '', carrier: '' };

      // 快递下拉数据源：快递公司维护列表（与录入卡共享 companies 数据）
      (async () => {
        try {
          const r = await API.get(BASE + '/companies?pageSize=100');
          const sel = el.querySelector('#mgCarrier');
          (r.data || []).forEach((c) => {
            const o = document.createElement('option');
            o.value = c.company_name; o.textContent = c.company_name;
            sel.appendChild(o);
          });
        } catch (e) { /* 下拉失败不阻断列表 */ }
      })();

      async function render() {
        const box = el.querySelector('#mgLinkList');
        const pager = el.querySelector('#mgPager');
        const seq = nextSeq('linkManager');
        try {
          const qs = new URLSearchParams({ grouped: '1', page: lst.page, pageSize: lst.pageSize });
          if (lst.q) qs.set('q', lst.q);
          if (lst.carrier) qs.set('carrier', lst.carrier);
          const r = await API.get(BASE + '/links?' + qs.toString());
          if (!isCurrent('linkManager', seq)) return; // 过期响应丢弃
          const groups = r.data || [];
          st.total = r.total || 0;
          if (!groups.length) {
            box.innerHTML = emptyState('暂无配置', '点击「+ 新增配置」建立客户与快递的单价关系');
            pager.innerHTML = '';
            return;
          }
          box.innerHTML = '<table class="grid"><thead><tr><th>客户</th><th>快递</th><th class="num">当前单价</th><th class="num">明细数</th><th style="width:130px" class="ops-head">操作</th></tr></thead><tbody>'
            + groups.map((g) => '<tr>'
              + '<td>' + esc(g.customer_name) + '</td>'
              + '<td>' + esc(g.carriers) + '</td>'
              + '<td class="num">' + (g.unit_price != null ? '¥' + num(g.unit_price, 4)
                : '<span class="rc-multi-price" title="' + esc(g.links.map((x) => x.carrier + ' ¥' + num(x.current_price, 4)).join('；')) + '">多价</span>') + '</td>'
              + '<td class="num">' + g.link_count + '</td>'
              + '<td class="ops"><button class="mini" data-act="detail" data-id="' + g.customer_id + '">查看/编辑明细</button></td>'
              + '</tr>').join('') + '</tbody></table>';
          // 分页条（复用公共组件，挂在弹窗内 #mgPager）
          pager.innerHTML = '';
          ERP.renderPagination(pager, st.total, lst.page, lst.pageSize, (p) => { lst.page = p; render(); });
          box.querySelectorAll('button[data-act]').forEach((b) => {
            b.onclick = () => {
              const g = groups.find((x) => x.customer_id === Number(b.dataset.id));
              if (g) linkGroupDetail(g);
            };
          });
        } catch (e) {
          box.innerHTML = emptyState('加载失败', String(e.message || e));
        }
      }

      // 单客户的快递明细弹窗：在此编辑/删除具体某条，或直接给该客户新增快递
      // ★ m05402：重写排版——modal 加宽 860px；表格列宽分配+表头不换行；操作按钮横排
      function linkGroupDetail(g) {
        const dEl = document.createElement('div');
        dEl.className = 'modal-overlay';
        dEl.innerHTML = '<div class="modal" style="display:block;max-width:860px;width:92%">'
          + '<div class="modal-head"><span>👤 ' + esc(g.customer_name) + ' · 快递明细（' + g.links.length + ' 条）</span><button class="modal-x">×</button></div>'
          + '<div class="modal-body"><table class="grid lgd-table"><thead><tr>'
          + '<th style="width:22%">快递</th><th style="width:14%" class="num">当前单价</th>'
          + '<th style="width:12%" class="num">变更次数</th><th style="width:22%">备注</th>'
          + '<th style="width:30%" class="ops-head">操作</th></tr></thead><tbody>'
          + g.links.map((l) => '<tr>'
            + '<td class="lgd-carry">' + esc(l.carrier) + '</td>'
            + '<td class="num">¥' + num(l.current_price, 4) + '</td>'
            + '<td class="num">' + l.price_history_count + '</td>'
            + '<td>' + esc(l.remark) + '</td>'
            + '<td class="ops lgd-ops"><button class="mini" data-ed="' + l.link_id + '">编辑</button>'
            + '<button class="mini" data-hs="' + l.link_id + '">单价历史</button>'
            + '<button class="mini danger" data-dd="' + l.link_id + '">删除</button></td>'
            + '</tr>').join('') + '</tbody></table></div>'
          + '<div class="modal-foot"><button class="mini primary" id="lgdAdd">＋ 新增该客户快递</button>'
          + '<button class="ghost" data-close>关 闭</button></div>'
          + '</div>';
        document.body.appendChild(dEl);
        const dClose = () => dEl.remove();
        dEl.querySelector('.modal-x').onclick = dClose;
        dEl.querySelector('[data-close]').onclick = dClose;
        const reload = () => { dClose(); render(); };
        dEl.querySelectorAll('button[data-ed]').forEach((b) => {
          b.onclick = () => {
            const l = g.links.find((x) => x.link_id === Number(b.dataset.ed));
            dClose(); if (l) linkForm(l, reload);
          };
        });
        dEl.querySelectorAll('button[data-hs]').forEach((b) => priceHistory('customer', b.dataset.hs));
        dEl.querySelectorAll('button[data-dd]').forEach((b) => {
          b.onclick = () => {
            const l = g.links.find((x) => x.link_id === Number(b.dataset.dd));
            if (!l) return;
            delConfirm('客户快递配置「' + l.customer_name + ' · ' + l.carrier + '」',
              BASE + '/links/' + l.link_id, reload);
          };
        });
        dEl.querySelector('#lgdAdd').onclick = () => { dClose(); linkForm({ customer_id: g.customer_id, customer_name: g.customer_name }, render); };
      }

      // 筛选联动（防抖客户名 + 快递下拉即时）
      const qInp = el.querySelector('#mgQ');
      const qDeb = debounce(() => { lst.q = qInp.value.trim(); lst.page = 1; render(); }, 400);
      qInp.addEventListener('input', qDeb);
      el.querySelector('#mgCarrier').onchange = (e) => { lst.carrier = e.target.value; lst.page = 1; render(); };
      el.querySelector('#mgAddLink').onclick = () => linkForm(null, render);
      window.__rcLkReload = render;
      render();
    }

    async function loadRecords() {
      const seq = nextSeq('cusRecords');
      try {
        const p = buildParams({ scope: 'customer', page: st.page, pageSize: st.pageSize,
          customer_id: st.customerId, link_id: st.linkId, dateFrom: st.dateFrom, dateTo: st.dateTo, q: st.q });
        const r = await API.get(BASE + '/records?' + p.toString());
        if (!isCurrent('cusRecords', seq)) return; // 过期响应丢弃，防后发先至
        st.total = r.total || 0;
        const pages = Math.max(1, Math.ceil(st.total / st.pageSize));
        const box = $(hostEl, 'cusRecords');
        const cnt = $(hostEl, 'cusCount');
        if (cnt) cnt.textContent = '共 ' + st.total + ' 条';
        if (!box) return;
        let html = '';
        if (!r.data || !r.data.length) {
          html = emptyState('暂无客户充值记录', '点击上方「客户 + 快递」chip 即点即录，或先在「⚙️ 客户快递配置」里建档');
        } else {
          // ★ 批次合并流水（2026-11-29）：与快递侧同构——同一「确认添加」批次合并一行汇总，
          //   单店批显示快递名，多快递批显示「N 个快递」；「多价」= 批内单价不一致。
          html = '<table class="grid"><thead><tr><th>充值时间</th><th>客户</th><th>快递</th><th class="num">总金额</th><th class="num">单价</th>'
            + '<th class="num">充值单号</th><th>截图</th><th>备注</th><th style="width:210px" class="ops-head">操作</th></tr></thead><tbody>'
            + r.data.map((x) => {
              const carrierTxt = x.shop_count > 1
                ? '<b>' + x.shop_count + '</b> 个快递'
                : esc((x.shop_names && x.shop_names[0]) || x.carrier || '未指定');
              const priceTxt = x.unit_price != null ? '¥' + num(x.unit_price, 4) : '<span class="rc-multi-price">多价</span>';
              const imgRid = x.image_record_id;
              return '<tr>'
                + '<td>' + esc(x.recharge_time) + '</td><td>' + esc(x.customer_name || x.company_name) + '</td><td>' + carrierTxt + '</td>'
                + '<td class="num"><b>¥' + amt(x.amount) + '</b></td><td class="num">' + priceTxt + '</td>'
                + '<td class="num">' + x.waybill_count + '</td>'
                + '<td>' + (imgRid ? '<img class="rc-thumb" data-img-rid="' + imgRid + '" data-cname="' + esc(x.customer_name || x.company_name || '') + '" alt="截图">' : '—') + '</td>'
                + '<td>' + esc(x.remark) + '</td>'
                + '<td class="ops"><button class="mini" data-batch="' + esc(x.batch_id) + '">明细(' + x.record_count + ')</button>'
                + (imgRid ? '<button class="mini" data-view="' + imgRid + '">查看凭证图</button>' : '')
                + '<button class="mini danger" data-bdel="' + esc(x.batch_id) + '" data-blabel="' + esc(x.customer_name || x.company_name) + '" data-bamount="' + amt(x.amount) + '" data-bcount="' + x.waybill_count + '" data-brows="' + x.record_count + '">删除</button></td>'
                + '</tr>';
            }).join('') + '</tbody></table>'
            + '<div data-rc-pager="cus"></div>';
        }
        box.innerHTML = html;
        hydrateImages(box); // 带鉴权头加载缩略图 blob（<img src> 直连会 404）
        // 2026-11-29 分页标准化：统一公共分页组件
        const cusPager = box.querySelector('[data-rc-pager="cus"]');
        if (cusPager) ERP.renderPagination(cusPager, {
          page: st.page, pages, total: st.total, pageSize: st.pageSize,
          onChange: (p, size) => {
            st.page = p;
            if (size !== st.pageSize) { st.pageSize = size; st.page = 1; }
            loadRecords();
          },
        });
        bindRecordOps(box, r.data, loadRecords);
      } catch (e) { toast(e.message || '加载客户充值记录失败', 'error'); }
    }

    async function loadStock() {
      const seq = nextSeq('cusStock');
      try {
        const p = buildParams({ customer_id: $(hostEl, 'stkFCustomer').value, carrier: $(hostEl, 'stkFCarrier').value.trim() });
        const r = await API.get(BASE + '/stock?' + p.toString());
        if (!isCurrent('cusStock', seq)) return; // 过期响应丢弃
        const box = $(hostEl, 'cusStock');
        if (!box) return;
        let html = '';
        if (!r.data || !r.data.length) {
          html = emptyState('暂无库存数据', '暂无数据，请先录入客户充值或快递配置');
        } else {
          html = '<table class="grid"><thead><tr><th>客户</th><th>快递</th><th class="num">累计充值单号</th><th class="num">累计领用单号</th><th class="num">剩余库存</th><th style="width:150px" class="ops-head">操作</th></tr></thead><tbody>'
            + r.data.map((x) => '<tr><td>' + esc(x.customer_name) + '</td><td>' + esc(x.carrier) + '</td>'
              + '<td class="num">' + x.total_recharge + '</td><td class="num">' + x.total_issued + '</td>'
              + '<td class="num"' + (x.remaining < 0 ? ' style="color:#d9534f;font-weight:600"' : '') + '>' + x.remaining + '</td>'
              + '<td class="ops"><button class="mini" data-iview="' + x.link_id + '" data-cname="' + esc(x.customer_name) + '" data-carrier="' + esc(x.carrier) + '">查看</button>'
              + '<button class="mini primary" data-iadd="' + x.link_id + '" data-cname="' + esc(x.customer_name) + '" data-carrier="' + esc(x.carrier) + '" data-remaining="' + x.remaining + '">领用</button></td></tr>').join('') + '</tbody></table>';
        }
        box.innerHTML = html;
        // 领用明细查看 / 新增领用（整合自原「面单领用记录」子 Tab）
        box.querySelectorAll('button[data-iview]').forEach((b) => {
          b.onclick = () => issueHistoryModal(Number(b.dataset.iview), b.dataset.cname, b.dataset.carrier);
        });
        box.querySelectorAll('button[data-iadd]').forEach((b) => {
          b.onclick = () => issueForm(null, {
            link_id: Number(b.dataset.iadd), customer_name: b.dataset.cname,
            carrier: b.dataset.carrier, remaining: Number(b.dataset.remaining),
          }, loadStock);
        });
      } catch (e) { toast(e.message || '加载库存统计失败', 'error'); }
    }

    async function loadMonthly() {
      const box = $(hostEl, 'mnResult');
      if (!box) return;
      const seq = nextSeq('cusMonthly');
      box.innerHTML = '<div class="rc-empty"><div class="rc-empty-icon">⏳</div><div class="rc-empty-text">正在生成对账报表…</div></div>';
      try {
        const r = await API.get(BASE + '/stock/monthly?' + monthlyParams().toString());
        if (!isCurrent('cusMonthly', seq)) return; // 过期响应丢弃
        const isExpress = sub.monthly.dim === 'express';
        const rows = isExpress ? r.express : r.customers;
        const head = isExpress
          ? '<th>快递公司</th><th class="num">期初单号</th><th class="num">本月充值单号</th><th class="num">本月充值金额</th><th class="num">期末单号</th>'
          : '<th>客户</th><th>快递</th><th class="num">期初结余单号</th><th class="num">本月充值单号</th><th class="num">本月领用单号</th><th class="num">期末结余单号</th><th class="num">本月充值金额</th>';
        let html = '<div class="hint" style="margin-bottom:8px">对账区间：' + esc(r.label) + '（' + esc(r.start) + ' ~ ' + esc(r.next) + '，左闭右开）</div>';
        if (!rows || !rows.length) {
          html += emptyState('该区间暂无对账数据', '请确认已录入充值/领用记录，或调整月份');
        } else {
          html += '<table class="grid"><thead><tr>' + head + '</tr></thead><tbody>'
            + rows.map((x) => '<tr>' + (isExpress
              ? '<td>' + esc(x.company_name) + '</td><td class="num">' + x.opening + '</td><td class="num">' + x.month_recharge + '</td>'
                + '<td class="num">¥' + amt(x.month_amount) + '</td><td class="num">' + x.closing + '</td>'
              : '<td>' + esc(x.customer_name) + '</td><td>' + esc(x.carrier) + '</td>'
                + '<td class="num"' + (x.opening < 0 ? ' style="color:#d9534f"' : '') + '>' + x.opening + '</td>'
                + '<td class="num">' + x.month_recharge + '</td><td class="num">' + x.month_issue + '</td>'
                + '<td class="num"' + (x.closing < 0 ? ' style="color:#d9534f;font-weight:600"' : '') + '>' + x.closing + '</td>'
                + '<td class="num">¥' + amt(x.month_amount) + '</td>') + '</tr>').join('') + '</tbody></table>';
        }
        box.innerHTML = html;
      } catch (e) { box.innerHTML = emptyState('对账生成失败', e.message || '请检查月份/时间段'); }
    }

    shell();
    return loadRecords;
  }

  // ---------- 通用：参数 / 导出 / 记录操作绑定 ----------
  function buildParams(obj) {
    if (obj instanceof URLSearchParams) return obj;
    const p = new URLSearchParams();
    Object.keys(obj).forEach((k) => {
      const v = obj[k];
      if (v !== '' && v != null) p.set(k, v);
    });
    return p;
  }
  async function doExport(params, endpoint, filename) {
    try {
      const p = buildParams(params);
      await API.download(BASE + '/' + endpoint + '?' + p.toString(), filename);
    } catch (e) { toast(e.message || '导出失败', 'error'); }
  }
  // 复制文本到剪贴板（navigator.clipboard 主路径 + execCommand 兜底，兼容非 HTTPS 环境）
  async function copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      try { await navigator.clipboard.writeText(text); return; }
      catch (e) { /* 权限/非安全上下文失败 → 走兜底 */ }
    }
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed'; ta.style.left = '-9999px';
    document.body.appendChild(ta);
    ta.focus(); ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
    ta.remove();
    if (!ok) throw new Error('浏览器拒绝了剪贴板访问，请手动选择文本复制');
  }

  function bindRecordOps(box, rows, refresh) {
    box.querySelectorAll('button[data-rec]').forEach((b) => {
      b.onclick = () => recordForm(rows.find((x) => x.record_id === Number(b.dataset.rec)));
    });
    box.querySelectorAll('button[data-del]').forEach((b) => {
      b.onclick = () => delConfirm('该充值记录（将进入回收站，可恢复）', BASE + '/records/' + b.dataset.del, refresh);
    });
    box.querySelectorAll('button[data-view]').forEach((b) => {
      b.onclick = async () => {
        const url = await fetchImageUrl(b.dataset.view);
        if (url) viewImage(url);
        else toast('图片不存在或已被删除', 'error');
      };
    });
    box.querySelectorAll('img.rc-thumb[data-img-rid]').forEach((img) => {
      img.onclick = async () => {
        const url = await fetchImageUrl(img.dataset.imgRid);
        if (url) viewImage(url);
        else toast('图片不存在或已被删除', 'error');
      };
    });
    // ★ 批次合并流水：明细弹窗（批内编辑/删单行）+ 整批删除（红色警告，user 拍板两档删除）
    box.querySelectorAll('button[data-batch]').forEach((b) => {
      b.onclick = () => batchDetailForm(b.dataset.batch, refresh);
    });
    // ★ 复制批次明细（2026-11-30）：平台-店铺-数量，只取单号>0 的明细，多条换行分隔
    box.querySelectorAll('button[data-bcopy]').forEach((b) => {
      b.onclick = async () => {
        const batch = rows.find((x) => x.batch_id === b.dataset.bcopy);
        const details = (batch && batch.records || []).filter((x) => Number(x.waybill_count) > 0);
        if (!details.length) { toast('无有效明细可复制', 'error'); return; }
        const text = details.map((x) => (x.customer_name || '未指定') + '-' + x.waybill_count).join('\n');
        try {
          await copyText(text);
          toast('✅ 已复制 ' + details.length + ' 个店铺的明细');
        } catch (e) {
          toast(e.message || '复制失败，请手动选择文本复制', 'error');
        }
      };
    });
    box.querySelectorAll('button[data-bdel]').forEach((b) => {
      b.onclick = async () => {
        const ok = await confirmDialog('⚠️ 删除整批充值',
          '将删除本批全部 ' + b.dataset.brows + ' 行充值记录（' + esc(b.dataset.blabel)
          + '，合计 ¥' + b.dataset.bamount + '、' + b.dataset.bcount + ' 个单号），全部进入回收站可恢复。此操作影响库存，确定删除整批？');
        if (!ok) return;
        try { await API.del(BASE + '/records/batch/' + encodeURIComponent(b.dataset.bdel)); refresh(); toast('已删除整批（可在回收站恢复）'); }
        catch (e) { toast(e.message || '删除失败', 'error'); }
      };
    });
  }

  // ★ 批内明细弹窗（2026-11-29 批次合并流水）：列出同批所有店铺行，编辑/删除复用现有单条
  //   逻辑（recordForm / delConfirm），本弹窗在操作后关闭由外层 refresh 重载汇总行。
  function batchDetailForm(batchId, refresh) {
    (async () => {
      let batches = null;
      try { batches = await API.get(BASE + '/records?scope=' + activeTab + '&batch_id=' + encodeURIComponent(batchId) + '&page=1&pageSize=50'); }
      catch (e) { toast(e.message || '加载批次明细失败', 'error'); return; }
      const batch = batches && batches.data && batches.data.find((x) => x.batch_id === batchId);
      if (!batch || !batch.records || !batch.records.length) { toast('批次不存在或已删除', 'error'); return; }
      const el = document.createElement('div');
      el.className = 'modal-overlay';
      el.innerHTML = '<div class="modal wide" style="width:auto;max-width:860px"><div class="modal-head"><span>📋 批次明细 · ' + esc(batch.recharge_time) + ' · 共 ' + batch.records.length + ' 行</span><button class="close" type="button">×</button></div>'
        + '<div class="modal-body"><table class="grid"><thead><tr><th>'
        + (activeTab === 'express' ? '店铺' : '快递')
        + '</th><th class="num">单价</th><th class="num">充值单号</th><th class="num">金额</th><th>备注</th><th style="width:130px" class="ops-head">操作</th></tr></thead><tbody>'
        + batch.records.map((r0) => '<tr data-rid="' + r0.record_id + '">'
          + '<td>' + esc(activeTab === 'express' ? (r0.customer_name || '未指定') : (r0.carrier || '未指定')) + '</td>'
          + '<td class="num">¥' + num(r0.unit_price, 4) + '</td>'
          + '<td class="num">' + r0.waybill_count + '</td>'
          + '<td class="num">¥' + amt(r0.amount) + '</td>'
          + '<td>' + esc(r0.remark) + '</td>'
          + '<td class="ops"><button class="mini" data-ed="' + r0.record_id + '">编辑</button>'
          + '<button class="mini danger" data-dd="' + r0.record_id + '">删除本行</button></td>'
          + '</tr>').join('')
        + '</tbody></table></div>'
        + '<div class="modal-foot" style="justify-content:space-between"><span style="font-weight:600">合计：¥' + amt(batch.amount) + ' · ' + batch.waybill_count + ' 个单号</span>'
        + '<button class="close" type="button">关 闭</button></div></div>';
      document.body.appendChild(el);
      const close = () => el.remove();
      el.querySelectorAll('.close').forEach((b) => { b.onclick = close; });
      const reload = () => { close(); refresh(); };
      el.querySelectorAll('button[data-ed]').forEach((b) => {
        b.onclick = () => { close(); recordForm(batch.records.find((x) => x.record_id === Number(b.dataset.ed))); };
      });
      el.querySelectorAll('button[data-dd]').forEach((b) => {
        b.onclick = () => delConfirm('该充值记录（批内单行，将进入回收站，可恢复）', BASE + '/records/' + b.dataset.dd, reload);
      });
    })();
  }

  // ============================================================
  //  弹窗：快递公司 / 客户快递配置 / 单价历史
  // ============================================================
  function modal(title, bodyHtml, onSave, opts, onReady) {
    const el = document.createElement('div');
    el.className = 'modal-overlay';
    el.innerHTML = '<div class="modal' + (opts && opts.wide ? ' wide' : '') + '"><div class="modal-head"><span>' + esc(title) + '</span><button class="close" type="button">×</button></div>'
      + '<div class="modal-body">' + bodyHtml + '<div class="err full" style="display:none"></div></div>'
      + '<div class="modal-foot"><button class="primary" type="button">保存</button><button class="close" type="button">取消</button></div></div>';
    document.body.appendChild(el);
    el.querySelectorAll('.close').forEach((b) => { b.onclick = () => el.remove(); });
    if (onReady) onReady(el);
    const errEl = el.querySelector('.err');
    const saveBtn = el.querySelector('.modal-foot .primary');
    saveBtn.onclick = async () => {
      errEl.style.display = 'none';
      saveBtn.disabled = true; saveBtn.textContent = '保存中…';
      try { await onSave(el, errEl, saveBtn); el.remove(); }
      catch (e) { errEl.textContent = e.message || '保存失败'; errEl.style.display = 'block'; saveBtn.disabled = false; saveBtn.textContent = '保存'; }
    };
    return el;
  }
  function field(label, inner) { return '<div class="rc-field"><span>' + label + '</span>' + inner + '</div>'; }
  function val(el, id) { const e = el.querySelector('#' + id); return e ? e.value.trim() : ''; }

  async function companyForm(c) {
    // ★ 绑定店铺（2026-11-29 重构）：搜索 + checkbox 多选，数据源为独立 rc_shops（平台-店铺名）
    let allShops = window.__rcShopList || [];
    if (!allShops.length) {
      try { allShops = (await API.get(BASE + '/shops')).data || []; window.__rcShopList = allShops; }
      catch (e) { allShops = []; }
    }
    const bound = new Set((c && Array.isArray(c.shop_ids)) ? c.shop_ids.map(Number) : []);
    const shopRow = (s) => '<label class="rc-shop-pick"><input type="checkbox" data-sid="' + s.shop_id + '"' + (bound.has(Number(s.shop_id)) ? ' checked' : '') + '>'
      + '<span>' + esc(s.display_name) + '</span></label>';
    modal(c ? '编辑快递公司' : '新增快递公司',
      field('公司名称 *', '<input id="f_name" value="' + esc(c ? c.company_name : '') + '">')
      + field('当前充值单价 *', '<input id="f_price" type="number" step="0.0001" min="0.0001" value="' + (c ? c.current_price : '') + '" placeholder="如 0.85">')
      + '<div class="hint full">修改单价将实时生效，历史充值记录不重算；变更自动留痕。</div>'
      + '<div class="rc-field full"><span>绑定店铺（可多选；只有绑定的店铺才能在「快递充值」录入时选择）</span>'
      + '<input id="f_shopq" placeholder="🔍 输入关键字过滤店铺…" style="margin-bottom:6px">'
      + '<div id="f_shoplist" class="rc-shop-list">' + allShops.map(shopRow).join('') + '</div>'
      + '<div class="rc-price-hint" id="f_shopcount">已选 ' + bound.size + ' 家店铺</div></div>'
      + field('备注', '<textarea id="f_remark">' + esc(c ? c.remark : '') + '</textarea>'),
      async (el) => {
        const name = val(el, 'f_name'); const price = val(el, 'f_price');
        if (!name) throw new Error('公司名称必填');
        if (!(Number(price) > 0)) throw new Error('单价必须大于 0');
        const shop_ids = Array.from(el.querySelectorAll('#f_shoplist input:checked')).map((x) => Number(x.dataset.sid));
        const body = { company_name: name, current_price: price, remark: val(el, 'f_remark'), shop_ids };
        if (c) await API.put(BASE + '/companies/' + c.company_id, body);
        else await API.post(BASE + '/companies', body);
        activeRefresh(); toast('已保存' + (shop_ids.length ? '，绑定 ' + shop_ids.length + ' 家店铺' : ''));
      },
      { wide: true },
      (el) => { // onReady：搜索过滤 + 计数联动
        const list = el.querySelector('#f_shoplist');
        const cnt = el.querySelector('#f_shopcount');
        el.querySelector('#f_shopq').oninput = function () {
          const kw = this.value.trim().toLowerCase();
          list.querySelectorAll('.rc-shop-pick').forEach((lb) => {
            lb.style.display = !kw || lb.textContent.toLowerCase().includes(kw) ? '' : 'none';
          });
        };
        list.addEventListener('change', () => {
          cnt.textContent = '已选 ' + list.querySelectorAll('input:checked').length + ' 家店铺';
        });
      });
  }

  // ★ m05229 重构：客户=关键字实时搜索下拉；快递=必填 <select>（数据源快递公司维护列表
  //   + 该客户历史 carrier 值合并去重，历史值灰底「⚠️ 历史值」可选，不强制清洗）。
  //   编辑态允许改快递名称（updateLink 已扩展，同客户唯一性由后端校验）。
  //   onSaved 回调：明细弹窗内编辑/新增成功后局部刷新，不再整卡重载。
  function linkForm(l, onSaved) {
    const isEdit = !!(l && l.link_id);
    const presetCust = l ? { customer_id: l.customer_id, company_name: l.customer_name } : null;
    let pickedCust = presetCust; // 搜索组件选中结果（customer_id + company_name）
    // 弹窗体：先占位，客户/快递字段异步填充
    modal(isEdit ? '编辑客户快递配置' : '新增客户快递配置',
      (isEdit ? '<div class="hint full">客户：' + esc(l.customer_name) + '</div>'
        : '<div class="field"><span>客户 *</span><div class="lm-cus-search" id="lm_cus_wrap">'
        + '<input id="f_customer" type="text" placeholder="输入关键字搜索客户（名称/简称）" autocomplete="off">'
        + '<div class="rc-cus-list" id="lm_cus_list" style="display:none"></div>'
        + '</div></div>')
      + field('快递名称 *', '<select id="f_carrier"><option value="">加载中…</option></select>')
      + field('当前充值单价 *', '<input id="f_price" type="number" step="0.0001" min="0.0001" value="' + (l ? l.current_price : '') + '" placeholder="' + (l ? '' : '请输入客户专属单价') + '">')
      + '<div class="hint full">同一客户下每个快递独立单价；修改单价实时生效，历史不重算。</div>'
      + field('备注', '<textarea id="f_remark">' + esc(l ? l.remark : '') + '</textarea>'),
      async (el) => {
        const carrier = val(el, 'f_carrier');
        if (!carrier) throw new Error('请选择快递名称');
        const price = val(el, 'f_price');
        if (!(Number(price) > 0)) throw new Error('单价必须大于 0');
        if (isEdit) {
          const body = { carrier, current_price: price, remark: val(el, 'f_remark') };
          await API.put(BASE + '/links/' + l.link_id, body);
        } else {
          if (!pickedCust || !pickedCust.customer_id) throw new Error('请搜索并选择客户');
          const body = { customer_id: pickedCust.customer_id, carrier, current_price: price, remark: val(el, 'f_remark') };
          await API.post(BASE + '/links', body);
        }
        (onSaved || activeRefresh)();
        toast('已保存');
      });
    // ---- 异步填充：快递下拉（companies + 历史 carrier 合并）与客户搜索组件 ----
    (async () => {
      try {
        // 该客户已有的历史 carrier（编辑态=本条客户；否则拉全量链接取该客户——新增态无客户，仅 companies）
        let history = [];
        if (l && l.customer_id) {
          const lr = await API.get(BASE + '/links?customer_id=' + l.customer_id);
          history = (lr.data || []).map((x) => x.carrier);
        }
        const cr = await API.get(BASE + '/companies?pageSize=100');
        const comps = (cr.data || []).map((c) => c.company_name);
        const seen = {};
        const opts = ['<option value="">请选择快递</option>'];
        comps.forEach((n) => { if (!seen[n]) { seen[n] = 1; opts.push('<option value="' + esc(n) + '">' + esc(n) + '</option>'); } });
        history.forEach((n) => { if (!seen[n]) { seen[n] = 1; opts.push('<option value="' + esc(n) + '" class="lm-hist">⚠️ 历史值 · ' + esc(n) + '</option>'); } });
        const sel = document.getElementById('f_carrier');
        if (sel) {
          sel.innerHTML = opts.join('');
          if (l && l.carrier) sel.value = l.carrier; // 编辑态回显（含历史值）
        }
        // ★ m05402：新增时不自动带价——客户专属价由财务主动填写（编辑态正常回显原价）
        if (sel) sel.onchange = () => { /* 单价留空给财务填写，不自动带入公司价 */ };
      } catch (e) {
        const sel = document.getElementById('f_carrier');
        if (sel) sel.innerHTML = '<option value="">加载失败，请刷新重试</option>';
      }
      // 客户搜索组件（复用主页面 searchCustomers 范式：debounce + 下拉 + 点外关闭）
      if (!isEdit) {
        const inp = document.getElementById('f_customer');
        const listEl = document.getElementById('lm_cus_list');
        if (!inp || !listEl) return;
        const doSearch = debounce(async () => {
          const kw = inp.value.trim();
          if (!kw) { listEl.style.display = 'none'; return; }
          try {
            const r = await API.get(BASE + '/customers?q=' + encodeURIComponent(kw) + '&pageSize=30');
            const rows = r.data || [];
            listEl.innerHTML = rows.length
              ? rows.map((c) => '<div class="rc-cus-item" data-cid="' + c.customer_id + '" data-name="' + esc(c.company_name) + '" style="padding:8px 12px;cursor:pointer;border-bottom:1px solid #f0f4f8">'
                + '<b>' + esc(c.company_name) + '</b>'
                + (c.short_name ? ' <span class="hint">（' + esc(c.short_name) + '）</span>' : '')
                + ' <span class="hint">' + esc(c.customer_code || '') + '</span></div>').join('')
              : '<div style="padding:12px" class="hint">未找到客户（' + esc(kw || '空关键字') + '）</div>';
            listEl.style.display = 'block';
            listEl.querySelectorAll('.rc-cus-item[data-cid]').forEach((it) => {
              it.onmouseenter = () => it.style.background = '#f0f7ff';
              it.onmouseleave = () => it.style.background = '#fff';
              it.onclick = () => {
                pickedCust = { customer_id: Number(it.dataset.cid), company_name: it.dataset.name };
                inp.value = it.dataset.name;
                listEl.style.display = 'none';
              };
            });
          } catch (e) { listEl.innerHTML = '<div style="padding:12px" class="hint">搜索失败</div>'; listEl.style.display = 'block'; }
        }, 400);
        inp.addEventListener('input', doSearch);
        const outside = (ev) => { if (!ev.target.closest('#lm_cus_wrap')) listEl.style.display = 'none'; };
        document.addEventListener('click', outside);
        // 弹窗关闭时解绑点外监听（overlay remove 后即失效）
        const obs = new MutationObserver(() => {
          if (!document.body.contains(inp)) { document.removeEventListener('click', outside); obs.disconnect(); }
        });
        obs.observe(document.body, { childList: true, subtree: true });
      }
    })();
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
        : emptyState('暂无单价变更记录', '');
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
  //  弹窗：充值记录录入/编辑（FormData + 图片预览 + 单号数编辑确认）
  // ============================================================
  async function recordForm(rec, scopeArg) {
    const scope = rec ? (rec.scope || scopeArg) : scopeArg;
    try {
      let optionsHtml;
      if (scope === 'express') {
        const r = await API.get(BASE + '/companies');
        optionsHtml = (r.data || []).map((c) => '<button type="button" class="rc-chip" data-id="' + c.company_id + '" data-price="' + c.current_price + '" data-name="' + esc(c.company_name) + '">'
          + esc(c.company_name) + '<span class="rc-chip-price">¥' + num(c.current_price, 4) + '</span></button>').join('');
      } else {
        const r = await API.get(BASE + '/links');
        window.__rcCustomers = (await API.get(BASE + '/customers')).data || [];
        optionsHtml = (r.data || []).map((l) => '<button type="button" class="rc-chip" data-id="' + l.link_id + '" data-price="' + l.current_price + '" data-name="' + esc(l.customer_name) + ' · ' + esc(l.carrier) + '">'
          + esc(l.customer_name) + ' · ' + esc(l.carrier) + '<span class="rc-chip-price">¥' + num(l.current_price, 4) + '</span></button>').join('');
      }
      const isCustomer = scope === 'customer';
      const selId = isCustomer ? 'f_link' : 'f_company';
      const selLabel = isCustomer ? '客户+快递 *' : '快递公司 *';
      let imgHtml = '';
      if (rec && rec.image_mime) imgHtml = '<div class="hint full"><img class="rc-thumb" data-img-rid="' + rec.record_id + '" alt="当前截图"> 当前截图（上传/粘贴/拖入新图将替换）</div>';

      const dropzoneHtml = '<div class="rc-dropzone full" id="f_dropzone">'
        + '<div class="rc-dz-icon">📎</div>'
        + '<div class="rc-dz-main">点击选择文件，或将图片<b>拖拽至此</b>，或按 <b>Ctrl+V</b> 粘贴</div>'
        + '<div class="rc-dz-sub">支持 JPG / PNG / GIF / WEBP / BMP，≤ 5MB</div>'
        + '</div>';

      const el = document.createElement('div');
      el.className = 'modal-overlay';
      el.innerHTML = '<div class="modal"><div class="modal-head"><span>' + (rec ? '编辑充值记录' : '录入充值记录') + ' · ' + (isCustomer ? '客户充值' : '快递充值') + '</span><button class="close" type="button">×</button></div>'
        + '<div class="modal-body">'
        + (rec ? '<div class="hint full">' + esc(rec.company_name) + (isCustomer ? ' · ' + esc(rec.carrier) : '') + ' · 单价锁定 ¥' + num(rec.unit_price, 4) + '（快照不可改）</div>'
          : '<div class="rc-field"><span>' + selLabel + '</span><div class="rc-chips" id="' + selId + '">' + optionsHtml + '</div></div>')
        + field('充值时间 *', '<input id="f_time" type="datetime-local" value="' + (rec ? esc(String(rec.recharge_time).replace(' ', 'T')) : nowLocal()) + '">')
        + field('充值单号 *', '<input id="f_count" type="number" step="1" min="1" value="' + (rec ? rec.waybill_count : '') + '" placeholder="请填写购买的面单号数量（正整数）">')
        + (rec ? '<div class="rc-warn" id="f_warn" style="display:none">⚠️ 您修改了充值单号数，<b>库存会随之改变</b>。请确认无误后再保存。</div>' : '')
        + (rec ? '' : field('单价（点击可解锁修改）', '<input id="f_price" type="number" step="0.0001" min="0.0001" readonly placeholder="选中快递后自动填入，点击解锁可改">'
          + '<div class="rc-price-hint" id="f_price_hint">🔒 只读 · 单击输入框解锁修改</div>'))
        + '<div class="rc-calc full">总金额（单号 × 单价） = ¥<b id="f_calc">0.00</b></div>'
        + field('打款截图', '<input id="f_image" type="file" accept="image/jpeg,image/png,image/gif,image/webp,image/bmp" style="display:none">' + dropzoneHtml)
        + '<div class="rc-preview full" id="f_preview">' + imgHtml + '</div>'
        + field('备注', '<textarea id="f_remark">' + esc(rec ? rec.remark : '') + '</textarea>')
        + '<div class="err full" style="display:none"></div></div>'
        + '<div class="modal-foot"><button class="primary" type="button">保存</button><button class="close" type="button">取消</button></div></div>';
      document.body.appendChild(el);
      el.querySelectorAll('.close').forEach((b) => { b.onclick = () => el.remove(); });

      const countEl = el.querySelector('#f_count');
      const priceEl = el.querySelector('#f_price');
      const chipsEl = el.querySelector('#' + selId);
      const calcEl = el.querySelector('#f_calc');
      const preview = el.querySelector('#f_preview');
      const warnEl = el.querySelector('#f_warn');
      const errEl = el.querySelector('.err');
      const origCount = rec ? Number(rec.waybill_count) : null;
      let pickedFile = null; // 统一图片入口：选文件/粘贴/拖拽三路共用（粘贴与拖拽的 File 塞不进 input.files）

      function currentPrice() {
        if (rec) return Number(rec.unit_price);
        if (priceEl && priceEl.value.trim()) return Number(priceEl.value);
        const active = chipsEl && chipsEl.querySelector('.rc-chip.active');
        return active ? Number(active.dataset.price || 0) : 0;
      }
      // ★ 口径反转：录入单号 → 总金额 = 单号 × 单价（纯展示；落库 amount 由后端按同口径反算）
      function recalc() {
        const c = Number(countEl.value), p = currentPrice();
        calcEl.textContent = (c > 0 && p > 0) ? num(c * p) : '0.00';
        if (warnEl) warnEl.style.display = (rec && Number(countEl.value) !== origCount) ? 'block' : 'none';
      }
      countEl.oninput = recalc;
      hydrateImages(el); // 编辑弹窗的当前截图也走带鉴权 blob 加载
      bindTimeBlur(el.querySelector('#f_time')); // ★ 时间框失焦归一（m05626）
      if (priceEl) {
        // ★ 单价默认只读（自动带出），点击输入框解锁才允许手改
        priceEl.onclick = function () { this.removeAttribute('readonly'); this.focus(); this.select(); };
        priceEl.oninput = recalc;
        priceEl.onkeydown = function (e) { if (e.key === 'Escape') { this.value = Number(chipsEl.querySelector('.rc-chip.active')?.dataset.price || 0) || ''; this.setAttribute('readonly', ''); recalc(); } };
      }
      // ★ chips 单选联动：点选快递 → 单价自动填入（真填值，默认只读，点输入框可解锁手改）
      if (chipsEl) {
        chipsEl.onclick = (ev) => {
          const chip = ev.target.closest('.rc-chip');
          if (!chip) return;
          chipsEl.querySelectorAll('.rc-chip.active').forEach((c) => c.classList.remove('active'));
          chip.classList.add('active');
          if (priceEl) {
            priceEl.value = Number(chip.dataset.price || 0);
            priceEl.setAttribute('readonly', ''); // 重新锁回只读，防误改
          }
          recalc();
        };
      }
      recalc();

      const imgInput = el.querySelector('#f_image');
      const dropzone = el.querySelector('#f_dropzone');
      // ★ 统一图片入口：点击选择 / Ctrl+V 粘贴 / 拖拽，三路共用同一套「校验→预览」流程（凭证留存，仅预览）
      function handleImageFile(f) {
        if (!f) return;
        preview.innerHTML = imgHtml;
        hydrateImages(preview); // 恢复的当前截图重新走带鉴权 blob 加载
        if (!/^image\/(jpeg|png|gif|webp|bmp)$/.test(f.type)) {
          errEl.textContent = '图片格式不支持，请选择 JPG/PNG/GIF/WEBP/BMP'; errEl.style.display = 'block'; return;
        }
        if (f.size > 5 * 1024 * 1024) {
          errEl.textContent = '图片不能超过 5MB'; errEl.style.display = 'block'; return;
        }
        errEl.style.display = 'none';
        pickedFile = f;
        imgInput.value = ''; // 与 pickedFile 解耦：防止 input 残留旧 File 重复 append
        const reader = new FileReader();
        reader.onload = () => {
          const img = document.createElement('img');
          img.className = 'rc-thumb'; img.src = reader.result; img.alt = '预览';
          img.title = '点击查看大图';
          img.onclick = () => viewImage(reader.result);
          preview.appendChild(img);
        };
        reader.readAsDataURL(f);
      }
      imgInput.onchange = () => handleImageFile(imgInput.files && imgInput.files[0]);
      // ★ 虚线框：点击 → 转发到隐藏 file input
      if (dropzone) {
        dropzone.onclick = () => imgInput.click();
        // ★ 拖拽：只挂 modal overlay 一层（dropzone 内重复挂 drop 会冒泡双触发）
        ['dragover', 'dragleave', 'drop'].forEach((evt) => {
          el.addEventListener(evt, (e) => {
            e.preventDefault(); // 阻止浏览器默认打开图片
            if (evt === 'dragover') {
              const inZone = dropzone.contains(e.target);
              dropzone.classList.toggle('dragover', inZone);
            } else {
              dropzone.classList.remove('dragover');
              if (evt === 'drop') {
                const dt = e.dataTransfer;
                const f = dt && dt.files && dt.files[0];
                if (f) handleImageFile(f);
              }
            }
          });
        });
        // ★ 粘贴：必须挂 document（弹窗 div 无焦点，Ctrl+V 事件不落在 modal 上）
        const onPaste = (e) => {
          if (!document.body.contains(el)) { document.removeEventListener('paste', onPaste); return; }
          const items = e.clipboardData && e.clipboardData.items;
          if (!items) return;
          for (let i = 0; i < items.length; i++) {
            if (items[i].type && items[i].type.indexOf('image/') === 0) {
              const f = items[i].getAsFile();
              if (f) { e.preventDefault(); handleImageFile(f); }
              return;
            }
          }
        };
        document.addEventListener('paste', onPaste);
        // 弹窗任何关闭路径都经 closeNow → 解绑 document paste 监听（防泄漏）
        const origRemove = el.remove.bind(el);
        let closed = false;
        el.remove = function closeNow() {
          if (closed) return;
          closed = true;
          document.removeEventListener('paste', onPaste);
          origRemove();
        };
      }

      el.querySelector('.modal-foot .primary').onclick = async () => {
        errEl.style.display = 'none';
        const countRaw = countEl.value.trim();
        const count = Number(countRaw);
        const price = currentPrice();
        const time = normalizeTime(el.querySelector('#f_time').value);
        if (!(Number.isInteger(count) && count > 0)) { errEl.textContent = '充值单号必须为正整数'; errEl.style.display = 'block'; return; }
        if (!(price > 0)) { errEl.textContent = '请先点选' + (isCustomer ? '客户快递配置' : '快递公司') + '，或解锁单价手动填写大于 0 的值'; errEl.style.display = 'block'; return; }
        if (!time) { errEl.textContent = '请填写充值时间'; errEl.style.display = 'block'; return; }
        const tErr = timeCalendarError(time);
        if (tErr) { errEl.textContent = tErr; errEl.style.display = 'block'; el.querySelector('#f_time').classList.add('st-qty-invalid'); return; }
        if (!rec) {
          const activeChip = chipsEl.querySelector('.rc-chip.active');
          if (!activeChip) { errEl.textContent = '请先点选' + (isCustomer ? '客户快递配置' : '快递公司'); errEl.style.display = 'block'; return; }
        }

        // ★ 编辑单号数变化 → 二次确认（明确告知会改变库存）
        if (rec && count !== origCount) {
          const ok = await confirmDialog('修改充值单号会影响库存',
            '原单号数 ' + origCount + ' → 新单号数 ' + count + '。保存后库存会随之改变。确定继续吗？');
          if (!ok) return;
        }

        const fd = new FormData();
        fd.append('scope', scope);
        if (rec) fd.append('waybill_count', count);
        else {
          fd.append(isCustomer ? 'link_id' : 'company_id', chipsEl.querySelector('.rc-chip.active').dataset.id);
          fd.append('waybill_count', count);
          fd.append('unit_price', priceEl && priceEl.value.trim() ? priceEl.value.trim() : '');
        }
        fd.append('recharge_time', time);
        fd.append('remark', el.querySelector('#f_remark').value.trim());
        if (pickedFile) fd.append('image', pickedFile);
        else if (imgInput.files && imgInput.files[0]) fd.append('image', imgInput.files[0]);
        const btn = el.querySelector('.modal-foot .primary');
        btn.disabled = true; btn.textContent = '保存中…';
        try {
          if (rec) await API.upload(BASE + '/records/' + rec.record_id, fd, { method: 'PUT' });
          else await API.upload(BASE + '/records', fd);
          el.remove(); activeRefresh(); toast('已保存，充值 ' + count + ' 个单号');
        } catch (e) {
          errEl.textContent = e.message || '保存失败'; errEl.style.display = 'block';
          btn.disabled = false; btn.textContent = '保存';
        }
      };
    } catch (e) { toast(e.message || '打开表单失败', 'error'); }
  }

  // ============================================================
  //  内联录入卡片（不弹窗）：在筛选卡与流水之间展开的浅蓝输入卡片
  //  ★ 2026-11-29 仓库化重构：
  //    - express：锁定主界面快递 chip（不变）
  //    - customer：由 st.wh + st.whCustomer 决定——常规仓=共享额度池（pool=1，
  //      不选快递）；共享单号=卡内快递下拉（link_id），切换快递自动带价
  // ============================================================
  async function recordInline(scope) {
    const containerId = scope === 'express' ? 'rcInlineForm' : 'rcInlineFormCus';
    const container = $(host, containerId);
    if (!container) return;
    const scopeName = scope === 'express' ? '快递充值' : '客户充值';
    try {
      container.innerHTML = ''; // 先清空，防止重复展开叠加
      let linkId, linkName, linkPrice, isPool = false, customer = null;
      let isSharedBatch = false; // ★ m05461 共享单号仓库：多行批量录入卡（对齐快递充值批量卡）
      let sharedLinks = [];      // 该客户配置的全部快递（每行一条）
      if (scope === 'express') {
        // ★ 锁定主界面 active chip（与快递批量录入卡同一模式：不拉全量、不平铺）
        const pre = $(host, 'expQuickChips') && $(host, 'expQuickChips').querySelector('.rc-chip.active');
        if (!pre) { container.innerHTML = ''; return; }
        linkId = pre.dataset.id;
        linkName = pre.dataset.name || pre.textContent.replace(/¥[\d.]+$/, '').trim();
        linkPrice = pre.dataset.price;
      } else {
        // ★ 仓库化：读客户 Tab 的仓库 + 点选客户状态
        const cusApi = window.__rcCusState;
        if (!cusApi || !cusApi.wh || !cusApi.customer) { container.innerHTML = ''; return; }
        customer = cusApi.customer;
        if (cusApi.wh === '__shared') {
          // 情况 B 共享单号：★ m05461 改为多行批量——拉该客户全部快递，每行按各自配置价录入
          const r = await API.get(BASE + '/links?customer_id=' + customer.customer_id);
          sharedLinks = (r.data || []);
          if (!sharedLinks.length) {
            container.innerHTML = emptyState('该客户暂无快递配置', '请先点击「⚙️ 客户快递配置」为该客户新增快递与单价');
            return;
          }
          isSharedBatch = true;
          linkId = '';
          linkName = customer.company_name;
          linkPrice = '';
        } else {
          // 情况 A 常规仓：共享额度池，不选快递（后端按 customer_id 找/建「共享额度」虚拟行）
          isPool = true;
          linkId = '';
          linkName = customer.company_name + '（共享额度池）';
          linkPrice = ''; // 池当前价由后端懒创建/回写决定，需手填首次单价
        }
      }
      const isCustomer = scope === 'customer';
      const dropzoneHtml = '<div class="rc-dropzone full" id="f_dropzone">'
        + '<div class="rc-dz-icon">📎</div>'
        + '<div class="rc-dz-main">点击选择文件，或将图片<b>拖拽至此</b>，或按 <b>Ctrl+V</b> 粘贴</div>'
        + '<div class="rc-dz-sub">支持 JPG / PNG / GIF / WEBP / BMP，≤ 5MB</div>'
        + '</div>';
      // ★ 共享单号(旧单行)：卡内快递下拉（切换自动带价）；m05461 起共享单号走多行批量，此行不再出现
      const carrierFieldHtml = (!isPool && !isSharedBatch && isCustomer)
        ? field('快递公司 *', '<select id="f_carrier"></select>'
          + '<div class="rc-price-hint" id="f_carrier_hint">切换快递自动带出对应单价，可解锁修改</div>')
        : '';
      // ★ m05461 共享单号批量：明细行区 + Footer 汇总（复用快递批量卡 rc-batch-* 样式，id 用 c_* 防冲突）
      const batchRowsHtml = isSharedBatch
        ? '<div class="rc-batch-head"><span>快递公司</span><span>充值单号</span><span>单价（可解锁）</span><span>行金额</span><span></span></div>'
          + '<div id="c_rows">' + sharedLinks.map(addLinkRowHtml).join('') + '</div>'
          + '<div class="rc-batch-footer">'
          + '<span>合计（共 <b id="c_nrows">' + sharedLinks.length + '</b> 行）</span>'
          + '<span><b id="c_tcount">0</b></span>'
          + '<span style="color:var(--muted)">—</span>'
          + '<span>¥<b id="c_tamount">0.0</b></span>'
          + '<span></span>'
          + '</div>'
        : '';
      const singleFieldsHtml = isSharedBatch ? '' :
        field('充值时间 *', '<input id="f_time" type="datetime-local" value="' + nowLocal() + '">')
        + field('充值单号 *', '<input id="f_count" type="number" step="1" min="1" placeholder="请填写购买的面单号数量（正整数）">')
        + field(isPool ? '统一单价 *（首次录入请填写）' : '单价（点击可解锁修改）',
          '<input id="f_price" type="number" step="0.0001" min="0.0001"' + (isPool || linkPrice === '' ? '' : ' readonly') + ' placeholder="' + (isPool ? '请填写本笔充值的统一单价' : '自动填入当前价，点击解锁可改') + '">'
          + '<div class="rc-price-hint" id="f_price_hint">' + (isPool ? '该客户所有快递共享此额度池；新价自动记入价格历史' : '🔒 只读 · 单击输入框解锁修改') + '</div>')
        + '<div class="rc-calc full">总金额（单号 × 单价） = ¥<b id="f_calc">0.00</b></div>';
      const sharedTimeHtml = isSharedBatch
        ? field('充值时间 *', '<input id="f_time" type="datetime-local" value="' + nowLocal() + '">')
        : '';
      container.innerHTML = '<div class="rc-inline-card">'
        + '<div class="rc-card-title">📝 ' + (isSharedBatch ? '批量录入充值 · 共享单号' : '录入充值 · ' + scopeName)
        + '<span class="rc-entering">录入中...</span>'
        + '<span style="margin-left:auto;display:inline-flex;gap:8px;align-items:center">'
        + '<button class="ghost" type="button" id="f_cancel" style="margin:0">取消</button>'
        + '<button class="primary" type="button" id="f_save" style="margin:0">确认添加</button>'
        + '</span></div>'
        + '<div class="rc-field"><span>当前录入' + (isSharedBatch ? '客户（共享单号 · 分快递）' : (isCustomer ? (isPool ? '客户（共享额度）' : '客户 + 快递') : '快递公司')) + '</span><div class="rc-price-hint" id="f_link_lock" style="font-weight:600;font-size:14px">'
        + (isPool ? '👤 ' : (isCustomer ? '👤 ' : '📦 ')) + esc(linkName)
        + (isSharedBatch ? '（共 ' + sharedLinks.length + ' 条快递，每行按该快递的配置价录入，单价可解锁修改）'
          : (isPool ? '（首次录入请填写统一单价，之后自动沿用）' : (linkPrice !== '' ? '（当前单价 ¥' + num(Number(linkPrice), 4) + '，可解锁修改）' : '')))
        + '</div></div>'
        + carrierFieldHtml
        + sharedTimeHtml
        + singleFieldsHtml
        + batchRowsHtml
        + field('打款截图', '<input id="f_image" type="file" accept="image/jpeg,image/png,image/gif,image/webp,image/bmp" style="display:none">' + dropzoneHtml)
        + '<div class="rc-preview full" id="f_preview"></div>'
        + field('备注', '<textarea id="f_remark"></textarea>')
        + '<div class="err full" style="display:none"></div>'
        + '</div>';

      // ★ m05461 共享单号批量行模板（函数声明提前，HTML 拼接时即可用）
      function addLinkRowHtml(l) {
        return '<div class="rc-batch-row" data-link-id="' + l.link_id + '" data-carrier="' + esc(l.carrier) + '" data-price="' + l.current_price + '">'
          + '<div class="rc-bshop" title="' + esc(l.carrier) + '">' + esc(l.carrier) + '</div>'
          + '<input class="rc-bcount" type="number" step="1" min="0" placeholder="单号数">'
          + '<input class="rc-bprice" type="number" step="0.0001" min="0.0001" readonly value="' + l.current_price + '" title="🔒 单击解锁修改；Esc 恢复配置价">'
          + '<div class="rc-bamount">¥0.0</div>'
          + '<button type="button" class="rc-del" title="移除该行（今天不充这个快递）">✕</button>'
          + '</div>';
      }

      // 平滑滚动到表单，确保用户看得到刚展开的录入卡片
      container.scrollIntoView({ behavior: 'smooth', block: 'center' });

      const countEl = container.querySelector('#f_count');   // 批量卡无此元素
      const priceEl = container.querySelector('#f_price');    // 批量卡无此元素
      const calcEl = container.querySelector('#f_calc');      // 批量卡无此元素
      const preview = container.querySelector('#f_preview');
      const errEl = container.querySelector('.err');
      const imgInput = container.querySelector('#f_image');
      const dropzone = container.querySelector('#f_dropzone');
      const carrierEl = container.querySelector('#f_carrier'); // 旧共享单号单行才有（m05461 起已不出现）
      let pickedFile = null; // 统一图片入口：选文件/粘贴/拖拽三路共用

      // ---- m05461 共享单号批量：行交互 + 实时汇总 ----
      if (isSharedBatch) {
        function recalcShared() {
          const rows = Array.from(container.querySelectorAll('.rc-batch-row'));
          let tc = 0, ta = 0;
          rows.forEach((row) => {
            const c = Number(row.querySelector('.rc-bcount').value);
            const manual = row.querySelector('.rc-bprice').value.trim();
            const p = manual ? Number(manual) : Number(row.dataset.price || 0);
            const lineAmt = (c > 0 && p > 0) ? c * p : 0;
            row.querySelector('.rc-bamount').textContent = lineAmt > 0 ? '¥' + amt(lineAmt) : '¥0.0';
            tc += c > 0 ? c : 0;
            ta += lineAmt;
          });
          container.querySelector('#c_nrows').textContent = rows.length;
          container.querySelector('#c_tcount').textContent = tc;
          container.querySelector('#c_tamount').textContent = amt(ta);
        }
        container.querySelector('#c_rows').addEventListener('input', (e) => {
          if (e.target.classList.contains('rc-bcount') || e.target.classList.contains('rc-bprice')) recalcShared();
        });
        // 单价解锁：单击解锁修改；Esc 锁回该行配置价
        container.querySelector('#c_rows').addEventListener('click', (e) => {
          if (e.target.classList.contains('rc-bprice')) { e.target.removeAttribute('readonly'); e.target.focus(); e.target.select(); }
        });
        container.querySelector('#c_rows').addEventListener('keydown', (e) => {
          if (e.key === 'Escape' && e.target.classList.contains('rc-bprice')) {
            e.target.value = e.target.closest('.rc-batch-row').dataset.price;
            e.target.setAttribute('readonly', '');
            recalcShared();
          }
        });
        // ✕ 移除该行（今天不充这个快递）→ 重新汇总
        container.querySelector('#c_rows').addEventListener('click', (e) => {
          if (e.target.classList.contains('rc-del')) {
            e.target.closest('.rc-batch-row').remove();
            recalcShared();
          }
        });
        recalcShared();
      }

      // ---- 旧共享单号单行：填充快递下拉并绑定切换带价（m05461 起共享单号走批量，此段保留兜底）----
      if (carrierEl) {
        const lr = await API.get(BASE + '/links?customer_id=' + customer.customer_id);
        const myLinks = lr.data || [];
        carrierEl.innerHTML = myLinks.map((l) =>
          '<option value="' + l.link_id + '" data-price="' + l.current_price + '">' + esc(l.carrier) + '（¥' + num(l.current_price, 4) + '）</option>').join('');
        if (linkId) carrierEl.value = linkId;
        carrierEl.onchange = () => {
          const opt = carrierEl.selectedOptions[0];
          linkId = carrierEl.value;
          linkPrice = opt ? opt.dataset.price : '';
          lockEl.dataset.id = linkId;
          lockEl.dataset.name = customer.company_name + ' · ' + (opt ? opt.textContent.replace(/（¥[\d.]+）$/, '') : '');
          if (!priceEl.value.trim() || priceEl.getAttribute('readonly')) {
            priceEl.value = Number(linkPrice || 0) || '';
          }
          recalc();
        };
      }

      // ---- 收起（取消 / 保存成功 / ×）----
      let closed = false;
      function collapse() {
        if (closed) return;
        closed = true;
        document.removeEventListener('paste', onPaste);
        container.innerHTML = '';
      }
      // ★ 2026-11-29 [×] 图标已移除（与 [取消] 功能重复）；收起统一走 取消/保存成功/chip 再点
      container.querySelector('#f_cancel').onclick = collapse;

      // ---- 锁定的对象（只读提示行携带 dataset，供保存与 Esc 锁回取值）----
      const lockEl = container.querySelector('#f_link_lock');
      lockEl.dataset.id = linkId;
      lockEl.dataset.price = linkPrice;
      lockEl.dataset.name = linkName;
      bindTimeBlur(container.querySelector('#f_time')); // ★ 时间框失焦归一（斜杠当场纠正）
      // ★ m05461：批量卡无单行 count/price/calc 元素——单行交互仅非批量卡执行
      function currentPrice() {
        if (priceEl && priceEl.value.trim()) return Number(priceEl.value);
        return Number(lockEl.dataset.price || 0);
      }
      function recalc() {
        if (!countEl || !calcEl) return; // 批量卡无此元素
        const c = Number(countEl.value), p = currentPrice();
        calcEl.textContent = (c > 0 && p > 0) ? num(c * p) : '0.00';
      }
      if (countEl && priceEl) {
        countEl.oninput = recalc;
        priceEl.onclick = function () { this.removeAttribute('readonly'); this.focus(); this.select(); };
        priceEl.oninput = recalc;
        priceEl.onkeydown = function (e) {
          if (e.key === 'Escape') { // 锁回当前配置默认价并重算
            this.value = Number(lockEl.dataset.price || 0) || '';
            this.setAttribute('readonly', '');
            recalc();
          }
        };
        recalc();
      }
      bindTimeBlur(container.querySelector('#f_time')); // ★ 时间框失焦归一（m05626）

      function handleImageFile(f) {
        if (!f) return;
        preview.innerHTML = '';
        if (!/^image\/(jpeg|png|gif|webp|bmp)$/.test(f.type)) {
          errEl.textContent = '图片格式不支持，请选择 JPG/PNG/GIF/WEBP/BMP'; errEl.style.display = 'block'; return;
        }
        if (f.size > 5 * 1024 * 1024) {
          errEl.textContent = '图片不能超过 5MB'; errEl.style.display = 'block'; return;
        }
        errEl.style.display = 'none';
        pickedFile = f;
        imgInput.value = ''; // 与 pickedFile 解耦：防止 input 残留旧 File 重复 append
        const reader = new FileReader();
        reader.onload = () => {
          const img = document.createElement('img');
          img.className = 'rc-thumb'; img.src = reader.result; img.alt = '预览';
          img.title = '点击查看大图';
          img.onclick = () => viewImage(reader.result);
          preview.appendChild(img);
        };
        reader.readAsDataURL(f);
      }
      imgInput.onchange = () => handleImageFile(imgInput.files && imgInput.files[0]);
      dropzone.onclick = () => imgInput.click();
      // 拖拽：只挂内联卡片容器一层（与弹窗挂 overlay 一层同理，防冒泡双触发）
      ['dragover', 'dragleave', 'drop'].forEach((evt) => {
        container.addEventListener(evt, (e) => {
          e.preventDefault();
          if (evt === 'dragover') {
            dropzone.classList.toggle('dragover', dropzone.contains(e.target));
          } else {
            dropzone.classList.remove('dragover');
            if (evt === 'drop') {
              const dt = e.dataTransfer;
              const f = dt && dt.files && dt.files[0];
              if (f) handleImageFile(f);
            }
          }
        });
      });
      // 粘贴：挂 document（与弹窗同因），收起时解绑
      function onPaste(e) {
        if (closed) { document.removeEventListener('paste', onPaste); return; }
        const items = e.clipboardData && e.clipboardData.items;
        if (!items) return;
        for (let i = 0; i < items.length; i++) {
          if (items[i].type && items[i].type.indexOf('image/') === 0) {
            const f = items[i].getAsFile();
            if (f) { e.preventDefault(); handleImageFile(f); }
            return;
          }
        }
      }
      document.addEventListener('paste', onPaste);

      // ---- 确认添加（校验链与弹窗一致；客户/快递由锁定的只读提示行携带）----
      container.querySelector('#f_save').onclick = async () => {
        errEl.style.display = 'none';
        // ★ m05686 暴力清洗（两段式直写，不依赖任何 helper）：斜杠→连字符 + T→空格
        const rawTime = container.querySelector('#f_time').value;
        const cleanTime = String(rawTime).replace(/\//g, '-').replace('T', ' ').trim();
        console.log('[recharge] 提交 recharge_time =', cleanTime); // F12 Console 可见最终值
        const time = cleanTime;
        const btn = container.querySelector('#f_save');

        // ★ m05461 共享单号批量保存：过滤空/0 行 → 跳过确认 → 一次性 POST /records/batch
        if (isSharedBatch) {
          if (!time) { errEl.textContent = '请填写充值时间'; errEl.style.display = 'block'; return; }
          const tErr = timeCalendarError(time);
          if (tErr) { errEl.textContent = tErr; errEl.style.display = 'block'; container.querySelector('#f_time').classList.add('st-qty-invalid'); return; }
          if (!customer || !customer.customer_id) { errEl.textContent = '录入卡未锁定客户，请重新搜索并点选客户'; errEl.style.display = 'block'; return; }
          let skipped = 0;
          const rows = [];
          container.querySelectorAll('.rc-batch-row').forEach((row) => {
            const c = Number(row.querySelector('.rc-bcount').value);
            const manual = row.querySelector('.rc-bprice').value.trim();
            if (!(Number.isInteger(c) && c > 0)) { skipped++; return; } // 单号空/0 → 跳过
            const p = manual ? Number(manual) : Number(row.dataset.price || 0);
            if (!(p > 0)) { errEl.textContent = '「' + row.dataset.carrier + '」的单价必须大于 0（可点击单价输入框解锁修改）'; errEl.style.display = 'block'; return; }
            rows.push({ link_id: Number(row.dataset.linkId), waybill_count: c, unit_price: manual || undefined });
          });
          if (errEl.style.display === 'block') return; // 单价校验失败已提示
          if (!rows.length) { errEl.textContent = '请至少填写一行有效的充值单号'; errEl.style.display = 'block'; return; }
          if (skipped > 0) {
            const ok = await confirmDialog('跳过未填写的快递行', '有 ' + skipped + ' 行未填写单号或填为 0，将被跳过且不会保存，是否继续？');
            if (!ok) return;
          }
          const fd = new FormData();
          fd.append('scope', 'customer');
          fd.append('rows', JSON.stringify(rows));
          fd.append('recharge_time', time);
          fd.append('remark', container.querySelector('#f_remark').value.trim());
          if (pickedFile) fd.append('image', pickedFile);
          else if (imgInput.files && imgInput.files[0]) fd.append('image', imgInput.files[0]);
          btn.disabled = true; btn.textContent = '保存中…';
          try {
            const r = await API.upload(BASE + '/records/batch', fd);
            collapse();
            loadRecordsFor('customer');
            const d = r && r.data ? r.data : {};
            toast('已保存 ' + rows.length + ' 行，共 ' + (d.total_count != null ? d.total_count : rows.reduce((s, x) => s + x.waybill_count, 0)) + ' 个单号'
              + (d.total_amount != null ? '，总金额 ¥' + amt(d.total_amount) : ''));
          } catch (e) {
            errEl.textContent = e.message || '保存失败'; errEl.style.display = 'block';
            btn.disabled = false; btn.textContent = '确认添加';
          }
          return;
        }

        const countRaw = countEl.value.trim();
        const count = Number(countRaw);
        const price = currentPrice();
        // ★ 财务反馈：单号留空/0 常见于「点开看看又不想录」——弹确认后直接收起，不发请求
        if (!(Number.isInteger(count) && count > 0)) {
          const ok = await confirmDialog('跳过本次录入', '当前单号为空或为 0，确认跳过录入？');
          if (ok) collapse();
          return;
        }
        if (!(price > 0)) { errEl.textContent = '单价必须大于 0' + (isPool ? '：共享额度池请填写统一单价' : '：可点击单价输入框解锁修改'); errEl.style.display = 'block'; return; }
        if (!time) { errEl.textContent = '请填写充值时间'; errEl.style.display = 'block'; return; }
        const tErr = timeCalendarError(time);
        if (tErr) { errEl.textContent = tErr; errEl.style.display = 'block'; container.querySelector('#f_time').classList.add('st-qty-invalid'); return; }
        if (isPool) {
          if (!customer || !customer.customer_id) { errEl.textContent = '录入卡未锁定客户，请重新搜索并点选客户'; errEl.style.display = 'block'; return; }
        } else if (!lockEl || !lockEl.dataset.id) {
          errEl.textContent = '录入卡未锁定' + (isCustomer ? '客户快递' : '快递公司') + '，请重新' + (isCustomer ? '点选客户' : '点击顶部 chip'); errEl.style.display = 'block'; return;
        }

        const fd = new FormData();
        fd.append('scope', scope);
        if (isPool) {
          fd.append('pool', '1');
          fd.append('customer_id', customer.customer_id);
        } else {
          fd.append(isCustomer ? 'link_id' : 'company_id', lockEl.dataset.id);
        }
        fd.append('waybill_count', count);
        fd.append('unit_price', priceEl && priceEl.value.trim() ? priceEl.value.trim() : ''); // 空串=后端取当前价
        fd.append('recharge_time', time);
        fd.append('remark', container.querySelector('#f_remark').value.trim());
        if (pickedFile) fd.append('image', pickedFile);
        else if (imgInput.files && imgInput.files[0]) fd.append('image', imgInput.files[0]);
        btn.disabled = true; btn.textContent = '保存中…';
        try {
          const r = await API.upload(BASE + '/records', fd);
          collapse();
          loadRecordsFor(scope);
          toast('已保存，充值 ' + count + ' 个单号' + (r && r.data && r.data.amount != null ? '，总金额 ¥' + amt(r.data.amount) : ''));
        } catch (e) {
          errEl.textContent = e.message || '保存失败'; errEl.style.display = 'block';
          btn.disabled = false; btn.textContent = '确认添加';
        }
      };
    } catch (e) {
      toast(e.message || '打开录入表单失败', 'error');
      if (container) container.innerHTML = '';
    }
  }
  // 内联保存成功后刷新对应模块流水（客户侧同时刷新库存）
  function loadRecordsFor(scope) {
    if (scope === 'customer' && customerReload) customerReload();
    else if (expressReload) expressReload();
    // ★ 保存后平滑滚动到流水列表顶部（用户 2026-11-29：录入卡在上方，保存后卡收起，
    //   视口停在原处看不见新记录，容易误以为没存进去）
    const pane = scope === 'customer' ? $(host, 'cusRecords') : $(host, 'expRecords');
    if (pane) setTimeout(() => { pane.scrollIntoView({ behavior: 'smooth', block: 'start' }); }, 80);
  }
  // ============================================================
  //  ★ 批量录入卡（快递充值按店铺拆分 · 2026-11-29 财务按店铺核算成本）
  //  一笔打款拆多个店铺：选快递 → 勾店铺（每店一行）→ 各行填单号数
  //  → 总计实时算 → 一张打款截图 → POST /records/batch 整批落库（后端
  //  BEGIN IMMEDIATE，任一行失败整批回滚，绝不"入一半"）
  // ============================================================
  async function recordInlineBatch() {
    const container = $(host, 'rcInlineForm');
    if (!container) return;
    try {
      container.innerHTML = '';
      // ★ 即点即录：录入卡锁定为顶部点选的那家快递公司（2026-11-29 用户要求去除卡内快递 chips 冗余区）。
      //   不再拉全量 companies 平铺 —— 公司 id/名称/单价直接取主界面 active chip。
      const pre = $(host, 'expQuickChips') && $(host, 'expQuickChips').querySelector('.rc-chip.active');
      if (!pre) { container.innerHTML = ''; return; } // 无选中（理论不会发生：chip 点击即展开）
      const companyId = pre.dataset.id;
      const companyName = pre.dataset.name || pre.textContent.replace(/¥[\d.]+$/, '').trim();
      const companyPrice = pre.dataset.price;
      const dropzoneHtml = '<div class="rc-dropzone full" id="b_dropzone">'
        + '<div class="rc-dz-icon">📎</div>'
        + '<div class="rc-dz-main">点击选择文件，或将图片<b>拖拽至此</b>，或按 <b>Ctrl+V</b> 粘贴（整批共用一张打款截图）</div>'
        + '<div class="rc-dz-sub">支持 JPG / PNG / GIF / WEBP / BMP，≤ 5MB</div>'
        + '</div>';
      container.innerHTML = '<div class="rc-inline-card">'
        // ★ 按钮组上移到标题栏右侧（用户 2026-11-29 反馈：卡片长，填完要滚到底才能提交）。
        //   标题居左、[取消][确认添加]居右、×收起最后；按钮 id/class 不变，事件绑定照旧。
        + '<div class="rc-card-title">📝 批量录入充值 · 一笔打款拆多店铺'
        + '<span class="rc-entering">录入中...</span>'
        + '<span style="margin-left:auto;display:inline-flex;gap:8px;align-items:center">'
        + '<button class="ghost" type="button" id="b_cancel" style="margin:0">取消</button>'
        + '<button class="primary" type="button" id="b_save" style="margin:0">确认添加</button>'
        + '</span></div>'
        + '<div class="rc-field"><span>当前录入快递</span><div class="rc-price-hint" id="b_company" style="font-weight:600;font-size:14px">📦 '
        + esc(companyName) + '（当前单价 ¥' + num(Number(companyPrice), 4) + '，店铺行单价默认取此价，可解锁修改）</div></div>'
        + field('充值时间 *（整批共用）', '<input id="b_time" type="datetime-local" value="' + nowLocal() + '">')
        + '<div class="rc-field"><span>分行明细 *（已自动列出该公司绑定的店铺，填「充值单号」即可；行可点 ✕ 移除；没充值的店铺留空即可，保存时自动跳过）</span>'
        + '<div class="rc-batch-head"><span>店铺</span><span>充值单号</span><span>单价（可解锁）</span><span>行金额</span><span></span></div>'
        + '<div id="b_rows"><div class="rc-price-hint" style="padding:8px 0">正在加载绑定店铺…</div></div>'
        // ★ 汇总行（2026-11-29 用户要求）：与表头/输入框同 grid 列宽严格对齐的表格 Footer，
        //   第1列「合计（共X行）」第2列总单号 第3列「-」第4列总金额；浅灰底加粗，实时联动
        + '<div class="rc-batch-footer">'
        + '<span>合计（共 <b id="b_nrows">0</b> 行）</span>'
        + '<span><b id="b_tcount">0</b></span>'
        + '<span style="color:var(--muted)">—</span>'
        + '<span>¥<b id="b_tamount">0.0</b></span>'
        + '<span></span></div>'
        + '<div class="rc-price-hint" id="b_shops_hint"></div></div>'
        + field('打款截图（整批共用）', '<input id="b_image" type="file" accept="image/jpeg,image/png,image/gif,image/webp,image/bmp" style="display:none">' + dropzoneHtml)
        + '<div class="rc-preview full" id="b_preview"></div>'
        + field('备注（整批共用）', '<textarea id="b_remark"></textarea>')
        + '<div class="err full" style="display:none"></div>'
        + '</div>';
      container.scrollIntoView({ behavior: 'smooth', block: 'center' });

      const errEl = container.querySelector('.err');
      const preview = container.querySelector('#b_preview');
      const imgInput = container.querySelector('#b_image');
      const dropzone = container.querySelector('#b_dropzone');
      let pickedFile = null;
      let closed = false;
      function collapse() {
        if (closed) return;
        closed = true;
        document.removeEventListener('paste', onPaste);
        container.innerHTML = '';
      }
      // ★ 2026-11-29 [×] 图标已移除（与 [取消] 功能重复）；收起统一走 取消/保存成功/chip 再点
      container.querySelector('#b_cancel').onclick = collapse;

      // ★ 公司锁定为单一对象（只读提示行，无 chips）；绑定时给 dataset 供 rowAmount/save 取 id 与默认价
      const companyEl = container.querySelector('#b_company');
      companyEl.dataset.id = companyId;
      companyEl.dataset.price = companyPrice;
      companyEl.dataset.name = companyName;
      function activeCompany() { return companyEl; }
      function rowAmount(row) {
        const c = Number(row.querySelector('.rc-bcount').value) || 0;
        // ★ 修复：单价输入框本身 class=rc-bprice（不是其子元素），此前 .rc-bprice input 永远查到 null → 行金额恒 ¥0.00
        const pEl = row.querySelector('.rc-bprice');
        const p = pEl && pEl.value.trim() ? Number(pEl.value) : Number(row.dataset.price || 0);
        return (c > 0 && p > 0) ? c * p : 0;
      }
      function recalcAll() {
        const rows = Array.from(container.querySelectorAll('.rc-batch-row'));
        let tc = 0, ta = 0;
        rows.forEach((row) => {
          const c = Number(row.querySelector('.rc-bcount').value) || 0;
          tc += c > 0 ? c : 0;
          ta += rowAmount(row);
        });
        container.querySelector('#b_nrows').textContent = rows.length;
        container.querySelector('#b_tcount').textContent = tc;
        container.querySelector('#b_tamount').textContent = amt(ta);
        // ★ b_empty 占位仅在「加载中」瞬间存在（成功/失败分支都会重绘 #b_rows），
        //   addRow 触发本函数时占位已被清掉 —— 必须判空，否则线上报 null.style（2026-11-29 红字事故）
        const emptyEl = container.querySelector('#b_empty');
        if (emptyEl) emptyEl.style.display = rows.length ? 'none' : '';
      }
      // 生成一行店铺明细（即点即录模式：行直接由绑定店铺生成，无需勾选 chips）
      function addRow(shop) {
        const wrap = container.querySelector('#b_rows');
        const shopId = String(shop.shop_id);
        if (Array.from(wrap.querySelectorAll('.rc-batch-row')).some((r) => r.dataset.shopId === shopId)) return;
        const shopName = shop.display_name || shop.shop_name || ('店铺#' + shopId);
        const price = activeCompany() ? (activeCompany().dataset.price || 0) : 0;
        const row = document.createElement('div');
        row.className = 'rc-batch-row';
        row.dataset.shopId = shopId;
        row.dataset.shopName = shopName;
        row.dataset.price = price;
        row.innerHTML = '<span class="rc-bshop" title="' + esc(shopName) + '">' + esc(shopName) + '</span>'
          + '<input class="rc-bcount" type="number" step="1" min="1" placeholder="单号数">'
          + '<input class="rc-bprice" type="number" step="0.0001" min="0.0001" readonly value="' + num(Number(price), 4) + '" title="点击解锁修改，按 Esc 锁回">'
          + '<span class="rc-bamount">¥0.0</span>'
          + '<button type="button" class="rc-del" title="移除此店铺行">✕</button>';
        const countEl = row.querySelector('.rc-bcount');
        const pEl = row.querySelector('.rc-bprice');
        const amtEl = row.querySelector('.rc-bamount');
        countEl.oninput = () => { amtEl.textContent = '¥' + amt(rowAmount(row)); recalcAll(); };
        pEl.onclick = function () { this.removeAttribute('readonly'); this.focus(); this.select(); };
        pEl.oninput = () => { amtEl.textContent = '¥' + amt(rowAmount(row)); recalcAll(); };
        pEl.onkeydown = function (e) {
          if (e.key === 'Escape') { // 锁回当前快递公司默认价并重算
            this.value = num(Number(row.dataset.price), 4);
            this.setAttribute('readonly', '');
            amtEl.textContent = '¥' + amt(rowAmount(row));
            recalcAll();
          }
        };
        row.querySelector('.rc-del').onclick = () => {
          row.remove();
          recalcAll(); // 删行立即扣减合计
        };
        wrap.appendChild(row);
        recalcAll();
      }
      // ★ 即点即录：展开时自动列出绑定店铺行（严格限定当前锁定公司，不混入其他快递）
      //   ★ m06303 修复原 loadSeq 恒 1 的无效保护：改用模块级 seqGuard。
      //   旧实现 loadSeq 是每次 recordInlineBatch 调用的闭包局部变量，chip 切换时新调用另起计数器，
      //   旧响应 seq===loadSeq===1 恒通过 → A 公司店铺写进 B 公司新卡片（串号）。
      //   现用全局 key 'inlineShops'：每次加载递增，旧响应一律丢弃。
      async function loadBoundShops() {
        const rowsBox = container.querySelector('#b_rows');
        const hint = container.querySelector('#b_shops_hint');
        const saveBtn = container.querySelector('#b_save');
        const seq = nextSeq('inlineShops');
        rowsBox.innerHTML = '<div class="rc-price-hint" style="padding:8px 0">正在加载绑定店铺…</div>';
        recalcAll();
        try {
          const r = await API.get(BASE + '/companies/' + companyId + '/shops');
          if (!isCurrent('inlineShops', seq)) return; // 卡片已重建/切换公司，过期响应丢弃
          const shops = r.data || [];
          if (!shops.length) {
            rowsBox.innerHTML = emptyState('该快递公司暂未绑定店铺', '请点「⚙️ 快递公司」→ 编辑该公司 → 勾选绑定店铺');
            hint.textContent = '⚠️ 未绑定店铺前无法录入';
            saveBtn.disabled = true;
            return;
          }
          rowsBox.innerHTML = '';
          shops.forEach((s) => addRow(s));
          hint.textContent = '💡 填「充值单号」即可，单价默认取快递公司当前价（可点击解锁修改，Esc 锁回）；不需要的店铺行点 ✕ 移除';
          saveBtn.disabled = false;
        } catch (e) {
          if (!isCurrent('inlineShops', seq)) return;
          rowsBox.innerHTML = emptyState('加载绑定店铺失败', e.message || '请重试');
        }
      }
      await loadBoundShops();
      recalcAll();
      bindTimeBlur(container.querySelector('#b_time')); // ★ 时间框失焦归一（m05626）

      function handleImageFile(f) {
        if (!f) return;
        preview.innerHTML = '';
        if (!/^image\/(jpeg|png|gif|webp|bmp)$/.test(f.type)) {
          errEl.textContent = '图片格式不支持，请选择 JPG/PNG/GIF/WEBP/BMP'; errEl.style.display = 'block'; return;
        }
        if (f.size > 5 * 1024 * 1024) {
          errEl.textContent = '图片不能超过 5MB'; errEl.style.display = 'block'; return;
        }
        errEl.style.display = 'none';
        pickedFile = f;
        imgInput.value = '';
        const reader = new FileReader();
        reader.onload = () => {
          const img = document.createElement('img');
          img.className = 'rc-thumb'; img.src = reader.result; img.alt = '预览';
          img.title = '点击查看大图';
          img.onclick = () => viewImage(reader.result);
          preview.appendChild(img);
        };
        reader.readAsDataURL(f);
      }
      imgInput.onchange = () => handleImageFile(imgInput.files && imgInput.files[0]);
      dropzone.onclick = () => imgInput.click();
      ['dragover', 'dragleave', 'drop'].forEach((evt) => {
        container.addEventListener(evt, (e) => {
          e.preventDefault();
          if (evt === 'dragover') {
            dropzone.classList.toggle('dragover', dropzone.contains(e.target));
          } else {
            dropzone.classList.remove('dragover');
            if (evt === 'drop') {
              const dt = e.dataTransfer;
              const f = dt && dt.files && dt.files[0];
              if (f) handleImageFile(f);
            }
          }
        });
      });
      function onPaste(e) {
        if (closed) { document.removeEventListener('paste', onPaste); return; }
        const items = e.clipboardData && e.clipboardData.items;
        if (!items) return;
        for (let i = 0; i < items.length; i++) {
          if (items[i].type && items[i].type.indexOf('image/') === 0) {
            const f = items[i].getAsFile();
            if (f) { e.preventDefault(); handleImageFile(f); }
            return;
          }
        }
      }
      document.addEventListener('paste', onPaste);

      // ---- 确认添加：前端先全量校验，后端 BEGIN IMMEDIATE 兜底整批回滚 ----
      container.querySelector('#b_save').onclick = async () => {
        errEl.style.display = 'none';
        const company = activeCompany();
        if (!company) { errEl.textContent = '录入卡未锁定快递公司，请重新点击顶部快递 chip'; errEl.style.display = 'block'; return; }
        const rows = Array.from(container.querySelectorAll('.rc-batch-row'));
        if (rows.length === 0) { errEl.textContent = '没有可保存的店铺行，请先在「快递公司维护」里绑定店铺'; errEl.style.display = 'block'; return; }
        const time = normalizeTime(container.querySelector('#b_time').value);
        if (!time) { errEl.textContent = '请填写充值时间'; errEl.style.display = 'block'; return; }
        const tErr = timeCalendarError(time);
        if (tErr) { errEl.textContent = tErr; errEl.style.display = 'block'; container.querySelector('#b_time').classList.add('st-qty-invalid'); return; }
        // ★ 财务反馈：某店铺今天没充值（单号留空或 0）是常态，不再整批拦截 ——
        //   过滤掉单号 <= 0 的行并二次确认；全空才阻断。
        const payload = [];
        let skipped = 0;
        for (const row of rows) {
          const countRaw = row.querySelector('.rc-bcount').value.trim();
          const count = Number(countRaw);
          if (!(Number.isInteger(count) && count > 0)) { skipped++; continue; } // 空行/0 值：跳过
          const pEl = row.querySelector('.rc-bprice');
          const price = pEl.value.trim() ? Number(pEl.value) : Number(row.dataset.price || 0);
          if (!(price > 0)) {
            errEl.textContent = '「' + row.dataset.shopName + '」单价必须大于 0（该行已填单号，需修正单价或清空单号跳过）';
            errEl.style.display = 'block'; pEl.focus(); return;
          }
          payload.push({
            company_id: Number(company.dataset.id),
            shop_id: Number(row.dataset.shopId),
            waybill_count: count,
            unit_price: pEl.value.trim() ? pEl.value.trim() : '', // 空串=后端取当前价
            recharge_time: time,
          });
        }
        if (payload.length === 0) { errEl.textContent = '请至少填写一行有效的充值单号'; errEl.style.display = 'block'; return; }
        if (skipped > 0) {
          const ok = await confirmDialog('跳过未填写的店铺行',
            '有 ' + skipped + ' 行未填写或填为 0，将被跳过且不会保存，是否继续？');
          if (!ok) return;
        }
        const fd = new FormData();
        fd.append('rows', JSON.stringify(payload));
        fd.append('remark', container.querySelector('#b_remark').value.trim());
        if (pickedFile) fd.append('image', pickedFile);
        else if (imgInput.files && imgInput.files[0]) fd.append('image', imgInput.files[0]);
        const btn = container.querySelector('#b_save');
        btn.disabled = true; btn.textContent = '保存中…';
        try {
          const r = await API.upload(BASE + '/records/batch', fd);
          collapse();
          loadRecordsFor('express');
          toast('已保存 ' + payload.length + ' 行，总单号 ' + (r && r.data ? r.data.total_count : '') + '，总金额 ¥' + amt(r && r.data ? r.data.total_amount : 0));
        } catch (e) {
          errEl.textContent = e.message || '保存失败'; errEl.style.display = 'block';
          btn.disabled = false; btn.textContent = '确认添加';
        }
      };
    } catch (e) {
      toast(e.message || '打开批量录入表单失败', 'error');
      if (container) container.innerHTML = '';
    }
  }

  // ============================================================
  //  弹窗：面单领用（整合自原「面单领用记录」子 Tab，改为从库存行锁定客户+快递）
  //  ctx: { link_id, customer_name, carrier, remaining } —— 新建时必传（锁定库存行）
  //  issue: 编辑时传入已有领用记录；onSaved: 保存成功后的刷新回调（默认刷库存）
  // ============================================================
  function issueForm(issue, ctx, onSaved) {
    ctx = ctx || {};
    const remaining = issue && issue.__remaining != null ? issue.__remaining : ctx.remaining;
    const linkId = issue ? issue.link_id : ctx.link_id;
    const cname = issue ? issue.customer_name : ctx.customer_name;
    const carrier = issue ? issue.carrier : ctx.carrier;
    const refresh = typeof onSaved === 'function' ? onSaved : loadStockFromModal;
    const hint = (remaining != null)
      ? '<div class="hint full" style="margin-bottom:6px">客户：<b>' + esc(cname || '') + '</b> · 快递：<b>' + esc(carrier || '') + '</b> · 当前剩余：<b style="color:#1890ff;font-size:15px">' + remaining + '</b> 个</div>'
      : '';
    modal(issue ? '编辑面单领用' : '录入面单领用',
      hint
      + field('领用时间 *', '<input id="f_time" type="datetime-local" value="' + (issue ? esc(String(issue.issue_time).replace(' ', 'T')) : nowLocal()) + '">')
      + field('领用单号数量 *', '<input id="f_qty" type="number" step="1" min="1" value="' + (issue ? issue.quantity : '') + '">')
      + field('领用人 *', '<input id="f_issuedby" type="text" placeholder="请输入领用人姓名" value="' + (issue ? esc(issue.issued_by || '') : '') + '">')
      + field('备注', '<textarea id="f_remark">' + esc(issue ? issue.remark : '') + '</textarea>'),
      async (el) => {
        bindTimeBlur(el.querySelector('#f_time')); // ★ 时间框失焦归一（m05626）
        const qty = val(el, 'f_qty'); const time = normalizeTime(val(el, 'f_time'));
        const issuedBy = val(el, 'f_issuedby');
        if (!(Number.isInteger(Number(qty)) && Number(qty) > 0)) throw new Error('领用数量必须为正整数');
        if (!issuedBy) throw new Error('领用人必填');
        if (remaining != null && Number(qty) > remaining) {
          throw new Error('领用数量超过当前剩余库存（当前剩余 ' + remaining + ' 个）');
        }
        if (!time) throw new Error('请填写领用时间');
        const tErr = timeCalendarError(time);
        if (tErr) throw new Error(tErr);
        const body = { quantity: qty, issued_by: issuedBy, issue_time: time, remark: val(el, 'f_remark') };
        if (issue) await API.put(BASE + '/issues/' + issue.issue_id, body);
        else {
          if (!linkId) throw new Error('未锁定客户+快递，请从库存统计行点击「领用」');
          body.link_id = linkId;
          await API.post(BASE + '/issues', body);
        }
        toast('已保存');
        if (refresh) refresh();
      });
  }
  // 弹窗保存后刷新库存表（模块根作用域，非 createCustomer 内部，供 issueForm 回调用）
  function loadStockFromModal() {
    const hostEl = window.__rcStockHost;
    if (!hostEl) return;
    const box = hostEl.querySelector('#cusStock');
    if (!box) return;
    // 触发库存面板的 loadStock：通过重新派发一次客户面板的刷新钩子
    if (typeof window.__rcStockReload === 'function') window.__rcStockReload();
  }

  // ============================================================
  //  弹窗：查看某客户+快递的历史领用记录（含时间范围筛选 + 编辑/删除）
  // ============================================================
  async function issueHistoryModal(linkId, customerName, carrier) {
    const el = document.createElement('div');
    el.className = 'modal-overlay';
    el.innerHTML = '<div class="modal wide" style="width:auto;max-width:900px">'
      + '<div class="modal-head"><span>📋 领用记录 · ' + esc(customerName || '') + ' · ' + esc(carrier || '') + '</span><button class="close" type="button">×</button></div>'
      + '<div class="modal-body" style="display:block">'
      + '<div class="rc-toolbar" style="margin-bottom:8px">'
      + '<label>起始 <input id="hFrom" type="date"></label>'
      + '<label>结束 <input id="hTo" type="date"></label>'
      + '<button id="hQuery" class="ghost">查询</button><button id="hReset" class="ghost">重置</button>'
      + '<button id="hExport" class="ghost">导出明细</button>'
      + '</div>'
      + '<div id="hList"></div>'
      + '</div>'
      + '<div class="modal-foot"><button class="close" type="button">关 闭</button></div></div>';
    document.body.appendChild(el);
    el.querySelectorAll('.close').forEach((b) => { b.onclick = () => el.remove(); });
    const list = el.querySelector('#hList');
    const draw = async () => {
      const from = el.querySelector('#hFrom').value, to = el.querySelector('#hTo').value;
      const p = buildParams({ link_id: linkId, pageSize: 200000,
        dateFrom: from ? from + ' 00:00' : '', dateTo: to ? to + ' 23:59' : '' });
      try {
        const r = await API.get(BASE + '/issues?' + p.toString());
        const rows = r.data || [];
        list.innerHTML = rows.length
          ? '<table class="grid"><thead><tr><th>领用时间</th><th class="num">领用数量</th><th>领用人</th><th>备注</th><th>录入人</th><th style="width:120px" class="ops-head">操作</th></tr></thead><tbody>'
            + rows.map((x) => '<tr><td>' + esc(x.issue_time) + '</td><td class="num">' + x.quantity + '</td>'
              + '<td>' + esc(x.issued_by || '') + '</td><td>' + esc(x.remark) + '</td><td>' + esc(x.created_by) + '</td>'
              + '<td class="ops"><button class="mini" data-iedit="' + x.issue_id + '">编辑</button>'
              + '<button class="mini danger" data-idel="' + x.issue_id + '">删除</button></td></tr>').join('') + '</tbody></table>'
          : emptyState('该客户+快递暂无领用记录', '点击库存统计行的「领用」登记');
        list.querySelectorAll('button[data-iedit]').forEach((b) => {
          b.onclick = () => issueForm(rows.find((x) => x.issue_id === Number(b.dataset.iedit)), null, () => { draw(); loadStockFromModal(); });
        });
        list.querySelectorAll('button[data-idel]').forEach((b) => {
          b.onclick = () => delConfirm('该领用记录', BASE + '/issues/' + b.dataset.idel, () => { draw(); loadStockFromModal(); });
        });
      } catch (e) { list.innerHTML = emptyState('加载领用记录失败', e.message || '请重试'); }
    };
    el.querySelector('#hQuery').onclick = draw;
    el.querySelector('#hReset').onclick = () => { el.querySelector('#hFrom').value = ''; el.querySelector('#hTo').value = ''; draw(); };
    el.querySelector('#hExport').onclick = () => doExport({
      link_id: linkId,
      dateFrom: el.querySelector('#hFrom').value, dateTo: el.querySelector('#hTo').value,
    }, 'issues/export', '领用明细_' + (customerName || '') + '_' + (carrier || '') + '.xlsx');
    await draw();
  }

  // ---------- 通用：删除确认 / 二次确认 / 大图查看 ----------
  function delConfirm(label, url, refresh) {
    const el = document.createElement('div');
    el.className = 'modal-overlay';
    el.innerHTML = '<div class="modal"><div class="modal-head"><span>确认删除</span><button class="close" type="button">×</button></div>'
      + '<div class="modal-body" style="display:block"><p>确定要删除 ' + esc(label) + ' 吗？删除后将进入回收站（可恢复），并留审计日志。</p></div>'
      + '<div class="modal-foot"><button class="danger" type="button">删除</button><button class="close" type="button">取消</button></div></div>';
    document.body.appendChild(el);
    el.querySelectorAll('.close').forEach((b) => { b.onclick = () => el.remove(); });
    el.querySelector('.modal-foot .danger').onclick = async () => {
      try { await API.del(url); el.remove(); refresh(); toast('已删除（可在回收站恢复）'); }
      catch (e) { toast(e.message || '删除失败', 'error'); }
    };
  }
  function confirmDialog(title, message) {
    return new Promise((resolve) => {
      const el = document.createElement('div');
      el.className = 'modal-overlay';
      el.innerHTML = '<div class="modal"><div class="modal-head"><span>' + esc(title) + '</span><button class="close" type="button">×</button></div>'
        + '<div class="modal-body" style="display:block"><p>' + esc(message) + '</p></div>'
        + '<div class="modal-foot"><button class="primary" type="button">确定</button><button class="close" type="button">取消</button></div></div>';
      document.body.appendChild(el);
      let done = false;
      const finish = (v) => { if (done) return; done = true; el.remove(); resolve(v); };
      el.querySelectorAll('.close').forEach((b) => { b.onclick = () => finish(false); });
      el.querySelector('.modal-foot .primary').onclick = () => finish(true);
    });
  }
  function viewImage(src) {
    const el = document.createElement('div');
    el.className = 'modal-overlay';
    el.innerHTML = '<div class="modal wide" style="width:auto;max-width:92vw"><div class="modal-head"><span>打款凭证图</span><button class="close" type="button">×</button></div>'
      + '<div class="modal-body" style="display:block;text-align:center"><img src="' + src + '" style="max-width:88vw;max-height:74vh" alt="打款凭证图"></div></div>';
    document.body.appendChild(el);
    el.querySelectorAll('.close').forEach((b) => { b.onclick = () => el.remove(); });
  }

  // ---------- 刷新当前激活模块 ----------
  function activeRefresh() {
    if (activeTab === 'express' && expressReload) expressReload();
    else if (activeTab === 'customer' && customerReload) customerReload();
    // ★ 弹窗保存后同样滚到流水列表顶部，立即看到刚存的数据（与内联卡行为一致）
    const pane = $(host, activeTab === 'customer' ? 'cusRecords' : 'expRecords');
    if (pane) setTimeout(() => { pane.scrollIntoView({ behavior: 'smooth', block: 'start' }); }, 80);
  }
  let expressReload = null, customerReload = null;
  let activeTab = 'express';

  function mount(pageHost) {
    ensureCss();
    host = pageHost;
    host.innerHTML = '<div class="rc-page-head"><h2>💰 充值记录</h2></div>'
      + '<div class="tabs rc-maintabs">'
      + '<button class="tab active" data-main="express">📦 快递充值</button>'
      + '<button class="tab" data-main="customer">👥 客户充值</button></div>'
      + '<div id="rcPaneExpress" class="rc-mainpanel"></div>'
      + '<div id="rcPaneCustomer" class="rc-mainpanel" style="display:none"></div>';
    host.querySelectorAll('.rc-maintabs .tab').forEach((t) => {
      t.onclick = () => {
        activeTab = t.dataset.main;
        host.querySelectorAll('.rc-maintabs .tab').forEach((x) => x.classList.toggle('active', x === t));
        // ★ 判空兜底（2026-11-29 充值记录页红字 null.style）：keep-alive 悬空闭包下
        //   host 面板可能已被重建/移除，querySelector 返回 null 时不得再点 .style
        const paneE = host.querySelector('#rcPaneExpress');
        const paneC = host.querySelector('#rcPaneCustomer');
        if (paneE) paneE.style.display = activeTab === 'express' ? 'block' : 'none';
        if (paneC) paneC.style.display = activeTab === 'customer' ? 'block' : 'none';
        if (activeTab === 'customer') {
          Promise.all([API.get(BASE + '/customers'), API.get(BASE + '/links')]).then(([c, l]) => {
            window.__rcCustomers = c.data || []; window.__rcLinks = l.data || [];
          }).catch(() => {});
        }
      };
    });
    expressReload = createExpress(host.querySelector('#rcPaneExpress'));
    // 预取客户列表供客户快递配置弹窗使用
    API.get(BASE + '/customers').then((c) => { window.__rcCustomers = c.data || []; }).catch(() => {});
    customerReload = createCustomer(host.querySelector('#rcPaneCustomer'));
  }

  let host = null;
  window.ERP_PAGES = window.ERP_PAGES || {};
  window.ERP_PAGES[PAGE] = mount;
  if (typeof module !== 'undefined' && module.exports) module.exports = { mount, PAGE };
})();
