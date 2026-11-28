#!/usr/bin/env node
// ============================================================================
//  purge-oih-history.js · 「订单导入（新）」历史数据清理 CLI（2026-11-28）
// ----------------------------------------------------------------------------
//  默认 dry-run（只统计，不改数据）。加 --yes 才真正删除。
//
//  用法示例：
//    # ① 看现状（不删任何数据）
//    node scripts/purge-oih-history.js --keep-batches 5
//    node scripts/purge-oih-history.js --months 6
//    node scripts/purge-oih-history.js --years 1
//    node scripts/purge-oih-history.js --before 2026-05-28
//
//    # ② 真删（自动整库备份）
//    node scripts/purge-oih-history.js --keep-batches 5 --yes
//
//    # ③ 删完再 VACUUM（真正释放磁盘给操作系统）
//    node scripts/purge-oih-history.js --keep-batches 5 --yes --vacuum
//
//    # ④ 只 VACUUM（不删数据）
//    node scripts/purge-oih-history.js --vacuum-only --yes
//
//  参数见 --help。
// ============================================================================
'use strict';

const path = require('path');

// 项目根（本脚本在 scripts/ 下）
const ROOT = path.join(__dirname, '..');

// ★ 刻意**不** require('../src/db')：
//   那个模块在 require 时就会执行「空库自愈检查 + pre-migrate 全量快照」，
//   CLI 只是要连库删数据，不应触发启动期的一整套逻辑（1GB 库会无谓复制一份快照）。
//   这里用 driver + dbPath 两个无副作用的模块自己开连接。
const { openDatabase } = require(path.join(ROOT, 'src', 'db', 'driver'));
const { resolveDbPath } = require(path.join(ROOT, 'src', 'db', 'dbPath'));
const purgeSvc = require(path.join(ROOT, 'src', 'services', 'oihPurge'));
const { backupWholeDb } = require(path.join(ROOT, 'src', 'db', 'safety'));
const migrateOihPurge = require(path.join(ROOT, 'src', 'db', 'migrateOihPurge'));

const DB_PATH = resolveDbPath(ROOT);

// 与 src/db/index.js 相同的连接参数（busy_timeout 必须留足，VACUUM 期间会短暂持写锁）
const db = openDatabase(DB_PATH);
db.exec('PRAGMA foreign_keys = ON;');
db.exec('PRAGMA busy_timeout = 10000;');
try { db.exec('PRAGMA journal_mode = WAL;'); } catch (e) { /* ignore */ }
// 让 oihPurge 里的 dbPathOf() 能拿到路径
db.DB_PATH = DB_PATH;
db.path = DB_PATH;

// ---------------------------------------------------------------------------
// 参数解析（不引入第三方库，保持零依赖）
// ---------------------------------------------------------------------------
function parseArgs(argv) {
  const o = {
    yes: false, vacuum: false, vacuumOnly: false, includeInvalidDate: false,
    noBackup: false, help: false,
    batchSize: undefined,
    months: undefined, years: undefined, before: undefined,
    keepBatches: undefined, beforeImport: undefined,
    opPasscode: process.env.ERP_OP_PASSCODE || '',
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    switch (a) {
      case '--yes': case '-y': o.yes = true; break;
      case '--vacuum': o.vacuum = true; break;
      case '--vacuum-only': o.vacuumOnly = true; o.vacuum = true; break;
      case '--include-invalid-date': o.includeInvalidDate = true; break;
      case '--no-backup': o.noBackup = true; break;
      case '--help': case '-h': o.help = true; break;
      case '--months': o.months = next(); break;
      case '--years': o.years = next(); break;
      case '--before': o.before = next(); break;
      case '--keep-batches': o.keepBatches = next(); break;
      case '--before-import': o.beforeImport = next(); break;
      case '--batch-size': o.batchSize = Number(next()); break;
      case '--op-passcode': o.opPasscode = next(); break;
      default:
        if (a.startsWith('--')) { console.error('未知参数：' + a + '（用 --help 查看用法）'); process.exit(2); }
    }
  }
  return o;
}

const HELP = `
「订单导入（新）」历史数据清理

用法：
  node scripts/purge-oih-history.js <清理口径> [选项]

清理口径（四选一，必填）：
  --months N              保留最近 N 个月（按 order_date 业务日期）
  --years N               保留最近 N 年（按 order_date）
  --before YYYY-MM-DD     清理业务日期早于该日的数据
  --keep-batches N        只保留最近 N 个导入批次，清理更早的批次明细
  --before-import YYYY-MM-DD   清理「导入时间」早于该日的数据

选项：
  --yes, -y               真正执行（不加则只做 dry-run，不动数据）
  --vacuum                删除完成后执行 VACUUM（真正把空间还给操作系统）
  --vacuum-only           只执行 VACUUM，不删数据（仍需 --yes）
  --include-invalid-date  同时清理 order_date 为非法的行（如 'NA'），默认保留
  --batch-size N          分块大小，默认 50000
  --no-backup             跳过整库备份（不推荐！仅在磁盘极紧张时用）
  --op-passcode X         高危操作口令（也可用环境变量 ERP_OP_PASSCODE）
  --help, -h              显示本帮助

说明：
  · oih_batches 表一行都不会删，批次统计信息完整保留；
    被清理掉的行数记在 purged_rows / purged_at 两列。
  · 加 --vacuum 时，VACUUM 在独立子进程里跑，期间系统会卡顿 1~2 秒，建议低峰期执行。
  · VACUUM 需要约「库大小 × 2」的临时可用空间，空间不足会自动中止。
  · 进程被强杀也不会损坏数据库（SQLite 事务保证），可直接重跑。

示例：
  node scripts/purge-oih-history.js --keep-batches 5                  # 先看会删多少
  node scripts/purge-oih-history.js --keep-batches 5 --yes            # 确认后真删
  node scripts/purge-oih-history.js --keep-batches 5 --yes --vacuum   # 删完并收缩文件
  node scripts/purge-oih-history.js --vacuum-only --yes               # 只收缩不删数据
`;

// ---------------------------------------------------------------------------
// 输出辅助
// ---------------------------------------------------------------------------
function line(ch = '─', n = 68) { return ch.repeat(n); }
function num(n) { return Number(n || 0).toLocaleString('en-US'); }

function printPreview(p) {
  console.log('');
  console.log(line('═'));
  console.log('  清理预览（dry-run，未改动任何数据）');
  console.log(line('═'));
  console.log('  数据库      : ' + p.dbPath);
  console.log('  库文件大小  : ' + p.fileSizeMB + ' MB');
  console.log('  清理口径    : ' + p.label);
  console.log(line());
  console.log('  oih_rows 现有 : ' + num(p.totalRows) + ' 行');
  console.log('  将删除        : ' + num(p.willDeleteRows) + ' 行' +
    (p.totalRows ? '（占 ' + ((p.willDeleteRows / p.totalRows) * 100).toFixed(1) + '%）' : ''));
  console.log('  将保留        : ' + num(p.willKeepRows) + ' 行');
  console.log('  涉及批次      : ' + num(p.affectedBatches) + ' / ' + num(p.totalBatches) + ' 个');
  console.log(line());
  console.log('  预计可回收    : 约 ' + p.estReclaimMB + ' MB（VACUUM 后）');
  console.log('  当前碎片      : ' + p.currentFreelistMB + ' MB');
  if (p.invalidDateRows > 0) {
    console.log('  非法日期行    : ' + num(p.invalidDateRows) + ' 行' +
      (p.includeInvalidDate ? '（将一并清理）' : '（默认保留，加 --include-invalid-date 才删）'));
  }
  if (p.needsCreatedIndex) {
    console.log('  需要索引      : 将先创建 idx_oih_created（约 1~2 秒）');
  }
  console.log('  oih_batches   : 一行不删，统计信息保留（清理量记入 purged_rows）');
  console.log(line('═'));
  console.log('');
}

function progressPrinter() {
  let lastPct = -1;
  let lastAt = 0;
  return (st) => {
    if (st.phase === 'delete') {
      const pct = st.total ? Math.floor((st.deleted / st.total) * 100) : 100;
      const now = Date.now();
      // 每 5% 或每 500ms 打一次，避免刷屏
      if (pct !== lastPct && (pct % 5 === 0 || pct === 100 || now - lastAt > 500)) {
        lastPct = pct; lastAt = now;
        process.stdout.write(`\r  删除中… ${num(st.deleted)} / ${num(st.total)} 行 (${pct}%)，第 ${st.rounds} 轮   `);
      }
    } else if (st.message) {
      if (lastPct >= 0) process.stdout.write('\n');
      lastPct = -1;
      console.log('  ' + st.message);
    }
  };
}

function printResult(r) {
  console.log('');
  console.log(line('═'));
  if (r.noop) {
    console.log('  ' + r.message);
    console.log(line('═'));
    return;
  }
  console.log('  ✅ 清理完成');
  console.log(line());
  console.log('  删除明细行    : ' + num(r.deletedRows) + ' 行（' + num(r.rounds) + ' 轮分块）');
  console.log('  涉及批次      : ' + num(r.changedBatches) + ' 个，已标记 purged_rows');
  console.log('  清理异常明细  : ' + num(r.purgedRejects) + ' 条');
  console.log('  清理去重键    : ' + num(r.purgedDedup) + ' 条');
  console.log('  清空看板缓存  : ' + num(r.dashCacheCleared) + ' 条');
  console.log('  整库备份      : ' + (r.backupPath || '（未备份）'));
  if (r.after) {
    console.log(line());
    console.log('  oih_rows      : ' + num(r.before.totalRows) + ' → ' + num(r.after.totalRows) + ' 行');
    console.log('  oih_batches   : ' + num(r.after.totalBatches) + ' 个（一行未删）');
  }
  console.log(line('═'));
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------
async function main() {
  const opts = parseArgs(process.argv.slice(2));

  if (opts.help) { console.log(HELP); return; }

  // ★ CLI 不经过 server.js，runMigrations() 不会自动跑；
  //   本脚本依赖 oih_batches.purged_rows / purged_at 两列，这里显式补一次（幂等）。
  try {
    const mig = migrateOihPurge.run(db, { verbose: false });
    if (mig.added && mig.added.length) {
      console.log('  [迁移] oih_batches 已补列：' + mig.added.join(', '));
    }
  } catch (e) {
    console.warn('  [迁移] 补列失败（不影响预览，但清理时无法标记批次）：' + e.message);
  }

  console.log(line('═'));
  console.log('  「订单导入（新）」历史数据清理');
  console.log(line('═'));
  console.log('  数据库 : ' + DB_PATH);
  console.log('  驱动   : ' + db.driver);
  console.log('  模式   : ' + (!opts.yes ? 'dry-run（只统计，不改数据）' : '★ 实际执行'));

  // ---------------- 只 VACUUM ----------------
  if (opts.vacuumOnly) {
    if (!opts.yes) {
      const disk = purgeSvc.checkDiskSpace(DB_PATH);
      console.log('');
      console.log('  VACUUM 预览：');
      console.log('    当前库大小 : ' + disk.dbSizeMB + ' MB');
      console.log('    所需可用   : 约 ' + disk.requiredMB + ' MB');
      console.log('    实际可用   : ' + (disk.freeMB == null ? '未知（平台不支持检测）' : disk.freeMB + ' MB'));
      console.log('    检查结果   : ' + (disk.ok ? '✅ 空间充足' : '❌ 空间不足，VACUUM 会被中止'));
      console.log('');
      console.log('  （dry-run，未执行。加 --yes 真正执行 VACUUM）');
      return;
    }
    console.log('');
    console.log('  正在 VACUUM（独立子进程，期间系统会短暂卡顿，建议低峰期）…');
    const t0 = Date.now();
    const r = await purgeSvc.runVacuum(DB_PATH, {
      onStatus: (s) => console.log('  ' + s.message),
    });
    console.log('');
    console.log('  ✅ VACUUM 完成，用时 ' + ((Date.now() - t0) / 1000).toFixed(1) + ' 秒');
    console.log('  ' + r.sizeBeforeMB + ' MB → ' + r.sizeAfterMB + ' MB（回收 ' + r.reclaimedMB + ' MB）');
    if (r.disk && r.disk.checked) {
      console.log('  期间可用空间 ' + r.disk.freeMB + ' MB（需 ' + r.disk.requiredMB + ' MB）');
    }
    console.log(line('═'));
    return;
  }

  // ---------------- 预览 ----------------
  if (!opts.months && !opts.years && !opts.before && opts.keepBatches == null && !opts.beforeImport) {
    console.error('\n请指定清理口径（四选一）：--months / --years / --before / --keep-batches / --before-import');
    console.error('用 --help 查看完整用法。\n');
    process.exit(2);
  }

  const preview1 = purgeSvc.preview(db, {
    months: opts.months, years: opts.years, before: opts.before,
    keepBatches: opts.keepBatches, beforeImport: opts.beforeImport,
    includeInvalidDate: opts.includeInvalidDate,
  });
  printPreview(preview1);

  if (!opts.yes) {
    if (preview1.willDeleteRows === 0) {
      console.log('  ⓘ 没有符合条件的数据需要清理（dry-run 结束）。');
      console.log('  ⓘ 提示：若数据都是近期导入的，用 --keep-batches N 更实用。\n');
    } else {
      console.log('  这是 dry-run，未删除任何数据。');
      console.log('  确认无误后，加 --yes 执行：');
      console.log('    node scripts/purge-oih-history.js ' + buildSameArgs(process.argv.slice(2)) + ' --yes' +
        (opts.vacuum ? '' : ' --vacuum'));
      console.log('');
    }
    return;
  }

  // ---------------- 真正执行 ----------------
  const done = await purgeSvc.purge(db, {
    months: opts.months, years: opts.years, before: opts.before,
    keepBatches: opts.keepBatches, beforeImport: opts.beforeImport,
    includeInvalidDate: opts.includeInvalidDate,
    batchSize: opts.batchSize,
    skipBackup: opts.noBackup,
    backupFn: (p) => backupWholeDb(p),
    onProgress: progressPrinter(),
  });

  printResult(done);

  if (done.noop) return;

  // ---------------- VACUUM ----------------
  if (opts.vacuum) {
    console.log('');
    console.log('  准备 VACUUM：把删除后的空洞真正还给操作系统');
    console.log('  ⚠ 期间系统会卡顿 1~2 秒（大库更久），建议低峰期执行');
    const t0 = Date.now();
    try {
      const r = await purgeSvc.runVacuum(DB_PATH, {
        onStatus: (s) => console.log('  ' + s.message),
      });
      console.log('');
      console.log('  ✅ VACUUM 完成，用时 ' + ((Date.now() - t0) / 1000).toFixed(1) + ' 秒');
      console.log('  ' + r.sizeBeforeMB + ' MB → ' + r.sizeAfterMB + ' MB（回收 ' + r.reclaimedMB + ' MB）');
    } catch (e) {
      console.error('');
      console.error('  ❌ VACUUM 失败：' + e.message);
      console.error('  数据清理已完成且已提交，只是没有收缩文件。可稍后单独重试：');
      console.error('    node scripts/purge-oih-history.js --vacuum-only --yes');
      process.exitCode = 1;
    }
  } else {
    console.log('');
    console.log('  ⓘ 文件尚未收缩（SQLite 删除不会自动缩小文件）。');
    console.log('  ⓘ 需要真正释放磁盘时，执行：');
    console.log('      node scripts/purge-oih-history.js --vacuum-only --yes');
  }
  console.log('');
}

/** 把本次口径参数原样拼回去，方便直接复制执行 */
function buildSameArgs(argv) {
  const keep = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (['--months', '--years', '--before', '--keep-batches', '--before-import', '--batch-size'].includes(a)) {
      keep.push(a, argv[++i]);
    } else if (a === '--include-invalid-date') {
      keep.push(a);
    }
  }
  return keep.join(' ');
}

main()
  .catch((e) => {
    console.error('');
    console.error('❌ 执行失败：' + (e && e.message));
    if (e && e.code) console.error('   错误码：' + e.code);
    if (e && e.stack) console.error(e.stack);
    process.exit(1);
  })
  .finally(() => {
    try { db.close(); } catch (e) { /* ignore */ }
  });
