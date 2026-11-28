// ============================================================================
//  进程内备份调度（无 cron 的环境由它兜底；有 cron 也可叠加，靠 mtime 去重不重复备份）
// ----------------------------------------------------------------------------
//  策略：启动 1 分钟后自检一次；此后每 ERP_BACKUP_EVERY_HOURS（默认 6）小时检查，
//        若最新快照已超过 ERP_BACKUP_MAX_AGE_HOURS（默认 23）小时，就生成新快照。
//        这样即使实例频繁重启，也不会重复备份，也不会漏掉当天的备份。
//
//  环境变量：
//    ERP_BACKUP_ENABLED=0        关闭（默认开启）
//    ERP_BACKUP_DIR              快照目录（默认：库文件同级 backups/）
//    ERP_BACKUP_KEEP             保留份数（默认 30）
//    ERP_BACKUP_MAX_AGE_HOURS    超过多少小时算「需要备份」（默认 23）
//    ERP_BACKUP_EVERY_HOURS      检查间隔（默认 6）
// ============================================================================
const path = require('path');
const { runBackupAsync, listScheduledSnapshots } = require('./dbBackup');

let started = false;
let running = false;

function startBackupScheduler(dbFile) {
  if (started) return;
  if (process.env.ERP_BACKUP_ENABLED === '0') {
    console.log('[backup] 已禁用（ERP_BACKUP_ENABLED=0）');
    return;
  }
  if (!dbFile) {
    console.warn('[backup] 未提供数据库路径，定时备份未启动');
    return;
  }
  started = true;

  const dir = process.env.ERP_BACKUP_DIR || path.join(path.dirname(dbFile), 'backups');
  // ★ 2026-11-28：不再自设 30 的默认值，统一由 dbBackup.backupConfig() 决定
  //   （ERP_BACKUP_KEEP 默认 5）。仅当环境变量显式给出时才覆盖。
  const keepEnv = Number(process.env.ERP_BACKUP_KEEP);
  const keep = Number.isFinite(keepEnv) && keepEnv > 0 ? Math.floor(keepEnv) : undefined;
  const maxAgeH = Number(process.env.ERP_BACKUP_MAX_AGE_HOURS) || 23;
  const everyH = Number(process.env.ERP_BACKUP_EVERY_HOURS) || 6;
  const initialDelay = Number(process.env.ERP_BACKUP_INITIAL_DELAY_MS) || 60000;

  const check = async () => {
    if (running) return;
    try {
      // ★ 2026-11-28：只按「定时备份」判龄。原用 listSnapshots(dir)[0] 会把手写的
      //   vacuum / pre-migrate 快照当成最新，从而误判「刚备份过」而长期不再备份；
      //   反过来也可能因异形快照被忽略而重复备份。
      const newest = listScheduledSnapshots(dir)[0];
      const ageH = newest ? (Date.now() - newest.mtimeMs) / 3600000 : Infinity;
      if (ageH < maxAgeH) return;
      running = true;
      const r = await runBackupAsync({ dbFile, dir, keep });
      const c = r.compression || {};
      const extra = (c.compressed && c.compressed.length) ? '，已压缩 ' + c.compressed.length + ' 份' : '';
      console.log('[backup] 快照完成 ' + r.file + ' (' + r.sizeMB + 'MB, 保留 ' + r.kept + ' 份' + extra + ')');
      if (c.failed && c.failed.length) {
        console.warn('[backup] 压缩失败 ' + c.failed.length + ' 份：' + c.failed.map((f) => f.name + '(' + f.error + ')').join(', '));
      }
    } catch (e) {
      console.error('[backup] 快照失败：' + e.message);
    } finally {
      running = false;
    }
  };

  setTimeout(check, initialDelay).unref();
  setInterval(check, everyH * 3600 * 1000).unref();
  console.log('[backup] 定时备份已启动：每 ' + everyH + 'h 检查，超过 ' + maxAgeH + 'h 未备份则生成快照 → ' + dir);
}

module.exports = { startBackupScheduler };
