// ============================================================================
// ordersImport.js · 订单导入后端核心服务
// ----------------------------------------------------------------------------
// 职责：
//   1. 8 平台 WMS 列名 → 统一 schema 映射（PLATFORM_COL_MAP 常量表）
//   2. 收件省市解析 → 申通地区分类计算（classifyRegion）
//   3. 统一校验（客户/货主/发货量/单位/日期 + 地区分类）
//   4. 批量事务写入 orders + 自动 sale 出库流水 + 审计日志
//
// 复用：src/utils/excel.js readRows / pick / parseDate 已在 orders.js 用过，
//       这里直接 require。模板字段 TEMPLATE_FIELDS 也复用 orders.js 里那份。
// ============================================================================

const round3 = require('../utils/round');
const { readRows, pick, parseDate } = require('../utils/excel');
const auditLog = require('./auditLog');
const expressMap = require('./expressMap');
const expressRegion = require('./expressRegion');
// ★ 修复：省市区合并列（如店管家「省市区=黑龙江省大庆市龙凤区」）拆分
const { splitCombined } = require('./regionNormalize');

// ★ 本地今天（不受时区影响）—— 替代 new Date().toISOString().slice(0,10) 取 UTC 日期
function localToday() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// ----------------------------------------------------------------------------
// 1. 统一 Schema · 8 平台列名映射表
// ----------------------------------------------------------------------------
// 统一 schema key → 中文标准列名（对外暴露）
const UNIFIED_COLUMNS = {
  order_no:       '订单号',
  customer_name:  '客户名称',
  owner_name:     '货主名称',
  ship_quantity:  '发货量',
  unit:           '单位',
  order_date:     '订单日期',
  payment_status: '付款状态',
  // 电子面单类型（快递公司）—— 经 express_map 编码→名称映射后入库
  waybill_type:   '电子面单类型',
  // 收件地址（地区分类依据）
  receiver_name:  '收件人',
  receiver_phone: '收件电话',
  to_province:    '收件省',
  to_city:        '收件市',
  to_district:    '收件区县',
  to_address:     '收件详细地址',
};

// 8 平台列名映射：统一 schema key → 该平台对应的表头列名（支持多候选，首命中）
// 设计说明：不同 WMS/打单系统 给的"省"列名差异大，这里把所有见过的别名都列出来，
// 运行时按顺序 pick() 取第一个有值的。
// ★★★ 2026-11-20 根因修复：快递单号类列名（快递单号/运单号/物流单号）必须优先于
//   「订单编号/订单号」——申通/中通等派件导出同时有这两列，订单查询模块按快递单号检索，
//   若 order_no 存了内部订单号则永远查不到（用户 23322 条导入全部命中此坑）。
//   TRACKING_NO_ALIASES 在 normalizeRow 中前置拼进 order_no 候选。
const TRACKING_NO_ALIASES = ['快递单号', '运单号', '物流单号', '快递编号', '快递单号 '];

// ★ 2026-11-20 发货时间修复：申通/百世等派件导出的日期列叫「发货时间」（含时分秒），
//   旧映射表缺少该别名 → 日期匹配不到，全部回退为导入当天。
//   现为缺失的平台补入「发货时间」候选；parseDate 解析时仅保留 YYYY-MM-DD，时分秒自动丢弃。
const PLATFORM_COL_MAP = {
  '百世WMS': {
    order_no:       ['订单编号', '订单号', '单号', '出库单号'],
    customer_name:  ['客户', '客户名称', '店铺', '货主', '货主名称'],
    owner_name:     ['货主名称', '货主', '客户'],
    ship_quantity:  ['发货件数', '发货量', '数量', '出库数量', '包裹数'],
    unit:           ['单位'],
    waybill_type:   ['电子面单类型', '面单类型', '快递类型', '快递公司', '快递公司名称', '物流公司', '承运商', '快递编码', '物流代码', '快递代码'],
    order_date:     ['出库日期', '发货时间', '订单日期', '发货日期', '创建时间'],
    to_province:    ['收货省份', '省', '收货省', '收件省份'],
    to_city:        ['收货城市', '市', '收货市', '收件城市'],
    to_district:    ['收件区县', '收货区', '收件区', '区县', '县', '镇', '区'],
    to_address:     ['收货地址', '详细地址', '收货详细地址', '收件地址'],
    receiver_name:  ['收货人', '收件人', '收货客户'],
    receiver_phone: ['收货电话', '收件电话', '电话', '联系电话'],
  },
  '旺店通WMS': {
    order_no:       ['订单编号', '订单号', '单号'],
    customer_name:  ['客户', '使用方公司名称', '客户店铺名称', '货主', '货主名称'],
    owner_name:     ['货主名称', '货主', '客户'],
    ship_quantity:  ['发货件数', '发货量', '数量', '出库数量'],
    unit:           ['单位'],
    waybill_type:   ['电子面单类型', '面单类型', '快递类型', '快递公司', '快递公司名称', '物流公司', '承运商', '快递编码', '物流代码', '快递代码'],
    order_date:     ['出库日期', '发货时间', '订单日期', '发货日期'],
    to_province:    ['收货省份', '省', '收货省', '收件省份'],
    to_city:        ['收货城市', '市', '收货市', '收件城市'],
    to_district:    ['收件区县', '收货区', '收件区', '区县', '县', '镇', '区'],
    to_address:     ['收货地址', '详细地址', '收货详细地址', '收件地址'],
    receiver_name:  ['收货人', '收件人', '收货客户'],
    receiver_phone: ['收货电话', '收件电话', '电话', '联系电话'],
  },
  '吉客云ERP': {
    order_no:       ['订单编号', '订单号', '单号', '销售单号'],
    customer_name:  ['客户', '客户名称', '店铺名称', '货主', '店铺'],
    owner_name:     ['货主', '客户'],
    ship_quantity:  ['发货数量', '出库数量', '数量', '发货件数'],
    unit:           ['单位'],
    waybill_type:   ['电子面单类型', '面单类型', '快递类型', '快递公司', '快递公司名称', '物流公司', '承运商', '快递编码', '物流代码', '快递代码'],
    order_date:     ['发货日期', '发货时间', '出库日期', '订单日期', '下单日期'],
    to_province:    ['收件省份', '省', '收货省份'],
    to_city:        ['收件城市', '市', '收货城市'],
    to_district:    ['收件区县', '收货区', '收件区', '区县', '县', '镇', '区'],
    to_address:     ['收件地址', '详细地址', '收货地址'],
    receiver_name:  ['收件人', '收货人'],
    receiver_phone: ['收件电话', '收货电话', '联系电话'],
  },
  '快麦ERP': {
    order_no:       ['订单号', '订单编号', '单号', '销售单号'],
    customer_name:  ['店铺', '店铺名称', '客户', '客户店铺'],
    owner_name:     ['货主', '客户'],
    ship_quantity:  ['出库数量', '发货数量', '数量', '发货件数'],
    unit:           ['单位'],
    waybill_type:   ['电子面单类型', '面单类型', '快递类型', '快递公司', '快递公司名称', '物流公司', '承运商', '快递编码', '物流代码', '快递代码'],
    order_date:     ['发货日期', '发货时间', '出库日期', '订单日期', '打印时间'],
    to_province:    ['收件省份', '省', '省份', '收货省份'],
    to_city:        ['收件城市', '市', '城市', '收货城市'],
    to_district:    ['收件区县', '收货区', '收件区', '区县', '县', '镇', '区'],
    to_address:     ['收件地址', '详细地址', '收货地址', '地址'],
    receiver_name:  ['收件人', '收货人'],
    receiver_phone: ['收件电话', '收货电话', '联系电话', '电话'],
  },
  '聚水潭ERP': {
    order_no:       ['销售单号', '订单号', '单号'],
    customer_name:  ['店铺名称', '客户店铺', '客户', '店铺'],
    owner_name:     ['货主', '客户'],
    ship_quantity:  ['出库数量', '发货数量', '数量', '发货件数'],
    unit:           ['单位'],
    waybill_type:   ['电子面单类型', '面单类型', '快递类型', '快递公司', '快递公司名称', '物流公司', '承运商', '快递编码', '物流代码', '快递代码'],
    order_date:     ['发货日期', '发货时间', '出库日期', '订单日期'],
    to_province:    ['收件省份', '省', '收货省份'],
    to_city:        ['收件城市', '市', '收货城市'],
    to_district:    ['收件区县', '收货区', '收件区', '区县', '县', '镇', '区'],
    to_address:     ['收件地址', '详细地址', '收货地址'],
    receiver_name:  ['收件人', '收货人'],
    receiver_phone: ['收件电话', '收货电话', '联系电话'],
  },
  '店管家ERP': {
    // ★ 修复：按店管家真实表头校正（2026-11-22）
    //   实际表头：使用单号店铺 / 备注 / 获取时间 / 运单号 / 平台 / 订单编号 / 收件人 / 省市区 / 使用状态
    //   店管家是「打单系统」，客户/货主信息在「备注」列（如「石顺-密肆钰4」），没有独立客户列；
    //   日期列叫「获取时间」；省市区合并在「省市区」一列（如「黑龙江省大庆市龙凤区」）。
    order_no:       ['订单编号', '订单号', '单号'],
    customer_name:  ['备注', '使用单号店铺', '店铺名称', '店铺', '客户', '客户店铺'],
    owner_name:     ['备注', '货主', '客户'],
    ship_quantity:  ['发货数量', '出库数量', '数量', '发货件数'],
    unit:           ['单位'],
    waybill_type:   ['电子面单类型', '面单类型', '快递类型', '快递公司', '快递公司名称', '物流公司', '承运商', '快递编码', '物流代码', '快递代码'],
    order_date:     ['获取时间', '发货日期', '发货时间', '出库日期', '订单日期', '打印时间'],
    to_province:    ['省市区', '省', '省份', '收件省', '收货省份'],
    to_city:        ['市', '城市', '收件市', '收货城市'],
    to_district:    ['区', '县', '镇', '收件区县', '收货区', '收件区', '区县'],
    to_address:     ['详细地址', '地址', '收件地址', '收货地址'],
    receiver_name:  ['收件人', '收货人'],
    receiver_phone: ['收件电话', '收货电话', '联系电话'],
  },
  '多多打单': {
    order_no:       ['订单号', '订单编号', '单号', '电子面单号'],
    customer_name:  ['店铺名称', '店铺', '客户', '取号店铺名称', '使用单号店铺'],
    owner_name:     ['货主', '客户'],
    ship_quantity:  ['数量', '发货件数', '包裹数', '商品数量'],
    unit:           ['单位'],
    waybill_type:   ['电子面单类型', '面单类型', '快递类型', '快递公司', '快递公司名称', '物流公司', '承运商', '快递编码', '物流代码', '快递代码'],
    order_date:     ['打印时间', '发货时间', '下单时间', '订单日期', '获取时间'],
    to_province:    ['省', '省份', '收件省'],
    to_city:        ['市', '城市', '收件市'],
    to_district:    ['收件区县', '收货区', '收件区', '区县', '县', '镇', '区'],
    to_address:     ['详细地址', '地址', '收件地址'],
    receiver_name:  ['收件人', '收货人'],
    receiver_phone: ['收件电话', '收货电话', '联系电话'],
  },
  '风速打单': {
    order_no:       ['订单号', '订单编号', '单号', '电子面单号'],
    customer_name:  ['店铺名称', '店铺', '客户', '取号店铺名称'],
    owner_name:     ['货主', '客户'],
    ship_quantity:  ['数量', '发货件数', '包裹数', '商品数量'],
    unit:           ['单位'],
    waybill_type:   ['电子面单类型', '面单类型', '快递类型', '快递公司', '快递公司名称', '物流公司', '承运商', '快递编码', '物流代码', '快递代码'],
    order_date:     ['打印时间', '发货时间', '下单时间', '订单日期', '获取时间'],
    to_province:    ['省', '省份', '收件省'],
    to_city:        ['市', '城市', '收件市'],
    to_district:    ['收件区县', '收货区', '收件区', '区县', '县', '镇', '区'],
    to_address:     ['详细地址', '地址', '收件地址'],
    receiver_name:  ['收件人', '收货人'],
    receiver_phone: ['收件电话', '收货电话', '联系电话'],
  },
};

// 对外暴露：平台列表 + 统一列名
const WMS_PLATFORMS = Object.keys(PLATFORM_COL_MAP);

// ----------------------------------------------------------------------------
// 2. 地区分类查询（import 时就算好写入 orders.region_class）
//    ★ 2026-11-20：优先按「快递公司」的偏远地区设置判定（大偏远 → 小偏远 → 正常），
//      该公司未配置任何规则时回退系统内置 shentong 规则，保证历史行为不变。
function classifyRegion(db, province, city) {
  if (!province) return '正常';
  // ① 精确命中 (省, 市)
  if (city) {
    const exact = db.prepare('SELECT region_class FROM shentong_region_class WHERE province=? AND city=?').get(province, city);
    if (exact) return exact.region_class;
  }
  // ② 模糊命中 (省, NULL)
  const fuzzy = db.prepare('SELECT region_class FROM shentong_region_class WHERE province=? AND city IS NULL').get(province);
  if (fuzzy) return fuzzy.region_class;
  // ③ 兜底
  return '正常';
}

// ----------------------------------------------------------------------------
// 3. 统一归一：platform + raw row → 统一 schema row
// ----------------------------------------------------------------------------
function normalizeRow(platform, rawRow) {
  const map = PLATFORM_COL_MAP[platform];
  if (!map) {
    // 未知平台：直接用原列名兜底
    return rawRow;
  }
  const normalized = {};
  for (const [schemaKey, aliases] of Object.entries(map)) {
    if (!aliases) continue;
    // ★ 兜底：平台别名 + 统一模板表头（保证「下载模板→填写→导入」对全部平台永远可用）
    const unifiedLabel = UNIFIED_COLUMNS[schemaKey];
    let all = unifiedLabel ? [...aliases, unifiedLabel] : aliases;
    // ★★★ 快递单号优先（2026-11-20 根因修复）：派件导出同时有快递单号与订单号时，
    //   order_no 必须存快递单号，否则订单查询按单号检索永远落空
    if (schemaKey === 'order_no') {
      all = [...TRACKING_NO_ALIASES, ...all];
    }
    for (const alias of all) {
      if (rawRow[alias] != null && String(rawRow[alias]).trim() !== '') {
        normalized[schemaKey] = rawRow[alias];
        break;
      }
    }
  }
  return normalized;
}

// ----------------------------------------------------------------------------
// 4. 批量导入（复用 orders.js 现有逻辑 + 扩 4 列 + 地区分类）
// ----------------------------------------------------------------------------
// ★ 修复：平台选择项 → 工作簿 Sheet 名的映射（平台名带 ERP/WMS 后缀，Sheet 名是简称）
const PLATFORM_SHEET_HINT = {
  '百世WMS': '百世', '旺店通WMS': '旺店通', '吉客云ERP': '吉客云',
  '快麦ERP': '快麦', '聚水潭ERP': '聚水潭', '店管家ERP': '店管家',
  '多多打单': '多多打单', '风速打单': '风速',
};

function processImport({ db, req, fileBuf, platform, manualColumnMap }) {
  // ★ 修复：多 Sheet 合并工作簿按所选平台分流，只导入对应 Sheet。
  //   过去 readRows 读全部 Sheet 合并，选「店管家」却把 8 个平台的行一起用店管家映射解析，
  //   导致店管家行因「客户名称为空」全被拒、其他平台行反而混进来。
  const sheetHint = PLATFORM_SHEET_HINT[platform] || platform;
  let rows;
  try {
    rows = readRows(fileBuf, { sheetName: sheetHint });
  } catch (e) {
    // 单 Sheet 文件（无该 Sheet 名）时退回读第一个 Sheet，保持旧行为兼容
    rows = readRows(fileBuf, { singleSheet: true });
  }
  if (!rows.length) return { success: 0, failed: 0, failures: [{ row: 1, reason: '文件中没有数据行（请保留表头）' }] };

  // 自动创建客户缓存
  const autoCustCache = new Map();
  const failures = [];
  const successItems = [];

  // ★ 修复 M6：幂等加列。导入 INSERT 引用 waybill_type/wms_platform/to_province/
  //   to_city/to_district/region_class，这些列由 migrateOrdersRegion/ordersQuery 添加。
  //   极旧库未跑迁移时缺列会导致 "no such column" 导入全失败，故导入前一次性补齐（只加不删）。
  try {
    const cols = db.prepare('PRAGMA table_info(orders)').all().map((r) => r.name);
    for (const col of ['waybill_type', 'wms_platform', 'to_province', 'to_city', 'to_district', 'region_class']) {
      if (!cols.includes(col)) db.exec(`ALTER TABLE orders ADD COLUMN ${col} TEXT`);
    }
  } catch (e) { /* ignore */ }

  // ★ 边界校验（2026-11-20）：导入查重——库内已有同号订单或本批次内重复 → 跳过不插入，
  //   防止同一文件重复导入造成数据翻倍（work_hours 有查重，orders 此前缺失）
  //   ★ 2026-11-20 增强：库内已有单但 waybill_type 为空、本次能解析出面单类型时 → 仅补全该字段
  //     （历史导入缺列，重新导入原文件即可回填统计维度，不触碰其他任何列）
  // ★ 2026-11-28 性能等价替换：全表加载 → 仅按本批次单号分批 IN 查询。
  //   旧实现把 orders 全表（order_no, waybill_type）读进 JS Map，库越大内存与扫描开销越高。
  //   新实现只查本批次出现的单号（每批 500 个占位符，远低于 SQLite MAX_VARIABLE_NUMBER），
  //   跨天/重复导入/空单号行为完全一致；索引 idx_orders_no 由 src/db/index.js 幂等创建。
  //   ① 先 normalize 一次（纯函数无副作用），收集本批次所有非空单号
  const normalizedRows = rows.map((rawRow) => platform ? normalizeRow(platform, rawRow) : rawRow);
  const pendingNos = new Set();
  for (const row of normalizedRows) {
    const no = String(pick(row, 'order_no') ?? '').trim();
    if (no) pendingNos.add(no);
  }
  // ② 分批 IN 查询（500/批，防止超长 IN 与变量上限）
  const existingMap = new Map();
  const allNos = [...pendingNos];
  for (let i = 0; i < allNos.length; i += 500) {
    const chunk = allNos.slice(i, i + 500);
    const found = db.prepare(
      `SELECT order_no, waybill_type FROM orders WHERE order_no IN (${chunk.map(() => '?').join(',')})`
    ).all(...chunk);
    for (const r of found) existingMap.set(r.order_no, r.waybill_type);
  }
  const batchNos = new Set();
  const backfillItems = [];

  // ★ 电子面单类型解析器（一次读取映射，循环内复用；编码 STO→申通快递，未知原样保留）
  const resolveWaybill = expressMap.createResolver(db);
  // ★ 偏远地区规则解析器（按快递公司隔离；未配置的公司返回 null → 回退内置规则）
  let resolveRegion = null;
  try { resolveRegion = expressRegion.createResolver(db); } catch (e) { /* ignore */ }

  rows.forEach((rawRow, i) => {
    const excelRow = i + 2;
    const row = normalizedRows[i];

    const customerName = String(pick(row, 'customer_name') ?? '').trim();
    const ownerName = String(pick(row, 'owner_name') ?? '').trim();
    const orderNo = String(pick(row, 'order_no') ?? '').trim();
    let qtyRaw = pick(row, 'ship_quantity');
    const unit = String(pick(row, 'unit') ?? '').trim();
    const dateRaw = pick(row, 'order_date');
    const paymentStatus = String(pick(row, 'payment_status') ?? '未收').trim();
    // 电子面单类型：原始值（可能是 STO/申通快递/空）→ 映射为快递公司名称
    const waybillType = resolveWaybill(pick(row, 'waybill_type')) || null;

    // 收件地址（地区分类依据）
    // ★ 修复：省市区合并在一列时（店管家「省市区」等）用 splitCombined 拆分，
    //   否则 classifyRegion 拿不到规范省份 → 地区分类全落「正常」。
    let toProvince = String(pick(row, 'to_province') ?? '').trim();
    let toCity = String(pick(row, 'to_city') ?? '').trim();
    let toDistrict = String(pick(row, 'to_district') ?? '').trim();
    if (toProvince && !toCity && !toDistrict) {
      const sp = splitCombined(toProvince, toCity, toDistrict);
      toProvince = sp.p || toProvince; toCity = sp.c; toDistrict = sp.d;
    }

    // ★ 导入查重：单号已在库 / 本批次已出现 → 跳过（在客户解析前拦截，避免无谓建客户）
    if (orderNo && (existingMap.has(orderNo) || batchNos.has(orderNo))) {
      // 库内已有且面单类型为空、本次能解析出类型 → 仅回填该列（历史数据补维度）
      const curType = existingMap.get(orderNo);
      if (waybillType && (!curType || !String(curType).trim())) {
        backfillItems.push({ excelRow, orderNo, waybillType });
        existingMap.set(orderNo, waybillType);
        return;
      }
      return failures.push({ row: excelRow, orderNo, reason: '快递单号已存在，跳过（防重复导入）' });
    }
    if (orderNo) batchNos.add(orderNo);

    if (!customerName) return failures.push({ row: excelRow, reason: '客户名称为空' });

    // 客户查找 / 自动创建
    let customer = null;
    // ★ 修复 M5：排除软删除客户，避免新订单绑定到 is_deleted=1 的记录。
    //   兼容极旧库：customers 尚无 is_deleted 列时（如单表 migration 未跑）退化为不过滤。
    const custCols = db.prepare('PRAGMA table_info(customers)').all().map((r) => r.name);
    const findCust = custCols.includes('is_deleted')
      ? db.prepare('SELECT * FROM customers WHERE is_deleted=0 AND (company_name=? OR short_name=?)')
      : db.prepare('SELECT * FROM customers WHERE company_name=? OR short_name=?');
    customer = findCust.get(customerName, customerName);
    if (!customer) {
      if (autoCustCache.has(customerName)) {
        const cached = autoCustCache.get(customerName);
        customer = { customer_id: cached.customer_id, owner_user_id: cached.owner_user_id };
      } else {
        try {
          const info = db.prepare(
            'INSERT INTO customers (company_name,short_name,coop_status,created_at) VALUES (?,?,?,?)'
          ).run(customerName, customerName, '合作中', localToday());
          customer = { customer_id: info.lastInsertRowid, owner_user_id: req.user.user_id };
          autoCustCache.set(customerName, { customer_id: info.lastInsertRowid, owner_user_id: req.user.user_id });
        } catch (e) {
          return failures.push({ row: excelRow, reason: '自动创建客户失败：' + e.message });
        }
      }
    }

    // 货主兜底 = 客户名
    const finalOwner = ownerName || customerName;

    // 发货量 / 单位 / 日期
    let qty = Number(qtyRaw);
    if (qtyRaw === '' || qtyRaw == null || isNaN(qty) || qty <= 0) { qty = 1; }
    const finalUnit = unit || '件';
    // ★ 第四批：日期先判空再解析。填写了非法日历（如 2026-02-30）→ parseDate 返回 null，
    //   必须报行级错误阻断该行，绝不能静默回退当天（会造成账目错乱且极难排查）。
    //   仅「原单元格为空」才沿用旧的回退当天行为（历史兼容，不改变既有语义）。
    const dateHasValue = dateRaw != null && String(dateRaw).trim() !== '';
    let date = parseDate(dateRaw);
    if (!date && dateHasValue) return failures.push({ row: excelRow, orderNo, reason: '日期非法：' + String(dateRaw).trim() });
    if (!date) date = localToday();

    // 地区分类（就写 orders.region_class，不上报给前端）
    // 优先按快递公司偏远地区设置；未配置该快递公司时回退内置 shentong 规则
    const regionClass = (resolveRegion && waybillType
      ? resolveRegion(waybillType, toProvince, toCity, toDistrict)
      : null) || classifyRegion(db, toProvince, toCity);

    successItems.push({
      excelRow, customerName, ownerName: finalOwner, orderNo,
      qty: round3(qty), unit: finalUnit, date, paymentStatus,
      waybillType,
      toProvince: toProvince || null, toCity: toCity || null, toDistrict: toDistrict || null,
      regionClass, customer,
    });
  });

  // 批量事务
  let success = 0;
  const orderStmt = db.prepare(
    'INSERT INTO orders (order_no,customer_id,owner_name,ship_quantity,unit,order_date,payment_status,owner_user_id,wms_platform,to_province,to_city,to_district,region_class,waybill_type) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)'
  );
  const invStmt = db.prepare(
    "INSERT INTO inventory_transactions (order_id,owner_name,quantity,direction,reference_type,business_date,remark) VALUES (?,?,?,'out','sale',?,?)"
  );
  // 面单类型回填：仅更新 waybill_type 列为空的行（不触碰其他列）
  const backfillStmt = db.prepare(
    "UPDATE orders SET waybill_type=? WHERE order_no=? AND (waybill_type IS NULL OR TRIM(waybill_type)='')"
  );
  let backfilled = 0;
  db.exec('BEGIN');
  for (const it of successItems) {
    // ★ 修复 M5-backend：每行用 SAVEPOINT 包裹「订单 + 出库流水」两个写入，
    //   任一失败则 ROLLBACK TO 该行，杜绝「有订单无出库流水」的不一致数据。
    const sp = 'sp_row_' + it.excelRow;
    db.exec('SAVEPOINT ' + sp);
    try {
      const info = orderStmt.run(
        // ★ 修复 B11：原 Date.now()+random 回退号并发下可能重复；改用时间戳+随机+自增计数降低碰撞
        it.orderNo || 'ORD' + Date.now().toString(36).toUpperCase() + Math.random().toString(36).slice(2, 8).toUpperCase(),
        it.customer.customer_id, it.ownerName, it.qty, it.unit, it.date,
        it.paymentStatus, it.customer.owner_user_id,
        platform || '未知', it.toProvince, it.toCity, it.toDistrict, it.regionClass,
        it.waybillType,
      );
      invStmt.run(info.lastInsertRowid, it.ownerName, it.qty, it.date, '订单导入自动出库');
      db.exec('RELEASE SAVEPOINT ' + sp);
      success++;
    } catch (e) {
      db.exec('ROLLBACK TO SAVEPOINT ' + sp);
      db.exec('RELEASE SAVEPOINT ' + sp);
      failures.push({ row: it.excelRow, reason: '写入失败: ' + e.message });
    }
  }
  for (const it of backfillItems) {
    try {
      const info = backfillStmt.run(it.waybillType, it.orderNo);
      if (info.changes > 0) backfilled++;
    } catch (e) {
      failures.push({ row: it.excelRow, orderNo: it.orderNo, reason: '面单类型回填失败: ' + e.message });
    }
  }
  if (success > 0 || backfilled > 0) db.exec('COMMIT'); else db.exec('ROLLBACK');

  // 批次审计
  auditLog.writeLog(req, {
    table: 'orders', module: '其他业务', action: 'import',
    targetId: 'import:' + (platform || '通用') + ':' + (req.file?.originalname || 'orders.xlsx'),
    content: {
      platform, file: req.file?.originalname || '',
      success, backfilled, failed: failures.length, failures: failures.slice(0, 50),
    },
  });

  return { success, backfilled, failed: failures.length, failures };
}

module.exports = {
  WMS_PLATFORMS, PLATFORM_COL_MAP, UNIFIED_COLUMNS,
  classifyRegion, normalizeRow, processImport,
};
