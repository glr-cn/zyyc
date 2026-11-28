// ============================================================================
//  标记「仍在使用默认口令 zyyc1234」的用户（第三批 · 方案 C）
//  ----------------------------------------------------------------------------
//  背景：线上 27 个用户中有 24 个密码仍是 zyyc1234。直接让这批人强制改密会
//        在业务高峰造成客服灾难，因此本脚本默认【只统计不写库】，
//        由运维自行选择低峰时段加 --apply 执行。
//
//  用法：
//    node scripts/flag_default_password_users.js                  # dry-run（默认），只打印名单
//    node scripts/flag_default_password_users.js --apply          # 实际写入 must_change_password=1
//    node scripts/flag_default_password_users.js --pass=xxxx      # 指定要检测的默认口令（默认 zyyc1234）
//    node scripts/flag_default_password_users.js --db=/path/x.db  # 指定数据库（默认走 src/db 解析）
//
//  安全保证：
//    · 默认 dry-run，不产生任何写入；
//    · --apply 时逐用户 UPDATE 单列（不触碰 password_hash 等任何其他字段）；
//    · 打印名单但不打印任何密码/哈希；
//    · 幂等：已是 must_change_password=1 的用户不重复统计。
//
//  前置条件：users 表必须已有 must_change_password 列（由启动迁移
//           src/db/migrateUserMustChangePwd.js 创建）。缺失时本脚本明确报错退出。
// ============================================================================
'use strict';
const path = require('path');
const bcrypt = require('bcryptjs');

function arg(name, dflt) {
  const hit = process.argv.find((a) => a === '--' + name || a.startsWith('--' + name + '='));
  if (!hit) return dflt;
  const eq = hit.indexOf('=');
  return eq === -1 ? true : hit.slice(eq + 1);
}

const APPLY = arg('apply', false) === true;
const TARGET_PASS = String(arg('pass', 'zyyc1234'));
const DB_ARG = arg('db', null);

const { openDatabase } = require('../src/db/driver');
const db = DB_ARG
  ? openDatabase(String(DB_ARG))
  : require('../src/db'); // 走项目既有解析逻辑（含持久目录 / ERP_DB_PATH）

function main() {
  // 前置：列必须存在
  const cols = db.prepare('PRAGMA table_info(users)').all().map((c) => c.name);
  if (!cols.includes('must_change_password')) {
    console.error('❌ users 表缺少 must_change_password 列。');
    console.error('   请先部署第三批代码并重启一次（启动迁移会自动补列），再运行本脚本。');
    process.exit(2);
  }

  const rows = db.prepare(`SELECT user_id, username, display_name, must_change_password
    FROM users ORDER BY user_id`).all();

  const hits = [];
  for (const r of rows) {
    const full = db.prepare('SELECT password_hash FROM users WHERE user_id=?').get(r.user_id);
    if (!full) continue;
    let match = false;
    try { match = bcrypt.compareSync(TARGET_PASS, full.password_hash); } catch (e) { match = false; }
    if (match) hits.push(r);
  }

  console.log('=== 检测结果 ===');
  console.log('用户总数          :', rows.length);
  console.log('仍用默认口令的用户:', hits.length, `（检测口令：${TARGET_PASS.length} 位，未回显）`);
  console.log('已是待改密状态    :', rows.filter((r) => Number(r.must_change_password) === 1).length);

  if (!hits.length) {
    console.log('\n✅ 没有用户仍在使用默认口令，无需处理。');
    return;
  }

  console.log('\n=== 受影响名单（仅用户名，不含任何凭据） ===');
  for (const r of hits) {
    const flag = Number(r.must_change_password) === 1 ? ' [已标记]' : '';
    console.log(`  #${r.user_id}  ${r.username}  (${r.display_name || '-'})${flag}`);
  }

  if (!APPLY) {
    console.log('\n──────────────────────────────────────────────');
    console.log('当前为 dry-run（预览模式），数据库未做任何修改。');
    console.log('确认要在低峰时段执行，请加 --apply：');
    console.log('  node scripts/flag_default_password_users.js --apply');
    return;
  }

  // 实际写入：只更新 must_change_password 单列
  let n = 0;
  db.exec('BEGIN');
  try {
    const upd = db.prepare('UPDATE users SET must_change_password=1 WHERE user_id=? AND must_change_password<>1');
    for (const r of hits) n += upd.run(r.user_id).changes;
    db.exec('COMMIT');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch (_) { /* ignore */ }
    console.error('❌ 写入失败，已回滚：', e.message);
    process.exit(3);
  }
  console.log(`\n✅ 已标记 ${n} 个用户为「下次登录必须改密」。`);
  console.log('   这些用户下次登录后会被强制引导修改密码，其他数据不受影响。');
}

main();
