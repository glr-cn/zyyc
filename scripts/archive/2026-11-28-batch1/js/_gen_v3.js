const xlsx = require('xlsx');
// 测试场景：
// 行1: create（全新 out_no/in_no）
// 行2: out_no 与行1 相同但 in_no 不同 → skip_out_no_dup
// 行3: in_no 与行1 相同但 out_no 不同 → skip_in_no_dup
// 行4: 文件内 combo 重复（out_no+in_no 和行1完全一样）→ skip_batch_combo_dup
// 行5: create 全新
// 行6: 文件内 out_no 和行5 相同 → skip_batch_out_dup
// 行7: create 全新，pieces=100
// 行8: create 全新
const rows = [
  ['日期', '出库货主', '出库单号', '入库货主', '入库单号', '件数'],
  ['2026-11-26', '货主A', 'OUT_TEST_A', '货主B', 'IN_TEST_A', '100'],      // 1 create
  ['2026-11-26', '货主C', 'OUT_TEST_A', '货主D', 'IN_TEST_B', '200'],      // 2 skip_out_no_dup（out_no 被行1占用）
  ['2026-11-26', '货主E', 'OUT_TEST_B', '货主F', 'IN_TEST_A', '300'],      // 3 skip_in_no_dup（in_no 被行1占用）
  ['2026-11-26', '货主A', 'OUT_TEST_A', '货主B', 'IN_TEST_A', '100'],      // 4 skip_batch_combo_dup（文件内重复行1）
  ['2026-11-26', '货主G', 'OUT_TEST_C', '货主H', 'IN_TEST_C', '500'],      // 5 create
  ['2026-11-26', '货主I', 'OUT_TEST_C', '货主J', 'IN_TEST_D', '600'],      // 6 skip_batch_out_dup（文件内 out_no 重复行5）
  ['2026-11-26', '货主K', 'OUT_TEST_E', '货主L', 'IN_TEST_E', '1000'],     // 7 create（用于第二次 pieces_update）
  ['2026-11-26', '货主M', 'OUT_TEST_F', '货主N', 'IN_TEST_F', '2000'],     // 8 create
];
const wb = xlsx.utils.book_new();
xlsx.utils.book_append_sheet(wb, xlsx.utils.aoa_to_sheet(rows), 'Sheet1');
xlsx.writeFile(wb, '/tmp/_tn_test_v3.xlsx');
console.log('written 8 rows');

// 第二次：行7 的 out_no+in_no+pieces 变化（pieces 从 1000→1500）+ 行8 全同（skip_exact）
const rows2 = [
  ['日期', '出库货主', '出库单号', '入库货主', '入库单号', '件数'],
  ['2026-11-26', '货主K', 'OUT_TEST_E', '货主L', 'IN_TEST_E', '1500'],     // pieces_update（pieces 变了）
  ['2026-11-26', '货主M', 'OUT_TEST_F', '货主N', 'IN_TEST_F', '2000'],     // skip_exact（完全一致）
  ['2026-11-26', '货主A', 'OUT_TEST_A', '货主X', 'IN_TEST_X', '50'],       // skip_out_no_dup（out_no 已被行1库占用）
  ['2026-11-26', '货主Y', 'OUT_TEST_Y', '货主B', 'IN_TEST_A', '80'],       // skip_in_no_dup（in_no 已被行1库占用）
];
const wb2 = xlsx.utils.book_new();
xlsx.utils.book_append_sheet(wb2, xlsx.utils.aoa_to_sheet(rows2), 'Sheet1');
xlsx.writeFile(wb2, '/tmp/_tn_test_v3_b.xlsx');
console.log('written 2nd file 4 rows');
