#!/usr/bin/env node
// ============================================================================
//  备份目录清理 / 压缩工具（默认 DRY-RUN，绝不自动删除）
// ----------------------------------------------------------------------------
//  用法：
//    node scripts/prune_backups.js                       # 预览：列出全部快照 + 拟删除/拟压缩
//    node scripts/prune_backups.js --apply               # 执行轮转（删超出 keep 的）
//    node scripts/prune_backups.js --apply --compress    # 轮转 + 压缩锚点之外的旧快照
//    node scripts/prune_backups.js --keep 3 --keep-uncompressed 1
//    node scripts/prune_backups.js --backup-dir /var/lib/light-erp/backups
//    node scripts/prune_backups.js --deploy-dirs         # 额外列出 /opt/light-erp-*.prev
//    node scripts/prune_backups.js --apply --deploy-dirs # 额外删除这些旧部署目录
//
//  环境变量（与线上一致，命令行参数优先）：
//    ERP_DB_PATH / ERP_BACKUP_DIR / ERP_BACKUP_KEEP /
//    ERP_BACKUP_UNCOMPRESSED_KEEP / ERP_BACKUP_COMPRESS / ERP_BACKUP_COMPRESS_LEVEL
//
//  ★ 安全约束：
//    - 默认 dry-run，不传 --apply 绝不删任何文件。
//    - 永远保留至少 1 份「未压缩 .db」作为空库自愈锚点；若计划会删光未压缩快照，
//      直接拒绝执行并报错。
//    - --deploy-dirs 只匹配 /opt/light-erp-*.prev，不碰其它目录。
// ============================================================================
const fs = require('fs');
const path = require('path');

const {
  listSnapshots, planPrune, applyPrune, backupConfig,
  compressOldSnapshots, isSnapshotName,
} = require('../src/services/dbBackup');

// ---------------------------------------------------------------------------
//  参数解析
// ---------------------------------------------------------------------------
function parseArgs(argv) {
  const out = {
    apply: false, compress: false, deployDirs: false,
    keep: null, keepUncompressed: null, backupDir: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--apply') out.apply = true;
    else if (a === '--compress') out.compress = true;
    else if (a === '--deploy-dirs') out.deployDirs = true;
    else if (a === '--keep') out.keep = Number(argv[++i]);
    else if (a === '--keep-uncompressed') out.keepUncompressed = Number(argv[++i]);
    else if (a === '--backup-dir') out.backupDir = argv[++i];
    else if (a === '--help' || a === '-h') { out.help = true; }
    else {
      console.error('未知参数：' + a);
      out.help = true;
    }
  }
  return out;
}

const HELP = `
备份目录清理工具（默认 dry-run）

  node scripts/prune_backups.js [选项]

选项：
  --apply                真正执行删除（缺省只预览）
  --compress             同时压缩「锚点之外」的旧 .db 快照
  --deploy-dirs          额外处理 /opt/light-erp-*.prev 旧部署目录
  --keep N               保留份数（默认 ERP_BACKUP_KEEP 或 5）
  --keep-uncompressed N  保留几份未压缩（自愈锚点，默认 1）
  --backup-dir PATH      备份目录（默认：库文件同级 backups/）
  -h, --help             显示本帮助
`;

// ---------------------------------------------------------------------------
//  工具
// ---------------------------------------------------------------------------
function mb(bytes) { return (bytes / 1048576).toFixed(1) + 'M'; }
function fmtTime(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function resolveBackupDir(argDir) {
  if (argDir) return argDir;
  if (process.env.ERP_BACKUP_DIR) return process.env.ERP_BACKUP_DIR;
  const dbFile = process.env.ERP_DB_PATH || path.join(__dirname, '..', 'data', 'erp.db');
  return path.join(path.dirname(dbFile), 'backups');
}

// ---------------------------------------------------------------------------
//  快照清单
// ---------------------------------------------------------------------------
function reportSnapshots(dir) {
  const all = listSnapshots(dir);
  if (!all.length) {
    console.log('（目录内没有可识别的快照文件）');
    return all;
  }
  const total = all.reduce((s, x) => s + x.size, 0);
  console.log(`快照共 ${all.length} 个，合计 ${mb(total)}`);
  console.log('');
  console.log('  时间                 大小      压缩  类型');
  console.log('  -------------------  --------  ----  ----------------');
  for (const s of all) {
    const t = fmtTime(s.mtimeMs).padEnd(19);
    const sz = mb(s.size).padStart(8);
    const gz = (s.gz ? 'gz' : '  ').padEnd(4);
    console.log(`  ${t}  ${sz}  ${gz}  ${s.reason}`);
  }
  return all;
}

// ---------------------------------------------------------------------------
//  主流程
// ---------------------------------------------------------------------------
async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) { console.log(HELP); return; }

  const cfg = backupConfig();
  const keep = Number.isFinite(args.keep) && args.keep > 0 ? Math.floor(args.keep) : cfg.keep;
  const keepUncompressed = Number.isFinite(args.keepUncompressed) && args.keepUncompressed >= 0
    ? Math.floor(args.keepUncompressed) : cfg.keepUncompressed;

  const dir = resolveBackupDir(args.backupDir);
  console.log('=== 备份目录 ===');
  console.log(dir);
  console.log('');
  if (!fs.existsSync(dir)) {
    console.error('目录不存在：' + dir);
    process.exitCode = 1;
    return;
  }

  console.log('=== 当前快照 ===');
  const all = reportSnapshots(dir);
  console.log('');

  // ---- 轮转计划 ----
  const plan = planPrune(all, keep, keepUncompressed);
  const removeBytes = plan.remove.reduce((s, x) => s + x.size, 0);
  const keepBytes = plan.keep.reduce((s, x) => s + x.size, 0);

  console.log('=== 轮转计划 ===');
  console.log(`保留 ${plan.keep.length} 份（${mb(keepBytes)}），删除 ${plan.remove.length} 份（${mb(removeBytes)}）`);
  console.log(`规则：ERP_BACKUP_KEEP=${keep}，未压缩锚点=${keepUncompressed}`);
  console.log('');
  if (plan.keep.length) {
    console.log('  [保留]');
    for (const s of plan.keep) console.log(`    ${s.name}  (${mb(s.size)}${s.gz ? ', gz' : ', 未压缩'})`);
  }
  if (plan.remove.length) {
    console.log('');
    console.log('  [删除]');
    for (const s of plan.remove) console.log(`    ${s.name}  (${mb(s.size)})`);
  }
  console.log('');

  // ---- 安全闸门：不允许删光未压缩快照 ----
  const surviveUncompressed = plan.keep.filter((s) => !s.gz).length;
  if (surviveUncompressed < 1) {
    console.error('❌ 拒绝执行：计划会把未压缩快照全部删除，空库自愈将失去恢复源。');
    console.error('   请把 --keep-uncompressed 设为 >= 1。');
    process.exitCode = 2;
    return;
  }

  // ---- 压缩计划 ----
  const anchorNames = new Set(all.filter((s) => !s.gz).slice(0, keepUncompressed).map((s) => s.name));
  const compressTargets = all.filter((s) => !s.gz && !anchorNames.has(s.name));
  const compressBytes = compressTargets.reduce((s, x) => s + x.size, 0);
  console.log('=== 压缩计划 ===');
  if (!cfg.compress) {
    console.log('压缩已关闭（ERP_BACKUP_COMPRESS=0）');
  } else if (!compressTargets.length) {
    console.log('没有需要压缩的旧快照');
  } else {
    console.log(`将压缩 ${compressTargets.length} 份（当前 ${mb(compressBytes)}，预计压至约 ${mb(compressBytes * 0.113)}）`);
    for (const s of compressTargets) console.log(`    ${s.name}  (${mb(s.size)})`);
    console.log(`命令：nice -n 10 gzip -${cfg.level} -c <file> > <file>.gz`);
  }
  console.log('');

  // ---- 旧部署目录 ----
  let deployDirs = [];
  if (args.deployDirs) {
    console.log('=== 旧部署目录 ===');
    try {
      for (const n of fs.readdirSync('/opt')) {
        if (!/^light-erp-.*\.prev$/.test(n)) continue;
        const full = path.join('/opt', n);
        let size = 0;
        try {
          const walk = (d) => {
            for (const e of fs.readdirSync(d, { withFileTypes: true })) {
              const p = path.join(d, e.name);
              if (e.isDirectory()) walk(p);
              else if (e.isFile()) { try { size += fs.statSync(p).size; } catch (_) {} }
            }
          };
          walk(full);
        } catch (_) { /* ignore */ }
        deployDirs.push({ full, size });
      }
    } catch (e) { /* /opt 不可读则跳过 */ }
    if (!deployDirs.length) console.log('（未发现 /opt/light-erp-*.prev）');
    for (const d of deployDirs) console.log(`    ${d.full}  (${mb(d.size)})`);
    console.log('');
  }

  // ---- 执行 ----
  if (!args.apply) {
    console.log('=== DRY-RUN（未做任何修改） ===');
    console.log('确认无误后加 --apply 执行删除' + (args.compress ? '（压缩随 --apply 一并执行）' : '，加 --compress 同时压缩旧快照'));
    return;
  }

  console.log('=== 执行 ===');
  if (plan.remove.length) {
    const r = applyPrune(dir, plan);
    console.log(`已删除 ${r.removed.length} 份${r.failed.length ? '，失败 ' + r.failed.length + ' 份' : ''}`);
    for (const f of r.failed) console.log(`  ❌ ${f.name}: ${f.error}`);
  } else {
    console.log('无需删除');
  }

  if (args.compress && cfg.compress && compressTargets.length) {
    console.log('开始压缩（nice -n 10，串行）…');
    const r = await compressOldSnapshots(dir);
    console.log(`压缩完成 ${r.compressed.length} 份${r.failed.length ? '，失败 ' + r.failed.length + ' 份' : ''}`);
    for (const c of r.compressed) console.log(`  ✅ ${c}`);
    for (const f of r.failed) console.log(`  ❌ ${f.name}: ${f.error}`);
  }

  if (args.deployDirs && deployDirs.length) {
    for (const d of deployDirs) {
      try { fs.rmSync(d.full, { recursive: true, force: true }); console.log(`  ✅ 已删除 ${d.full}`); }
      catch (e) { console.log(`  ❌ 删除失败 ${d.full}: ${e.message}`); }
    }
  }

  console.log('');
  console.log('=== 结果 ===');
  const after = listSnapshots(dir);
  const afterBytes = after.reduce((s, x) => s + x.size, 0);
  console.log(`剩余 ${after.length} 份，合计 ${mb(afterBytes)}`);
  const anchorLeft = after.filter((s) => !s.gz).length;
  console.log(`未压缩（自愈锚点）${anchorLeft} 份` + (anchorLeft ? '' : '  ⚠️ 无锚点！空库自愈将无源，请立即备份'));
}

main().catch((e) => {
  console.error('执行失败：' + (e && e.stack ? e.stack : e));
  process.exitCode = 1;
});
