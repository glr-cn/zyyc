// ============================================================================
// 统一日期规范化 + 合法性校验（2026-11-28）
//   口径：日期必须以「-」分隔（YYYY-MM-DD）；用户输入 / . 自动替换为 -；
//         替换后仍需合法（2025-13-40 属非法，拒绝）。
// ============================================================================

// 把 / . 以及中文年月日统一替换为 -，并规范成 YYYY-MM-DD（不足补 0）。
// 无法识别的输入原样 trim 返回，交给 isValidYMD 判非法。
function normalizeYMD(v) {
  if (v == null) return '';
  let s = String(v).trim();
  if (!s) return '';
  s = s.replace(/[T\s].*$/, ''); // 去时间部分
  const m = s.match(/^(\d{4})\s*[年\-\/.]\s*(\d{1,2})\s*[月\-\/.]\s*(\d{1,2})\s*日?$/);
  if (m) {
    return m[1] + '-' + String(m[2]).padStart(2, '0') + '-' + String(m[3]).padStart(2, '0');
  }
  return s.replace(/[\/.]/g, '-');
}

// 严格校验 YYYY-MM-DD 且年月日真实合法
function isValidYMD(s) {
  if (s == null || s === '') return false;
  const str = String(s).trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(str)) return false;
  const y = Number(str.slice(0, 4)), mo = Number(str.slice(5, 7)), d = Number(str.slice(8, 10));
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return false;
  const dt = new Date(y, mo - 1, d);
  return dt.getFullYear() === y && dt.getMonth() === mo - 1 && dt.getDate() === d;
}

// 返回错误信息（合法返回 ''）；allowBlank=true 时空放行
function validateYMD(v, label, opts) {
  const name = label || '日期';
  if (v == null || String(v).trim() === '') return (opts && opts.allowBlank) ? '' : (name + '不能为空');
  const norm = normalizeYMD(v);
  if (!isValidYMD(norm)) return name + '格式不合法，应为 YYYY-MM-DD（如 2025-01-01）';
  return '';
}

// 宽松归一化：仅把 / . 中文年月日换成 -，不做日历合法性判断。
// 用于「查询参数归一化」等只读路径：历史库若已有 2026-02-30 这类脏数据，
// 仍要能按用户输入查出来（查不到就返回空结果），绝不能因格式问题抛错。
function normalizeQueryDate(v) {
  if (v == null) return '';
  let s = String(v).trim();
  if (!s) return '';
  s = s.replace(/[T\s].*$/, '');
  const m = s.match(/^(\d{4})\s*[年\-\/.]\s*(\d{1,2})\s*[月\-\/.]\s*(\d{1,2})\s*日?$/);
  if (m) return m[1] + '-' + String(m[2]).padStart(2, '0') + '-' + String(m[3]).padStart(2, '0');
  return s.replace(/[\/.]/g, '-');
}

module.exports = { normalizeYMD, isValidYMD, validateYMD, normalizeQueryDate };
