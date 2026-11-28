// 生成包含重复行的测试 xlsx
const xlsx = require('xlsx');
const rows = [
  ['日期', '出库货主', '出库单号', '入库货主', '入库单号', '件数'],
  ['2026-11-26', '货主A', 'OUT_TEST_001', '货主B', 'IN_TEST_001', '100'], // create 新
  ['2026-11-26', '货主C', 'OUT_TEST_002', '货主D', 'IN_TEST_002', '200'], // create 新
  ['2026-11-26', '货主A', 'OUT_TEST_001', '货主B', 'IN_TEST_001', '100'], // skip_batch_dup (文件内重复)
  ['2026-11-26', '货主E', 'OUT_SKIP_001', '货主F', 'IN_SKIP_001', '50'],  // 会插入一条让第二次导入 skip_exact
];
const wb = xlsx.utils.book_new();
xlsx.utils.book_append_sheet(wb, xlsx.utils.aoa_to_sheet(rows), 'Sheet1');
xlsx.writeFile(wb, '/tmp/_tn_test_dup.xlsx');
console.log('written /tmp/_tn_test_dup.xlsx');
