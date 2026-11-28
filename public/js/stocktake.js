// 盘点单（顶级直达主菜单）：导入 Excel → 数据清洗（透视表 9 列）→ 三大类型筛选 →
// 按库位升序 → A4 排版打印（页眉：货主名称居中/打印时间右/库位用途左；页脚 第X页共X页；
// 表头含 实盘数/差异 空白供手写；每页行数可设置）→ 归档（查看/再次打印/删除）。
// 纯逻辑函数挂 window.ERP_STOCKTAKE，便于 Node/vm 静态单测（无 DOM 依赖）。
(function () {
  const PAGE = 'stocktake';
  const PAGE_WDT = 'stocktake_wdt';
  const DETAIL_PAGE = 'stocktake_detail';
  const ARCHIVE_PAGE = 'stocktake_archive'; // ★ 2026-11-28：「盘点结果录入」页（返回目标）
  const API_BASE = '/stocktakes';

  // ★ 2026-11-26：两个盘点单入口（百世WMS / 旺店通WMS）共用 stocktake.js，用当前 pageId 区分归档 source
  function sourceOf(pageId) { return pageId === PAGE_WDT ? 'wdt' : 'bests'; }
  function sourceLabelOf(pageId) { return pageId === PAGE_WDT ? '旺店通WMS' : '百世WMS'; }
  // ★ 2026-11-27 修复：source 直接绑定到 createPage 实例，不再依赖全局 __ERP_CURRENT_PAGE__ 时序
  //   （旧实现靠 mount 时读全局 currentPageId，软关闭重开/detail 详情复用会读到 stale 值→旺店通存成 bests）
  const SOURCE_BESTS = 'bests';
  const SOURCE_WDT = 'wdt';

  // 清洗后的标准字段（透视表 9 列）
  const COLUMNS = [
    { key: 'owner',       label: '货主名称', aliases: ['货主名称', '货主', '客户名称', '客户', '使用方', '货主名', '货主单位'] },
    { key: 'goods_code',  label: '货物代码', aliases: ['货物代码', '商品代码', '商品编码', '货物编码', '物料代码', '物料编码', '货号', '商品编号', 'sku', 'sku编码'] },
    { key: 'goods_barcode', label: '货物条码', aliases: ['货物条码', '商品条码', '货物条形码', '商品条形码', '条码', '条形码', '条码号', '包装条码', 'ean', 'ean码'] },
    { key: 'goods_name',  label: '货物名称', aliases: ['货物名称', '商品名称', '品名', '物料名称', '产品名称', '商品名'] },
    { key: 'location',    label: '库位',     aliases: ['库位', '库位号', '仓位', '储位', '库位编码', '仓位号', '储位号', '位置'] },
    { key: 'purpose',     label: '库位用途', aliases: ['库位用途', '用途', '库位类型', '仓位用途', '存储类型', '库位属性'] },
    { key: 'stock_qty',   label: '库存数量', aliases: ['库存数量', '库存', '库存数', '账面数量', '现有库存', '在库数量', '库存量'] },
    { key: 'avail_qty',   label: '可用包装数量', aliases: ['可用包装数量', '可用数量', '可用库存', '可用数', '可用', '可用量'] },
    { key: 'prod_date',   label: '生产日期', aliases: ['生产日期', '生产日', '生产时间', '生产批号日期', '批次日期'] },
    { key: 'expire_date', label: '失效日期', aliases: ['失效日期', '过期日期', '有效期至', '失效日', '到期日期', '保质期至', '有效期'] },
    // ★ 保质期 + 保质期单位：两列合并为一个单元格显示（如「10月」）
    { key: 'shelf_life',  label: '保质期', aliases: ['保质期', '保质期（数字）', '保质期数值', 'shelflife'] },
    { key: 'shelf_unit',  label: '保质期单位', aliases: ['保质期单位', '保质期单位（月/天）', '保质期单位(月/天)', '有效期单位'] },
  ];

  // 可选字段：整列缺失/全空时打印不展示该列（其余为关键列，必须匹配）
  // ★ 2026-11-25：shelf_life 加入——生产/失效/保质期三者各自有数据才打印该列
  const OPTIONAL_KEYS = ['prod_date', 'expire_date', 'shelf_life'];

  // ★ 盘点方式：location=库位盘点（默认，现状全功能）/ goods=货品盘点（忽略库位维度）
  const MODE_LOCATION = 'location';
  const MODE_GOODS = 'goods';

  const TYPE_PICK = '拣选库位';
  const TYPE_STORE = '存储库位';
  const TYPE_OTHER = '其他库位';
  const TYPES = [TYPE_PICK, TYPE_STORE, TYPE_OTHER];
  // ★ 每张 A4 固定 50 行（行高压到 18px 以适配），不再提供「每页行数」设置
  const ROWS_PER_PAGE = 50;
  // 通道打印：前缀分析不出来的库位统一归入「未知」选项（与真实通道值不冲突）
  const UNKNOWN_AISLE = '未知';
  // ★ 层高：6 层及 6 层以上（含偶发的 7/8 层）统一归入「6层及以上」= 值 6
  const LEVEL_CAP = 6;

  // ★ 2026-11-27 旺店通WMS 专属口径：仅 stocktake_wdt 实例生效，百世WMS 逻辑完全不变。
  //   字段对应：库位→货位 / 代码→商家编码 / 库存数量→库存 / 可用库存数量→可发库存 /
  //             库位用途→货区类型；拣货区→拣货库位、存储区/暂存区→存储库位、空→未知；新增「是否正品」。
  const PROFILE_BESTS = 'bests';
  const PROFILE_WDT = 'wdt';
  const TYPE_PICK_WDT = '拣货库位';
  const TYPE_UNKNOWN_WDT = '未知';
  const TYPES_WDT = [TYPE_PICK_WDT, TYPE_STORE, TYPE_UNKNOWN_WDT];
  const WDT_LABELS = {
    location: '货位', goods_code: '商家编码', stock_qty: '库存',
    avail_qty: '可发库存', purpose: '货区类型',
  };
  const WDT_ALIASES = {
    location: ['货位'],
    goods_code: ['商家编码'],
    stock_qty: ['库存'],
    avail_qty: ['可发库存'],
    purpose: ['货区类型'],
  };
  const WDT_COLUMNS = COLUMNS.map((c) => ({
    ...c,
    label: WDT_LABELS[c.key] || c.label,
    aliases: WDT_ALIASES[c.key]
      ? WDT_ALIASES[c.key].concat(c.aliases.filter((a) => WDT_ALIASES[c.key].indexOf(a) < 0))
      : c.aliases,
  })).concat([
    { key: 'is_genuine', label: '是否正品', aliases: ['是否正品', '正品', '正品标识'] },
  ]);
  function isWdt(profile) { return profile === PROFILE_WDT; }
  function columnsOf(profile) { return isWdt(profile) ? WDT_COLUMNS : COLUMNS; }
  function typesOf(profile) { return isWdt(profile) ? TYPES_WDT : TYPES; }
  // ★ 2026-11-27 旺店通口径：0000-00-00 属无效零日期，一律视为空（生产/失效/保质期不打印）。
  //   百世（profile 非 wdt）保持原样，零日期照旧显示/打印。
  const ZERO_DATE_RE = /^0{4}[-/]0{1,2}[-/]0{1,2}$/;
  function isZeroDate(v) {
    if (v == null) return false;
    if (v instanceof Date) return false;
    return ZERO_DATE_RE.test(String(v).trim());
  }
  // ★ 2026-11-27：旺店通导出数据常带 Excel 错误值（#N/A / #NA / #REF! / #VALUE! / #DIV/0! 等），
  //   清洗时统一抹成空串；百世 profile 不做处理（保持原样）。
  const ERR_VALUE_RE = /^#(n\/a|na|ref|value|div\/0|name|num|null|spill|calc|getting.data)(!|\?)?$/i;
  function isErrValue(v) {
    if (v == null || v instanceof Date) return false;
    return ERR_VALUE_RE.test(String(v).trim());
  }
  function cleanCellText(v, profile) {
    if (isWdt(profile) && isErrValue(v)) return '';
    return cellText(v);
  }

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
  // ★ 2026-11-27：录入状态 → 徽章（红/黄/绿）
  function statusBadge(s) {
    if (s === 'complete') return '<span class="st-status st-status-ok">全部录入</span>';
    if (s === 'partial') return '<span class="st-status st-status-warn">部分录入</span>';
    return '<span class="st-status st-status-err">未录入</span>';
  }
  function norm(v) { return String(v == null ? '' : v).replace(/\s+/g, '').toLowerCase(); }

  // 日期 → 严格 YYYY-MM-DD（去时分秒；兼容中文日期、ISO、Excel Date 对象）
  // profile='wdt' 时，0000-00-00 视为无效日期 → 返回空串
  function dateOnly(v, profile) {
    if (v == null) return '';
    if (isWdt(profile) && (isZeroDate(v) || isErrValue(v))) return '';
    if (v instanceof Date) {
      if (isNaN(v.getTime())) return '';
      const p = (x) => String(x).padStart(2, '0');
      return v.getFullYear() + '-' + p(v.getMonth() + 1) + '-' + p(v.getDate());
    }
    const s = String(v).trim();
    if (!s) return '';
    const p = (x) => String(Number(x)).padStart(2, '0');
    // 2026-01-01 / 2026/1/1 / 2026.3.4 / 2026-01-01 12:30:45 / ISO ...T...Z
    let m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/);
    if (m) return m[1] + '-' + p(m[2]) + '-' + p(m[3]);
    // 中文日期：2026年1月1日 / 2026年01月01日
    m = s.match(/^(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日?/);
    if (m) return m[1] + '-' + p(m[2]) + '-' + p(m[3]);
    // 已是 YYYY-MM-DD 但带多余空格
    m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
    if (m) return m[1] + '-' + p(m[2]) + '-' + p(m[3]);
    return s; // 无法识别的原样保留（如说明文字）
  }

  function cellText(v) {
    if (v == null) return '';
    if (v instanceof Date) {
      const p = (x) => String(x).padStart(2, '0');
      return v.getFullYear() + '-' + p(v.getMonth() + 1) + '-' + p(v.getDate());
    }
    return String(v).trim();
  }

  // 日期字段专用：仅保留年月日（需求5）；旺店通 profile 下 0000-00-00 → 空
  function dateCellText(v, profile) { return dateOnly(v, profile); }

  // ★ 保质期：数值 + 单位合并为一个单元格（如 10 + 月 = 「10月」）；
  //   单位若已含在数值里（如「10月」）则不重复拼接。
  function shelfLifeText(r) {
    if (!r) return '';
    const v = cellText(r.shelf_life);
    const u = cellText(r.shelf_unit);
    if (!v && !u) return '';
    if (!u) return v;
    if (!v) return u;
    return v + u.replace(/^[\s]/, ''); // 数值在前，单位紧随（10 + 月 → 10月）
  }

  // ★ 2026-11-28：录入时「生产日期/失效日期/保质期」可编辑修改。
  //   修改值存 r.date_edits（原身份字段 prod_date/expire_date 保留，供行指纹匹配）。
  //   以下函数返回「有效值」：有修改用修改值，否则用原始值。
  function effDateText(r, field, profile) {
    const e = r && r.date_edits;
    if (e && Object.prototype.hasOwnProperty.call(e, field) && e[field] != null && String(e[field]).trim() !== '') {
      return dateOnly(e[field], profile);
    }
    return dateCellText(r ? r[field] : '', profile);
  }
  function effShelfText(r) {
    const e = r && r.date_edits;
    if (e && Object.prototype.hasOwnProperty.call(e, 'shelf') && e.shelf != null && String(e.shelf).trim() !== '') {
      return String(e.shelf).trim();
    }
    return shelfLifeText(r);
  }
  // 备注：列出被修改字段的「原数据」（与后端 dateEditRemark 同口径）
  function dateEditNote(r, profile) {
    const e = (r && r.date_edits) || {};
    const parts = [];
    const add = (label, orig, now) => {
      const o = String(orig == null ? '' : orig).trim();
      const n = String(now == null ? '' : now).trim();
      if (n && n !== o) parts.push('原' + label + '：' + (o || '空'));
    };
    add('生产日期', dateCellText(r && r.prod_date, profile), e.prod_date);
    add('失效日期', dateCellText(r && r.expire_date, profile), e.expire_date);
    add('保质期', shelfLifeText(r), e.shelf);
    return parts.join('；');
  }

  // 计算打印/预览时三个可选日期列是否展示。
  // ★ 保质期依赖日期：生产日期与失效日期都没有时，即便有保质期也不展示该列。
  // ★ 旺店通 profile：0000-00-00 视为无日期；两日期都无效/为空 → 生产/失效/保质期三列都不展示。
  function computeOptional(rows, profile) {
    const list = Array.isArray(rows) ? rows : [];
    const dt = (v) => dateCellText(v, profile);
    const hasProd = list.some((r) => !!dt(r.prod_date));
    const hasExp = list.some((r) => !!dt(r.expire_date));
    const hasShelf = list.some((r) => !!shelfLifeText(r));
    return {
      prod_date: hasProd,
      expire_date: hasExp,
      shelf_life: (hasProd || hasExp) && hasShelf,
    };
  }

  // 数量字符串 → 数字（兼容千分位逗号 / 空白 / 小数）
  function toNum(v) {
    const n = Number(String(v == null ? '' : v).replace(/,/g, '').trim());
    return isFinite(n) ? n : 0;
  }
  // 数字 → 展示字符串（整数不带小数点）
  function numText(n) {
    const x = Number(n) || 0;
    return Number.isInteger(x) ? String(x) : String(Math.round(x * 1000) / 1000);
  }

  // ★ 2026-11-28：数量校验（非负整数，空=未录入放行）——与后端 utils/quantity 同口径
  function isNonNegIntText(v) {
    if (v == null) return false;
    const s = String(v).trim();
    return /^\d+$/.test(s); // 纯数字串：拒绝负数、小数点、千分位、科学计数
  }
  function qtyError(v, label, opts) {
    const name = label || '实盘数量';
    if (v == null || String(v).trim() === '') return (opts && opts.allowBlank) ? '' : (name + '不能为空');
    if (!isNonNegIntText(v)) return name + '必须为非负整数（不能为负数，不能有小数点）';
    return '';
  }

  // ★ 2026-11-28：日期规范化（/ . 中文年月日 → -）+ 合法性校验（与后端 utils/date 同口径）
  // ★ 第四批：单一来源委托 window.ERP（core.js），保留等价 fallback 以兼容 Node vm 测试桩。
  function normalizeDateInput(v) {
    if (typeof window !== 'undefined' && window.ERP && typeof window.ERP.normalizeYMD === 'function') return window.ERP.normalizeYMD(v);
    if (v == null) return '';
    let s = String(v).trim();
    if (!s) return '';
    s = s.replace(/[T\s].*$/, '');
    const m = s.match(/^(\d{4})\s*[年\-\/.]\s*(\d{1,2})\s*[月\-\/.]\s*(\d{1,2})\s*日?$/);
    if (m) return m[1] + '-' + String(m[2]).padStart(2, '0') + '-' + String(m[3]).padStart(2, '0');
    return s.replace(/[\/.]/g, '-');
  }
  function isValidYMD(s) {
    if (typeof window !== 'undefined' && window.ERP && typeof window.ERP.isValidYMD === 'function') return window.ERP.isValidYMD(s);
    if (s == null || s === '') return false;
    const str = String(s).trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(str)) return false;
    const y = Number(str.slice(0, 4)), mo = Number(str.slice(5, 7)), d = Number(str.slice(8, 10));
    if (mo < 1 || mo > 12 || d < 1 || d > 31) return false;
    const dt = new Date(y, mo - 1, d);
    return dt.getFullYear() === y && dt.getMonth() === mo - 1 && dt.getDate() === d;
  }
  function dateError(v, label, opts) {
    if (typeof window !== 'undefined' && window.ERP && typeof window.ERP.validateYMD === 'function') return window.ERP.validateYMD(v, label, opts);
    const name = label || '日期';
    if (v == null || String(v).trim() === '') return (opts && opts.allowBlank) ? '' : (name + '不能为空');
    if (!isValidYMD(normalizeDateInput(v))) return name + '格式不合法，应为 YYYY-MM-DD（如 2025-01-01）';
    return '';
  }

  // ★ 透视合并键：
  //   库位盘点：location+code+barcode+name+prod+expire+shelf+shelf_unit+purpose（与现状一致）
  //   货品盘点：忽略 location/purpose——只按 code+barcode+name+prod+expire+shelf+shelf_unit 合并
  //            （同一货品在多个库位盘点时自动求和，库位字段留空供货品盘点不关心）
  function mergeKeyOf(r, mode) {
    const baseKeys = mode === MODE_GOODS
      ? ['goods_code', 'goods_barcode', 'goods_name', 'prod_date', 'expire_date', 'shelf_life', 'shelf_unit']
      : ['location', 'goods_code', 'goods_barcode', 'goods_name', 'prod_date', 'expire_date', 'shelf_life', 'shelf_unit', 'purpose'];
    return baseKeys.map((k) => String(r[k] == null ? '' : r[k]).trim()).join('\u0001');
  }
  function mergeRows(rows, mode) {
    const mk = (r) => mergeKeyOf(r, mode);
    const map = new Map();
    const order = [];
    (Array.isArray(rows) ? rows : []).forEach((r) => {
      const key = mk(r);
      if (!map.has(key)) {
        const copy = { ...r };
        copy.stock_qty = numText(toNum(r.stock_qty));
        copy.avail_qty = numText(toNum(r.avail_qty));
        copy._merged = 1; // 合并了多少行（1=未合并）
        map.set(key, copy);
        order.push(key);
      } else {
        const t = map.get(key);
        t.stock_qty = numText(toNum(t.stock_qty) + toNum(r.stock_qty));
        t.avail_qty = numText(toNum(t.avail_qty) + toNum(r.avail_qty));
        t._merged += 1;
      }
    });
    return order.map((k) => map.get(k));
  }

  // 在表头行里定位标准列：先精确匹配（占用列），再对未命中的做包含匹配
  // profile: 'bests'(默认) / 'wdt' —— 旺店通用 WDT_COLUMNS（货位/商家编码/…/是否正品）
  function locateColumns(headerRow, profile) {
    const heads = headerRow.map((h) => norm(h));
    const used = new Set();
    const map = {}; // key -> 列索引
    const cols = columnsOf(profile);
    // 阶段1：精确
    cols.forEach((col) => {
      for (let i = 0; i < heads.length; i++) {
        if (used.has(i)) continue;
        if (col.aliases.some((a) => heads[i] === norm(a))) { map[col.key] = i; used.add(i); return; }
      }
    });
    // 阶段2：包含（长别名优先，避免「库存」抢「可发库存」）
    cols.forEach((col) => {
      if (map[col.key] != null) return;
      const aliases = col.aliases.slice().sort((a, b) => b.length - a.length);
      for (const a of aliases) {
        const na = norm(a);
        if (na.length < 2) continue;
        for (let i = 0; i < heads.length; i++) {
          if (used.has(i) || !heads[i]) continue;
          if (heads[i].indexOf(na) >= 0) { map[col.key] = i; used.add(i); return; }
        }
      }
    });
    // ★ 避免误配：真实表头「库存数量」若已被 stock_qty 命中，「库存」不再抢其它列（used 已占用）
    return map;
  }

  // 找表头行：前 10 行里命中标准列最多的一行
  function findHeaderRow(aoa, profile) {
    let best = -1, bestHit = 0;
    const limit = Math.min(10, aoa.length);
    for (let r = 0; r < limit; r++) {
      const map = locateColumns(aoa[r] || [], profile);
      const hit = Object.keys(map).length;
      if (hit > bestHit) { bestHit = hit; best = r; }
    }
    return { index: best, hit: bestHit };
  }

  // 清洗：2D 数组 → { rows, warnings, ownerName, presentOptional }
  // mode: 'location' = 库位盘点（现状，按库位维度透视合并）
  //       'goods'    = 货品盘点（忽略库位，按货品维度透视合并，库位/库位用途列若缺失也不警告）
  // profile: 'bests'(默认) / 'wdt'
  function cleanRows(aoa, mode, profile) {
    const M = mode === MODE_GOODS ? MODE_GOODS : MODE_LOCATION;
    const cols = columnsOf(profile);
    const out = [];
    const warnings = [];
    if (!Array.isArray(aoa) || !aoa.length) return { rows: out, warnings: ['Excel 内容为空'], ownerName: '' };
    const { index, hit } = findHeaderRow(aoa, profile);
    if (index < 0 || hit < 3) {
      return { rows: out, warnings: ['未识别到表头（需含货主名称/货物代码/库位/库存数量等关键列）'], ownerName: '' };
    }
    const map = locateColumns(aoa[index], profile);
    // ★ 保质期/保质期单位属可选字段（无此列不警告，仅整列为全空时打印不展示）
    const OPT_SILENT = ['shelf_life', 'shelf_unit'];
    // ★ 是否正品为可选字段（无此列不警告，打印仍有该列但显示为空）
    if (isWdt(profile)) OPT_SILENT.push('is_genuine');
    // ★ 货品盘点：库位 / 库位用途 列为可选（没这两列也不警告，视为空）
    if (M === MODE_GOODS) OPT_SILENT.push('location', 'purpose');
    const missing = cols.filter((c) => map[c.key] == null && OPT_SILENT.indexOf(c.key) < 0).map((c) => c.label);
    if (missing.length) warnings.push('未识别列：' + missing.join('、') + '（对应字段留空）');
    const owners = [];
    for (let r = index + 1; r < aoa.length; r++) {
      const line = aoa[r] || [];
      const row = {};
      cols.forEach((c) => {
        if (map[c.key] == null) { row[c.key] = ''; return; }
        const raw = line[map[c.key]];
        // ★ 旺店通：Excel 错误值（#N/A 等）统一抹成空（含日期/数量/文本所有列）
        if (isWdt(profile) && isErrValue(raw)) { row[c.key] = ''; return; }
        // 日期字段仅保留年月日（需求5）
        row[c.key] = (c.key === 'prod_date' || c.key === 'expire_date')
          ? dateCellText(raw, profile) : cellText(raw);
      });
      // 丢弃全空行
      if (!cols.some((c) => row[c.key])) continue;
      // 丢弃合计/小计等汇总行
      if (/^(合计|小计|总计)/.test(row.goods_name) || /^(合计|小计|总计)/.test(row.owner)) continue;
      out.push(row);
      if (row.owner && owners.indexOf(row.owner) < 0) owners.push(row.owner);
    }
    if (!out.length) warnings.push('表头已识别，但没有可分析的数据行');
    // ★ 透视合并：mode 决定合并键
    const merged = mergeRows(out, M);
    const mergedCount = out.length - merged.length;
    const mergeDesc = M === MODE_GOODS
      ? '货物代码+货物条码+货物名称+生产日期+失效日期+保质期'
      : '库位+货物代码+货物条码+货物名称+生产日期+失效日期+保质期';
    if (mergedCount > 0) warnings.push('已按「' + mergeDesc + '」透视合并 ' +
      mergedCount + ' 行重复数据（数量已求和）');
    // 计算可选列是否整列有数据：整列全空则打印时不展示该列
    // ★ 保质期依赖日期：生产日期与失效日期都没有时，即便有保质期也不打印该列
    const presentOptional = computeOptional(merged, profile);
    return {
      rows: merged, warnings,
      ownerName: owners.length === 1 ? owners[0] : (owners.length ? owners.join('、') : ''),
      presentOptional,
    };
  }

  // 库位用途 → 三大类型
  // ★ 旺店通口径（profile='wdt'）：拣货区→拣货库位；存储区/暂存区→存储库位；空→未知
  function classifyType(purpose, profile) {
    const p = String(purpose || '').trim();
    if (isWdt(profile)) {
      if (/拣货|拣选|pick/i.test(p)) return TYPE_PICK_WDT;
      if (/存储|储存|暂存|库存|储备|storage/i.test(p)) return TYPE_STORE;
      return TYPE_UNKNOWN_WDT;
    }
    if (/拣选|拣货|pick/i.test(p)) return TYPE_PICK;
    if (/存储|储存|库存|储备|storage/i.test(p)) return TYPE_STORE;
    return TYPE_OTHER;
  }

  // ★ 库位规则：G01-08-42 = G区 / 01通道 / 08第8库位组 / 4第4层 / 2本组第2个库位。
  //   9 位格式（含两个横杠共 9 字符）：<区字母><通道2位>-<库位组2位>-<层1位><位1位>。
  //   倒数第 2 位 = 层；非 9 位一律视为 1 层。
  function parseLocation(loc) {
    const s = String(loc == null ? '' : loc).replace(/\s+/g, '').toUpperCase();
    const m = s.match(/^([A-Z])(\d{2})-(\d{2})-(\d)(\d)$/);
    if (m) {
      const groupNo = parseInt(m[3], 10);
      return {
        valid9: true, zone: m[1], aisle: m[1] + m[2], aisleNo: m[2],
        group: m[3], groupNo, level: parseInt(m[4], 10), slot: parseInt(m[5], 10),
        odd: groupNo % 2 === 1,
      };
    }
    // 非 9 位：层=1；宽松提取开头字母区 + 后续首段数字作为通道（供通道打印使用）
    // 兼容 G01 / CC-02 / A区01 等：取全部开头连续字母作区，其后第一段数字作通道号
    const m2 = s.match(/^([A-Z]+)[^\d]*(\d{1,3})/);
    return {
      valid9: false, zone: m2 ? m2[1] : '', aisle: m2 ? m2[1] + m2[2] : '',
      aisleNo: m2 ? m2[2] : '', group: '', groupNo: 0, level: 1, slot: 0, odd: false,
    };
  }

  // 行身份指纹（打印次数按此累计；与后端 rowKey 同字段序）
  // 货品盘点：库位维度被忽略，行指纹也忽略 location
  function rowIdentity(r, mode) {
    const baseKeys = mode === MODE_GOODS
      ? ['goods_code', 'goods_barcode', 'goods_name',
         'stock_qty', 'avail_qty', 'prod_date', 'expire_date']
      : ['location', 'goods_code', 'goods_barcode', 'goods_name', 'purpose',
         'stock_qty', 'avail_qty', 'prod_date', 'expire_date'];
    return baseKeys.map((k) => String(r[k] == null ? '' : r[k])).join('\u0001');
  }

  // 打印次数 → 提醒色（仅分析界面用，不影响打印）：1 绿 / 2 深绿 / >=3 红
  function printCountClass(n) {
    const c = Number(n) || 0;
    if (c >= 3) return 'st-row-p3';
    if (c === 2) return 'st-row-p2';
    if (c === 1) return 'st-row-p1';
    return '';
  }

  // 打印方式 → 可读文本（显示在打印页脚左下角）
  function printModeText(pm) {
    const m = pm || {};
    const bits = [];
    const chans = Array.isArray(m.channel) ? m.channel : [];
    if (chans.length) bits.push('通道：' + chans.join('、'));
    if (m.parity) bits.push('先单后双');
    const levels = Array.isArray(m.level) ? m.level.map(Number).slice().sort((a, b) => a - b) : [];
    if (levels.length) bits.push('层高：' + levels.map((n) => (n >= LEVEL_CAP ? '6层及以上' : n + '层')).join('、'));
    return bits.length ? bits.join('；') : '默认（全部库位）';
  }

  // 库位 → 通道值；分析不出前缀的统一归为「未知」
  function aisleOf(loc) { return parseLocation(loc).aisle || UNKNOWN_AISLE; }

  // ★ 层高归并：≥6 层（含偶发 7/8 层）统一按 6 处理，对应界面「6层及以上」
  function levelOf(loc) {
    const n = parseLocation(loc).level;
    return n >= LEVEL_CAP ? LEVEL_CAP : n;
  }

  // 取当前数据的全部「区+通道」选项（供通道打印多选，按自然序；含「未知」）
  // ★ 2026-11-25：「未知」固定排在最后，其余按自然序
  function availableAisles(rows) {
    const set = new Set();
    (rows || []).forEach((r) => set.add(aisleOf(r.location)));
    const arr = Array.from(set);
    const hasUnknown = arr.indexOf(UNKNOWN_AISLE) >= 0;
    const normal = arr.filter((a) => a !== UNKNOWN_AISLE).sort((a, b) => a.localeCompare(b, 'zh-CN', { numeric: true }));
    return hasUnknown ? normal.concat([UNKNOWN_AISLE]) : normal;
  }

  // ★ 当前「已选库位类型」在数据里实际涉及的范围：
  //   通道/层高若不属于已选类型，就置灰不可选（用户口径：选拣选库位时，只属于存储库位的通道不应可选）。
  //   未选任何类型时不限制（返回全量，等同于不置灰）。
  // ★ 货品盘点：库位相关筛选全部跳过，返回空 scope（不会被主页面用到）
  function scopeOfTypes(rows, selectedTypes, mode, profile) {
    if (mode === MODE_GOODS) return { aisles: new Set(), levels: new Set(), limited: false };
    const set = new Set(Array.isArray(selectedTypes) ? selectedTypes : []);
    const aisles = new Set();
    const levels = new Set();
    (rows || []).forEach((r) => {
      if (set.size && !set.has(classifyType(r.purpose, profile))) return;
      aisles.add(aisleOf(r.location));
      levels.add(levelOf(r.location));
    });
    return { aisles, levels, limited: set.size > 0 };
  }

  // 按选中类型过滤（多选合并）+ 打印方式（通道多选 / 先单后双 / 层高多选）+ 库位升序
  // printMode: { channel?:string[], parity?:boolean, level?:number[] }
  // mode: 'location' 走完整库位筛选（现状）；'goods' 跳过所有库位相关筛选，按货品名称升序
  function filterAndSort(rows, selectedTypes, printMode, mode, profile) {
    const M = mode === MODE_GOODS ? MODE_GOODS : MODE_LOCATION;
    if (M === MODE_GOODS) {
      // 货品盘点：跳过所有库位筛选；按货品名称升序
      return (rows || []).slice().sort((a, b) => String(a.goods_name || '').localeCompare(String(b.goods_name || ''), 'zh-CN'));
    }
    const set = new Set(Array.isArray(selectedTypes) ? selectedTypes : []);
    let list = rows;  // ★ 空勾选=不过滤，全部展现
    if (set.size) list = rows.filter((r) => set.has(classifyType(r.purpose, profile)));
    const pm = printMode || {};
    const chans = Array.isArray(pm.channel) ? pm.channel : [];
    if (chans.length) {
      const cs = new Set(chans);
      list = list.filter((r) => cs.has(aisleOf(r.location)));
    }
    const levels = Array.isArray(pm.level) ? pm.level.map(Number) : [];
    if (levels.length) {
      const ls = new Set(levels);
      list = list.filter((r) => ls.has(levelOf(r.location)));
    }
    const parity = !!pm.parity;
    return list.slice().sort((a, b) => {
      if (parity) {
        const pa = parseLocation(a.location), pb = parseLocation(b.location);
        const oa = pa.odd ? 0 : 1, ob = pb.odd ? 0 : 1; // 单数库位组在前，双数紧随
        if (oa !== ob) return oa - ob;
      }
      return String(a.location || '').localeCompare(String(b.location || ''), 'zh-CN', { numeric: true });
    });
  }

  // 本地时间 → YYYY/MM/DD HH:mm:ss
  function formatDateTime(d) {
    const x = d instanceof Date ? d : new Date();
    const p = (n) => String(n).padStart(2, '0');
    return x.getFullYear() + '/' + p(x.getMonth() + 1) + '/' + p(x.getDate()) + ' ' +
      p(x.getHours()) + ':' + p(x.getMinutes()) + ':' + p(x.getSeconds());
  }

  function paginate(rows, perPage) {
    // ★ 固定 30 行/页（忽略外部传入的每页行数），保证每张 A4 都是 30 行
    const n = ROWS_PER_PAGE;
    const out = [];
    for (let i = 0; i < rows.length; i += n) out.push(rows.slice(i, i + n));
    return out;
  }

  // 打印用 HTML（每页独立表，每页重复页眉/页脚）
  // presentOptional: { prod_date:bool, expire_date:bool, shelf_life:bool } —— 整列无数据时该列不打印
  // batchNo: 打印批次号（PD+日期+序号），显示在页脚右侧；归档重印时传原批次不变
  // modeText: 当前打印方式文本，显示在页脚左下角
  // stocktakeMode: 'location' 或 'goods' —— goods 模式去掉库位列 + 页眉不显示库位用途 + 页脚左下不显示排序方式
  // ★ 2026-11-25 表头新序：序号、条码、名称、代码、库位、可用数量、实盘数量、差异、生产日期、失效日期、保质期
  //   —— 取消「库存数量」；实盘数量/差异留空供手写；三个日期类列仅有数据时才打印。
  function buildPrintHtml(pages, ownerName, printTime, presentOptional, batchNo, modeText, stocktakeMode, profile) {
    const isGoods = stocktakeMode === MODE_GOODS;
    const wdt = isWdt(profile);
    const total = pages.length;
    // ★ 旺店通：日期三列的展示完全由「本次实际打印的数据」决定（跨页并集，保证各页列数一致），
    //   不信任外部传入的 presentOptional（可能是旧草稿/旧归档遗留的 stale 值）。
    //   生产日期与失效日期全空（含 0000-00-00、#N/A、空白）→ 生产/失效/保质期三列都不打印。
    //   百世保持原逻辑：沿用传入的 presentOptional（缺省全 true）。
    const opt = wdt
      ? computeOptional((Array.isArray(pages) ? pages : []).reduce((a, pg) => a.concat(pg || []), []), profile)
      : (presentOptional || { prod_date: true, expire_date: true, shelf_life: true });
    const showProd = opt.prod_date !== false;
    const showExp = opt.expire_date !== false;
    const showShelf = opt.shelf_life !== false;
    const cell = (v) => esc(cellText(v));
    const dcell = (v) => esc(dateCellText(v, profile));  // 日期字段严格 YYYY-MM-DD（旺店通零日期→空）
    const scell = (r) => esc(shelfLifeText(r)); // 保质期 = 数值+单位合并单元格
    // ★ 旺店通口径字段显示名：代码→商家编码 / 库位→货位 / 可用数量→可发库存
    const L = wdt
      ? { code: WDT_LABELS.goods_code, location: WDT_LABELS.location, avail: WDT_LABELS.avail_qty }
      : { code: '代码', location: '库位', avail: '可用数量' };
    // 表头：货品盘点去掉「库位」列；旺店通末尾追加「是否正品」
    const heads = isGoods
      ? ['序号', '条码', '名称', L.code, L.avail, '实盘数量', '差异']
      : ['序号', '条码', '名称', L.code, L.location, L.avail, '实盘数量', '差异'];
    if (showProd) heads.push('生产日期');
    if (showExp) heads.push('失效日期');
    if (showShelf) heads.push('保质期');
    if (wdt) heads.push('是否正品');
    const thead = '<tr>' + heads.map((h) => '<th>' + h + '</th>').join('') + '</tr>';
    // 列宽（百分比）：货品盘点无库位列，调整比例；旺店通多一列「是否正品」压缩其它列
    let widths = isGoods
      ? ['4%', '16%', '22%', '16%', '12%', '12%', '12%']
      : ['4%', '14%', '19%', '14%', '11%', '10%', '10%', '10%'];
    if (wdt) widths = widths.map((w) => (parseFloat(w) * 0.9).toFixed(1) + '%');
    if (showProd) widths.push(wdt ? '8%' : '11%');
    if (showExp) widths.push(wdt ? '8%' : '11%');
    if (showShelf) widths.push(wdt ? '7%' : '9%');
    if (wdt) widths.push('8%');
    const colgroup = '<colgroup>' + widths.map((w) => '<col style="width:' + w + '">').join('') + '</colgroup>';

    // ★ 2026-11-27 v5：彻底简化 —— 不再预估算字号，打印 HTML 里只放基准字号，
    //   最终精确字号交给文末运行时脚本（autofitAll）实测 scrollWidth 后设置。
    //   脚本在 load + beforeprint + matchMedia('print') 三个时机触发，
    //   确保屏幕预览和打印 media 切换后都能得到精确字号。
    // autofitTd 仅用于让表格初始可见时字号就合理（兜底）
    function autofitTd(cls, text) {
      const fs = 3.2; // 默认基准 3.2mm ≈ 12pt
      return '<td class="' + cls + '">' + cell(text) + '</td>';
    }

    let seq = 0; // 全局自适应序号：跨页连续 1..N，数据变化时末尾数字自然减少
    // 页眉左上：库位盘点 → 本次打印涉及的三大类型；货品盘点 → 固定「货品盘点」
    const left = isGoods ? '货品盘点' : (() => {
      const typeSet = new Set();
      pages.forEach((pg) => pg.forEach((r) => {
        const p = cellText(r.purpose);
        // ★ 旺店通：空货区类型归入「未知」页眉；百世仍跳过空值（保持现状）
        if (p || isWdt(profile)) typeSet.add(classifyType(p, profile));
      }));
      return typesOf(profile).filter((t) => typeSet.has(t)).join('、');
    })();
    // 需求3：库存数量 != 可用数量 → 可用数量单元格红底白字
    const qtyNe = (r) => String(r.stock_qty == null ? '' : r.stock_qty).trim() !==
                        String(r.avail_qty == null ? '' : r.avail_qty).trim();
    const bodyPages = pages.map((rows, i) => {
      const trs = rows.map((r) => {
        seq += 1;
        // ★ 新序：货品盘点无库位列
        const tds = isGoods ? [
          '<td class="seq">' + seq + '</td>',
          '<td class="bc">' + cell(r.goods_barcode) + '</td>',
          '<td class="nm">' + cell(r.goods_name) + '</td>',
          '<td class="cd">' + cell(r.goods_code) + '</td>',
          '<td' + (qtyNe(r) ? ' class="qty-warn"' : '') + '>' + cell(r.avail_qty) + '</td>',
          '<td></td>', '<td></td>',
        ] : [
          '<td class="seq">' + seq + '</td>',
          '<td class="bc">' + cell(r.goods_barcode) + '</td>',
          '<td class="nm">' + cell(r.goods_name) + '</td>',
          '<td class="cd">' + cell(r.goods_code) + '</td>',
          '<td>' + cell(r.location) + '</td>',
          '<td' + (qtyNe(r) ? ' class="qty-warn"' : '') + '>' + cell(r.avail_qty) + '</td>',
          '<td></td>', '<td></td>',
        ];
        if (showProd) tds.push('<td>' + dcell(r.prod_date) + '</td>');
        if (showExp) tds.push('<td>' + dcell(r.expire_date) + '</td>');
        if (showShelf) tds.push('<td>' + scell(r) + '</td>');
        if (wdt) tds.push('<td>' + cell(r.is_genuine) + '</td>'); // ★ 旺店通新增：是否正品
        return '<tr>' + tds.join('') + '</tr>';
      }).join('');
      return '<section class="page">' +
        '<div class="hdr">' +
          '<span class="hl">' + esc(left) + '</span>' +
          '<span class="hc">' + esc(ownerName || '') + '-盘点表</span>' +
          '<span class="hr">打印时间：' + esc(printTime) + '</span>' +
        '</div>' +
        '<table>' + colgroup + '<thead>' + thead + '</thead><tbody>' + trs + '</tbody></table>' +
        '<div class="ftr">' +
          // 左下：排序方式（货品盘点无此字段，留空占位以便盘写下「盘点时间」）
          '<span class="ftr-mode">' + (modeText && !isGoods ? '<span class="ftr-l1">排序方式：' + esc(modeText) + '</span>' : '') +
            '<span class="ftr-l2">盘点时间：</span></span>' +
          // 中下：页码 / 其下「盘点人：」（手写）
          '<span class="ftr-pages"><span class="ftr-l1">第' + (i + 1) + '页，共' + total + '页</span>' +
            '<span class="ftr-l2">盘点人：</span></span>' +
          // 右下：打印批次 / 其下「复核人：」（手写）
          '<span class="ftr-batch">' + (batchNo ? '<span class="ftr-l1">打印批次：' + esc(batchNo) + '</span>' : '') +
            '<span class="ftr-l2">复核人：</span></span>' +
        '</div>' +
        '</section>';
    }).join('');
    // ★ v5：打印 HTML 末尾带自适应脚本 —— 实测 scrollWidth/clientWidth 逐减字号直到 fit
    //   触发时机：document ready、after layout tick、beforeprint、以及 matchMedia('print') 变化
    return '<!doctype html><html lang="zh"><head><meta charset="utf-8"><title>盘点表</title><style>' +
      '@page{size:A4 portrait;margin:5mm;}' +
      'body{font-family:"Microsoft YaHei",SimSun,sans-serif;font-size:3.2mm;color:#000;margin:0;}' +
      '.page{page-break-after:always;}' +
      '.page:last-child{page-break-after:auto;}' +
      '.hdr{position:relative;height:6mm;line-height:6mm;margin-bottom:1mm;}' +
      '.hl{position:absolute;left:0;top:0;}' +
      '.hc{display:block;text-align:center;font-size:4.2mm;font-weight:700;}' +
      '.hr{position:absolute;right:0;top:0;}' +
      'table{width:100%;border-collapse:collapse;table-layout:fixed;}' +
      'th,td{border:0.2mm solid #000;padding:0 0.5mm;height:5mm;line-height:4.5mm;text-align:center;white-space:nowrap;overflow:hidden;}' +
      'th{font-weight:700;background:#e8e8e8;height:5mm;line-height:4.5mm;}' +
      '*{print-color-adjust:exact;-webkit-print-color-adjust:exact;}' +
      'tbody tr:nth-child(odd){background:#ffffff;}' +
      'tbody tr:nth-child(even){background:#d9d9d9;}' +
      'td.seq{font-size:2.6mm;}' +
      'td.cd{font-size:3.2mm;}' +
      'td.bc{font-size:3.2mm;}' +
      'td.nm{font-size:3.2mm;text-align:left!important;padding-left:1mm;line-height:1.1;}' +
      'td.qty-warn{background:#ff0000!important;color:#ffffff!important;font-weight:700;}' +
      '.ftr{position:relative;text-align:center;margin-top:1mm;height:9mm;font-size:2.6mm;}' +
      '.ftr-mode{position:absolute;left:0;top:0;text-align:left;}' +
      '.ftr-pages{position:absolute;left:50%;top:0;transform:translateX(-50%);}' +
      '.ftr-batch{position:absolute;right:0;top:0;text-align:left;}' +
      '.ftr .ftr-l1{display:block;line-height:4mm;}' +
      '.ftr .ftr-l2{display:block;line-height:4.2mm;padding-top:0.5mm;border-top:0.2mm solid #999;min-width:22mm;}' +
      '</style></head><body>' + bodyPages +
      '<script>' +
      '(function(){' +
      'var cellsCls=["td.nm","td.cd","td.bc"];' +
      'var MAX_FS=4.2,MIN_FS=1.6,STEP=0.1;' +
      'function autofitAll(){' +
      'for(var ci=0;ci<cellsCls.length;ci++){' +
      'var cells=document.querySelectorAll(cellsCls[ci]);' +
      'for(var i=0;i<cells.length;i++){' +
      'var c=cells[i];var t=c.textContent;if(!t||!t.trim())continue;' +
      'c.style.fontSize=MAX_FS+"mm";' +
      'var guard=0;' +
      'while(c.scrollWidth>c.clientWidth+1&&guard++<60){' +
      'var cur=parseFloat(c.style.fontSize);if(cur<=MIN_FS)break;' +
      'c.style.fontSize=(cur-STEP)+"mm";' +
      '}' +
      '}}' +
      '}' +
      'function run(){autofitAll();}' +
      // 触发时机 1: DOM ready
      'if(document.readyState==="complete"||document.readyState==="interactive"){run();}' +
      'else{document.addEventListener("DOMContentLoaded",run);}' +
      // 触发时机 2: layout 完成后再跑一遍（1 rAF + 50ms setTimeout 确保所有表渲染）
      'window.addEventListener("load",function(){' +
      'requestAnimationFrame(function(){' +
      'setTimeout(run,50);' +
      '});' +
      '});' +
      // 触发时机 3: beforeprint（浏览器切 print media 布局时）
      'window.addEventListener("beforeprint",run);' +
      // 触发时机 4: matchMedia print 变化（Firefox/Safari 不支持 beforeprint）
      'var mql=window.matchMedia&&window.matchMedia("print");' +
      'if(mql){var onPrint=function(){if(mql.matches){run();}};if(mql.addEventListener)mql.addEventListener("change",onPrint);else mql.addListener(onPrint);}' +
      '})();' +
      '</script>' +
      '</body></html>';
  }

  // 内容指纹：货主 + 行数据（按稳定字段序）→ 短哈希。
  // 用途：同一货主的同一批数据重复打印时，后端据此只保留最后一次批次记录。
  function contentHash(owner, rows, mode, profile) {
    const isGoods = mode === MODE_GOODS;
    const keys = isGoods
      ? ['goods_code', 'goods_barcode', 'goods_name', 'stock_qty', 'avail_qty', 'prod_date', 'expire_date']
      : ['location', 'goods_code', 'goods_barcode', 'goods_name', 'purpose',
         'stock_qty', 'avail_qty', 'prod_date', 'expire_date'];
    if (isWdt(profile)) keys.push('is_genuine'); // ★ 旺店通「是否正品」纳入指纹
    const body = (rows || []).map((r) => keys.map((k) => String(r[k] == null ? '' : r[k])).join('\u0001')).join('\u0002');
    const s = String(owner || '') + '\u0000' + String(mode || '') + '\u0000' + body;
    // djb2 变体（32 位无符号），纯前端可用、跨会话稳定
    let h = 5381;
    for (let i = 0; i < s.length; i++) h = (((h << 5) + h) + s.charCodeAt(i)) >>> 0;
    return 'h' + h.toString(16);
  }

  // ★ 2026-11-25 需求3：货品汇总——按 货物代码+货物条码+货物名称 合并（无日期，做总汇总），
  //   统计 可用库存数量 / 实盘数量 / 差异（差异=实盘-可用）。组内任一未录入→标记 missing。
  function buildGoodsSummary(rows) {
    const map = new Map();
    for (const r of (Array.isArray(rows) ? rows : [])) {
      const code = cellText(r.goods_code), barcode = cellText(r.goods_barcode), name = cellText(r.goods_name);
      const key = [code, barcode, name].join('\u0001');
      if (!map.has(key)) {
        map.set(key, { goods_code: code, goods_barcode: barcode, goods_name: name,
          avail_qty: 0, actual_qty: 0, diff: 0, missing: false });
      }
      const s = map.get(key);
      s.avail_qty += toNum(r.avail_qty);
      if (r.actual_qty == null || String(r.actual_qty).trim() === '') {
        s.missing = true;
      } else {
        const a = toNum(r.actual_qty);
        s.actual_qty += a;
        s.diff += a - toNum(r.avail_qty);
      }
    }
    return Array.from(map.values());
  }

  // ★ 2026-11-25 需求2：导出文件名 = 盘点报告 + 归档日期 + 货主名称 + 备注
  //   例：盘点报告2026-11-25文多多文化传媒（临沂）有限公司【全盘】
  function detailExportName(archive) {
    const a = archive || {};
    const date = String(a.archive_date || a.created_at || '').slice(0, 10);
    const owner = cellText(a.owner_name || a.archive_name || '盘点');
    let remark = cellText(a.remark);
    if (remark && !/^【.*】$/.test(remark)) remark = '【' + remark + '】';
    return '盘点报告' + date + owner + remark;
  }

  // 暴露纯逻辑供单测
  const logic = {
    COLUMNS, TYPES, TYPE_PICK, TYPE_STORE, TYPE_OTHER, OPTIONAL_KEYS,
    MODE_LOCATION, MODE_GOODS,
    PROFILE_BESTS, PROFILE_WDT, WDT_COLUMNS, WDT_LABELS, TYPES_WDT,
    TYPE_PICK_WDT, TYPE_UNKNOWN_WDT, isWdt, columnsOf, typesOf, cleanCellText, isErrValue, isZeroDate,
    locateColumns, findHeaderRow, cleanRows, classifyType, filterAndSort,
    mergeRows, mergeKeyOf, toNum, numText,
    parseLocation, rowIdentity, printCountClass, availableAisles, aisleOf, UNKNOWN_AISLE, levelOf, LEVEL_CAP, printModeText,
    scopeOfTypes,
    formatDateTime, paginate, buildPrintHtml, cellText, dateCellText, dateOnly, shelfLifeText, computeOptional, contentHash,
    buildGoodsSummary, detailExportName,
    effDateText, effShelfText, dateEditNote,
    isNonNegIntText, qtyError,
    normalizeDateInput, isValidYMD, dateError,
  };
  if (typeof window !== 'undefined') window.ERP_STOCKTAKE = logic;

  if (typeof module !== 'undefined' && module.exports) module.exports = logic;

  // ============================ 共享工具（主页面 / 详情标签页共用） ============================
  let pendingDetail = null; // { id, mode:'view'|'entry' } —— 主页面点「查看/录入」后交给详情标签页

  async function loadReports(archiveId) {
    try {
      const r = await API.get(API_BASE + '/' + archiveId + '/reports');
      return r.data || [];
    } catch (e) { return []; }
  }

  // ★ 2026-11-28：查看模式行数据——有录入结果（报告）就用报告行（含实盘数/差异/日期修改），
  //   否则退回原始归档行（未录入）。报告行由后端 mergeSubmission 合并，保留全部归档字段。
  async function viewRowsOf(reports, fallbackRows) {
    const list = Array.isArray(reports) ? reports : [];
    if (list.length && list[0].report_id) {
      try {
        const rr = await API.get(API_BASE + '/report/' + list[0].report_id);
        if (rr.data && Array.isArray(rr.data.rows) && rr.data.rows.length) return rr.data.rows;
      } catch (e) { /* 拉取失败 → 退回归档行 */ }
    }
    return fallbackRows || [];
  }

  // 打印：每次点击都生成一条新的打印批次（2026-11-25 需求：一份数据多次打印都要记录）。
  // archiveId：归档内再次打印时传归档 ID → 新批次直接关联该归档；主页面打印传 ''（归档时再关联）。
  // modeText：当前打印方式文本（页脚左下角）。
  // stocktakeMode：'location' 或 'goods' —— goods 模式去掉库位列。
  // 返回 { batchNo, batchId }（供主页面归档时关联）；失败返回 null。
  async function doPrint(rows, owner, perPage, opt, archiveId, modeText, stocktakeMode, profile) {
    const list = rows && rows.length ? rows : [];
    if (!list.length) { toast('没有可打印的数据', 'error'); return null; }
    const pages = paginate(list, ROWS_PER_PAGE);
    const time = formatDateTime(new Date());
    const optional = opt || computeOptional(list, profile);
    let batchNo = '', batchId = 0;
    try {
      const r = await API.post(API_BASE + '/batches', {
        owner_name: owner || '', content_hash: contentHash(owner, list, stocktakeMode, profile),
        rows: list, rows_per_page: ROWS_PER_PAGE, print_time: time,
        archive_id: archiveId || '',
      });
      batchNo = r.batch_no || ''; batchId = r.batch_id || 0;
    } catch (e) { toast('打印批次生成失败：' + e.message, 'error'); return null; }
    const html = buildPrintHtml(pages, owner || '', time, optional, batchNo, modeText || '', stocktakeMode, profile);
    let w = null;
    try { w = window.open('', '_blank', 'width=900,height=700'); } catch (e) { w = null; }
    if (!w) {
      const f = document.createElement('iframe');
      f.style.cssText = 'position:fixed;width:0;height:0;border:0;';
      document.body.appendChild(f);
      f.contentDocument.open(); f.contentDocument.write(html); f.contentDocument.close();
      // ★ iframe 回退路径同样等 autofit 跑完再 print
      f.onload = () => {
        requestAnimationFrame(() => {
          requestAnimationFrame(() => {
            setTimeout(() => { try { f.contentWindow.focus(); f.contentWindow.print(); } catch (e) {} setTimeout(() => f.remove(), 1000); }, 100);
          });
        });
      };
      toast('已调起打印，请在系统窗口选择本地打印机', 'success');
      return { batchNo, batchId };
    }
    w.document.open(); w.document.write(html); w.document.close();
    // ★ 2026-11-27 v2：等新窗口布局 + autofit 脚本跑完再触发 print，
    //   避免浏览器在字号还没写进 inline style 时就开始打印。
    w.addEventListener('load', () => {
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          setTimeout(() => { try { w.focus(); w.print(); } catch (e) {} }, 100);
        });
      });
    });
    toast('打印批次 ' + batchNo + ' 已生成，请在选择本地打印机（1 份）', 'success');
    return { batchNo, batchId };
  }

  // 打开归档详情标签页（ERP 内部独立标签，登录态共用）
  function openDetailTab(id, mode) {
    const target = Number(id), m = mode || 'view';
    // 判断是否为 keep-alive 缓存标签（重新打开时 mount 不会重跑）
    const cached = typeof ERP !== 'undefined' && ERP.tabs && ERP.tabs.views && ERP.tabs.views[DETAIL_PAGE];
    pendingDetail = { id: target, mode: m };
    if (typeof ERP !== 'undefined' && ERP.tabs && typeof ERP.tabs.open === 'function') {
      ERP.tabs.open(DETAIL_PAGE);
    } else if (typeof ERP !== 'undefined' && ERP._go) {
      ERP._go(DETAIL_PAGE);
    }
    // 缓存标签：显式触发重新加载（首次打开由 mount 消费 pendingDetail）
    if (cached && typeof window !== 'undefined' && typeof window.ERP_STOCKTAKE_DETAIL_RELOAD === 'function') {
      window.ERP_STOCKTAKE_DETAIL_RELOAD(target, m);
    }
  }

  // ============================ 主页面 ============================
  // ★ pageId 直接决定 source（bests/wdt），绑定到实例闭包，杜绝全局时序问题
  function createPage(pageId) {
    const resolvedPageId = pageId || PAGE;
    const instanceSource = sourceOf(resolvedPageId);  // 'bests' / 'wdt'，实例级固定
    const profile = instanceSource;  // ★ 旺店通专属口径：'wdt' 实例启用字段对应/类型归类/是否正品
    let host = null;
    let currentPageId = resolvedPageId;  // ★ 实例级固定，不再被 mount 时的全局值覆盖
    let stocktakeMode = MODE_LOCATION; // ★ 盘点方式：location=库位盘点 / goods=货品盘点
    let rawRows = [];
    let rawRowsLocation = [];  // ★ 库位盘点清洗结果：保留以便货品盘点↔库位盘点来回切换时不丢
    let rawRowsGoods = [];     // ★ 货品盘点清洗结果
    let selected = [];
    let previewRows = [];
    let warnings = [];
    let ownerName = '';
    let presentOptional = { prod_date: true, expire_date: true, shelf_life: true };
    let archives = [];
    let archiveOpen = false;
    // ★ 需求2：归档筛选条件（日期 + 客户名称）
    let archiveFilter = { date: '', owner: '' };
    // ★ 每页行数固定 30（每张 A4 = 30 行），不再提供设置
    let currentBatch = '';   // 最近一次打印生成的批次号（兼容展示；换数据后清空）
    // ★ 2026-11-25：本次导入期间所有打印生成的批次 ID（归档时全部关联；换数据后清空）
    let sessionBatchIds = [];
    // ★ 已打印的「当前筛选数据」指纹集合：切换库位类型后数据不同 → 不误报"已打印过"
    //   （旧版用单一布尔 hasPrinted，打印拣选库位后切到存储库位也会误提示）
    let printedHashes = new Set();
    // ★ 打印次数（仅本次打开页面期间）：按行身份累计，用于分析界面标色提醒
    let printCounts = new Map();
    // ★ 打印方式条件（默认都不选）：通道打印多选 / 先单后双 / 层高打印多选
    let printMode = { channel: [], parity: false, level: [] };
    // ★ 导入进度（0-100）：100 表示本次导入成功。
    //   注意：导入过程中已完成「数据清洗」（列识别→丢空行/合计行→透视合并求和），
    //   因此不再单独设「数据清洗」按钮；打印前只校验是否已导入数据。
    let importPct = 0;

    const $ = (id) => host ? host.querySelector('#' + String(id).replace(/^#+/, '')) : null;

    // ===== 导入数据持久化（刷新后保留）=====
    // 按登录账号隔离：erp_stocktake_draft_v1_<user>
    const DRAFT_KEY = 'erp_stocktake_draft_v1';
    function draftKey() {
      let uid = '';
      try {
        const u = (typeof window !== 'undefined' && window.ERP_USER) || {};
        uid = u.user_id || u.username || '';
      } catch (e) { uid = ''; }
      return DRAFT_KEY + (uid ? '_' + uid : '');
    }
    function saveDraft() {
      try {
        if (typeof localStorage === 'undefined') return;
        if (!rawRows.length) { localStorage.removeItem(draftKey()); return; }
        localStorage.setItem(draftKey(), JSON.stringify({
          rawRows, ownerName, presentOptional, selected, warnings, importPct,
        }));
      } catch (e) { /* 配额不足/隐私模式：忽略，不阻断业务 */ }
    }
    function loadDraft() {
      try {
        if (typeof localStorage === 'undefined') return false;
        const s = localStorage.getItem(draftKey());
        if (!s) return false;
        const d = JSON.parse(s);
        if (!d || !Array.isArray(d.rawRows) || !d.rawRows.length) return false;
        rawRows = d.rawRows;
        ownerName = d.ownerName || '';
        presentOptional = d.presentOptional || presentOptional;
        selected = Array.isArray(d.selected) && d.selected.length ? d.selected : [];
        warnings = Array.isArray(d.warnings) ? d.warnings : [];
        importPct = d.importPct == null ? 100 : d.importPct; // 有数据即视为导入完成（清洗已随导入完成）
        return true;
      } catch (e) { return false; }
    }
    function clearDraft() {
      try { if (typeof localStorage !== 'undefined') localStorage.removeItem(draftKey()); } catch (e) {}
    }

    // ===== 导入进度 =====
    function setImportPct(p) {
      importPct = Math.max(0, Math.min(100, Math.round(Number(p) || 0)));
      const bar = $('stProgressBar'), txt = $('stProgressTxt'), wrap = $('stProgressWrap');
      if (bar) bar.style.width = importPct + '%';
      if (txt) txt.textContent = importPct + '%';
      if (wrap) wrap.classList.toggle('running', importPct > 0 && importPct < 100);
    }

    function render() {
      if (!host) return;
      host.innerHTML =
        '<div class="st-page">' +
          '<div class="st-toolbar">' +
            '<label class="st-file-btn">⬆ 导入 Excel' +
              '<input type="file" id="stFile" accept=".xlsx,.xls" style="display:none;"></label>' +
            // ★ 导入进度：0→100%，100% 才算导入成功（导入即完成数据清洗）
            '<span class="st-progress' + (importPct > 0 && importPct < 100 ? ' running' : '') + '" id="stProgressWrap">' +
              '<span class="st-progress-bar" id="stProgressBar" style="width:' + importPct + '%"></span>' +
              '<span class="st-progress-txt" id="stProgressTxt">' + importPct + '%</span>' +
            '</span>' +
            '<span class="st-sep"></span>' +
            '<button id="stPrint" class="st-btn" type="button">🖨 打印</button>' +
            // ★ 清空：放弃本次导入的数据（含已持久化的草稿）
            '<button id="stClear" class="st-btn ghost" type="button">🗑 清空</button>' +
            '<button id="stArchive" class="st-btn" type="button">💾 归档</button>' +
            // ★ 2026-11-27：库位编码规则图 — 缩略图常驻工具栏右侧（框选区域），点击放大
            '<div class="st-loc-rule-wrap" title="点击放大查看库位编码规则">' +
              '<img id="stLocRuleImg" class="st-loc-rule-thumb" src="/img/库位编码规则_高清增强版.jpg" alt="库位编码规则">' +
              '<span class="st-loc-rule-cap">库位编码规则</span>' +
            '</div>' +
           '</div>' +
          printModeBarHtml() +
          '<div id="stWarn" class="st-warn"' + (warnings.length ? '' : ' style="display:none;"') + '>' +
            warnings.map((w) => esc(w)).join('<br>') + '</div>' +
          '<div id="stSummary" class="st-summary">' + summaryText() + '</div>' +
          '<div id="stPreview" class="st-preview">' + previewTable() + '</div>' +
        '</div>';
      bind();
    }

    // ★ 打印方式条件栏（货品盘点时不再重绘 DOM，用 CSS .st-mode-gone 隐藏后续行，来回切换丝滑）
    function printModeBarHtml() {
      const modeRow = '<div class="st-pmode-row">' +
        '<span class="st-label">盘点方式：</span>' +
        '<label class="st-radio"><input type="radio" name="stMode" value="' + MODE_LOCATION + '"' + (stocktakeMode === MODE_LOCATION ? ' checked' : '') + '> 库位盘点</label>' +
        '<label class="st-radio"><input type="radio" name="stMode" value="' + MODE_GOODS + '"' + (stocktakeMode === MODE_GOODS ? ' checked' : '') + '> 货品盘点</label>' +
      '</div>';
      const aisles = availableAisles(rawRows);
      const scope = scopeOfTypes(rawRows, selected, stocktakeMode, profile);
      const chChecked = (a) => printMode.channel.indexOf(a) >= 0 ? ' checked' : '';
      const lvChecked = (n) => printMode.level.indexOf(n) >= 0 ? ' checked' : '';
      const chDisabled = (a) => scope.limited && !scope.aisles.has(a);
      const lvDisabled = (n) => scope.limited && !scope.levels.has(n);
      const hiddenCls = stocktakeMode === MODE_GOODS ? ' st-mode-gone' : '';
      const typesRow = '<div class="st-pmode-row' + hiddenCls + '">' +
        '<span class="st-label">库位类型：</span>' +
        typesOf(profile).map((t) => '<label class="st-ck"><input type="checkbox" class="st-type" value="' + t + '"' +
          (selected.indexOf(t) >= 0 ? ' checked' : '') + '> ' + t + '</label>').join('') +
      '</div>';
      const sortRow = '<div class="st-pmode-row' + hiddenCls + '">' +
        '<span class="st-label">排序方式：</span>' +
        '<label class="st-ck"><input type="checkbox" id="stParity"' + (printMode.parity ? ' checked' : '') + '> 先单后双（单数库位组在前，双数紧随）</label>' +
      '</div>';
      return '<div class="st-pmode">' +
        modeRow +
        typesRow +
        sortRow +
        '<div class="st-pmode-row' + hiddenCls + '">' +
          '<span class="st-label">通道打印：</span>' +
          (aisles.length
            ? '<button type="button" id="stChanInvert" class="st-invert" title="对当前可选的通道勾选状态整体取反">反选</button>' +
              aisles.map((a) => {
                const dis = chDisabled(a);
                return '<label class="st-ck' + (dis ? ' st-ck-dis' : '') + '"' + (dis ? ' title="当前选中的库位类型里没有该通道"' : '') + '>' +
                  '<input type="checkbox" class="st-pm-chan" value="' + esc(a) + '"' + chChecked(a) + (dis ? ' disabled' : '') + '> ' + esc(a) + '</label>';
              }).join('')
            : '<span class="st-pm-empty">（导入后可选）</span>') +
        '</div>' +
        '<div class="st-pmode-row' + hiddenCls + '">' +
          '<span class="st-label">层高打印：</span>' +
          [1, 2, 3, 4, 5, 6].map((n) => {
            const dis = lvDisabled(n);
            // ★ 6 层档位代表「6层及以上」（含偶发 7/8 层）；筛选时 ≥6 统一归到该档
            const label = n === LEVEL_CAP ? '6层及以上' : n + '层';
            return '<label class="st-ck' + (dis ? ' st-ck-dis' : '') + '"' + (dis ? ' title="当前选中的库位类型里没有该层"' : '') + '>' +
              '<input type="checkbox" class="st-pm-level" value="' + n + '"' + lvChecked(n) + (dis ? ' disabled' : '') + '> ' + label + '</label>';
          }).join('') +
        '</div>' +
        '<div class="st-pmode-row"><span class="st-pm-tip">默认全不选=不额外筛选；勾选后实时更新预览与打印（非9位库位按1层；6层及以上含7/8层统一归为一档）</span></div>' +
        '</div>';
    }

    function summaryText() {
      if (!rawRows.length) return '请先导入盘点 Excel（导入时会自动完成数据清洗），然后即可打印。';
      const isGoods = stocktakeMode === MODE_GOODS;
      const modeBits = [];
      if (!isGoods) {
        if (printMode.channel.length) modeBits.push('通道 ' + printMode.channel.join('/'));
        if (printMode.parity) modeBits.push('先单后双');
        if (printMode.level.length) modeBits.push('层 ' + printMode.level.map((n) => (n >= LEVEL_CAP ? '6层及以上' : n + '层')).join('/'));
      }
      // ★ 可用包装数量合计（按当前筛选/展示的数据统计，库存合计一并给出）
      const sumOf = (key) => previewRows.reduce((s, r) => s + toNum(r[key]), 0);
      const availTotal = sumOf('avail_qty');
      const stockTotal = sumOf('stock_qty');
      const diffTotal = stockTotal - availTotal;
      const scopeLabel = isGoods ? '货品盘点' : (selected.length ? selected.join('、') : '（未选类型）');
      return '清洗 ' + rawRows.length + ' 行 · ' + scopeLabel +
        ' · 展示 ' + previewRows.length + ' 行 · 每页固定 ' + ROWS_PER_PAGE + ' 行' +
        '<span class="st-sum-qty">' + (isWdt(profile) ? WDT_LABELS.avail_qty : '可用数量') + '合计 <b>' + numText(availTotal) + '</b>' +
        '（' + (isWdt(profile) ? WDT_LABELS.stock_qty : '库存') + '合计 ' + numText(stockTotal) + '，差异 ' + numText(diffTotal) + '）</span>' +
        (modeBits.length ? ' · 排序方式：' + modeBits.join(' + ') : '');
    }

    function previewTable() {
      const isGoods = stocktakeMode === MODE_GOODS;
      if (!previewRows.length) return rawRows.length
        ? '<p class="st-empty">' + (isGoods ? '当前货品盘点无数据。' : '当前类型筛选无数据，请勾选库位类型。') + '</p>'
        : '<p class="st-empty">暂无数据。</p>';
      // ★ 2026-11-25 新序（与打印模板一致）：序号/条码/名称/代码/库位/可用数量/实盘数量/差异/生产日期/失效日期/保质期
      //   + 预览专用「库位用途」「打印次数」；取消库存数量；实盘数量/差异留空。
      //   货品盘点时去掉「库位」「库位用途」列；旺店通改字段名并在末尾加「是否正品」
      const L = isWdt(profile)
        ? { code: WDT_LABELS.goods_code, location: WDT_LABELS.location, avail: WDT_LABELS.avail_qty, purpose: WDT_LABELS.purpose }
        : { code: '代码', location: '库位', avail: '可用数量', purpose: '库位用途' };
      const genuine = isWdt(profile) ? ['是否正品'] : [];
      const head = isGoods
        ? ['序号', '条码', '名称', L.code, L.avail, '实盘数量', '差异', '生产日期', '失效日期', '保质期'].concat(genuine).concat(['打印次数'])
        : ['序号', '条码', '名称', L.code, L.location, L.avail, '实盘数量', '差异', '生产日期', '失效日期', '保质期', L.purpose].concat(genuine).concat(['打印次数']);
      const trs = previewRows.slice(0, 200).map((r, i) => {
        const cnt = printCounts.get(rowIdentity(r, stocktakeMode)) || 0;
        const rc = printCountClass(cnt); // 1绿/2深绿/>=3红，仅提醒不影响打印
        const cells = isGoods
          ? [
              cellText(r.goods_barcode), cellText(r.goods_name), cellText(r.goods_code),
              cellText(r.avail_qty), '', '', // 实盘数量 / 差异：留空
              dateCellText(r.prod_date, profile), dateCellText(r.expire_date, profile), shelfLifeText(r),
            ]
          : [
              cellText(r.goods_barcode), cellText(r.goods_name), cellText(r.goods_code), cellText(r.location),
              cellText(r.avail_qty), '', '', // 实盘数量 / 差异：留空
              dateCellText(r.prod_date, profile), dateCellText(r.expire_date, profile), shelfLifeText(r), cellText(r.purpose),
            ];
        if (isWdt(profile)) cells.push(cellText(r.is_genuine));
        return '<tr' + (rc ? ' class="' + rc + '"' : '') + '><td>' + (i + 1) + '</td>' +
          cells.map((t) => '<td>' + esc(t) + '</td>').join('') +
          '<td class="st-pc">' + (cnt > 0 ? cnt : '') + '</td></tr>';
      }).join('');
      return '<table class="st-table"><thead><tr>' + head.map((h) => '<th>' + h + '</th>').join('') +
        '</tr></thead><tbody>' + trs + '</tbody></table>' +
        (previewRows.length > 200 ? '<p class="st-more">仅预览前 200 行（共 ' + previewRows.length + ' 行），打印/归档包含全部。</p>' : '');
    }

    // 归档：每次归档=一行，列=时间/货主名称/库存数量/可用库存数量 + 操作（查看/录入盘点结果/导出/删除）
    function archiveTable() {
      // ★ 需求2：归档记录筛选（日期 + 客户名称）
      const filterBar =
        '<div class="st-arch-filter">' +
          '<label>日期：<input type="date" id="stArchDate" value="' + esc(archiveFilter.date || '') + '"></label>' +
          '<label>客户名称：<input type="text" id="stArchOwner" value="' + esc(archiveFilter.owner || '') + '" placeholder="按货主/客户名称筛选" style="width:180px;"></label>' +
          '<button id="stArchFilterBtn" class="st-btn small" type="button">🔍 筛选</button>' +
          '<button id="stArchFilterReset" class="st-btn small ghost" type="button">重置</button>' +
        '</div>';
      if (!archives.length) return filterBar + '<p class="st-empty">暂无归档记录（可调整筛选条件）。</p>';
      const trs = archives.map((a) =>
        '<tr>' +
        '<td>' + esc(a.archive_time || a.created_at || a.archive_date || '') + '</td>' +
        '<td>' + esc(a.owner_name || a.archive_name) + '</td>' +
        '<td>' + esc(a.stock_total) + '</td>' +
        '<td>' + esc(a.avail_total) + '</td>' +
        '<td>' + esc(a.created_by || '') + '</td>' +
        // ★ 2026-11-28：录入人（报告创建人；未录入为空）
        '<td>' + (a.entry_by ? esc(a.entry_by) : '<span style="color:#9ca3af;">—</span>') + '</td>' +
        '<td>' + statusBadge(a.entry_status) + '</td>' +
        // ★ 需求3：备注列（点击查看/编辑并保存）
        '<td class="st-remark-cell" title="' + esc(a.remark || '点击填写备注') + '">' +
          (a.remark ? esc(a.remark) : '<span style="color:#9ca3af;">—</span>') +
        '</td>' +
        '<td>' +
          '<button class="st-link st-view" data-id="' + a.archive_id + '">查看</button>' +
          // ★ 2026-11-28：已有录入结果且非录入人（超管除外）→ 不显示「录入盘点结果」按钮
          (a.can_entry !== false
            ? ' <button class="st-link st-entry" data-id="' + a.archive_id + '">录入盘点结果</button>'
            : ' <span class="st-link-disabled" title="仅录入人本人或超级管理员可继续编辑">录入盘点结果</span>') +
          ' <button class="st-link st-arch-export" data-id="' + a.archive_id + '">导出</button>' +
          ' <button class="st-link st-remark" data-id="' + a.archive_id + '">备注</button>' +
          (a.can_delete ? ' <button class="st-link st-del" data-id="' + a.archive_id + '">删除</button>' : '') +
        '</td></tr>').join('');
      const archHead = isWdt(profile)
        ? ['时间', '货主名称', WDT_LABELS.stock_qty, WDT_LABELS.avail_qty, '归档人', '录入人', '状态', '备注', '操作']
        : ['时间', '货主名称', '库存数量', '可用库存数量', '归档人', '录入人', '状态', '备注', '操作'];
      return filterBar + '<table class="st-table"><thead><tr>' +
        archHead.map((h) => '<th>' + h + '</th>').join('') +
        '</tr></thead><tbody>' + trs + '</tbody></table>';
    }

    function refreshPreview() {
      previewRows = filterAndSort(rawRows, selected, printMode, stocktakeMode, profile);
      const pv = $('stPreview'); if (pv) pv.innerHTML = previewTable();
      const sm = $('stSummary'); if (sm) sm.innerHTML = summaryText();
    }

    // ★ 库位类型变化时：清掉已不属于该范围的通道/层高勾选，并重绘打印方式栏（含置灰状态）
    // ★ 货品盘点时跳过（不涉及库位筛选）
    function sanitizePrintMode() {
      if (stocktakeMode === MODE_GOODS) return;
      const scope = scopeOfTypes(rawRows, selected, stocktakeMode, profile);
      if (!scope.limited) return;
      printMode.channel = printMode.channel.filter((a) => scope.aisles.has(a));
      printMode.level = printMode.level.filter((n) => scope.levels.has(Number(n)));
    }
    function rerenderPrintModeBar() {
      sanitizePrintMode();
      const bar = host.querySelector('.st-pmode');
      if (bar) {
        const tmp = document.createElement('div');
        tmp.innerHTML = printModeBarHtml();
        const fresh = tmp.firstElementChild;
        if (fresh) bar.replaceWith(fresh);
      }
      bindPrintModeBar();
    }

    // ★ 导入 Excel：读文件 → 数据清洗（列识别→丢空行/合计行→透视合并求和）→ 进度 0→100%
    //   导入即完成清洗，因此不再需要单独的「数据清洗」按钮。
    async function doImport() {
      const fileEl = $('stFile');
      if (!fileEl || !fileEl.files || !fileEl.files[0]) { toast('请先选择 Excel 文件', 'error'); return; }
      const file = fileEl.files[0];
      if (!/\.(xlsx|xls)$/i.test(file.name)) { toast('仅支持 .xlsx / .xls', 'error'); return; }
      setImportPct(5);
      try {
        if (typeof ERP.ensureXlsx !== 'function') throw new Error('Excel 组件未加载，请刷新重试');
        await ERP.ensureXlsx();
        setImportPct(30);
        const XLSX = window.XLSX;
        const buf = await file.arrayBuffer();
        setImportPct(55);
        const wb = XLSX.read(new Uint8Array(buf), { type: 'array', cellDates: true });
        setImportPct(75);
        const aoa = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1, defval: '', blankrows: false, raw: true });
        const res = cleanRows(aoa, stocktakeMode, profile);
        // ★ 2026-11-26：同时清洗两种模式的合并结果，切模式不丢数据
        const otherMode = stocktakeMode === MODE_GOODS ? MODE_LOCATION : MODE_GOODS;
        const otherRes = cleanRows(aoa, otherMode, profile);
        if (stocktakeMode === MODE_LOCATION) { rawRowsLocation = res.rows; rawRowsGoods = otherRes.rows; }
        else { rawRowsGoods = res.rows; rawRowsLocation = otherRes.rows; }
        rawRows = res.rows; ownerName = res.ownerName; warnings = res.warnings;
        presentOptional = res.presentOptional || presentOptional;
        currentBatch = '';       // 新数据 → 旧打印批次作废
        sessionBatchIds = [];    // 新数据 → 本次会话批次清空
        printedHashes = new Set();  // 新导入 → 已打印指纹清空
        printCounts = new Map();    // 新导入 → 打印次数清空（仅本次页面期间统计）
        printMode = { channel: [], parity: false, level: [] }; // 新导入 → 打印方式条件重置
        // ★ 货品盘点时跳过库位类型筛选（所有数据都展示）
        // ★ 库位类型默认不选、不选时全部展现（2026-11-26 m16985）
        if (!rawRows.length) {
          // 解析出 0 行视为导入失败：进度不置 100
          setImportPct(0);
          render();
          toast('导入失败：未解析到有效数据，请检查 Excel 表头', 'error');
          return;
        }
        previewRows = filterAndSort(rawRows, selected, printMode, stocktakeMode, profile);
        render();
        setImportPct(100);
        saveDraft();
        toast('导入成功：' + rawRows.length + ' 行（已完成数据清洗），可以打印了', 'success');
      } catch (e) {
        setImportPct(0);
        render();
        toast('导入失败：' + e.message, 'error');
      }
    }

    // ★ 清空：放弃本次导入的全部数据（含本地草稿）
    async function doClear() {
      if (!rawRows.length) { toast('当前没有导入数据', 'error'); return; }
      const printed = sessionBatchIds.length > 0 || currentBatch || printedHashes.size > 0;
      if (printed) {
        // ★ 产生过打印 → 建议先归档；取消归档则升级为4位验证码（防止误丢弃已打印数据）
        if (!confirm('本次数据已产生打印记录。\n\n建议先归档以保留打印批次。\n\n「确定」=立即归档后清空；「取消」=直接丢弃（需验证码）')) {
          // 取消归档 → 随机4位验证码（防误触）
          const ok = window.ERP && typeof window.ERP.promptNumericCode === 'function'
            ? await window.ERP.promptNumericCode('已打印数据 · 直接丢弃验证', '本次数据已打印过。直接丢弃将失去本次所有打印批次关联。请输入下方 4 位验证码确认。')
            : confirm('直接丢弃已打印数据（无验证）？');
          if (!ok) return;
        } else {
          await doArchive();  // 归档成功后已自动清空
          return;
        }
      }
      // ★ 未产生打印 → 仅 confirm（无需验证码）
      const ok = confirm('确定清空本次导入的全部数据吗？（共 ' + rawRows.length + ' 行，清空后需重新导入，不可恢复）');
      if (!ok) return;
      rawRows = []; rawRowsLocation = []; rawRowsGoods = []; previewRows = []; selected = []; warnings = []; ownerName = '';
      currentBatch = ''; sessionBatchIds = []; printedHashes = new Set(); printCounts = new Map();
      printMode = { channel: [], parity: false, level: [] };
      stocktakeMode = MODE_LOCATION;  // ★ 清空后恢复默认库位盘点
      clearDraft();
      render();
      setImportPct(0);
      const f = $('stFile'); if (f) f.value = '';
      toast('已清空本次导入的数据', 'success');
    }

    async function doPrintMain() {
      // ★ 打印前置校验：必须先导入 Excel（导入时已完成数据清洗），否则打印不生效并弹窗提示
      if (!rawRows.length || importPct < 100) {
        alert('尚未导入数据，无法打印。\n\n请先点击「⬆ 导入 Excel」导入盘点表（导入即完成数据清洗），导入成功后再打印。');
        return;
      }
      // ★ 仅当「当前筛选数据」确实打印过才提示（切换库位类型=不同数据→不误报）
      const curHash = contentHash(ownerName, previewRows, stocktakeMode, profile);
      if (printedHashes.has(curHash)) {
        if (!confirm('已有数据被打印过，是否确认再次打印？\n\n确认：继续打印（打印批次顺延排序）\n取消：返回页面')) return;
      }
      const modeText = stocktakeMode === MODE_GOODS ? '货品盘点' : printModeText(printMode);
      const res = await doPrint(previewRows, ownerName, ROWS_PER_PAGE,
        computeOptional(previewRows, profile), '', modeText, stocktakeMode, profile);
      if (res) {
        currentBatch = res.batchNo;
        if (res.batchId) sessionBatchIds.push(res.batchId);  // 本次会话所有批次，归档时全部关联
        printedHashes.add(curHash);
        // ★ 打印次数按行身份累计（仅本次页面期间），供分析界面标色提醒，不影响打印效果
        previewRows.forEach((r) => { const k = rowIdentity(r, stocktakeMode); printCounts.set(k, (printCounts.get(k) || 0) + 1); });
        const pv = $('stPreview'); if (pv) pv.innerHTML = previewTable();
      }
    }

    async function doArchive() {
      // ★ 库位盘点：全部库位类型（不看当前筛选），按库位升序
      //   货品盘点：跳过所有库位筛选，展示全部货品
      // ★ 库位盘点归档用全部类型（不看当前筛选）：百世=TYPES；旺店通=TYPES_WDT
      const allRows = stocktakeMode === MODE_GOODS
        ? rawRows.slice()
        : filterAndSort(rawRows, typesOf(profile), undefined, stocktakeMode, profile);
      if (!allRows.length) { toast('没有可归档的数据', 'error'); return; }
      const modeLabel = stocktakeMode === MODE_GOODS ? '货品盘点' : '全部库位';
      if (!confirm('归档将保存' + modeLabel + '共 ' + allRows.length + ' 行，确认归档吗？')) return;
      try {
        // ★ 未打印却归档：为本次归档生成一个排序批次号；打印过的直接用最近批次号，不重新生成。
        //   本次导入期间所有已打印批次的 ID 一并提交，后端全部关联到本归档。
        let batchNo = currentBatch;
        if (!batchNo) {
          const r = await API.post(API_BASE + '/batches', {
            owner_name: ownerName || '', content_hash: contentHash(ownerName, allRows, stocktakeMode, profile),
            rows: allRows, rows_per_page: ROWS_PER_PAGE, print_time: formatDateTime(new Date()),
          });
          batchNo = r.batch_no || '';
          if (r.batch_id) sessionBatchIds.push(r.batch_id);
        }
        await API.post(API_BASE, {
          rows: allRows, owner_name: ownerName,
          type_filter: stocktakeMode === MODE_GOODS ? '货品盘点' : '全部库位',
          stocktake_mode: stocktakeMode,  // ★ 后端保存盘点方式
          source: instanceSource,  // ★ 实例级固定来源（bests=百世WMS / wdt=旺店通WMS），不受全局时序影响
          rows_per_page: ROWS_PER_PAGE, printed_at: formatDateTime(new Date()),
          batch_no: batchNo,      // 最近批次号（兼容展示）
          batch_ids: sessionBatchIds,  // ★ 本次所有打印批次，全部关联归档
        });
        toast('已归档' + modeLabel + ' ' + allRows.length + ' 行' + (batchNo ? '（批次 ' + batchNo + '）' : ''), 'success');
        // ★ 2026-11-26：归档成功=数据已安全保存→立即清空本地，避免用户再点清空时被要求重复归档
        rawRows = []; rawRowsLocation = []; rawRowsGoods = []; previewRows = []; selected = []; warnings = []; ownerName = '';
        currentBatch = ''; sessionBatchIds = []; printedHashes = new Set(); printCounts = new Map();
        printMode = { channel: [], parity: false, level: [] };
        stocktakeMode = MODE_LOCATION;
        clearDraft();
        render();
        setImportPct(0);
        const f = $('stFile'); if (f) f.value = '';
      } catch (e) { toast('归档失败：' + e.message, 'error'); }
    }

    async function loadArchives() {
      try {
        const r = await API.get(API_BASE, {
          date: archiveFilter.date || '', owner_name: archiveFilter.owner || '',
        });
        archives = r.data || [];
      } catch (e) { archives = []; }
      const box = $('stArchives');
      if (box && archiveOpen) {
        box.innerHTML = archiveTable();
        // ★ 重新 innerHTML 会冲掉 bind() 绑的按钮事件，必须重绑归档行按钮和筛选控件
        bindArchiveRows();
        bindArchiveFilter();
      }
    }

    function bindArchiveFilter() {
      if (!host) return;
      const btn = $('stArchFilterBtn'); if (btn) btn.onclick = () => {
        archiveFilter.date = ($('stArchDate') && $('stArchDate').value) || '';
        archiveFilter.owner = ($('stArchOwner') && $('stArchOwner').value.trim()) || '';
        loadArchives();
      };
      const reset = $('stArchFilterReset'); if (reset) reset.onclick = () => {
        archiveFilter = { date: '', owner: '' };
        loadArchives();
      };
      const ownerInp = $('stArchOwner'); if (ownerInp) ownerInp.onkeydown = (e) => {
        if (e.key === 'Enter' && btn) btn.click();
      };
    }

    async function loadReports(archiveId) {
      try {
        const r = await API.get(API_BASE + '/' + archiveId + '/reports');
        return r.data || [];
      } catch (e) { return []; }
    }

    // 查看/录入：跳转到 ERP 内部独立详情标签页（不在本页内联展开）
    function viewArchive(id) { openDetailTab(id, 'view'); }
    function entryArchive(id) { openDetailTab(id, 'entry'); }

    // 导出：该归档的最新一份盘点报告（未录入则提示先录入）
    async function exportArchive(id) {
      try {
        const reports = await loadReports(id);
        if (!reports.length) { toast('该归档尚未录入盘点，请先「录入盘点结果」生成报告', 'error'); return; }
        const rid = reports[0].report_id;
        await API.download(API_BASE + '/report/' + rid + '/export', '盘点报告.xlsx');
        toast('已导出最新盘点报告', 'success');
      } catch (e) { toast('导出失败：' + e.message, 'error'); }
    }

    async function delArchive(id) {
      // ★ 随机 4 位数字验证（防误触）：验证通过才删除归档
      const ok = window.ERP && ERP.promptNumericCode
        ? await ERP.promptNumericCode('删除归档 · 随机数字验证', '此操作不可恢复，请输入下方随机验证码确认删除。')
        : confirm('确定删除这条归档记录吗？此操作不可恢复。');
      if (!ok) return;
      try {
        await API.del(API_BASE + '/' + id);
        toast('已删除', 'success');
        await loadArchives();
        render();
      } catch (e) { toast('删除失败：' + e.message, 'error'); }
    }

    function bind() {
      const f = $('stFile'); if (f) f.onchange = doImport;
      const cl = $('stClear'); if (cl) cl.onclick = doClear;
      // ★ 盘点方式切换：库位盘点 ↔ 货品盘点
      host.querySelectorAll('input[name="stMode"]').forEach((el) => {
        el.onchange = () => {
          const newMode = el.value;
          if (newMode === stocktakeMode) return;
          stocktakeMode = newMode;
          // ★ 丝滑切换：不重跑清洗，直接切用缓存 rawRowsLocation/rawRowsGoods
          if (stocktakeMode === MODE_GOODS && rawRowsGoods.length) {
            rawRows = rawRowsGoods;
          } else if (stocktakeMode === MODE_LOCATION && rawRowsLocation.length) {
            rawRows = rawRowsLocation;
          }
          // selected/printMode 不丢；仅空时给合理默认
          // ★ 库位类型默认不选、不选时全部展现（2026-11-26 m16985）
          rerenderPrintModeBar();
          refreshPreview();
          saveDraft();
        };
      });
      bindPrintModeBar();
      const pr = $('stPrint'); if (pr) pr.onclick = doPrintMain;
      const ar = $('stArchive'); if (ar) ar.onclick = doArchive;
      // ★ 2026-11-27：点击缩略图 → 全屏放大查看（等比适配屏幕，不裁切不变形）
      const ruleImg = $('stLocRuleImg');
      if (ruleImg) ruleImg.onclick = openLocRuleViewer;
    }

    // ★ 库位编码规则大图查看器：全屏遮罩 + 图片按比例完整适配（contain），
    //   滚轮缩放（30%–8倍）+ 拖拽平移 + 双击复位 + ESC/点击遮罩关闭。
    //   图片源文件为粘贴时的原始字节（2447×1713），放大到 8 倍依然清晰。
    function openLocRuleViewer() {
      const old = document.querySelector('.st-lrv-overlay');
      if (old) old.remove();
      const overlay = document.createElement('div');
      overlay.className = 'st-lrv-overlay';
      overlay.innerHTML =
        '<div class="st-lrv-bar">' +
          '<span class="st-lrv-title">库位编码规则（滚轮缩放 · 拖拽移动 · 双击复位 · ESC 关闭）</span>' +
          '<button type="button" class="st-lrv-close" title="关闭 (Esc)">×</button>' +
        '</div>' +
        '<div class="st-lrv-stage"><img class="st-lrv-img" src="/img/库位编码规则_高清增强版.jpg" alt="库位编码规则" draggable="false"></div>';
      document.body.appendChild(overlay);
      const img = overlay.querySelector('.st-lrv-img');
      const stage = overlay.querySelector('.st-lrv-stage');
      let scale = 1, minS = 0.3, maxS = 8, tx = 0, ty = 0, dragging = false, sx = 0, sy = 0;
      const apply = () => { img.style.transform = 'translate(' + tx + 'px,' + ty + 'px) scale(' + scale + ')'; };
      // 初始适配：CSS max-width/max-height + object-fit:contain 已把图片等比完整适配进舞台，
      // 这里 fit() 只需把缩放复位为 1（避免与 CSS 约束叠加造成双重缩小）。
      const fit = () => { scale = 1; tx = 0; ty = 0; apply(); };
      fit();
      overlay.querySelector('.st-lrv-close').onclick = () => overlay.remove();
      overlay.addEventListener('click', (e) => { if (e.target === stage || e.target === overlay) overlay.remove(); });
      overlay.addEventListener('wheel', (e) => {
        e.preventDefault();
        const r = stage.getBoundingClientRect();
        const cx = e.clientX - r.left - r.width / 2, cy = e.clientY - r.top - r.height / 2;
        const k = e.deltaY < 0 ? 1.15 : 1 / 1.15;
        const ns = Math.max(minS, Math.min(maxS, scale * k));
        // 以鼠标位置为中心缩放：保持光标下的图像点不动
        tx = cx - ((cx - tx) * ns) / scale;
        ty = cy - ((cy - ty) * ns) / scale;
        scale = ns; apply();
      }, { passive: false });
      img.addEventListener('mousedown', (e) => { e.preventDefault(); dragging = true; sx = e.clientX - tx; sy = e.clientY - ty; img.style.cursor = 'grabbing'; });
      window.addEventListener('mousemove', function mv(e) {
        if (!dragging || !document.body.contains(img)) { window.removeEventListener('mousemove', mv); return; }
        tx = e.clientX - sx; ty = e.clientY - sy; apply();
      });
      window.addEventListener('mouseup', () => { dragging = false; if (img) img.style.cursor = 'grab'; });
      img.addEventListener('dblclick', fit);
      overlay.addEventListener('keydown', (e) => { if (e.key === 'Escape') overlay.remove(); });
    }

    // ★ 打印方式栏事件绑定（初次渲染与类型切换后重绘都要调用）
    function bindPrintModeBar() {
      if (!host) return;
      // ★ 库位类型切换：每次 rerenderPrintModeBar 重建 DOM 后必须重新绑定
      host.querySelectorAll('.st-type').forEach((el) => {
        el.onchange = () => {
          selected = Array.prototype.slice.call(host.querySelectorAll('.st-type:checked')).map((x) => x.value);
          sanitizePrintMode();
          rerenderPrintModeBar();
          refreshPreview();
          saveDraft();
        };
      });
      const parity = $('stParity'); if (parity) parity.onchange = () => { printMode.parity = parity.checked; refreshPreview(); };
      // 通道「反选」：只对可选项取反（置灰项本来就是不可选，不参与）
      const inv = $('stChanInvert'); if (inv) inv.onclick = () => {
        host.querySelectorAll('.st-pm-chan').forEach((el) => { if (!el.disabled) el.checked = !el.checked; });
        printMode.channel = Array.prototype.slice.call(host.querySelectorAll('.st-pm-chan:checked')).map((x) => x.value);
        refreshPreview();
      };
      host.querySelectorAll('.st-pm-chan').forEach((el) => {
        el.onchange = () => {
          printMode.channel = Array.prototype.slice.call(host.querySelectorAll('.st-pm-chan:checked')).map((x) => x.value);
          refreshPreview();
        };
      });
      host.querySelectorAll('.st-pm-level').forEach((el) => {
        el.onchange = () => {
          printMode.level = Array.prototype.slice.call(host.querySelectorAll('.st-pm-level:checked')).map((x) => Number(x.value));
          refreshPreview();
        };
      });
    }

    // 归档行按钮绑定（render/loadArchives 重建 DOM 后都要调用）
    function bindArchiveRows() {
      if (!host) return;
      host.querySelectorAll('.st-view').forEach((b) => { b.onclick = () => viewArchive(b.dataset.id); });
      host.querySelectorAll('.st-entry').forEach((b) => { b.onclick = () => entryArchive(b.dataset.id); });
      host.querySelectorAll('.st-arch-export').forEach((b) => { b.onclick = () => exportArchive(b.dataset.id); });
      host.querySelectorAll('.st-del').forEach((b) => { b.onclick = () => delArchive(b.dataset.id); });
      // ★ 需求3：备注按钮 → 弹窗填写并保存
      host.querySelectorAll('.st-remark').forEach((b) => { b.onclick = () => openRemarkDialog(b.dataset.id); });
    }

    // 备注弹窗：填写 → 保存（PUT /:id/remark）→ 刷新归档列表
    function openRemarkDialog(archiveId) {
      const a = archives.find((x) => String(x.archive_id) === String(archiveId)) || {};
      const overlay = document.createElement('div');
      overlay.className = 'modal-overlay';
      overlay.innerHTML =
        '<div class="modal" style="max-width:480px">' +
          '<div class="modal-head"><span>备注：' + esc(a.owner_name || a.archive_name || '') + '</span><button class="close" type="button">×</button></div>' +
          '<div class="modal-body">' +
            '<textarea id="stRemarkInput" rows="4" style="width:100%;box-sizing:border-box;" maxlength="500" placeholder="填写备注（最多500字）">' + esc(a.remark || '') + '</textarea>' +
            (a.remark_time ? '<p style="color:#9ca3af;font-size:12px;margin:6px 0 0;">上次由 ' + esc(a.remark_by || '') + ' 修改于 ' + esc(a.remark_time) + '</p>' : '') +
          '</div>' +
          '<div class="modal-foot"><button class="close" type="button">取消</button>' +
            '<button class="st-btn primary" id="stRemarkSave" type="button">保存</button></div>' +
        '</div>';
      document.body.appendChild(overlay);
      overlay.querySelectorAll('.close').forEach((b) => (b.onclick = () => overlay.remove()));
      const save = overlay.querySelector('#stRemarkSave');
      if (save) save.onclick = async () => {
        const inp = overlay.querySelector('#stRemarkInput');
        const val = inp ? inp.value.trim() : '';
        save.disabled = true;
        try {
          await API.put(API_BASE + '/' + archiveId + '/remark', { remark: val });
          overlay.remove();
          toast('备注已保存', 'success');
          await loadArchives();
        } catch (e) { toast('备注保存失败：' + e.message, 'error'); save.disabled = false; }
      };
    }

    // ★ tabs._view() 直接调用 fn(el)，所以必须返回「渲染函数」而非对象
    return function mount(pageHost) {
      host = pageHost;
      // ★ 刷新后保留：有本地草稿则恢复导入数据（按账号隔离）
      if (!rawRows.length) loadDraft();
      if (rawRows.length) previewRows = filterAndSort(rawRows, selected, printMode, stocktakeMode, profile);
      render();
      setImportPct(importPct);
      loadArchives();
    };
  }

  // ============================ 归档详情独立标签页 ============================
  function createDetailPage() {
    let host = null;
    let detail = null; // { mode:'view'|'entry', archive, rows, reports }
    let entrySt = null; // 录入状态：{ options, submitted_batches, unsubmitted, has_report, report_id }
    let activeOptionKey = 'all'; // 当前录入批次 key：'all'|'batch_<id>'|'unprinted'
    // ★ 2026-11-27 表头筛选：每列一个 Set，存可见值；空 Set / undefined = 全选（不过滤）
    let filterState = {};
    // ★ 单一真值源：所有 colValGetters 在此处构建一次，detailHtml/applyFilterDOM/openFilterMenu 共享
    function buildColValGetters() {
      const dProfile = detailProfile();
      return {
        bc: (r) => cellText(r.goods_barcode),
        nm: (r) => cellText(r.goods_name),
        cd: (r) => cellText(r.goods_code),
        loc: (r) => cellText(r.location),
        av: (r) => cellText(r.avail_qty),
        ac: (r) => (r.actual_qty == null || String(r.actual_qty).trim() === '') ? '未录入' : cellText(r.actual_qty),
        df: (r) => (r.actual_qty == null || String(r.actual_qty).trim() === '') ? '未录入' : String(Number(r.actual_qty) - Number(r.avail_qty || 0)),
        pd: (r) => effDateText(r, 'prod_date', dProfile),
        ed: (r) => effDateText(r, 'expire_date', dProfile),
        sl: (r) => effShelfText(r),
        pp: (r) => cellText(r.purpose),
        gn: (r) => cellText(r.is_genuine),
      };
    }
    const $ = (id) => host ? host.querySelector('#' + String(id).replace(/^#+/, '')) : null;

    // 弹出「未提交批次」提醒：列出剩余批次，点「生成录入」跳到该批次；取消则仅当前批次生效
    function showUnsubmittedDialog(unsubmitted, onPick) {
      const overlay = document.createElement('div');
      overlay.className = 'modal-overlay';
      const items = (unsubmitted || []).map((o) =>
        '<button type="button" class="st-us-item" data-key="' + esc(o.key) + '">' +
          esc(o.label) + (o.total_count != null ? '（' + o.total_count + '行）' : '') +
          ' <span>生成录入 →</span></button>').join('');
      overlay.innerHTML =
        '<div class="modal" style="max-width:480px">' +
          '<div class="modal-head"><span>还有批次未录入</span><button class="close" type="button">×</button></div>' +
          '<div class="modal-body">' +
            '<p style="color:#b45309;font-size:13px;margin:0 0 10px">以下批次/数据尚未提交实盘数，请点击对应项继续录入：</p>' +
            '<div class="st-us-list">' + items + '</div>' +
          '</div>' +
          '<div class="modal-foot"><button class="close" type="button">取消</button></div>' +
        '</div>';
      document.body.appendChild(overlay);
      overlay.querySelectorAll('.close').forEach((b) => (b.onclick = () => overlay.remove()));
      overlay.querySelectorAll('.st-us-item').forEach((b) => (b.onclick = () => {
        overlay.remove();
        if (typeof onPick === 'function') onPick(b.dataset.key);
      }));
    }

    // ★ 归档来源决定口径：wdt=旺店通（WDT_LABELS + 是否正品），bests=百世（现状）
    function detailProfile() { return (detail && detail.archive && detail.archive.source === 'wdt') ? PROFILE_WDT : PROFILE_BESTS; }

    function detailHtml() {
      if (!detail) return '<p class="st-empty">正在加载归档数据…</p>';
      const isEntry = detail.mode === 'entry';
      const rows = detail.rows || [];
      // ★ 盘点方式：从 archive 对象读取（后端已加 stocktake_mode 字段）
      const archiveMode = (detail.archive && detail.archive.stocktake_mode) || MODE_LOCATION;
      const isGoods = archiveMode === MODE_GOODS;
      const dProfile = detailProfile();
      const L = isWdt(dProfile)
        ? { code: WDT_LABELS.goods_code, location: WDT_LABELS.location, avail: WDT_LABELS.avail_qty, purpose: WDT_LABELS.purpose }
        : { code: '代码', location: '库位', avail: '可用数量', purpose: '库位用途' };
      const genuine = isWdt(dProfile) ? ['是否正品'] : [];
      // ★ 2026-11-25 新序（与打印模板一致）：序号/条码/名称/代码/库位/可用数量/实盘数量/差异/生产日期/失效日期/保质期 + 库位用途
      //   货品盘点时去掉「库位」「库位用途」列；旺店通改字段名并在末尾加「是否正品」
      // ★ 2026-11-28：末尾新增「备注」列——录入时改过日期/保质期的，展示修改前的原数据
      const head = isGoods
        ? ['序号', '条码', '名称', L.code, L.avail, '实盘数量', '差异', '生产日期', '失效日期', '保质期'].concat(genuine).concat(['备注'])
        : ['序号', '条码', '名称', L.code, L.location, L.avail, '实盘数量', '差异', '生产日期', '失效日期', '保质期', L.purpose].concat(genuine).concat(['备注']);
      // ★ 每列对应的 filter key（用于 th data-col 和 filterState）；null=不做筛选（序号/备注）
      const colKeys = isGoods
        ? [null, 'bc', 'nm', 'cd', 'av', 'ac', 'df', 'pd', 'ed', 'sl'].concat(genuine.length ? ['gn'] : []).concat([null])
        : [null, 'bc', 'nm', 'cd', 'loc', 'av', 'ac', 'df', 'pd', 'ed', 'sl', 'pp'].concat(genuine.length ? ['gn'] : []).concat([null]);
      // 列值 getter（单一真值源，复用 createDetailPage 闭包内的 buildColValGetters）
      const colValGetters = buildColValGetters();
      const applyRowFilter = (r) => {
        for (const k in filterState) {
          const set = filterState[k]; if (!set || set.size === 0) continue;
          const g = colValGetters[k]; if (!g) continue;
          if (!set.has(g(r))) return false;
        }
        return true;
      };
      // th 渲染：带 data-col + 筛选图标 + 激活时高亮
      const ths = head.map((h, i) => {
        const ck = colKeys[i];
        if (!ck) return '<th>' + h + '</th>';
        const active = filterState[ck] && filterState[ck].size > 0 ? ' st-filter-active' : '';
        return '<th data-col="' + ck + '" class="st-filterable' + active + '">' + h + ' <span class="st-filter-icon">▾</span></th>';
      }).join('');
      // ★ 2026-11-28：录入时三个日期/保质期列可编辑（文本框，避免非标准值被 date 控件吞掉）
      //   修改值写进 r.date_edits；原身份字段 prod_date/expire_date 不动，行指纹仍按原始值匹配。
      const dateCellHtml = (r, i, field) => {
        const origText = field === 'shelf' ? shelfLifeText(r) : dateCellText(r[field], dProfile);
        const effText = field === 'shelf' ? effShelfText(r) : effDateText(r, field, dProfile);
        const edited = (r.date_edits && Object.prototype.hasOwnProperty.call(r.date_edits, field) &&
          String(r.date_edits[field] == null ? '' : r.date_edits[field]).trim() !== '');
        if (isEntry) {
          return '<td class="st-date-cell' + (edited ? ' st-date-edited' : '') + '">' +
            '<input type="text" class="st-date-edit" data-idx="' + i + '" data-field="' + field + '"' +
            ' value="' + esc(effText) + '" placeholder="—" title="' + (edited ? '原：' + esc(origText) : '可修改') + '" style="width:104px;">' +
            (edited ? '<span class="st-date-flag" title="已修改">✎</span>' : '') + '</td>';
        }
        return '<td' + (edited ? ' class="st-date-edited" title="原：' + esc(origText) + '"' : '') + '>' + esc(effText) + '</td>';
      };
      // ★ 2026-11-28：手工补录（盘盈）行——字段可编辑，置顶 + 标签标识
      //   IDENTITY_FIELDS（条码/名称/代码）任一有值后，其余【空】项统一在输入框正下方显示「选填」
      const manualTextCell = (r, i, field, ph) => {
        if (isEntry && r.is_manual) {
          const isIdentity = (field === 'goods_barcode' || field === 'goods_name' || field === 'goods_code');
          const optHint = isIdentity
            ? '<span class="st-opt-hint" style="display:none;">选填</span>' : '';
          // 用 .st-manual-field 竖向包裹，保证「选填」提示永远在输入框正下方且三项完全对齐
          return '<td><div class="st-manual-field">' +
            '<input type="text" class="st-manual-input' + (isIdentity ? ' st-identity' : '') + '" data-idx="' + i + '" data-field="' + field +
            '" value="' + esc(r[field] == null ? '' : r[field]) + '" placeholder="' + (ph || '必填') + '">' +
            optHint + '</div></td>';
        }
        return '<td>' + esc(r[field] == null ? '' : r[field]) + '</td>';
      };
      const trs = rows.map((r, i) => {
        // ★ 未录入（实盘为空）→ 显示「未录入」，不再按 0 或可用数量冒充
        const miss = r.actual_qty == null || String(r.actual_qty).trim() === '';
        const diff = miss ? null : (Number(r.actual_qty) - Number(r.avail_qty || 0));
        const manual = !!r.is_manual;
        const rowCls = [manual ? 'st-manual-row' : '', (isEntry && !miss && diff !== 0 ? 'st-diff-row' : '')].filter(Boolean).join(' ');
        // ★ 2026-11-28：盘盈行备注不再自动填「盘盈及数量」——默认空，用户可手动录入；
        //   普通行备注保持原逻辑（日期修改说明）
        const noteText = manual ? (r.remark || '') : dateEditNote(r, dProfile);
        // 实盘输入框（手工行同样可编辑，且必填非负整数）
        const actualCell = isEntry
          ? '<td><input type="text" inputmode="numeric" class="st-actual' + (manual ? ' st-actual-manual' : '') + '" data-idx="' + i +
            '" value="' + esc(r.actual_qty == null || r.actual_qty === '' ? '' : r.actual_qty) + '" placeholder="' + (manual ? '必填' : '未录入') + '" style="width:80px;"></td>'
          : '<td' + (miss ? ' style="color:#b45309;"' : '') + '>' + (miss ? '未录入' : esc(r.actual_qty)) + '</td>';
        return '<tr data-row="' + i + '"' + (rowCls ? ' class="' + rowCls + '"' : '') +
          (!applyRowFilter(r) ? ' style="display:none;"' : '') + '>' +
          '<td>' + (manual ? '<span class="st-manual-badge">盘盈</span>' : (i + 1)) +
            (manual && isEntry ? ' <button type="button" class="st-manual-del" data-idx="' + i + '" title="删除此补录行">✕</button>' : '') + '</td>' +
          manualTextCell(r, i, 'goods_barcode', '条码') +
          manualTextCell(r, i, 'goods_name', '名称') +
          manualTextCell(r, i, 'goods_code', '代码') +
          (isGoods ? '' : manualTextCell(r, i, 'location', '库位')) +
          (manual
            // ★ 2026-11-28：盘盈行可用数量固定 0、只读（不可填写，无法修改）
            ? '<td><input type="text" class="st-manual-avail" value="0" readonly title="盘盈行可用数量固定为 0" style="width:56px;background:#f3f4f6;color:#9ca3af;"></td>'
            : '<td>' + esc(r.avail_qty) + '</td>') +
          actualCell +
          '<td' + (miss ? ' style="color:#b45309;"' : '') + '>' + (miss ? '未录入' : diff) + '</td>' +
          dateCellHtml(r, i, 'prod_date') +
          dateCellHtml(r, i, 'expire_date') +
          dateCellHtml(r, i, 'shelf') +
          (isGoods ? '' : (manual
            // ★ 2026-11-28：盘盈行库位用途固定「盘盈」、只读（不可编辑）
            ? (isEntry
              ? '<td><input type="text" value="盘盈" readonly title="盘盈行库位用途固定为 盘盈" style="width:76px;background:#f3f4f6;color:#9ca3af;border:none;text-align:center;"></td>'
              : '<td>' + esc(r.purpose == null ? '' : r.purpose) + '</td>')
            : manualTextCell(r, i, 'purpose', '用途'))) +
          (isWdt(dProfile) ? '<td>' + esc(r.is_genuine) + '</td>' : '') +
          (isEntry && manual
            // ★ 2026-11-28：盘盈行备注默认空，可由用户手动录入（不自动生成「盘盈及数量」）
            ? '<td class="st-remark-cell"><input type="text" class="st-manual-remark" data-idx="' + i +
              '" value="' + esc(r.remark || '') + '" placeholder="选填" title="备注（选填）" style="width:100%;min-width:120px;"></td>'
            : '<td class="st-remark-cell" data-role="note" title="' + esc(noteText) + '">' + esc(noteText) + '</td>') +
          '</tr>';
      }).join('');
      const reports = (detail.reports || []).map((p) =>
        '<span class="st-report"><a href="javascript:;" class="st-view-report" data-id="' + p.report_id + '">' +
          esc(p.report_name) + '</a> <span style="color:#9ca3af;">(' + esc(p.created_by) + ' ' + esc(p.created_at) + ')</span> ' +
          '<a href="javascript:;" class="st-export-report" data-id="' + p.report_id + '">⬇导出</a></span>').join(' ');
      return '<div class="st-page">' +
        '<div class="st-detail-head">' +
          '<h3>' + (isEntry ? '✏️ 录入盘点结果' : '🔍 归档详情') + '：' + esc(detail.archive.archive_name || detail.archive.owner_name) + '</h3>' +
          '<div class="st-detail-ops">' +
            '<button id="stBack" class="st-btn ghost" type="button" title="返回盘点结果录入页">← 返回录入</button>' +
            (isEntry
              ? '<button id="stAddManualRow" class="st-btn" type="button">＋ 新增盘盈行</button>' +
                ' <button id="stSubmitCount" class="st-btn primary" type="button">✅ 提交并生成报告</button>'
              : '<button id="stDetailExport" class="st-btn" type="button">⬇ 导出</button>') +
          '</div>' +
        '</div>' +
        (isEntry
          ? '<div class="st-batch-bar"><label>录入批次：' +
            '<select id="stBatchSel" class="st-sel">' +
              (entrySt && entrySt.options ? entrySt.options : [{ key: 'all', label: '全部' }]).map((o) =>
                '<option value="' + esc(o.key) + '"' + (activeOptionKey === o.key ? ' selected' : '') + '>' +
                  esc(o.label) + (o.print_time ? ' · ' + esc(o.print_time) : '') +
                  (o.total_count != null ? '（' + o.total_count + '行）' : '') +
                  (entrySt && entrySt.submitted_batches && entrySt.submitted_batches.indexOf(o.key) >= 0 ? ' ✓已提交' : '') +
                '</option>').join('') +
            '</select></label>' +
            '<span class="st-batch-tip">每次只填一个批次；「全部」汇总所有行，未打印数据也可单独录入。</span></div>'
          : '') +
        (isEntry ? '<p class="st-desc">实盘数量默认填充为「' + (isWdt(dProfile) ? WDT_LABELS.avail_qty : '可用包装数量') + '」，请按实际盘点修改；提交后生成盘点报告（差异=实盘-可用）。</p>' : '') +
        '<div class="st-preview"><table class="st-table"><thead><tr>' + ths +
          '</tr></thead><tbody>' + trs + '</tbody></table></div>' +
        (!isEntry ? '<div class="st-reports"><h4>盘点报告</h4>' + (reports || '<span style="color:#9ca3af;">暂无报告，可点「录入盘点结果」生成。</span>') + '</div>' : '') +
        '</div>';
    }

    function render() {
      if (!host) return;
      host.innerHTML = detailHtml();
      bindDetail();
    }

    // ★ 2026-11-27 表头筛选：批量应用 filterState 到 DOM（只改 display，不改 DOM 顺序）
    function applyFilterDOM() {
      if (!host || !detail) return;
      // 用单一真值源 buildColValGetters()
      const colValGetters = buildColValGetters();
      const tbody = host.querySelector('.st-table tbody');
      if (!tbody) return;
      const trs = tbody.querySelectorAll('tr');
      trs.forEach((tr) => {
        const ri = Number(tr.dataset.row);
        const r = detail.rows[ri];
        if (!r) return;
        let show = true;
        for (const k in filterState) {
          const set = filterState[k]; if (!set || set.size === 0) continue;
          const g = colValGetters[k]; if (!g) continue;
          if (!set.has(g(r))) { show = false; break; }
        }
        tr.style.display = show ? '' : 'none';
      });
      // th 激活态
      host.querySelectorAll('th.st-filterable').forEach((th) => {
        const ck = th.dataset.col;
        if (filterState[ck] && filterState[ck].size > 0) th.classList.add('st-filter-active');
        else th.classList.remove('st-filter-active');
      });
      // ★ 可见行数提示：让用户直接看到筛选效果
      const allTr = tbody.querySelectorAll('tr');
      const visible = Array.from(allTr).filter((t) => t.style.display !== 'none').length;
      const total = allTr.length;
      let hint = host.querySelector('.st-filter-hint');
      const hasActive = Object.keys(filterState).some((k) => filterState[k] && filterState[k].size > 0);
      if (!hint) {
        hint = document.createElement('div');
        hint.className = 'st-filter-hint';
        hint.style.cssText = 'padding:6px 10px;margin:6px 0;font-size:13px;background:#eff6ff;color:#1e40af;border-radius:4px;display:none;';
        const table = host.querySelector('.st-table');
        if (table && table.parentNode) table.parentNode.insertBefore(hint, table);
      }
      if (hasActive && visible !== total) {
        hint.style.display = '';
        hint.textContent = '📋 筛选后显示 ' + visible + ' / ' + total + ' 行 （表头点 ▾ 可调整筛选条件）';
      } else if (hasActive) {
        hint.style.display = '';
        hint.textContent = '📋 当前筛选条件下全部 ' + visible + ' 行均匹配';
      } else {
        hint.style.display = 'none';
      }
    }

    // ★ 弹出筛选下拉：生成 DOM → 定位 → 注册关闭事件 → 返回可交互的 overlay 对象
    function openFilterMenu(th) {
      const colKey = th.dataset.col;
      if (!colKey || !detail) return;
      // 用单一真值源 buildColValGetters()
      const colValGetters = buildColValGetters();
      const getter = colValGetters[colKey];
      if (!getter) return;
      // 取当前批次所有行的唯一值（保持出现顺序）
      const seen = new Set();
      const allVals = [];
      (detail.rows || []).forEach((r) => { const v = getter(r); if (!seen.has(v)) { seen.add(v); allVals.push(v); } });
      allVals.sort((a, b) => String(a).localeCompare(String(b)));
      // 当前已选（空 Set 表示全选）
      const currentSel = filterState[colKey];
      const isAll = !currentSel || currentSel.size === 0;
      const checkedMap = {}; allVals.forEach((v) => { checkedMap[v] = isAll ? true : currentSel.has(v); });
      // 构建菜单 DOM
      const overlay = document.createElement('div');
      overlay.className = 'st-col-filter';
      const searchHtml = '<input type="text" class="st-col-filter-search" placeholder="🔍 搜索…" />';
      const allHtml = '<label class="st-col-filter-item st-col-filter-all"><input type="checkbox" data-raw="__all__"' + (isAll ? ' checked' : '') + ' /> (全选/全不选)</label>';
      const itemsHtml = allVals.map((v) =>
        '<label class="st-col-filter-item"><input type="checkbox" data-raw="' + esc(v) + '"' + (checkedMap[v] ? ' checked' : '') + ' /> ' + esc(v) + '</label>'
      ).join('');
      overlay.innerHTML =
        '<div class="st-col-filter-foot"><button type="button" class="cancel">取消</button>' +
        '<button type="button" class="clear">清除筛选</button>' +
        '<button type="button" class="ok">确定</button></div>' +
        searchHtml + '<div class="st-col-filter-list">' + allHtml + itemsHtml + '</div>';
      document.body.appendChild(overlay);
      // 定位：th 下方；边界修正
      const rect = th.getBoundingClientRect();
      const ow = 300, oh = Math.min(420, 60 + allVals.length * 28 + 50);
      let left = rect.left, top = rect.bottom + window.scrollY + 4;
      if (left + ow > window.innerWidth - 8) left = window.innerWidth - ow - 8;
      if (left < 8) left = 8;
      if (top + oh > window.innerHeight + window.scrollY - 8) top = Math.max(window.scrollY + 8, rect.top + window.scrollY - oh - 4);
      overlay.style.left = left + 'px';
      overlay.style.top = top + 'px';
      overlay.style.width = ow + 'px';
      // 简化交互：去掉实时预览，确定时才一次性写 filterState + 刷新 DOM
      const boxes = overlay.querySelectorAll('input[type=checkbox]');
      const allBox = overlay.querySelector('input[data-raw="__all__"]');
      const itemBoxes = overlay.querySelectorAll('input[type=checkbox]:not([data-raw="__all__"])');
      const rawOf = (b) => b.getAttribute('data-raw');
      const refreshAll = () => {
        const allVisibleBoxes = Array.from(itemBoxes).filter((b) => b.closest('label') && b.closest('label').style.display !== 'none');
        if (allVisibleBoxes.length === 0) return;
        const allChecked = allVisibleBoxes.every((b) => b.checked);
        allBox.checked = allChecked;
      };
      allBox.onchange = () => {
        const checked = allBox.checked;
        itemBoxes.forEach((b) => { if (b.closest('label') && b.closest('label').style.display !== 'none') b.checked = checked; });
      };
      itemBoxes.forEach((b) => (b.onchange = refreshAll));
      refreshAll();
      // 搜索只控制菜单内列表隐藏
      const searchInp = overlay.querySelector('.st-col-filter-search');
      searchInp.oninput = () => {
        const q = searchInp.value.trim().toLowerCase();
        itemBoxes.forEach((b) => {
          const li = b.closest('label'); if (!li) return;
          if (!q) {
            li.style.display = '';
          } else {
            const match = String(rawOf(b)).toLowerCase().indexOf(q) >= 0;
            li.style.display = match ? '' : 'none';
            if (match) b.checked = true;   // 匹配搜索词 → 自动勾选
            else b.checked = false;       // 不匹配 → 隐藏 + 取消勾选
          }
        });
        refreshAll();
      };
      let onDocMouseDown, onDocKey;
      const cleanup = () => {
        if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
        document.removeEventListener('mousedown', onDocMouseDown);
        document.removeEventListener('keydown', onDocKey);
      };
      const confirm = () => {
        const chosen = new Set();
        itemBoxes.forEach((b) => { if (b.checked) chosen.add(rawOf(b)); });
        if (chosen.size === allVals.length || chosen.size === 0) delete filterState[colKey];
        else filterState[colKey] = chosen;
        cleanup();
        applyFilterDOM();
      };
      const cancel = () => { cleanup(); };
      onDocMouseDown = (ev) => { if (!overlay.contains(ev.target)) cancel(); };
      onDocKey = (ev) => {
        if (ev.key === 'Escape') { cancel(); ev.preventDefault(); }
        else if (ev.key === 'Enter') { confirm(); ev.preventDefault(); }
      };
      document.addEventListener('mousedown', onDocMouseDown);
      document.addEventListener('keydown', onDocKey);
      overlay.querySelector('.cancel').onclick = cancel;
      overlay.querySelector('.clear').onclick = () => {
        delete filterState[colKey]; cleanup(); applyFilterDOM();
      };
      overlay.querySelector('.ok').onclick = confirm;
      searchInp.focus();
      // 搜索框内按 Enter = 直接确定筛选
      searchInp.onkeydown = (ev) => {
        if (ev.key === 'Enter') { confirm(); ev.preventDefault(); ev.stopPropagation(); }
      };
    }

    function bindDetail() {
      const back = $('stBack'); if (back) back.onclick = () => {
        // ★ 2026-11-28：统一返回「盘点结果录入」页（stocktake_archive），并携带当前归档上下文，
        //   让归档列表自动定位/高亮刚才操作的批次，无需重新筛选查找。
        const ctx = detail && detail.archive ? {
          archive_id: detail.archive.archive_id,
          owner_name: detail.archive.owner_name || detail.archive.archive_name || '',
          source: detail.archive.source || ''
        } : null;
        if (typeof window !== 'undefined') window.__STOCKTAKE_RETURN_FOCUS__ = ctx;
        // 判断归档页是否为 keep-alive 缓存标签：若是，mount 不会再跑，需显式触发 reload 消费上下文
        const cached = typeof ERP !== 'undefined' && ERP.tabs && ERP.tabs.views && ERP.tabs.views[ARCHIVE_PAGE];
        if (typeof ERP !== 'undefined' && ERP.tabs && typeof ERP.tabs.open === 'function') {
          ERP.tabs.open(ARCHIVE_PAGE);
        } else if (typeof ERP !== 'undefined' && typeof ERP._go === 'function') {
          ERP._go(ARCHIVE_PAGE);
        }
        if (cached && typeof window !== 'undefined' && typeof window.ERP_STOCKTAKE_ARCHIVE_RELOAD === 'function') {
          window.ERP_STOCKTAKE_ARCHIVE_RELOAD();
        }
      };
      if (!detail) return;
      const isEntry = detail.mode === 'entry';
      const sub = $('stSubmitCount'); if (sub) sub.onclick = submitCount;
      // ★ 表头筛选 th 点击 → 打开下拉
      const filterableThs = host.querySelectorAll('th.st-filterable');
      filterableThs.forEach((th) => {
        th.onclick = (ev) => { ev.stopPropagation(); openFilterMenu(th); };
      });
      // 首次 render 后应用 filterState
      applyFilterDOM();
      // ★ 2026-11-25 需求1：归档详情「查看」取消打印按钮及其功能（只保留导出）
      //   （原 stDetailPrint 按钮与 dp.onclick 已移除；doPrint 仍供主页面「打印」使用）
      // ★ 归档详情「导出」：把当前归档数据导出为 Excel（前端 SheetJS 生成，与页面内容同源）
      const ex = $('stDetailExport'); if (ex) ex.onclick = () => exportDetailExcel(ex);
      // 批次切换：按 key 加载对应行（全部 / 批次N / 未打印数据）
      const bs = $('stBatchSel'); if (bs) bs.onchange = async () => {
        activeOptionKey = bs.value || 'all';
        await loadOptionRows(activeOptionKey);
      };
      if (isEntry) host.querySelectorAll('.st-actual').forEach((inp) => {
        // ★ 2026-11-25：聚焦/点入输入单元格 → 整行高亮（淡绿），失焦取消
        const rowEl = inp.closest('tr');
        inp.onfocus = () => { if (rowEl) rowEl.classList.add('st-row-focused'); };
        inp.onblur = () => { if (rowEl) rowEl.classList.remove('st-row-focused'); };
        // ★ 2026-11-27：盘点结果录入——禁止鼠标滚轮改变数值，避免误操作
        inp.addEventListener('wheel', (e) => { e.preventDefault(); }, { passive: false });
        inp.oninput = () => {
          const i = Number(inp.dataset.idx);
          detail.rows[i].actual_qty = inp.value;
          // ★ 2026-11-28：实时数量校验提示（非负整数）
          const err = qtyError(inp.value, '实盘数量', { allowBlank: !detail.rows[i].is_manual });
          inp.classList.toggle('st-qty-invalid', !!err);
          inp.title = err || '';
          const tr = inp.closest('tr');
          if (tr) {
            const diff = inp.value === '' || err
              ? ''
              : Number(inp.value) - Number(detail.rows[i].avail_qty || 0);
            const tds = tr.querySelectorAll('td');
            // ★ 2026-11-25 修复：差异=第8列(索引7)，原先误写 tds[9]（失效日期列）导致差异列显示旧值
            if (tds.length >= 8) tds[7].textContent = diff === '' ? '未录入' : diff;
            tr.classList.toggle('st-diff-row', diff !== '' && diff !== 0);
          }
        };
      });
      // ★ 2026-11-28：手工补录行——字段编辑 / 删除 / 新增（可用数量只读固定 0，不绑定）
      if (isEntry) {
        // ★ 2026-11-28：条码/名称/代码联动「选填」标注
        //   任一有值 → 其余【空】项在输入框正下方显示「选填」；三项全空 → 全部隐藏（回到必填校验）
        const refreshIdentityHints = (tr) => {
          if (!tr) return;
          const idInps = Array.from(tr.querySelectorAll('.st-manual-input.st-identity'));
          const anyFilled = idInps.some((el) => String(el.value).trim() !== '');
          idInps.forEach((el) => {
            const hint = el.closest('.st-manual-field').querySelector('.st-opt-hint');
            const empty = String(el.value).trim() === '';
            // 只有「任一已填 且 本项为空」才显示选填，位置统一在框下方
            if (hint) hint.style.display = (anyFilled && empty) ? '' : 'none';
            if (!empty) el.classList.remove('st-qty-invalid');
          });
        };
        // 初始化：已有值（回填的盘盈行）也显示选填标注
        host.querySelectorAll('tr.st-manual-row').forEach(refreshIdentityHints);
        host.querySelectorAll('.st-manual-input').forEach((inp) => {
          const i = Number(inp.dataset.idx), field = inp.dataset.field;
          inp.oninput = () => {
            if (detail.rows[i]) detail.rows[i][field] = inp.value;
            inp.classList.remove('st-qty-invalid');
            refreshIdentityHints(inp.closest('tr'));
          };
        });
        // ★ 2026-11-28：盘盈行备注——用户手动录入，随录入提交保存
        host.querySelectorAll('.st-manual-remark').forEach((inp) => {
          const i = Number(inp.dataset.idx);
          inp.oninput = () => { if (detail.rows[i]) detail.rows[i].remark = inp.value; };
        });
        host.querySelectorAll('.st-manual-del').forEach((btn) => {
          btn.onclick = () => {
            const i = Number(btn.dataset.idx);
            detail.rows.splice(i, 1);
            render();
            toast('已删除补录行', 'success');
          };
        });
        const addBtn = $('stAddManualRow');
        if (addBtn) addBtn.onclick = () => {
          const isGoodsMode = (detail.archive && detail.archive.stocktake_mode === MODE_GOODS);
          const newRow = {
            is_manual: true,
            manual_id: 'manual_' + Date.now() + '_' + Math.floor(Math.random() * 1000),
            location: '', goods_code: '', goods_barcode: '', goods_name: '',
            prod_date: '', expire_date: '', shelf_life: '', shelf_unit: '',
            stock_qty: '', avail_qty: '0', actual_qty: '',
            purpose: '盘盈', is_genuine: '', // ★ 2026-11-28：库位用途默认「盘盈」（可改，不强制校验）
          };
          if (isGoodsMode) newRow.location = '';
          detail.rows.unshift(newRow); // 置顶
          render();
          toast('已新增盘盈行（已置顶）：可用数量固定 0，请至少填写条码/名称/代码中的一项', 'success');
        };
      }
      // ★ 2026-11-28：生产日期/失效日期/保质期——可编辑修改，写入 r.date_edits
      if (isEntry) host.querySelectorAll('.st-date-edit').forEach((inp) => {
        const field = inp.dataset.field;
        const rowEl = inp.closest('tr');
        const isDateField = (field === 'prod_date' || field === 'expire_date');
        inp.onfocus = () => { if (rowEl) rowEl.classList.add('st-row-focused'); };
        inp.onblur = () => { if (rowEl) rowEl.classList.remove('st-row-focused'); };
        inp.addEventListener('wheel', (e) => { e.preventDefault(); }, { passive: false });
        // ★ 2026-11-28：日期字段输入时即时把 / . 转成 -，并做合法性校验提示
        if (isDateField) inp.oninput = () => {
          const norm = normalizeDateInput(inp.value);
          if (norm !== inp.value) inp.value = norm;
          const err = dateError(norm, field === 'prod_date' ? '生产日期' : '失效日期', { allowBlank: true });
          inp.classList.toggle('st-qty-invalid', !!err);
          inp.title = err || inp.title;
        };
        inp.onchange = () => {
          const i = Number(inp.dataset.idx);
          const r = detail.rows[i];
          if (!r) return;
          // 日期字段保存前统一规范化 + 校验
          let val = inp.value.trim();
          if (isDateField && val) {
            val = normalizeDateInput(val);
            inp.value = val;
            const err = dateError(val, field === 'prod_date' ? '生产日期' : '失效日期', { allowBlank: true });
            if (err) { toast(err, 'error'); inp.classList.add('st-qty-invalid'); return; }
            inp.classList.remove('st-qty-invalid');
          }
          if (!r.date_edits) r.date_edits = {};
          const origText = field === 'shelf' ? shelfLifeText(r) : dateCellText(r[field], detailProfile());
          if (val === '' || val === origText) delete r.date_edits[field];
          else r.date_edits[field] = val;
          if (!Object.keys(r.date_edits).length) delete r.date_edits;
          // 刷新本行的「已修改」标记 + 备注单元格
          const edited = r.date_edits && Object.prototype.hasOwnProperty.call(r.date_edits, field) &&
            String(r.date_edits[field] == null ? '' : r.date_edits[field]).trim() !== '';
          const td = inp.closest('td');
          if (td) {
            td.classList.toggle('st-date-edited', !!edited);
            inp.title = edited ? '原：' + origText : '可修改';
            const flagEl = td.querySelector('.st-date-flag');
            if (edited && !flagEl) td.insertAdjacentHTML('beforeend', '<span class="st-date-flag" title="已修改">✎</span>');
            if (!edited && flagEl) flagEl.remove();
          }
          const noteTd = rowEl && rowEl.querySelector('td[data-role="note"]');
          if (noteTd) { const note = dateEditNote(r, detailProfile()); noteTd.textContent = note; noteTd.title = note; }
        };
      });
      host.querySelectorAll('.st-view-report').forEach((a) => { a.onclick = () => viewReport(a.dataset.id); });
      host.querySelectorAll('.st-export-report').forEach((a) => {
        a.onclick = async () => {
          // ★ 导出前检查未录入批次：仅提醒，不再把未提交实盘按 0 计算
          //   （未录入的行在报告里显示「未录入」、汇总显示「数据不全」）
          let remaining = [];
          try {
            const rr = await API.get(API_BASE + '/report/' + a.dataset.id);
            remaining = (rr.data.status && rr.data.status.unsubmitted) || [];
          } catch (e) { /* 检查失败不阻塞导出 */ }
          if (remaining.length) {
            const ok = confirm('有批次未录入（' + remaining.map((o) => o.label).join('、') + '）或数据未录入。\n\n点「确定」继续导出（未录入的实盘数量显示为「未录入」，汇总显示「数据不全」）；点「取消」返回继续录入。');
            if (!ok) return;
          }
          API.download(API_BASE + '/report/' + a.dataset.id + '/export', '盘点报告.xlsx')
            .catch((e) => toast('导出失败：' + e.message, 'error'));
        };
      });
    }

    // ★ 归档详情「导出」：把当前展示的数据导出为 Excel（前端 SheetJS 生成）
    //   列与页面一致：序号/库位/货物代码/货物条码/货物名称/库位用途/生产日期/失效日期/库存数量/可用包装数量/实盘数量/差异
    //   数量写数值类型（Excel 可直接求和/排序）；未录入显示「未录入」。
    async function exportDetailExcel(btn) {
      if (!detail || !detail.rows || !detail.rows.length) { toast('没有可导出的数据', 'error'); return; }
      if (!window.XLSX) {
        if (!(typeof ERP !== 'undefined' && ERP.ensureXlsx)) { toast('导出组件不可用，请刷新页面重试', 'error'); return; }
        const old = btn ? btn.textContent : '';
        if (btn) { btn.disabled = true; btn.textContent = '加载组件…'; }
        try { await ERP.ensureXlsx(); } catch (e) {
          if (btn) { btn.disabled = false; btn.textContent = old; }
          toast('导出组件加载失败，请检查网络后重试', 'error'); return;
        }
        if (btn) { btn.disabled = false; btn.textContent = old; }
        if (!window.XLSX) { toast('Excel 导出库未加载', 'error'); return; }
      }
      if (btn) { btn.disabled = true; btn.textContent = '导出中…'; }
      try {
        const XLSX = window.XLSX;
        const dProfile = detailProfile();
        const wdt = isWdt(dProfile);
        // ★ 2026-11-25 新序（与页面/打印一致）：序号/条码/名称/代码/库位/可用数量/实盘数量/差异/生产日期/失效日期/保质期 + 库位用途
        //   旺店通改字段名并在末尾加「是否正品」
        // ★ 2026-11-28：生产/失效/保质期用修改后有效值，末尾加「备注」写明原数据
        const head = wdt
          ? ['序号', '条码', '名称', WDT_LABELS.goods_code, WDT_LABELS.location, WDT_LABELS.avail_qty, '实盘数量', '差异', '生产日期', '失效日期', '保质期', WDT_LABELS.purpose, '是否正品', '备注']
          : ['序号', '条码', '名称', '代码', '库位', '可用数量', '实盘数量', '差异', '生产日期', '失效日期', '保质期', '库位用途', '备注'];
        const body = detail.rows.map((r, i) => {
          const miss = r.actual_qty == null || String(r.actual_qty).trim() === '';
          const diff = miss ? null : (Number(r.actual_qty) - Number(r.avail_qty || 0));
          const row = [
            i + 1,
            cellText(r.goods_barcode),
            cellText(r.goods_name),
            cellText(r.goods_code),
            cellText(r.location),
            toNum(r.avail_qty),
            miss ? '未录入' : toNum(r.actual_qty),
            miss ? '未录入' : diff,
            effDateText(r, 'prod_date', dProfile),
            effDateText(r, 'expire_date', dProfile),
            effShelfText(r),
            cellText(r.purpose),
          ];
          if (wdt) row.push(cellText(r.is_genuine));
          // ★ 2026-11-28（已修订）：盘盈行备注默认空，只显示用户手动录入的 remark；普通行保持日期修改说明
          const note = r.is_manual ? (r.remark || '') : dateEditNote(r, dProfile);
          row.push(note);
          return row;
        });
        const aoa = [head].concat(body);
        const ws = XLSX.utils.aoa_to_sheet(aoa);
        // 列宽（近似页面比例，便于阅读）
        ws['!cols'] = [{ wch: 6 }, { wch: 18 }, { wch: 30 }, { wch: 17 }, { wch: 13 },
          { wch: 14 }, { wch: 11 }, { wch: 10 }, { wch: 13 }, { wch: 13 }, { wch: 10 }, { wch: 12 }];
        if (wdt) ws['!cols'].push({ wch: 12 });
        ws['!cols'].push({ wch: 30 }); // 备注列
        const wb = XLSX.utils.book_new();
        // ★ 2026-11-25 需求3：新增「货品汇总」sheet（按货物代码/条码/名称合并，无日期，做总汇总）
        const gHead = ['序号', '货物代码', '货物条码', '货物名称', (wdt ? WDT_LABELS.avail_qty : '可用库存数量'), '实盘数量', '差异'];
        const gBody = buildGoodsSummary(detail.rows).map((g, i) => [
          i + 1,
          g.goods_code, g.goods_barcode, g.goods_name,
          g.avail_qty,
          g.missing ? '数据不全' : g.actual_qty,
          g.missing ? '数据不全' : g.diff,
        ]);
        const gws = XLSX.utils.aoa_to_sheet([gHead].concat(gBody));
        gws['!cols'] = [{ wch: 6 }, { wch: 18 }, { wch: 18 }, { wch: 28 }, { wch: 14 }, { wch: 11 }, { wch: 10 }];
        XLSX.utils.book_append_sheet(wb, gws, '货品汇总');
        XLSX.utils.book_append_sheet(wb, ws, '盘点明细');
        // ★ 2026-11-25 需求2：命名 = 盘点报告+日期+货主+备注（例 盘点报告2026-11-25文多多…【全盘】）
        //   不再走 ERP.stampedName（不带机器时间戳）
        const fname = detailExportName(detail.archive) + '.xlsx';
        XLSX.writeFile(wb, fname);
        toast('已导出 Excel（货品汇总 ' + gBody.length + ' 项 / 明细 ' + body.length + ' 行）', 'success');
      } catch (e) {
        toast('导出失败：' + e.message, 'error');
      } finally {
        if (btn) { btn.disabled = false; btn.textContent = '⬇ 导出'; }
      }
    }

    // 按当前批次 key 加载行数据：all=归档全部行 / batch_<id>=该批次行 / unprinted=未打印数据
    // 已有累积报告时，实盘数用报告里已填的值（按行身份匹配），避免重开后已填内容丢失。
    async function loadOptionRows(key) {
      const aid = detail.archive.archive_id;
      try {
        let rows;
        if (key === 'all') {
          const r = await API.get(API_BASE + '/' + aid);
          rows = r.data.rows || [];
        } else if (key === 'unprinted') {
          const r = await API.get(API_BASE + '/' + aid + '/unprinted');
          rows = r.data.rows || [];
        } else {
          const bid = Number(String(key).replace(/^batch_/, '')) || 0;
          const r = await API.get(API_BASE + '/batches/' + bid);
          rows = r.data.rows || [];
        }
        // 若已有报告，取报告行按身份匹配回填已录入实盘
        let savedRows = [];
        if (entrySt && entrySt.report_id) {
          try { const rr = await API.get(API_BASE + '/report/' + entrySt.report_id); savedRows = rr.data.rows || []; }
          catch (e) { savedRows = []; }
        }
        // ★ 行身份 key 必须与后端 stocktakeEntry.rowKey 完全一致：8 个身份字段逐个 trim 后拼接。
        //   旧实现直接用 JSON.stringify 原值，字段含首尾空格时与后端 key 不符 → 已录入的实盘回填丢失。
        //   （权威实现：后端 src/utils/stocktake.js；本文件在浏览器 IIFE 内保持同口径副本，勿改成 rowIdentity 的字段序）
        const identFields = ['location', 'goods_code', 'goods_barcode', 'goods_name', 'prod_date', 'expire_date', 'stock_qty', 'avail_qty'];
        const identKey = (o) => identFields.map((k) => String(o && o[k] != null ? o[k] : '').trim()).join('\u0001');
        const savedMap = new Map();
        savedRows.forEach((r) => { if (!r.is_manual) savedMap.set(identKey(r), r); });
        // ★ 2026-11-28：手工补录行（盘盈）从已保存报告里恢复，置顶；切批次不丢失
        const savedManual = savedRows.filter((r) => r.is_manual).map((r) => ({ ...r }));
        const loadedRows = rows.map((x) => {
          const saved = savedMap.get(identKey(x));
          const row = { ...x, actual_qty: saved && saved.actual_qty != null && saved.actual_qty !== '' ? saved.actual_qty : x.avail_qty };
          // ★ 2026-11-28：回填已保存的日期修改（date_edits）
          if (saved && saved.date_edits && typeof saved.date_edits === 'object') row.date_edits = { ...saved.date_edits };
          return row;
        });
        detail.rows = savedManual.concat(loadedRows);
      } catch (e) { toast('加载批次失败：' + e.message, 'error'); }
      render();
      applyFilterDOM(); // ★ 批次切换后保持 filterState
    }

    async function submitCount() {
      if (!detail || detail.mode !== 'entry') return;
      const name = detail.archive.archive_name || detail.archive.owner_name;
      const activeOpt = (entrySt && entrySt.options || []).find((o) => o.key === activeOptionKey);
      const label = activeOpt ? activeOpt.label : '当前批次';
      // ★ 2026-11-28：提交前数量校验（前端一道）——拦截负数/小数，给出明确提示
      for (let i = 0; i < detail.rows.length; i++) {
        const r = detail.rows[i];
        const allowBlank = !r.is_manual; // 手工补录行实盘必填
        const err = qtyError(r.actual_qty, '实盘数量', { allowBlank: allowBlank });
        if (err) { toast('第' + (i + 1) + '行' + (r.is_manual ? '（盘盈补录）' : '') + '：' + err, 'error'); return; }
        // ★ 2026-11-28：盘盈行至少填写条码/名称/代码中的一项（可用数量固定 0，不校验用户输入）
        if (r.is_manual) {
          const hasIdentity = [r.goods_barcode, r.goods_name, r.goods_code]
            .some((v) => v != null && String(v).trim() !== '');
          if (!hasIdentity) {
            toast('第' + (i + 1) + '行（盘盈行）：请至少填写条码、名称、代码中的一项', 'error');
            // 高亮该行的三个字段输入框，定位到对应字段
            const tr = host.querySelector('tr[data-row="' + i + '"]');
            if (tr) tr.querySelectorAll('.st-manual-input.st-identity').forEach((el) => el.classList.add('st-qty-invalid'));
            return;
          }
        }
        // ★ 2026-11-28：提交前日期规范化 + 合法性校验（生产/失效日期的修改值）
        if (r.date_edits) {
          for (const [f, label] of [['prod_date', '生产日期'], ['expire_date', '失效日期']]) {
            if (r.date_edits[f] != null && String(r.date_edits[f]).trim() !== '') {
              const norm = normalizeDateInput(r.date_edits[f]);
              const derr = dateError(norm, label, { allowBlank: true });
              if (derr) { toast('第' + (i + 1) + '行：' + derr, 'error'); return; }
              r.date_edits[f] = norm; // 统一规范化为 YYYY-MM-DD
            }
          }
        }
      }
      if (!confirm('确认提交「' + label + '」的实盘录入吗？（仅本次批次生效，其它批次仍可继续填写）')) return;
      try {
        // rows 必须带完整身份字段，后端按行指纹合并进累积报告（防串位）
        const res = await API.post(API_BASE + '/' + detail.archive.archive_id + '/report', {
          rows: detail.rows.map((r) => ({
            location: r.location, goods_code: r.goods_code, goods_barcode: r.goods_barcode,
            goods_name: r.goods_name, prod_date: r.prod_date, expire_date: r.expire_date,
            stock_qty: r.stock_qty, avail_qty: r.avail_qty, actual_qty: r.actual_qty,
            date_edits: r.date_edits || null,
            is_manual: !!r.is_manual, manual_id: r.manual_id || '',
            shelf_life: r.shelf_life, shelf_unit: r.shelf_unit, purpose: r.purpose, is_genuine: r.is_genuine,
            remark: r.is_manual ? (r.remark || '') : undefined, // ★ 盘盈行备注由用户手动录入
          })),
          batch_key: activeOptionKey,
          report_name: name,
        });
        entrySt = res.status || entrySt;
        const submittedReportId = res.id || (entrySt && entrySt.report_id);
        toast('「' + label + '」已提交', 'success');
        const remaining = entrySt && entrySt.unsubmitted ? entrySt.unsubmitted : [];
        const pickOrView = async (key) => {
          if (key) { activeOptionKey = key; loadOptionRows(key); }
          else {
            // ★ 2026-11-28：全部提交完切查看时，拉完整报告行（含所有批次实盘），而非当前批次的局部行
            let viewRows = detail.rows;
            if (submittedReportId) {
              try { const rr = await API.get(API_BASE + '/report/' + submittedReportId);
                if (rr.data && Array.isArray(rr.data.rows) && rr.data.rows.length) viewRows = rr.data.rows; } catch (e) {}
            }
            detail = { mode: 'view', archive: detail.archive, rows: viewRows, reports: [], viewReportId: submittedReportId };
            const rs = await loadReports(detail.archive.archive_id);
            detail.reports = rs;
            render();
          }
        };
        if (remaining.length) showUnsubmittedDialog(remaining, pickOrView);
        else pickOrView(null); // 全部完成 → 直接切查看并展示报告
      } catch (e) { toast('提交失败：' + e.message, 'error'); }
    }

    async function viewReport(reportId) {
      try {
        const r = await API.get(API_BASE + '/report/' + reportId);
        detail = {
          mode: 'view',
          // ★ 带出 source，保证从报告列表查看时旺店通口径（字段标签/是否正品）不丢失
          archive: { archive_name: r.data.report_name, owner_name: r.data.report_name, rows_per_page: 20, source: r.data.source || 'bests' },
          rows: r.data.rows,
          reports: [],
        };
        render();
      } catch (e) { toast('查看报告失败：' + e.message, 'error'); }
    }

    async function load(id, mode) {
      try {
        const r = await API.get(API_BASE + '/' + id);
        const reports = mode === 'entry' ? [] : await loadReports(id);
        detail = { mode: mode, archive: r.data, rows: [], reports: reports };
        activeOptionKey = 'all';
        entrySt = null;
        if (mode === 'entry') {
          // 录入模式：拉录入状态（全部/批次/未打印数据选项 + 已提交/未提交情况）
          try { const er = await API.get(API_BASE + '/' + id + '/entry-status'); entrySt = er.data; }
          catch (e) { entrySt = { options: [{ key: 'all', label: '全部' }], submitted_batches: [], unsubmitted: [] }; }
          // ★ 2026-11-28：已有录入结果且当前用户非录入人（超管除外）→ 强制转为查看模式，禁止编辑
          if (entrySt && entrySt.has_report && entrySt.can_entry === false) {
            toast('该盘点已由「' + (entrySt.entry_by || '他人') + '」录入，你无权继续编辑，已切换为查看模式', 'error');
            detail.mode = 'view';
            detail.reports = await loadReports(id);
            detail.rows = await viewRowsOf(detail.reports, r.data.rows || []);
            render();
            return;
          }
          // ★ 已提交过具体批次后后端不再提供「全部」选项，默认选中第一个可用选项
          const opts = (entrySt && entrySt.options) || [];
          activeOptionKey = opts.some((o) => o.key === 'all') ? 'all' : (opts[0] ? opts[0].key : 'all');
          await loadOptionRows(activeOptionKey);
        } else {
          // ★ 2026-11-28：有录入结果时展示报告数据（实盘数/差异/日期修改），否则展示原始归档行
          detail.rows = await viewRowsOf(reports, r.data.rows || []);
        }
      } catch (e) {
        detail = null;
        toast('加载归档失败：' + e.message, 'error');
      }
      render();
    }

    // ★ tabs._view() 直接调用 fn(el)，必须返回渲染函数
    // ★ 2026-11-27：pageId/source 直接绑定到 createPage(pageId) 实例闭包，
    //   不再依赖全局 __ERP_CURRENT_PAGE__（软关闭重开/详情复用会读到 stale 值→旺店通存成 bests）
    const mount = function (pageHost) {
      host = pageHost;
      const handoff = pendingDetail;
      pendingDetail = null;
      if (handoff) load(handoff.id, handoff.mode);
      else render();
    };
    // keep-alive：缓存标签重新打开时由 openDetailTab 显式调用（首次 mount 不重复）
    if (typeof window !== 'undefined') window.ERP_STOCKTAKE_DETAIL_RELOAD = load;
    return mount;
  }

  if (typeof window !== 'undefined') {
    window.ERP_PAGES = window.ERP_PAGES || {};
    const mountBests = createPage(PAGE);       // source 固定为 bests
    const mountWdt = createPage(PAGE_WDT);     // source 固定为 wdt（独立实例，状态各自隔离）
    window.ERP_PAGES[PAGE] = mountBests;
    window.ERP_PAGES[PAGE_WDT] = mountWdt;
    window.ERP_PAGES[DETAIL_PAGE] = createDetailPage();
  }
})();
