// 统一 3 位小数四舍五入（成本/金额/工时口径一致）
function round3(x) {
  if (x == null || x === '' || isNaN(x)) return 0;
  const n = Number(x);
  // ★ 修复 B12：原 Math.round(-1.5)=-1 与常规四舍五入（-2）相反。
  //   按符号对称处理：对负数先取绝对值四舍五入再恢复符号，保证 +/- 口径一致。
  const sign = n < 0 ? -1 : 1;
  return sign * Math.round((Math.abs(n) + Number.EPSILON) * 1000) / 1000;
}
module.exports = round3;
