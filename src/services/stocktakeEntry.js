// 盘点录入服务：多批次「累积报告」的行匹配与合并逻辑（纯函数，便于单测）。
//  背景：一个归档对应多份打印批次，每份批次只填自己那部分实盘数；
//        提交某批次时把实盘数按「行指纹」合并进该归档唯一的一份累积报告，
//        未提交批次的实盘数保持为空，导出时空值按 0 处理。
//  ★ 行指纹用身份字段（库位+代码+条码+名称+日期+库存+可用），不使用实盘数，
//    并用出现序号区分完全相同的重复行。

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

// 把本次提交的行（含 actual_qty）合并进基准行数组，返回新数组（不改原数组）。
// baseRows 一般是「归档全部行」，submittedRows 是某批次/全部/未打印的行。
// ★ 2026-11-28：手动新增的「盘盈补录行」不参与行指纹匹配（归档里没有对应行），
//   按 manual_id 单独维护：已存在则原位更新，不存在则追加；最终手工行统一置顶。
function mergeSubmission(baseRows, submittedRows) {
  const out = (Array.isArray(baseRows) ? baseRows : []).map((r) => ({ ...r }));
  const idx = buildIndex(out);
  // 手工行索引：manual_id -> 下标
  const manualIndex = new Map();
  out.forEach((r, i) => { if (r.is_manual && r.manual_id) manualIndex.set(String(r.manual_id), i); });
  let manualSeq = out.filter((r) => r.is_manual).length;
  for (const s of Array.isArray(submittedRows) ? submittedRows : []) {
    if (s.is_manual) {
      const mid = String(s.manual_id || '');
      const existing = mid ? manualIndex.get(mid) : null;
      if (existing != null) {
        out[existing] = { ...out[existing], ...s, is_manual: true };
      } else {
        const id = mid || ('manual_' + Date.now() + '_' + (++manualSeq));
        out.push({ ...s, is_manual: true, manual_id: id });
        manualIndex.set(id, out.length - 1);
      }
      continue;
    }
    const k = rowKey(s);
    const queue = idx.get(k);
    if (!queue || !queue.length) continue;
    const i = queue.shift();
    out[i].actual_qty = (s.actual_qty == null || s.actual_qty === '') ? '' : s.actual_qty;
    // ★ 2026-11-28：录入时修改的「生产日期/失效日期/保质期」随录入一起保存。
    //   s.date_edits 形如 { prod_date, expire_date, shelf }；只有当某字段确实被改过时才写入。
    if (s.date_edits && typeof s.date_edits === 'object') {
      const de = {};
      ['prod_date', 'expire_date', 'shelf'].forEach((f) => {
        if (Object.prototype.hasOwnProperty.call(s.date_edits, f) && s.date_edits[f] != null) {
          de[f] = s.date_edits[f];
        }
      });
      if (Object.keys(de).length) out[i].date_edits = de;
      else delete out[i].date_edits; // 用户清空了修改 → 恢复原始日期
    }
  }
  // 手工行统一置顶（保持相对顺序），普通行保持原顺序
  const manual = out.filter((r) => r.is_manual);
  const normal = out.filter((r) => !r.is_manual);
  return manual.concat(normal);
}

// 未打印数据 = 归档行中未被任何已关联批次覆盖的行（按指纹+出现次数抵消）。
function unprintedRows(archiveRows, batchRowsArrays) {
  const covered = new Map();
  for (const rows of batchRowsArrays || []) {
    for (const r of rows || []) {
      const k = rowKey(r);
      covered.set(k, (covered.get(k) || 0) + 1);
    }
  }
  return (Array.isArray(archiveRows) ? archiveRows : []).filter((r) => {
    const k = rowKey(r);
    const n = covered.get(k) || 0;
    if (n > 0) { covered.set(k, n - 1); return false; }
    return true;
  });
}

// ★ 2026-11-25：一份数据多次打印都要记录批次，但录入时「同一行数据只归属到最后打印它的批次」。
//   batches: [{batch_id, rows:[...]}]，按 batch_id 升序（旧→新）。
//   返回同结构，但每行只保留在「最后打印到它的批次」中，之前批次里的该行被移除。
//   重复身份行（同批内多条完全相同）用「批次内出现序号」区分，保证各自独立归属。
function assignRowsToLastBatch(batches) {
  const arr = Array.isArray(batches) ? batches : [];
  const n = arr.length;
  // 每批次：给每行打 tag = rowKey + 批次内出现序号
  const tagged = arr.map((b) => {
    const occ = new Map();
    return (Array.isArray(b.rows) ? b.rows : []).map((r) => {
      const k = rowKey(r);
      const i = occ.get(k) || 0;
      occ.set(k, i + 1);
      return { row: r, tag: k + '\u0003' + i };
    });
  });
  // 每个 tag 最后出现的批次下标
  const lastIdx = new Map();
  for (let bi = 0; bi < n; bi++) {
    for (const item of tagged[bi]) lastIdx.set(item.tag, bi);
  }
  return arr.map((b, bi) => ({
    ...b,
    rows: tagged[bi].filter((item) => lastIdx.get(item.tag) === bi).map((item) => item.row),
  }));
}

module.exports = { IDENTITY_FIELDS, rowKey, buildIndex, mergeSubmission, unprintedRows, assignRowsToLastBatch };
