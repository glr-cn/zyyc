// ============================================================================
// 统一数量校验（2026-11-28）
//   口径：库存/实盘等数量只能是「非负整数」——不能为负数、不能有小数点、
//         不能是 1.0 / 1.5 这类小数文本。空串代表「未录入」，单独放行。
//   各录入入口（盘点实盘、手工补录等）复用本模块，避免各处遗漏。
// ============================================================================

// 是否非空且是合法的非负整数
function isNonNegInt(v) {
  if (typeof v === 'number') return Number.isInteger(v) && v >= 0;
  if (v == null) return false;
  const s = String(v).trim();
  if (!s) return false;
  // 只接受纯数字串：拒绝负数(-)、小数点(.)、千分位逗号、科学计数等
  return /^\d+$/.test(s);
}

// 是否「未录入」（空）——空值不由本模块判错，交给调用方决定
function isBlank(v) {
  return v == null || String(v).trim() === '';
}

// 校验数量，返回错误信息（合法返回 ''）。
// opts.allowBlank=true 时空串视为合法（未录入）。
function validateQuantity(v, label, opts) {
  const name = label || '数量';
  if (isBlank(v)) return (opts && opts.allowBlank) ? '' : name + '不能为空';
  if (!isNonNegInt(v)) return name + '必须为非负整数（不能为负数，不能有小数点）';
  return '';
}

module.exports = { isNonNegInt, isBlank, validateQuantity };
