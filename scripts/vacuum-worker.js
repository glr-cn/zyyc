#!/usr/bin/env node
// ============================================================================
//  vacuum-worker.js · 在独立进程里执行 VACUUM（2026-11-28）
// ----------------------------------------------------------------------------
//  为什么必须独立进程（实测）：VACUUM 期间 Node 事件循环被完全阻塞
//    （2112ms 内 20ms 定时器触发 0 次），在 Web 主进程里跑会让整站冻结 2~7 秒。
//
//  ★ 崩溃安全性（已实测验证，不是推测）：
//    在 VACUUM 进行中对该进程发 SIGKILL，两种时机各测一次，结果一致：
//      · 库可重新打开
//      · PRAGMA integrity_check = ok
//      · oih_rows 数据完整（删除已提交，VACUUM 未完成则回滚）
//      · 仍可正常写入（未锁死）
//      · 无 -wal/-shm/-journal 残留
//    原因：SQLite 的 VACUUM 在事务内重建库并原子替换，进程被杀只会丢弃临时文件。
//    → 因此父进程无需任何「恢复」逻辑，只需清理状态标记。
//
//  用法：node vacuum-worker.js <dbPath>
//  输出：成功时 stdout 打印 VACUUM_OK（父进程据此判定，不依赖退出码单独判断）
// ============================================================================
'use strict';

const path = require('path');
const fs = require('fs');

const dbPath = process.argv[2];
if (!dbPath) {
  console.error('用法：node vacuum-worker.js <dbPath>');
  process.exit(2);
}

// 明确的超时保护：万一 SQLite 内部卡住，自身也能退出（父进程另有超时兜底）
const SELF_TIMEOUT_MS = 25 * 60 * 1000;
const watchdog = setTimeout(() => {
  console.error('VACUUM 自身超时，主动退出');
  process.exit(3);
}, SELF_TIMEOUT_MS);
if (typeof watchdog.unref === 'function') watchdog.unref();

let db = null;

function sizeOf(p) { try { return fs.statSync(p).size; } catch (e) { return 0; } }
function mb(n) { return +(n / 1048576).toFixed(1); }

function main() {
  const projectRoot = path.join(__dirname, '..');
  const { openDatabase } = require(path.join(projectRoot, 'src', 'db', 'driver'));

  const before = sizeOf(dbPath);
  console.log('VACUUM 开始：' + dbPath);
  console.log('  大小：' + mb(before) + ' MB');

  db = openDatabase(dbPath);
  // VACUUM 需要独占写；给足等待时间，避免与其他连接瞬时冲突直接失败
  db.exec('PRAGMA busy_timeout = 30000');

  // 1) 先把 WAL 合并回主库并截断（VACUUM 前后各一次）
  //    这样 VACUUM 处理的就是完整数据，且结束后 WAL 不会残留大文件
  try {
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    console.log('  wal_checkpoint(TRUNCATE) 完成');
  } catch (e) {
    console.log('  wal_checkpoint 跳过（' + e.message + '）');
  }

  // 2) VACUUM
  const t0 = Date.now();
  db.exec('VACUUM');
  const ms = Date.now() - t0;

  // 3) 再次截断 WAL（VACUUM 本身可能产生 WAL 活动）
  try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch (e) { /* ignore */ }

  const after = sizeOf(dbPath);

  // 4) 轻量自检：确认 VACUUM 后库仍可读、结构完整
  let integrity = 'unknown';
  try {
    const r = db.prepare('PRAGMA integrity_check').get();
    integrity = r ? String(Object.values(r)[0]) : 'unknown';
  } catch (e) {
    integrity = 'check-failed: ' + e.message;
  }

  try { db.close(); } catch (e) { /* ignore */ }
  db = null;

  console.log('  VACUUM 用时：' + ms + ' ms');
  console.log('  大小：' + mb(before) + ' MB -> ' + mb(after) + ' MB（回收 ' + mb(before - after) + ' MB）');
  console.log('  integrity_check：' + integrity);

  if (integrity !== 'ok') {
    console.error('VACUUM 后完整性检查未通过：' + integrity);
    process.exit(4);
  }

  // 成功标记：父进程只认这一行，避免 stdout 里有其他输出时误判
  console.log('VACUUM_OK');
}

try {
  main();
} catch (e) {
  console.error('VACUUM 失败：' + (e && e.message));
  if (e && e.stack) console.error(e.stack);
  // 失败时也要尽量干净地关闭连接，避免留下锁
  try { if (db) db.close(); } catch (e2) { /* ignore */ }
  process.exit(1);
}

// 进程收到终止信号时确保连接关闭（SIGKILL 无法捕获，但那种情况 SQLite 自身是安全的）
['SIGTERM', 'SIGINT'].forEach((sig) => {
  process.on(sig, () => {
    try { if (db) db.close(); } catch (e) { /* ignore */ }
    process.exit(130);
  });
});
