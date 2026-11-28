// ============================================================
//  快捷工具 → 分列单号
//  ------------------------------------------------------------
//  业务规则（对齐参考实现）：
//   1) 粘贴区每行一个单号；Excel 整列复制（制表符 / 空格 / 逗号 / 分号 / 顿号）自动拆开；
//   2) 单号「原样保留」——不做数字解析、不补零、不去掉前导零、不改变大小写；
//   3) 首尾引号（Excel 复制常见）剔除，避免"7701"被当成含引号的单号；
//   4) 空白行 / 纯分隔符忽略；无字母数字的疑似脏数据原样保留，但给出黄色预警计数；
//   5) 按「每批上限」顺序切批，批号 / 数量 / 序号区间三者严格对应同一批数据；
//   6) 末批不足上限时单独标注「末批 N 个」，不丢弃、不合并。
//  纯逻辑函数挂在 window.ERP_SPLIT_NO 上，供 scripts/test_split_no.js 直接单测。
// ============================================================
(function () {
  const PAGE = 'tool_split_no';
  const DEFAULT_SIZE = 500;
  const MAX_SIZE = 10000;
  // ★ 2026-11-24：明细区已改为全量展示（不再折叠/滚动），此常量仅保留兼容旧 CSS 引用
  const DETAIL_MAX_ROWS = 10;

  // 分隔符：任意空白（含 \t \n \r 全角空格）+ 中英文逗号 / 分号 / 顿号
  const SEP_RE = /[\s,，、;；]+/;
  // ★ 2026-11-24：中文字符（含扩展 A 区）与全角标点——「忽略中文」需求：
  //   粘贴内容里混着的中文说明（如「偏远地区中转的，辛苦备注一下 包装结实些」）不是单号，
  //   按分隔符处理丢弃；中文紧贴单号时（如「7701单号7702」）也把两者拆开；
  //   全角标点（：。！？等）同样按分隔符处理，避免残留「：」这类假 token。
  const CJK_RE = /[\u3000-\u303f\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef\u2014\u2026\u00b7]+/g;
  // Excel 整列复制时常见的包裹引号（中英文）
  const WRAP_QUOTE_RE = /^["'“”‘’]+|["'“”‘’]+$/g;

  // ---------- 纯逻辑（无 DOM 依赖，可单测） ----------

  /** 去掉 Excel 包裹引号与首尾空白；不改变数字形态（保留前导零） */
  function normalizeToken(raw) {
    return String(raw == null ? '' : raw).replace(WRAP_QUOTE_RE, '').trim();
  }

  /** 文本 → 单号数组：中文按分隔符剔除、按分隔符拆开、规范化、丢弃空串，顺序保持不变 */
  function parseTokens(text) {
    if (text == null) return [];
    const s = String(text).replace(CJK_RE, ' ');
    if (!s.trim()) return [];
    return s.split(SEP_RE).map(normalizeToken).filter(Boolean);
  }

  /** 去重（保留首次出现顺序）；返回新数组，不修改入参 */
  function dedupeKeepOrder(list) {
    const seen = new Set();
    const out = [];
    for (const x of list || []) {
      if (seen.has(x)) continue;
      seen.add(x);
      out.push(x);
    }
    return out;
  }

  /** 每批上限归一化：非法 / 空 / <1 → 回退默认；超出上限 → 截断到 MAX_SIZE */
  function normalizeBatchSize(value, fallback) {
    const def = fallback == null ? DEFAULT_SIZE : fallback;
    const n = Math.floor(Number(value));
    if (!Number.isFinite(n) || n < 1) return def;
    return Math.min(n, MAX_SIZE);
  }

  /**
   * 顺序切批
   * @returns [{ index, from, to, count, items }]，index 从 1 开始；
   *          from / to 为该批在原列表中的 1 基序号，与 count 严格自洽（to - from + 1 === count）
   */
  function buildBatches(list, size) {
    const arr = Array.isArray(list) ? list : [];
    const per = normalizeBatchSize(size, DEFAULT_SIZE);
    const batches = [];
    for (let i = 0; i < arr.length; i += per) {
      const items = arr.slice(i, i + per);
      batches.push({
        index: batches.length + 1,
        from: i + 1,
        to: i + items.length,
        count: items.length,
        items,
      });
    }
    return batches;
  }

  /** 疑似非单号：不含任何字母或数字（纯符号 / 乱码），仅用于预警，不参与过滤 */
  function isSuspiciousToken(token) {
    return !/[0-9A-Za-z\u4e00-\u9fa5]/.test(String(token || ''));
  }

  /** 统计疑似异常条数 */
  function countSuspicious(list) {
    return (list || []).reduce((n, t) => n + (isSuspiciousToken(t) ? 1 : 0), 0);
  }

  // ---- 打印解析（2026-11-24，2026-11-25 修正备注归属）----
  // 与 parseTokens 不同：打印要「单号上下分列 + 中文/其他备注打印在单号下方」，
  // 因此中文不再丢弃，而是作为备注保留下来。
  // 规则（★ 2026-11-25 修正）：
  //   1) 候选单号（≥4 位、含数字、由字母数字与连字符组成）按出现顺序逐个成为打印项；
  //   2) ★ 每个单号的备注 = 它【之后】到【下一个单号之前】之间的文字，
  //      即「备注跟着它紧跟的那个单号」——不再把整行备注合并后套给每个单号；
  //      例：`A 需要打包 B 偏远地区...` → A 的备注="需要打包"，B 的备注="偏远地区..."；
  //      例：`C D E 偏远地区...` → C/D 无备注，仅 E 带"偏远地区..."。
  //   3) 行首文字（第一个单号之前）作为第一个单号的备注前缀，避免信息丢失；
  //   4) 纯文字行（无单号）追加到上一个打印项的备注，避免孤立丢失。
  const PRINT_NO_RE = /[0-9A-Za-z][0-9A-Za-z-]{2,}/g;
  function isWaybillLike(s) {
    return s.length >= 4 && /[0-9]/.test(s);
  }
  /** 文本 → [{ no, remark }]，单号自上而下排列，备注在其下方 */
  function parsePrintItems(text) {
    if (text == null) return [];
    const lines = String(text).split(/\r?\n/);
    const items = [];
    for (const line of lines) {
      if (!line.trim()) continue;
      // 逐个找出单号及其在原行中的位置（matchAll 不改动全局正则的 lastIndex）
      const hits = [];
      for (const m of line.matchAll(PRINT_NO_RE)) {
        if (!isWaybillLike(m[0])) continue;
        hits.push({ no: m[0], start: m.index, end: m.index + m[0].length });
      }
      if (!hits.length) {
        // 无单号的纯文字行 → 并入上一个单号的备注
        const remark = line.replace(/\s+/g, ' ').trim();
        if (remark && items.length) items[items.length - 1].remark =
          (items[items.length - 1].remark ? items[items.length - 1].remark + ' ' : '') + remark;
        continue;
      }
      // 行首文字（第一个单号之前）：作为第一个单号的备注前缀
      const leading = line.slice(0, hits[0].start).replace(/\s+/g, ' ').trim();
      hits.forEach((hit, i) => {
        // 本单号到下一个单号之间的文字 → 本单号的备注
        const segEnd = i + 1 < hits.length ? hits[i + 1].start : line.length;
        let remark = line.slice(hit.end, segEnd).replace(/\s+/g, ' ').trim();
        if (i === 0 && leading) remark = (remark ? leading + ' ' + remark : leading);
        items.push({ no: hit.no, remark: remark || '' });
      });
    }
    return items;
  }

  window.ERP_SPLIT_NO = {
    DEFAULT_SIZE,
    MAX_SIZE,
    normalizeToken,
    parseTokens,
    dedupeKeepOrder,
    normalizeBatchSize,
    buildBatches,
    isSuspiciousToken,
    countSuspicious,
    parsePrintItems,
  };

  // ---------- 页面 ----------
  function createPage() {
    const state = {
      tokens: [],      // 当前有效单号（去重后 / 原始粘贴结果）
      size: DEFAULT_SIZE,
      batches: [],
      selected: -1,    // 当前选中批次（下标），-1 = 未选中；下方明细区展示该批单号
      expanded: false, // 明细区是否展开全部（false = 最多显示 10 行，其余滚动）
    };    let host = null;
    const $ = (id) => host && host.querySelector('#' + id);

    function toast(msg) {
      if (window.ERP && typeof window.ERP.toast === 'function') window.ERP.toast(msg);
      else alert(msg);
    }

    // ---- 打印（76mm 热敏纸，单号上下分列、备注在单号下方，一次打印 1 份）----
    // 用独立窗口承载打印内容：@page 固定 76mm 宽、长度自动（由打印机裁纸），
    // 窗口即预览；写入完成自动调系统打印窗口，用户确认后出 1 份。
    function escapeHtml(s) {
      if (typeof window !== 'undefined' && window.ERP && window.ERP.escapeHtml) return window.ERP.escapeHtml(s);
      return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => (
        { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
      ));
    }
    function printDocument(items, title) {
      const rows = items.map((it) => (
        '<div class="pi">' +
          '<div class="pi-no">' + escapeHtml(it.no) + '</div>' +
          (it.remark ? '<div class="pi-remark">' + escapeHtml(it.remark) + '</div>' : '') +
        '</div>'
      )).join('');
      const html = '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">' +
        '<title>' + escapeHtml(title || '打印预览') + '</title>' +
        '<style>' +
        '@page { size: 76mm auto; margin: 2mm; }' +
        'html,body { margin:0; padding:0; background:#fff; }' +
        'body { font-family:"Microsoft YaHei",Consolas,monospace; color:#000; width:72mm; margin:0 auto; }' +
        '.pi { padding:2mm 0; border-bottom:1px dashed #eee; page-break-inside:avoid; break-inside:avoid; }' +
        '.pi-no { font-size:15px; font-weight:700; letter-spacing:.5px; line-height:1.25; word-break:break-all; text-align:center; }' +
        '.pi-remark { font-size:11px; line-height:1.35; color:#333; text-align:center; margin-top:1mm; word-break:break-all; }' +
        '@media screen { body { padding:6mm 3mm; } .pi { border-bottom:1px solid #ddd; } }' +
        '</style></head><body>' + rows + '</body></html>';
      let w = null;
      try { w = window.open('', '_blank', 'width=420,height=680'); } catch (e) { w = null; }
      if (!w) { toast('打印窗口被拦截，请允许本站点弹出窗口后重试'); return; }
      w.document.open();
      w.document.write(html);
      w.document.close();
      w.focus();
      // 等待内容渲染完成后再调打印，避免空白预览
      setTimeout(() => { try { w.print(); } catch (e) { /* 用户在窗口内也可 Ctrl+P */ } }, 300);
    }
    /** 「打印」：解析录入内容 → 超 20 行确认 → 打印 1 份 */
    function doPrint() {
      const items = parsePrintItems($('snInput').value);
      if (!items.length) { toast('没有可打印的内容'); return; }
      if (items.length > 20 && !window.confirm('数据超过20行（共 ' + items.length + ' 条），是否继续打印？')) return;
      printDocument(items, '单号打印预览');
    }

    /** 复制到剪贴板：优先异步 Clipboard API，非 HTTPS / 无权限时降级 execCommand */
    async function copyText(text) {
      if (!text) { toast('没有可复制的内容'); return false; }
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          await navigator.clipboard.writeText(text);
          return true;
        }
      } catch (e) { /* 走降级 */ }
      try {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.cssText = 'position:fixed;left:-9999px;top:0;';
        document.body.appendChild(ta);
        ta.select();
        const ok = document.execCommand('copy');
        ta.remove();
        return ok;
      } catch (e) {
        return false;
      }
    }

    /** 输入变化 → 重算 → 重绘（唯一数据入口，避免多处状态不一致） */
    function onChange() {
      state.tokens = parseTokens($('snInput').value);
      recalc();
      render();
    }

    function recalc() {
      state.size = normalizeBatchSize($('snSize').value, DEFAULT_SIZE);
      state.batches = buildBatches(state.tokens, state.size);
      // 数据变化后旧选中批次可能越界 / 数据为空，回退到未选中
      if (state.selected >= state.batches.length) state.selected = -1;
      if (!state.batches.length) state.selected = -1;
      // ★ 2026-11-24：默认自动选中第 1 批——明细区直接展示单号列表，无需先点批次卡
      if (state.selected === -1 && state.batches.length) state.selected = 0;
    }

    /** 渲染下方选中批次的单号明细：全部展开，不再折叠/滚动（2026-11-24 用户要求） */
    function renderDetail() {
      const panel = $('snDetail');
      const listEl = $('snDetailList');
      const toggleEl = $('snDetailToggle');
      const batch = state.batches[state.selected];
      if (!batch) { panel.style.display = 'none'; return; }
      panel.style.display = '';

      $('snDetailTitle').innerHTML =
        '<b>第 ' + batch.index + ' 批</b>' +
        '<span class="sn-detail-meta">' + batch.count + ' 个 · 第 ' + batch.from + '-' + batch.to +
        ' 个' + (batch.items.length ? ' · ' + batch.items[0] + ' → ' + batch.items[batch.items.length - 1] : '') + '</span>';

      listEl.innerHTML = '';
      batch.items.forEach((t) => {
        const row = document.createElement('div');
        row.className = 'sn-detail-row';
        row.textContent = t;
        listEl.appendChild(row);
      });

      // ★ 不再折叠：明细列表全量展示，无 10 行上限、无「展开全部」按钮
      listEl.classList.remove('sn-detail-list-limited');
      toggleEl.style.display = 'none';
    }

    // ---------- 渲染 ----------
    function render() {
      const total = state.tokens.length;
      const batchCount = state.batches.length;
      // 末批提示只在「存在满批 + 末批不满」时有意义；总数不足一批时不显示，避免噪音
      const remainder = total > 0 && total % state.size !== 0 && batchCount > 1 ? total % state.size : 0;
      const suspicious = countSuspicious(state.tokens);

      $('snTotal').textContent = total;
      $('snBatchCount').textContent = batchCount;

      const remEl = $('snRemainder');
      remEl.style.display = remainder ? '' : 'none';
      remEl.textContent = remainder ? '（末批 ' + remainder + ' 个）' : '';

      const susEl = $('snSuspicious');
      susEl.style.display = suspicious ? '' : 'none';
      susEl.textContent = suspicious ? '其中 ' + suspicious + ' 个疑似非单号（无字母/数字），已原样保留' : '';

      $('snListTotal').textContent = batchCount ? '共 ' + batchCount + ' 批' : '';

      const box = $('snBatches');
      box.innerHTML = '';
      if (!batchCount) {
        const empty = document.createElement('div');
        empty.className = 'sn-empty';
        empty.textContent = '粘贴单号后自动分批';
        box.appendChild(empty);
        renderDetail(); // ★ 2026-11-24：无批次时也要刷新明细区，否则清空后下方残留旧数据
        return;
      }
      state.batches.forEach((b) => {
        const card = document.createElement('div');
        const idx = b.index - 1;
        card.className = 'sn-batch' + (b.count < state.size ? ' sn-batch-partial' : '') +
          (idx === state.selected ? ' sn-batch-selected' : '');
        card.dataset.i = String(idx);
        card.innerHTML =
          '<div class="sn-batch-title">第 ' + b.index + ' 批' +
            '<span class="sn-batch-count">' + b.count + ' 个</span></div>' +
          '<div class="sn-batch-range">第 ' + b.from + '-' + b.to + ' 个</div>';
        card.addEventListener('click', async () => {
          const batch = state.batches[Number(card.dataset.i)];
          if (!batch) return;
          // ★ 2026-11-24：单击 = 直接复制该批（不再需要选中/双击）；
          //   同时把下方明细区切到该批，复制后卡片短暂变绿反馈。
          state.selected = Number(card.dataset.i);
          renderDetail();
          const ok = await copyText(batch.items.join('\n'));
          if (ok) {
            card.classList.add('sn-batch-copied');
            setTimeout(() => card.classList.remove('sn-batch-copied'), 800);
            toast('已复制第 ' + batch.index + ' 批（' + batch.count + ' 个）');
          } else {
            toast('复制失败，请检查浏览器剪贴板权限');
          }
        });
        box.appendChild(card);
      });

      renderDetail();
    }

    // ---------- 事件绑定 ----------
    function bind() {
      $('snInput').addEventListener('input', onChange);
      $('snSize').addEventListener('input', () => { recalc(); render(); });
      $('snSize').addEventListener('blur', () => {
        // 失焦时把归一化后的值回写到输入框，避免 0 / 空 / 超大值造成展示歧义
        const v = normalizeBatchSize($('snSize').value, DEFAULT_SIZE);
        $('snSize').value = String(v);
        recalc(); render();
      });

      $('snDedupe').addEventListener('click', () => {
        const before = state.tokens.length;
        const deduped = dedupeKeepOrder(state.tokens);
        const removed = before - deduped.length;
        if (!removed) { toast('没有重复单号'); return; }
        state.tokens = deduped;
        $('snInput').value = deduped.join('\n');
        recalc(); render();
        toast('已去重 ' + removed + ' 个，剩余 ' + deduped.length + ' 个');
      });

      $('snClear').addEventListener('click', () => {
        $('snInput').value = '';
        onChange();
        $('snInput').focus();
      });

      $('snCopyAll').addEventListener('click', async () => {
        if (!state.tokens.length) { toast('还没有单号可复制'); return; }
        const ok = await copyText(state.tokens.join('\n'));
        toast(ok
          ? '已复制全部 ' + state.tokens.length + ' 个单号'
          : '复制失败，请检查浏览器剪贴板权限');
      });

      $('snDetailCopy').addEventListener('click', async () => {
        const batch = state.batches[state.selected];
        if (!batch) return;
        const ok = await copyText(batch.items.join('\n'));
        toast(ok
          ? '已复制第 ' + batch.index + ' 批（' + batch.count + ' 个）'
          : '复制失败，请检查浏览器剪贴板权限');
      });

      $('snDetailToggle').addEventListener('click', () => {
        // ★ 2026-11-24 明细已全量展示不再折叠；按钮保留兜底（正常不可见），点击无副作用
        state.expanded = !state.expanded;
        renderDetail();
      });

      $('snPrint').addEventListener('click', doPrint);
    }

    return function mount(pageHost) {
      host = pageHost;
      host.innerHTML = `
        <div class="sn-wrap">
          <div class="sn-head">
            <div class="sn-title">粘贴单号
              <span class="sn-hint">每行一个；Excel 整列复制也行（制表符 / 空格 / 逗号自动拆开）。原样保留，不补零。</span>
            </div>
            <div class="sn-head-ops">
              <button type="button" class="primary" id="snPrint" title="按76mm纸张打印录入的单号">打印</button>
              <button type="button" class="ghost" id="snDedupe">去重</button>
              <button type="button" class="ghost" id="snClear">清空</button>
            </div>
          </div>

          <textarea id="snInput" class="sn-input" spellcheck="false"
            placeholder="在此粘贴单号，每行一个；也支持 Excel 整列粘贴"></textarea>

          <div class="sn-stats">
            <div class="sn-stats-left">
              已识别 <b id="snTotal">0</b> 个单号 · 分为 <b id="snBatchCount">0</b> 批
              <span id="snRemainder" class="sn-remainder" style="display:none"></span>
              <span id="snSuspicious" class="sn-suspicious" style="display:none"></span>
            </div>
            <div class="sn-stats-right">
              <label class="sn-size-label">每批上限
                <input id="snSize" type="number" min="1" max="10000" step="1" value="${DEFAULT_SIZE}">
              </label>
              <button type="button" class="primary" id="snCopyAll">复制全部</button>
            </div>
          </div>

          <div class="sn-list-head">
            <span>分批复制 <span class="sn-hint">点一下即复制该批</span></span>
            <span id="snListTotal" class="sn-hint"></span>
          </div>
          <div id="snBatches" class="sn-batches"></div>

          <div id="snDetail" class="sn-detail" style="display:none">
            <div class="sn-detail-head">
              <div class="sn-detail-title" id="snDetailTitle"></div>
              <div class="sn-detail-ops">
                <button type="button" class="primary" id="snDetailCopy">复制本批</button>
              </div>
            </div>
            <div id="snDetailList" class="sn-detail-list"></div>
            <button type="button" class="ghost sn-detail-toggle" id="snDetailToggle" style="display:none"></button>
          </div>
        </div>`;

      bind();
      onChange();
      host.querySelector('#snInput').focus();
    };
  }

  window.ERP_PAGES = window.ERP_PAGES || {};
  window.ERP_PAGES[PAGE] = createPage();
})();
