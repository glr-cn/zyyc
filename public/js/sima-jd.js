/* ============================================================
   Sima-JD 拣货系统 — 西玛京东单拣货
   页面注入：window.ERP_PAGES.sima_jd = createPage()
   ============================================================ */
(function () {
  const PAGE = 'sima_jd';

  // ---------- 货品资料列定义 ----------
  const COLUMNS = [
    { key: 'location',   label: '拣货库位',   aliases: ['拣货库位', '库位', '仓位', '储位', '拣货库位代码', '库位代码'] },
    { key: 'goods_code', label: '货物代码',   aliases: ['货物代码', '货号', '商品代码', 'skucode', 'sku_code', 'SKU编码'] },
    { key: 'goods_name', label: '货品名称',   aliases: ['货品名称', '货物名称', '品名', '中文名称'] },
    { key: 'allocated',  label: '分配数',     aliases: ['分配数', '分配', '数量', 'qty', 'quantity'] },
    { key: 'box_qty',    label: '箱规',       aliases: ['箱规', '规格', '每箱', '每箱数量'] },
    // 2026-12-01 修复：Excel 真实表头是「收货人地址」(O列)，旧别名缺它导致精确匹配失败、
    // 被 L 列「面单图片地址」用宽泛的「地址」别名抢先命中 → 地址列读空。加入完整别名并置于前列。
    { key: 'province',   label: '收件人地址', aliases: ['收货人地址', '收件人地址', '收货地址', '收件地址', '收件人详细地址', '收货人详细地址', '客户地址', '地址', 'province', '城市'] },
    { key: 'sheet_no',   label: '工单号',   aliases: ['工单号', '工作单号', '单号', '订单号', 'sheetno', 'sheet_no'] },
  ];

  function esc(s) {
    if (typeof window !== 'undefined' && window.ERP && window.ERP.esc) return window.ERP.esc(s);
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => (
      { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
    ));
  }
  function toast(msg, kind) {
    if (typeof window !== 'undefined' && window.ERP && typeof window.ERP.toast === 'function') window.ERP.toast(msg, kind);
    else if (typeof alert === 'function') alert(msg);
  }
  function norm(v) { return String(v == null ? '' : v).replace(/\s+/g, '').toLowerCase(); }

  // 从收件人完整地址中提取「地级市」层级（如 西安市、德州市）
  function extractCityFromAddress(addr) {
    const s = String(addr == null ? '' : addr).trim();
    if (!s) return '';
    const m = s.match(/([\u4e00-\u9fa5]{1,6}(?:特别行政区|省辖市|市辖区|自治州|地区|盟|市))/);
    if (m) {
      let r = m[1];
      if (r.endsWith('市辖区')) r = r.replace('市辖区', '');
      return r;
    }
    const p = s.match(/([\u4e00-\u9fa5]{1,6}(?:特别行政区|自治区|省|市))/);
    if (p) return p[1];
    if (/香港|澳门|台湾/.test(s)) return s.match(/(香港|澳门|台湾)/)[1];
    return s;
  }

  function numText(n) {
    const x = Number(n) || 0;
    return Number.isInteger(x) ? String(x) : String(Math.round(x * 1000) / 1000);
  }
  function toNum(v) {
    const n = Number(String(v == null ? '' : v).replace(/,/g, '').trim());
    return isFinite(n) ? n : 0;
  }
  function naturalCompare(a, b) {
    const ax = String(a || '').trim(), bx = String(b || '').trim();
    const rx = /(\d+)|(\D+)/g;
    const pa = ax.match(rx) || [], pb = bx.match(rx) || [];
    const len = Math.max(pa.length, pb.length);
    for (let i = 0; i < len; i++) {
      const xa = pa[i] || '', xb = pb[i] || '';
      const na = /^\d+$/.test(xa), nb = /^\d+$/.test(xb);
      if (na && nb) { const d = parseInt(xa, 10) - parseInt(xb, 10); if (d) return d; }
      else if (na !== nb) return na ? -1 : 1;
      else { if (xa < xb) return -1; if (xa > xb) return 1; }
    }
    return 0;
  }

  // ---------- 全局状态 ----------
  let rawRows = [];
  let cleanedRows = [];
  let filterType = 'whole';
  let province = '';
  let sheet_no = '';
  let warnings = [];
  let importPct = 0;
  const SESSION_KEY = 'sima_jd_session_v1';

  let goodsList = [];
  let goodsMap = {};
  let goodsLoaded = false;
  let goodsLoadPromise = null;
  function preloadGoods() { if (!goodsLoadPromise) goodsLoadPromise = loadGoods(); return goodsLoadPromise; }
  let goodsPage = 1;
  let goodsPageSize = 20; // 2026-11-29 分页标准化：支持条数下拉（20~1000）

  function saveSession() {
    try {
      const payload = JSON.stringify({ rawRows, cleanedRows, filterType, province, sheet_no });
      sessionStorage.setItem(SESSION_KEY, payload);
    } catch (e) { /* ignore */ }
  }
  function loadSession() {
    try {
      const raw = sessionStorage.getItem(SESSION_KEY);
      if (!raw) return false;
      const d = JSON.parse(raw);
      rawRows = d.rawRows || [];
      cleanedRows = d.cleanedRows || [];
      filterType = d.filterType || 'whole';
      province = d.province || '';
      sheet_no = d.sheet_no || '';
      // ★ 一次性迁移旧会话：补上清洗阶段新增的 city 字段（末 3 字），确保「肉眼可见后缀」
      let migrated = false;
      for (const r of rawRows) {
        if (!r.city && r.raw_province) { r.city = r.raw_province.slice(-3); migrated = true; }
      }
      for (const r of cleanedRows) {
        if (!r.city) {
          const addr = String(r.receiver_address || '').trim();
          if (addr) { r.city = addr.slice(-3); migrated = true; }
        }
      }
      if (migrated) saveSession();
      return cleanedRows.length > 0;
    } catch (e) { return false; }
  }
  function clearSessionStorage() {
    try { sessionStorage.removeItem(SESSION_KEY); } catch (e) {}
  }

  function filteredRows() {
    if (!cleanedRows.length) return [];
    if (filterType === 'whole') return cleanedRows.filter(r => r.whole_boxes !== 0);
    if (filterType === 'partial') return cleanedRows.filter(r => r.partial_qty !== 0);
    return cleanedRows.slice();
  }

  function summary() {
    const rows = filteredRows();
    const sumAllocated = rows.reduce((s, r) => s + r.allocated, 0);
    const filterLabel = filterType === 'whole' ? '整箱' : filterType === 'partial' ? '拆零' : '全部';
    return { rows: rows.length, sumAllocated, filterLabel };
  }

  // ---------- Excel 导入清洗 ----------
  function findHeaderRow(aoa) {
    for (let r = 0; r < Math.min(aoa.length, 10); r++) {
      const row = aoa[r].map(v => norm(v));
      if (row.some(cell => cell.includes('库位') || cell.includes('location')) &&
          row.some(cell => cell.includes('货物') || cell.includes('货号') || cell.includes('goods'))) {
        return r;
      }
    }
    return 0;
  }

  function colIndex(header, aliases) {
    const normHeader = header.map(h => norm(h));
    const normAliases = aliases.map(a => norm(a));
    for (let i = 0; i < normHeader.length; i++) {
      if (normAliases.indexOf(normHeader[i]) !== -1) return i;
    }
    for (let i = 0; i < normHeader.length; i++) {
      const h = normHeader[i];
      for (const alias of normAliases) {
        if (h.indexOf(alias) !== -1 || alias.indexOf(h) !== -1) return i;
      }
    }
    return -1;
  }

  async function loadGoods() {
    try {
      const res = await API.get('/sima-jd/goods');
      goodsList = (res && Array.isArray(res.data)) ? res.data : (Array.isArray(res) ? res : []);
      goodsMap = {};
      for (const g of goodsList) {
        goodsMap[norm(g.goods_code)] = g;
      }
      goodsLoaded = true;
    } catch (e) {
      console.warn('loadGoods failed:', e.message);
      goodsList = []; goodsMap = {};
    }
  }

  async function importExcel(file) {
    warnings = [];
    try {
      await ERP.ensureXlsx();
      const buf = await file.arrayBuffer();
      const wb = XLSX.read(buf, { type: 'array' });
      const ws = wb.Sheets[wb.SheetNames[0]];
      const aoa = XLSX.utils.sheet_to_json(ws, { header: 1, defval: '' });

      if (!aoa.length) { toast('Excel 文件为空', 'error'); return; }

      const headerRowIdx = findHeaderRow(aoa);
      const header = aoa[headerRowIdx].map(v => String(v || ''));
      const body = aoa.slice(headerRowIdx + 1);

      const colMap = {};
      for (const c of COLUMNS) {
        colMap[c.key] = colIndex(header, c.aliases);
      }

      if (colMap.location === -1 && colMap.goods_code === -1) {
        toast('Excel 缺少库位或货物代码列，请检查表头', 'error');
        return;
      }

      rawRows = [];
      for (const row of body) {
        if (!row || !row.length) continue;
        const location = colMap.location >= 0 ? String(row[colMap.location] || '').trim() : '';
        const goods_code = colMap.goods_code >= 0 ? String(row[colMap.goods_code] || '').trim() : '';
        if (!location && !goods_code) continue;

        const goods_name = colMap.goods_name >= 0 ? String(row[colMap.goods_name] || '').trim() : '';
        const allocated = colMap.allocated >= 0 ? toNum(row[colMap.allocated]) : 0;
        const box_qty = colMap.box_qty >= 0 ? toNum(row[colMap.box_qty]) : 0;
        const rawProvince = colMap.province >= 0 ? String(row[colMap.province] || '').trim() : '';
        const rawSheet = colMap.sheet_no >= 0 ? String(row[colMap.sheet_no] || '').trim() : '';
        // ★ 2026-12-01 清洗阶段就计算城市后缀：原始「收货人地址」末 3 字，随清洗数据一起存入会话/归档
        const city = rawProvince ? rawProvince.slice(-3) : '';

        rawRows.push({
          location, goods_code, goods_name, allocated, box_qty,
          raw_province: rawProvince, raw_sheet: rawSheet,
          city: city,
        });
      }

      for (const r of rawRows) {
        if (r.raw_sheet && !sheet_no) sheet_no = r.raw_sheet;
      }
      for (const r of rawRows) {
        if (r.raw_province && !province) province = extractCityFromAddress(r.raw_province);
      }

      cleanAndCalculate();
      saveSession();
      render();
      toast('导入成功：' + rawRows.length + ' 行 → ' + cleanedRows.length + ' 条聚合记录', 'success');
    } catch (e) {
      toast('导入失败：' + e.message, 'error');
      console.error(e);
    }
  }

  function cleanAndCalculate() {
    if (!rawRows.length) { cleanedRows = []; return; }

    const merged = {};
    for (const r of rawRows) {
      const key = (r.location || '') + '|' + (r.goods_code || '');
      if (!merged[key]) {
        merged[key] = {
          location: r.location,
          goods_code: r.goods_code,
          goods_name: r.goods_name,
          allocated: 0,
          box_qty: 0,
          // ★ 清洗数据明确带 city 字段：原始收货人地址末 3 字（如「四川省 成都市」→「成都市」）
          city: r.city || (r.raw_province ? r.raw_province.slice(-3) : ''),
          // 兼容上一版字段：保留原始地址全文
          receiver_address: r.raw_province || '',
        };
      }
      merged[key].allocated += r.allocated;
      if (!merged[key].city && r.raw_province) merged[key].city = r.raw_province.slice(-3);
      if (!merged[key].receiver_address && r.raw_province) merged[key].receiver_address = r.raw_province;
      if (r.box_qty && !merged[key].box_qty) merged[key].box_qty = r.box_qty;
      if (r.goods_name && !merged[key].goods_name) merged[key].goods_name = r.goods_name;
    }

    cleanedRows = [];
    const noBox = [];
    for (const key in merged) {
      const m = merged[key];
      const gKey = norm(m.goods_code);
      const goods = goodsMap[gKey];
      if (goods) {
        m.box_qty = Number(goods.box_qty) || m.box_qty;
        if (!m.goods_name && goods.goods_name) m.goods_name = goods.goods_name;
      }
      if (!m.box_qty) {
        noBox.push(m.goods_code + '(' + m.location + ')');
      }
      m.whole_boxes = m.box_qty > 0 ? Math.floor(m.allocated / m.box_qty) : 0;
      m.partial_qty = m.box_qty > 0 ? m.allocated % m.box_qty : m.allocated;
      cleanedRows.push(m);
    }

    if (noBox.length) {
      warnings.push(noBox.length + ' 条记录无箱规（未匹配到货品资料），已视为拆零');
    }

    cleanedRows.sort((a, b) => {
      const d = naturalCompare(a.location, b.location);
      if (d) return d;
      return String(a.goods_code).localeCompare(String(b.goods_code));
    });
  }

  // ★★ 打印表头地址后缀（2026-12-01 三次修复·最强兜底）★★
  //   不再依赖清洗阶段传递的 city 字段——直接在打印渲染时现场抓取任意可用地址并 slice(-3)。
  //   数据源优先级：当前打印批次 rows → cleanedRows → rawRows → province 全局变量。
  //   字段优先级：city → receiver_address → raw_province → province → 中文地址列名。
  function titleAddressSuffix(rows, fallbackLabel) {
    const clean = (v) => String(v == null ? '' : v).trim();
    // 从一条记录里挖出任何可能是「地址/城市」的值
    const pickAddr = (r) => {
      if (!r || typeof r !== 'object') return '';
      const candidates = [
        r.city, r.receiver_address, r.raw_province, r.province,
        // 2026-12-01 补齐 Excel 真实表头名「收货人地址」，兼容旧会话里保留的原始列
        r['收货人地址'], r['收件人地址'], r['收货地址'], r['收件地址'], r.address, r.addr,
      ];
      for (const c of candidates) {
        const v = clean(c);
        if (v) return v;
      }
      return '';
    };
    const suffixOf = (addr) => {
      const v = clean(addr);
      if (!v) return '';
      return v.slice(-3); // ★ 用户明确要求 String.slice(-3)
    };
    // 1) 当前打印批次
    if (rows && rows.length) {
      for (const r of rows) {
        const addr = pickAddr(r);
        if (addr) { const s = suffixOf(addr); if (s) return s; }
      }
    }
    // 2) 全局清洗数据
    for (const r of (cleanedRows || [])) {
      const addr = pickAddr(r);
      if (addr) { const s = suffixOf(addr); if (s) return s; }
    }
    // 3) 全局原始数据
    for (const r of (rawRows || [])) {
      const addr = pickAddr(r);
      if (addr) { const s = suffixOf(addr); if (s) return s; }
    }
    // 4) province 全局变量兜底
    if (province) { const s = suffixOf(province); if (s) return s; }
    // 5) provinceLabel 兜底（归档打印时全局变量为空，标题左侧标签常是城市名）
    if (fallbackLabel) { const s = suffixOf(fallbackLabel); if (s) return s; }
    return '';
  }

  // ---------- 打印 ----------
  function buildPrintHtml(rows, pickType, provinceLabel, sheetNo, printTime) {
    // ★★ 排查日志：看清打印数据第一行到底有没有地址/city 字段
    console.log('[sima打印] 打印数据第一行:', rows && rows[0]);
    console.log('[sima打印] 打印行数:', rows && rows.length, 'pickType:', pickType, 'provinceLabel:', provinceLabel, 'sheetNo:', sheetNo);
    if (!rows.length) return '';
    // ★ 2026-12-01 用户要求：每页固定 40 行（硬上限），行高自适应，且页脚必须与表格同页
    //   上次页脚被挤到第二页的根因：算行高时漏算了每行 td 的上下边框(0.3mm×2=0.6mm)，
    //   40 行累计多出约 24mm，把页脚顶出去了。这次把「标题/汇总/表头/页脚 + 每行边框」全部计入预算。
    const PAGE_SIZE = 40;
    const AVAIL_BODY_MM = 279;   // A4 297mm − @page 上10mm − 下8mm
    const TITLE_MM = 13;         // .title：24px 字 + padding 2mm×2 + margin-bottom 2mm
    const HEADER_MM = 6;         // .header-row：12px 汇总行 + margin-bottom 2mm
    const THEAD_MM = 6;          // thead：height 5mm + 上下边框
    const FOOTER_MM = 9;         // .ftr：height 5mm + margin-top 3mm + 余量（页脚必须留在本页）
    const CELL_BORDER_MM = 0.6;  // 每行 td 上下边框各 0.3mm
    const SAFETY = 0.94;         // Chrome 打印 mm→物理像素膨胀的安全系数
    const FIXED_MM = TITLE_MM + HEADER_MM + THEAD_MM + FOOTER_MM;
    // 每行的「总占高」= (可用高度 - 固定占用) / 40 × 安全系数；行高(line-height)再扣掉边框
    const rowTotalMm = ((AVAIL_BODY_MM - FIXED_MM) / PAGE_SIZE) * SAFETY;
    const ROW_H_MM = Math.floor((rowTotalMm - CELL_BORDER_MM) * 1000) / 1000;
    const label = pickType === 'whole' ? '整箱拣货单' : '拆零拣货单';
    const addrSuffix = titleAddressSuffix(rows, provinceLabel);
    // ★★ 排查日志：后缀函数返回值 + 数据源快照
    console.log('[sima打印] 后缀返回值:', addrSuffix);
    console.log('[sima打印] 数据源快照 cleanedRows[0]:', cleanedRows && cleanedRows[0], 'rawRows[0]:', rawRows && rawRows[0], 'province:', province);
    const sumAllocated = rows.reduce((s, r) => s + r.allocated, 0);
    const sumBoxes = rows.reduce((s, r) => s + r.whole_boxes, 0);
    const sumPartial = rows.reduce((s, r) => s + r.partial_qty, 0);
    const sumRows = rows.length;

    const pages = [];
    for (let i = 0; i < rows.length; i += PAGE_SIZE) {
      pages.push(rows.slice(i, i + PAGE_SIZE));
    }

    let pagesHtml = '';
    for (let p = 0; p < pages.length; p++) {
      const pageRows = pages[p];
      // ★ 拣货库位、货物代码两列用 .em 类：字号加大(+2px)并加粗
      const heads = ['序号', '<span class="em">拣货库位</span>', '<span class="em">货物代码</span>'];
      if (pickType === 'whole') heads.push('分配数', '箱规', '整箱数量');
      else heads.push('箱规', '拆零数量');
      heads.push('拣货确认', '货品名称');

      let bodyHtml = '';
      for (let idx = 0; idx < pageRows.length; idx++) {
        const r = pageRows[idx];
        const stripeClass = idx % 2 === 0 ? '' : ' stripe';
        const cells = [
          (p * PAGE_SIZE + idx + 1),
          '<span class="em">' + esc(r.location) + '</span>',
          '<span class="em">' + esc(r.goods_code) + '</span>',
        ];
        if (pickType === 'whole') {
          cells.push(numText(r.allocated), numText(r.box_qty), numText(r.whole_boxes));
        } else {
          cells.push(numText(r.box_qty), numText(r.partial_qty));
        }
        cells.push('');
        cells.push(esc(r.goods_name));

        bodyHtml += '<tr class="' + stripeClass + '" style="height:' + ROW_H_MM + 'mm;line-height:' + ROW_H_MM + 'mm;">' +
          cells.map(c => '<td>' + c + '</td>').join('') +
          '</tr>';
      }

      pagesHtml += `
        <div class="page">
          <div class="title">${esc((provinceLabel && addrSuffix && String(provinceLabel).slice(-3) === addrSuffix) ? '' : (provinceLabel || ''))} ${label}${addrSuffix ? '（' + esc(addrSuffix) + '）' : ''}</div>
          <div class="header-row">
            <div class="hdr-summary">
              行数 <b>${sumRows}</b>　件数 <b>${numText(sumAllocated)}</b>
              ${pickType === 'whole' ? '　箱数 <b>' + numText(sumBoxes) + '</b>' : ''}
            </div>
            ${sheetNo ? '<div class="bc-text" style="font-size:12px;font-weight:700;">工单号：' + esc(sheetNo) + '</div>' : ''}
          </div>
          <table class="print-tbl">
            <thead><tr>${heads.map(h => '<th>' + h + '</th>').join('')}</tr></thead>
            <tbody>${bodyHtml}</tbody>
          </table>
          <div class="ftr">
            <span class="ftr-person">拣货人：</span>
            ${printTime ? '<span class="ftr-time">拣货时间：' + printTime + '</span>' : ''}
            <span class="ftr-page">第 ${p + 1} / ${pages.length} 页</span>
          </div>
        </div>`;
    }

    return `<!doctype html>
<html><head><meta charset="utf-8"><title>${label}</title>
<style>
  @page { size: A4 portrait; margin: 10mm 10mm 8mm 10mm; }
  html, body { margin: 0; padding: 0; font-family: "Microsoft YaHei", "SimSun", sans-serif; font-size: 10px; color:#000; }
  .page { page-break-after: always; padding: 0 4mm; box-sizing: border-box; }
  .page:last-child { page-break-after: auto; }
  .title { text-align: center; font-size: 24px; font-weight: 700; padding: 2mm 0; margin-bottom: 2mm; }
  .header-row { display: flex; justify-content: space-between; align-items: flex-start; margin-bottom: 2mm; gap: 4mm; }
  .hdr-summary { font-size: 12px; font-weight: 600; line-height: 1.6; }
  .hdr-summary b { color: #c00; }
  .print-tbl { width: 100%; border-collapse: collapse; font-size: 10px; }
  .print-tbl th, .print-tbl td { border: 0.3mm solid #000; padding: 0 1mm; text-align: center; vertical-align: middle; }
  .print-tbl th { font-weight: 700; background: #f0f0f0; height: 5mm; }
  /* 拣货库位、货物代码：字号加大 2px(10px→12px)并加粗 */
  .print-tbl .em { font-size: 12px; font-weight: 700; }
  .print-tbl tr.stripe td { background: #f3f6fb; print-color-adjust: exact; -webkit-print-color-adjust: exact; }
  .ftr { position: relative; height: 5mm; font-size: 11px; font-weight: 700; margin-top: 3mm; }
  .ftr-person { position: absolute; left: 0; }
  .ftr-time { position: absolute; left: 30%; transform: translateX(-50%); }
  .ftr-page { position: absolute; right: 0; }
</style>
</head><body>${pagesHtml}</body></html>`;
  }

  function doPrint(rows, pickType, provinceLabel, sheetNo) {
    if (!rows || !rows.length) { toast('没有可打印的数据', 'error'); return null; }
    const time = new Date();
    const p = (n) => String(n).padStart(2, '0');
    const printTime = time.getFullYear() + '-' + p(time.getMonth() + 1) + '-' + p(time.getDate()) + ' ' +
      p(time.getHours()) + ':' + p(time.getMinutes());
    const html = buildPrintHtml(rows, pickType, provinceLabel, sheetNo, printTime);

    let w = null;
    try { w = window.open('', '_blank', 'width:900,height:700'); } catch (e) { w = null; }
    if (w) {
      w.document.open();
      w.document.write(html);
      w.document.close();
      w.focus();
      setTimeout(() => { try { w.print(); } catch (e) {} }, 400);
      return w;
    }
    const iframe = document.createElement('iframe');
    iframe.style.display = 'none';
    document.body.appendChild(iframe);
    const idoc = iframe.contentDocument || iframe.contentWindow.document;
    idoc.open(); idoc.write(html); idoc.close();
    setTimeout(() => {
      try { iframe.contentWindow.focus(); iframe.contentWindow.print(); } catch (e) {}
      setTimeout(() => document.body.removeChild(iframe), 1000);
    }, 500);
    return iframe;
  }

  // ---------- 归档 ----------
  async function doArchive(rows, pickType, label) {
    if (!rows.length) { toast('没有可归档的数据', 'error'); return; }
    try {
      const archiveName = (province || '归档') + '_' + label + '_' + new Date().toISOString().slice(0, 10);
      const payload = {
        archive_name: archiveName,
        sheet_no: sheet_no,
        province: province,
        pick_type: pickType,
        rows: rows,
        total_count: rows.length,
      };
      const res = await API.post('/sima-jd/archives', payload);
      toast('已归档：' + archiveName, 'success');
      return res;
    } catch (e) { toast('归档失败：' + e.message, 'error'); return null; }
  }

  // ---------- 归档记录弹窗 ----------
  async function showArchives() {
    const res = await API.get('/sima-jd/archives');
    const list = (res && Array.isArray(res.data)) ? res.data : (Array.isArray(res) ? res : []);
    let html = '<div class="st-mdl-overlay" id="simaArcDlg">' +
      '<div class="st-mdl-dialog" style="width:800px;max-width:94vw;">' +
      '<div class="st-mdl-head"><b>📋 归档记录</b><span class="st-mdl-close">×</span></div>' +
      '<div class="st-mdl-body">' +
      (list.length ? '<table class="st-table"><thead><tr>' +
        '<th>归档ID</th><th>归档名称</th><th>工单号</th><th>城市</th><th>类型</th><th>行数</th><th>时间</th><th>操作</th>' +
        '</tr></thead><tbody>' +
        list.map(a => '<tr>' +
          '<td>' + a.archive_id + '</td>' +
          '<td>' + esc(a.archive_name) + '</td>' +
          '<td>' + esc(a.sheet_no) + '</td>' +
          '<td>' + esc(a.province) + '</td>' +
          '<td>' + (a.pick_type === 'whole' ? '整箱' : '拆零') + '</td>' +
          '<td>' + a.total_count + '</td>' +
          '<td>' + new Date(a.created_at).toLocaleString() + '</td>' +
          '<td class="act">' +
            '<button class="st-btn sm" data-act="view" data-id="' + a.archive_id + '">👁 查看</button> ' +
            '<button class="st-btn sm" data-act="print" data-id="' + a.archive_id + '">🖨 打印</button> ' +
            '<button class="st-btn sm" data-act="dl" data-id="' + a.archive_id + '">⬇ 导出</button> ' +
            (a.can_delete !== false ? '<button class="st-btn sm" data-act="del" data-id="' + a.archive_id + '">🗑 删除</button>' : '') +
          '</td>' +
          '</tr>').join('') +
        '</tbody></table>' : '<div style="text-align:center;color:#999;padding:32px;">暂无归档记录</div>') +
      '</div></div></div>';
    $body().insertAdjacentHTML('beforeend', html);
    const dlg = document.getElementById('simaArcDlg');
    dlg.querySelector('.st-mdl-close').onclick = () => dlg.remove();
    dlg.addEventListener('click', async (ev) => {
      const btn = ev.target.closest('[data-act]');
      if (!btn) return;
      const id = Number(btn.dataset.id);
      const act = btn.dataset.act;
      const detailRes = await API.get('/sima-jd/archives/' + id);
      const detail = (detailRes && detailRes.data) ? detailRes.data : detailRes;
      if (!detail) return;
      if (act === 'view') {
        const rows = detail.rows || detail.rows_json || [];
        let viewHtml = '<div style="max-height:50vh;overflow:auto;"><table class="st-table"><thead><tr>' +
          '<th>#</th><th>拣货库位</th><th>货物代码</th><th>货品名称</th><th>分配数</th><th>箱规</th><th>整箱</th><th>拆零</th>' +
          '</tr></thead><tbody>' +
          rows.map((r, idx) => '<tr>' +
            '<td>' + (idx + 1) + '</td>' +
            '<td>' + esc(r.location) + '</td>' +
            '<td>' + esc(r.goods_code) + '</td>' +
            '<td>' + esc(r.goods_name) + '</td>' +
            '<td>' + numText(r.allocated) + '</td>' +
            '<td>' + numText(r.box_qty) + '</td>' +
            '<td>' + numText(r.whole_boxes) + '</td>' +
            '<td>' + numText(r.partial_qty) + '</td>' +
            '</tr>').join('') +
          '</tbody></table></div>';
        showModalDetail('📄 ' + detail.archive_name, viewHtml);
      } else if (act === 'print') {
        doPrint(detail.rows || detail.rows_json || [], detail.pick_type, detail.province, detail.sheet_no);
      } else if (act === 'dl') {
        const rows = detail.rows || detail.rows_json || [];
        const ws = XLSX.utils.json_to_sheet(rows, { header: ['location', 'goods_code', 'goods_name', 'allocated', 'box_qty', 'whole_boxes', 'partial_qty'] });
        const wb = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(wb, ws, '拣货单');
        const ts = new Date();
        const p = (n) => String(n).padStart(2, '0');
        const fname = (detail.archive_name || 'archive') + '_' + ts.getFullYear() + p(ts.getMonth() + 1) + p(ts.getDate()) + '.xlsx';
        XLSX.writeFile(wb, fname);
        toast('已导出：' + fname, 'success');
      } else if (act === 'del') {
        // ★ 随机 4 位数字验证（防误触）：验证通过才删除归档
        const ok = window.ERP && ERP.promptNumericCode
          ? await ERP.promptNumericCode('删除归档 · 随机数字验证', '即将删除归档 #' + id + '，请输入下方随机验证码确认。')
          : confirm('确定删除归档 #' + id + ' 吗？');
        if (!ok) return;
        try {
          await API.del('/sima-jd/archives/' + id);
          toast('已删除', 'success');
          dlg.remove();
          showArchives();
        } catch (e) { toast('删除失败：' + e.message, 'error'); }
      }
    });
  }

  function showModalDetail(title, bodyHtml) {
    const dlg = document.createElement('div');
    dlg.className = 'st-mdl-overlay';
    dlg.innerHTML = '<div class="st-mdl-dialog" style="width:1100px;max-width:94vw;">' +
      '<div class="st-mdl-head"><b>' + esc(title) + '</b><span class="st-mdl-close">×</span></div>' +
      '<div class="st-mdl-body">' + bodyHtml + '</div></div>';
    $body().appendChild(dlg);
    dlg.querySelector('.st-mdl-close').onclick = () => dlg.remove();
  }

  // ---------- 货品资料弹窗 ----------
  let goodsKeyword = '';
  function renderGoodsDialog() {
    const dlg = document.getElementById('simaGoodsDlg');
    if (!dlg) return;
    const tbody = dlg.querySelector('#simaGoodsTbody');
    if (!tbody) return;
    const kw = goodsKeyword.trim();
    const filtered = kw ? goodsList.filter(g =>
      (g.goods_code && norm(g.goods_code).indexOf(norm(kw)) !== -1) ||
      (g.goods_name && norm(g.goods_name).indexOf(norm(kw)) !== -1)
    ) : goodsList;
    // 计算分页
    const total = filtered.length;
    const totalPages = Math.max(1, Math.ceil(total / goodsPageSize));
    if (goodsPage > totalPages) goodsPage = totalPages;
    const startIdx = (goodsPage - 1) * goodsPageSize;
    const pageData = filtered.slice(startIdx, startIdx + goodsPageSize);
    // 渲染表格
    const html = pageData.map((g, i) => {
      const codeAttr = esc(g.goods_code);
      return '<tr>' +
        '<td class="cd">' + codeAttr + '</td>' +
        '<td class="nm">' + esc(g.goods_name) + '</td>' +
        '<td class="bx">' + numText(g.box_qty) + '</td>' +
        '<td class="act">' +
          '<button class="st-btn sm" data-code="' + codeAttr + '" data-act="edit">✎ 编辑</button> ' +
          '<button class="st-btn sm" data-code="' + codeAttr + '" data-act="del">🗑</button>' +
        '</td>' +
        '</tr>';
    }).join('') || '<tr><td colspan="4" style="text-align:center;color:#999;padding:24px;">' +
      (kw ? '无匹配' : '暂无货品资料，点击上方 Excel 导入批量添加') + '</td></tr>';
    tbody.innerHTML = html;
    dlg.querySelector('#simaGoodsCount').textContent = '共 ' + total + ' 条';
    // 渲染分页控件（2026-11-29 分页标准化：统一公共分页组件）
    let pager = dlg.querySelector('#simaGoodsPager');
    if (!pager) {
      pager = document.createElement('div');
      pager.id = 'simaGoodsPager';
      pager.style.cssText = 'display:flex;align-items:center;gap:6px;padding:8px 10px;background:#fafbfc;border-top:1px solid #eee;flex:0 0 auto;';
      dlg.querySelector('.st-mdl-body').appendChild(pager);
    }
    ERP.renderPagination(pager, {
      page: goodsPage, pages: totalPages, total, pageSize: goodsPageSize,
      onChange: (p, size) => { goodsPage = p; if (size !== goodsPageSize) { goodsPageSize = size; goodsPage = 1; } renderGoodsDialog(); },
    });
  }

  async function openGoodsDialog() {
    // 没加载过 → 等加载；已加载过 → 立即返回（不重复发请求）
    if (!goodsLoaded) {
      try { await loadGoods(); } catch (e) {}
    }
    let dlg = document.getElementById('simaGoodsDlg');
    if (!dlg) {
      const html = goodsDialogHtml();
      $body().insertAdjacentHTML('beforeend', html);
      dlg = document.getElementById('simaGoodsDlg');
      if (!dlg) { console.error('[sima] ❌ insert 后 getElementById 找不到 simaGoodsDlg！'); return; }
      bindGoodsDialog(dlg);
    }
    renderGoodsDialog();
  }
  function goodsDialogHtml() {
    return `
      <div class="st-mdl-overlay" id="simaGoodsDlg">
        <div class="st-mdl-dialog" style="width:1100px;max-width:94vw;">
          <div class="st-mdl-head"><b>📑 货品资料</b><span class="st-mdl-close">×</span></div>
          <div class="st-mdl-body" style="display:flex;flex-direction:column;gap:10px;max-height:66vh;">
            <div style="display:flex;gap:8px;align-items:center;background:#f5f7fa;padding:8px 10px;border-radius:4px;">
              <input id="simaGoodsKw" placeholder="搜索货物代码或中文名称..." style="flex:1;padding:6px 10px;border:1px solid #ddd;border-radius:4px;min-width:220px;" value="">
              <button id="simaGoodsSearch" class="st-btn sm">🔍 查询</button>
              <span id="simaGoodsCount" style="margin-left:auto;font-size:12px;color:#666;"></span>
            </div>
            <div style="display:flex;gap:8px;align-items:center;">
              <input id="simaGoodsFile" type="file" accept=".xlsx,.xls" style="display:none">
              <button id="simaGoodsImport" class="st-btn">📥 Excel 批量导入</button>
              <button id="simaGoodsExport" class="st-btn">📤 导出 Excel</button>
              <button id="simaGoodsRefresh" class="st-btn ghost">🔄 刷新</button>
            </div>
            <div style="padding:0;margin:0;flex:1 1 auto;overflow:auto;border:1px solid #eee;border-radius:4px;">
              <table class="st-table" style="table-layout:fixed;width:100%;margin:0;">
                <thead style="position:sticky;top:0;z-index:2;">
                  <tr>
                    <th style="width:18%;">货物代码</th>
                    <th style="width:48%;">中文名称</th>
                    <th style="width:14%;">箱规</th>
                    <th style="width:20%;">操作</th>
                  </tr>
                </thead>
                <tbody id="simaGoodsTbody"></tbody>
              </table>
            </div>
            <div style="display:flex;gap:8px;align-items:center;background:#f8f9fb;padding:8px 10px;border-radius:4px;">
              <input id="simaNewCode" placeholder="货物代码" style="padding:6px 10px;border:1px solid #ddd;border-radius:4px;width:160px;">
              <input id="simaNewName" placeholder="中文名称" style="flex:1;padding:6px 10px;border:1px solid #ddd;border-radius:4px;">
              <input id="simaNewBox" placeholder="箱规" style="padding:6px 10px;border:1px solid #ddd;border-radius:4px;width:100px;">
              <button id="simaNewSave" class="st-btn primary">＋ 新增</button>
            </div>
          </div>
        </div>
      </div>`;
  }
  function bindGoodsDialog(dlg) {
    dlg.querySelector('.st-mdl-close').onclick = () => dlg.remove();
    const kwInput = dlg.querySelector('#simaGoodsKw');
    const searchBtn = dlg.querySelector('#simaGoodsSearch');
    const refreshBtn = dlg.querySelector('#simaGoodsRefresh');
    const importBtn = dlg.querySelector('#simaGoodsImport');
    const exportBtn = dlg.querySelector('#simaGoodsExport');
    const fileInput = dlg.querySelector('#simaGoodsFile');
    const tbody = dlg.querySelector('#simaGoodsTbody');
    const newCode = dlg.querySelector('#simaNewCode');
    const newName = dlg.querySelector('#simaNewName');
    const newBox = dlg.querySelector('#simaNewBox');
    const newSave = dlg.querySelector('#simaNewSave');

    searchBtn.onclick = () => { goodsKeyword = kwInput.value; goodsPage = 1; renderGoodsDialog(); };
    kwInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') { goodsKeyword = kwInput.value; goodsPage = 1; renderGoodsDialog(); } });
    refreshBtn.onclick = async () => { await loadGoods(); goodsPage = 1; renderGoodsDialog(); toast('已刷新，共 ' + goodsList.length + ' 条', 'success'); };
    importBtn.onclick = () => fileInput.click();
    exportBtn.onclick = async () => {
      try {
        await ERP.ensureXlsx();
        const kw = goodsKeyword.trim();
        const data = kw ? goodsList.filter(g =>
          (g.goods_code && norm(g.goods_code).indexOf(norm(kw)) !== -1) ||
          (g.goods_name && norm(g.goods_name).indexOf(norm(kw)) !== -1)
        ) : goodsList;
        const rows = data.map(g => ({ '货物代码': g.goods_code || '', '中文名称': g.goods_name || '', '箱规': g.box_qty || 0 }));
        const ws = XLSX.utils.json_to_sheet(rows);
        ws['!cols'] = [{ wch: 16 }, { wch: 36 }, { wch: 10 }];
        const wb = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(wb, ws, '货品资料');
        const now = new Date();
        const ts = now.getFullYear().toString().slice(2) + String(now.getMonth()+1).padStart(2,'0') + String(now.getDate()).padStart(2,'0') + String(now.getHours()).padStart(2,'0') + String(now.getMinutes()).padStart(2,'0');
        XLSX.writeFile(wb, '西玛京东单-货品资料-' + ts + '.xlsx');
        toast('已导出 ' + rows.length + ' 条到 Excel', 'success');
      } catch (err) { toast('导出失败：' + err.message, 'error'); }
    };
    fileInput.onchange = async (e) => {
      const file = e.target.files[0];
      if (!file) return;
      try {
        const formData = new FormData();
        formData.append('file', file);
        const res = await API.upload('/sima-jd/goods/import', formData);
        await loadGoods();
        renderGoodsDialog();
        toast('导入成功：' + (res.imported || 0) + ' 新增，' + (res.updated || 0) + ' 更新', 'success');
      } catch (err) { toast('导入失败：' + err.message, 'error'); }
      fileInput.value = '';
    };
    newSave.onclick = async () => {
      const code = String(newCode.value || '').trim();
      const name = String(newName.value || '').trim();
      const box = toNum(newBox.value);
      if (!code) { toast('请填写货物代码', 'error'); return; }
      try {
        await API.post('/sima-jd/goods', { goods_code: code, goods_name: name, box_qty: box });
        await loadGoods(); renderGoodsDialog();
        newCode.value = ''; newName.value = ''; newBox.value = '';
        toast('已新增：' + code, 'success');
      } catch (e) { toast('新增失败：' + e.message, 'error'); }
    };
    [newCode, newName, newBox].forEach(el => el.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') newSave.click();
    }));
    tbody.addEventListener('click', async (ev) => {
      const btn = ev.target.closest('[data-code]');
      if (!btn) return;
      const act = btn.dataset.act;
      const code = btn.dataset.code;
      const g = goodsList.find(x => String(x.goods_code) === String(code));
      if (!g) { toast('货物资料已刷新，请重试', 'error'); return; }
      if (act === 'edit') {
        showGoodsEditor(g, () => { loadGoods(); renderGoodsDialog(); });
      } else if (act === 'del') {
        if (!confirm('确定删除货物代码 ' + code + ' 吗？')) return;
        try {
          await API.del('/sima-jd/goods/' + encodeURIComponent(code));
          await loadGoods();
          renderGoodsDialog();
          toast('已删除：' + code, 'success');
        } catch (e) { toast('删除失败：' + e.message, 'error'); }
      }
    });
  }
  function showGoodsEditor(goods, onSave) {
    const dlg = document.createElement('div');
    dlg.className = 'st-mdl-overlay';
    dlg.innerHTML =
      '<div class="st-mdl-dialog" style="width:420px;">' +
      '<div class="st-mdl-head"><b>✎ 编辑货品资料</b><span class="st-mdl-close">×</span></div>' +
      '<div class="st-mdl-body">' +
      '<label style="display:block;margin-bottom:8px;font-size:13px;">货物代码 <input id="simaEditCode" style="width:100%;padding:6px 10px;border:1px solid #ddd;border-radius:4px;" value="' + esc(goods.goods_code) + '" disabled></label>' +
      '<label style="display:block;margin-bottom:8px;font-size:13px;">中文名称 <input id="simaEditName" style="width:100%;padding:6px 10px;border:1px solid #ddd;border-radius:4px;" value="' + esc(goods.goods_name || '') + '"></label>' +
      '<label style="display:block;margin-bottom:8px;font-size:13px;">箱规 <input id="simaEditBox" type="number" style="width:100%;padding:6px 10px;border:1px solid #ddd;border-radius:4px;" value="' + numText(goods.box_qty) + '"></label>' +
      '</div>' +
      '<div class="st-mdl-foot" style="padding:10px 16px;border-top:1px solid #eee;text-align:right;">' +
      '<button id="simaEditCancel" class="st-btn ghost" style="margin-right:8px;">取消</button>' +
      '<button id="simaEditSave" class="st-btn primary">保存</button>' +
      '</div></div>';
    $body().appendChild(dlg);
    dlg.querySelector('.st-mdl-close').onclick = dlg.querySelector('#simaEditCancel').onclick = () => dlg.remove();
    dlg.querySelector('#simaEditSave').onclick = async () => {
      const name = String(dlg.querySelector('#simaEditName').value || '').trim();
      const box = toNum(dlg.querySelector('#simaEditBox').value);
      try {
        await API.post('/sima-jd/goods', { goods_code: goods.goods_code, goods_name: name, box_qty: box });
        toast('已保存', 'success');
        dlg.remove();
        if (onSave) onSave();
      } catch (e) { toast('保存失败：' + e.message, 'error'); }
    };
  }

  // ---------- 主界面 ----------
  function pageHtml() {
    const s = summary();
    return `
      <div class="st-page">
        <div class="st-toolbar">
          <button id="simaImport" class="st-btn primary" type="button">⬆ 导入 Excel</button>
          <input id="simaFile" type="file" accept=".xlsx,.xls" style="display:none">
          <button id="simaPrint" class="st-btn success" type="button">🖨 打印</button>
          <button id="simaClear" class="st-btn ghost" type="button">🗑 清空</button>
          <button id="simaArchive" class="st-btn warning" type="button">📦 归档</button>
          <button id="simaArchiveBtn" class="st-btn ghost" type="button">📋 归档记录</button>
          <div style="flex:1"></div>
          <button id="simaGoodsBtn" class="st-btn ghost" type="button">📑 货品资料</button>
        </div>

        <div class="st-filter">
          <label class="st-ck"><input type="radio" name="simaFilter" value="whole"${filterType === 'whole' ? ' checked' : ''}> 整箱（整箱数≠0）</label>
          <label class="st-ck"><input type="radio" name="simaFilter" value="partial"${filterType === 'partial' ? ' checked' : ''}> 拆零（拆零数≠0）</label>
          <label class="st-ck"><input type="radio" name="simaFilter" value="both"${filterType === 'both' ? ' checked' : ''}> 全部</label>
          ${province ? '<span class="st-tag">📍 ' + esc(province) + '</span>' : ''}
          ${sheet_no ? '<span class="st-tag">📋 ' + esc(sheet_no) + '</span>' : ''}
          ${importPct > 0 && importPct < 100 ? '<span class="st-tag">处理中 ' + importPct + '%</span>' : ''}
        </div>

        ${warnings.length ? '<div class="st-warn">' + warnings.map((w) => '⚠ ' + esc(w)).join('<br>') + '</div>' : ''}

        <div class="st-stat">
          当前筛选「<b>${s.filterLabel}</b>」 共 <b>${s.rows}</b> 行　<b>分配合计 ${numText(s.sumAllocated)} 件</b>
        </div>

        <div class="st-table-wrap">
          <table class="st-table" id="simaTable">
            <thead>
              <tr>
                <th>#</th>
                <th>拣货库位</th>
                <th>货物代码</th>
                <th>货品名称</th>
                <th>分配数</th>
                <th>箱规</th>
                <th>整箱数</th>
                <th>拆零数</th>
              </tr>
            </thead>
            <tbody>
              ${filteredRows().length ? filteredRows().map((r, idx) =>
                '<tr>' +
                '<td>' + (idx + 1) + '</td>' +
                '<td>' + esc(r.location) + '</td>' +
                '<td>' + esc(r.goods_code) + '</td>' +
                '<td class="nm">' + esc(r.goods_name) + '</td>' +
                '<td>' + esc(numText(r.allocated)) + '</td>' +
                '<td>' + esc(numText(r.box_qty)) + '</td>' +
                '<td>' + esc(numText(r.whole_boxes)) + '</td>' +
                '<td>' + esc(numText(r.partial_qty)) + '</td>' +
                '</tr>'
              ).join('') : '<tr><td colspan="8" style="text-align:center;padding:32px;color:#999;">' +
                (rawRows.length ? '当前筛选下无数据' : '尚未导入 Excel，请点击左上「⬆ 导入 Excel」按钮') +
              '</td></tr>'}
            </tbody>
          </table>
        </div>
      </div>`;
  }

  function render() {
    if (!host) return;
    host.innerHTML = pageHtml();
    bindMain();
  }

  function bindMain() {
    document.querySelectorAll('input[name="simaFilter"]').forEach(el => {
      el.addEventListener('change', () => { filterType = el.value; saveSession(); render(); });
    });
    const importBtn = document.getElementById('simaImport');
    const fileInput = document.getElementById('simaFile');
    importBtn.onclick = () => fileInput.click();
    fileInput.onchange = (e) => {
      const file = e.target.files[0];
      if (file) { importExcel(file); }
      fileInput.value = '';
    };
    document.getElementById('simaPrint').onclick = doPrintMain;
    document.getElementById('simaClear').onclick = async () => {
      // ★ 随机4位数字验证（防误触）：验证通过才清空
      const ok = window.ERP && ERP.promptNumericCode
        ? await ERP.promptNumericCode('清空当前数据 · 随机数字验证', '确定清空当前导入的数据吗？请输入下方随机验证码确认。')
        : confirm('确定清空当前数据吗？');
      if (!ok) return;
      rawRows = []; cleanedRows = []; province = ''; sheet_no = '';
      warnings = []; filterType = 'whole';
      clearSessionStorage(); render();
      toast('已清空', 'success');
    };
    document.getElementById('simaArchive').onclick = doArchiveMain;
    document.getElementById('simaArchiveBtn').onclick = showArchives;
    document.getElementById('simaGoodsBtn').onclick = openGoodsDialog;
    bindTableSelection();
  }

  // 数据预览表：点单元格整行选中、点表头整列选中（再次点击同一行/列取消）
  function bindTableSelection() {
    const table = document.getElementById('simaTable');
    if (!table) return;
    const clearSel = () => table.querySelectorAll('.st-sel, .st-row-sel').forEach((el) => el.classList.remove('st-sel', 'st-row-sel'));
    table.addEventListener('click', (ev) => {
      const th = ev.target.closest('thead th');
      if (th && table.contains(th)) {
        const idx = Array.prototype.indexOf.call(th.parentNode.children, th);
        const already = th.classList.contains('st-sel');
        clearSel();
        if (!already) {
          th.classList.add('st-sel');
          table.querySelectorAll('tbody tr').forEach((tr) => {
            const td = tr.children[idx];
            if (td) td.classList.add('st-sel');
          });
        }
        return;
      }
      const td = ev.target.closest('tbody td');
      if (td && table.contains(td)) {
        const tr = td.parentNode;
        const already = tr.classList.contains('st-row-sel');
        clearSel();
        table.querySelectorAll('tbody tr').forEach((x) => x.classList.remove('st-row-sel'));
        if (!already) {
          tr.classList.add('st-row-sel');
          Array.prototype.forEach.call(tr.children, (c) => c.classList.add('st-sel'));
        }
      }
    });
  }

  function doPrintMain() {
    const rows = filteredRows();
    if (!rows.length) { toast('当前筛选下没有数据可打印', 'error'); return; }
    const hasWhole = rows.some(r => r.whole_boxes !== 0);
    const hasPartial = rows.some(r => r.partial_qty !== 0);
    if (filterType === 'whole') {
      doPrint(rows, 'whole', province, sheet_no);
    } else if (filterType === 'partial') {
      doPrint(rows, 'partial', province, sheet_no);
    } else if (hasWhole && hasPartial) {
      const wh = rows.filter(r => r.whole_boxes !== 0);
      const pt = rows.filter(r => r.partial_qty !== 0);
      if (wh.length) doPrint(wh, 'whole', province, sheet_no);
      if (pt.length) setTimeout(() => doPrint(pt, 'partial', province, sheet_no), 600);
    } else if (hasWhole) {
      doPrint(rows, 'whole', province, sheet_no);
    } else {
      doPrint(rows, 'partial', province, sheet_no);
    }
  }

  async function doArchiveMain() {
    const rows = filteredRows();
    if (!rows.length) { toast('当前筛选下没有数据可归档', 'error'); return; }
    const hasWhole = rows.some(r => r.whole_boxes !== 0);
    const hasPartial = rows.some(r => r.partial_qty !== 0);
    if (filterType === 'whole') {
      await doArchive(rows, 'whole', '整箱');
    } else if (filterType === 'partial') {
      await doArchive(rows, 'partial', '拆零');
    } else {
      const wh = rows.filter(r => r.whole_boxes !== 0);
      const pt = rows.filter(r => r.partial_qty !== 0);
      if (wh.length) await doArchive(wh, 'whole', '整箱');
      if (pt.length) await doArchive(pt, 'partial', '拆零');
    }
  }

  // ---------- 入口 ----------
  const API = window.API;
  const ERP = window.ERP;
  let host = null;

  function $(sel) { return host ? host.querySelector(sel) : document.querySelector(sel); }
  // 弹窗/iframe 等需要挂到 document.body，不能走 host 作用域
  function $body() { return document.body; }

  // ★ tabs._view() 调用 fn(el) —— 必须直接返回函数，不是对象
  function mount(pageHost) {
    host = pageHost;
    loadGoods().catch(() => {});
    loadSession();
    render();
  }

  window.ERP_PAGES = window.ERP_PAGES || {};
  window.ERP_PAGES[PAGE] = mount;
})();
