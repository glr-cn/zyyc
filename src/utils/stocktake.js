// 盘点行指纹公共实现（第三批抽离：唯一权威来源）
//  行指纹用身份字段（库位+代码+条码+名称+生产日期+失效日期+库存+可用），不使用实盘数；
//  8 字段逐个 String(...).trim() 后以 \u0001 拼接，与历史 rowFp / rowKey 逐字等价。
//  ★ 注意：public/js/stocktake.js 的 rowIdentity(r, mode) 与 identKey 属于不同业务语义，不得合并。

const IDENTITY_FIELDS = ['location', 'goods_code', 'goods_barcode', 'goods_name', 'prod_date', 'expire_date', 'stock_qty', 'avail_qty'];

function rowKey(r) {
  return IDENTITY_FIELDS
    .map((k) => String(r && r[k] != null ? r[k] : '').trim())
    .join('\u0001');
}

// 按行指纹建索引：key -> 行下标数组（支持重复行，按出现顺序出队）
function buildIndex(rows) {
  const idx = new Map();
  (Array.isArray(rows) ? rows : []).forEach((r, i) => {
    const k = rowKey(r);
    if (!idx.has(k)) idx.set(k, []);
    idx.get(k).push(i);
  });
  return idx;
}

module.exports = { IDENTITY_FIELDS, rowKey, buildIndex };
