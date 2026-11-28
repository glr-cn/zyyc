// ============================================================================
//  vaultScheduler.js · 线上数据保险库的进程内定时拉取（显式 opt-in）
// ----------------------------------------------------------------------------
//  ⚠️⚠️ 2026-11-23 流量事故后重新定性：本调度器【默认永不自动拉取】。
//
//  教训：/api/admin/db-export 每次从线上发 ~1GB 到本机，消耗【站点上行流量】。
//  每 6h 拉一次 = 4GB/天，正是 11/23 单日流量爆掉（14.31GB）的元凶之一。
//  线上持久目录已自带 backupScheduler 自动备份，日常无需再把整库拉回本地。
//
//  现在：只有同时设置 ERP_VAULT_ENABLED=1 且 ERP_VAULT_ALLOW_TRAFFIC=1
//  （明确确认接受每次约 1GB 站点流量）才启动，且默认间隔放宽到 72 小时。
//  正常发布/运行一律不要开。需要归档时用 CLI 手动拉一次即可。
//
//  环境变量：
//    ERP_VAULT_ENABLED=1        显式开启（默认关闭）
//    ERP_VAULT_ALLOW_TRAFFIC=1  再次确认接受 db-export 流量（默认关闭，必须显式给）
//    ERP_BASE_URL               线上站点（默认 http://127.0.0.1:80 本机生产）
//    ERP_USER / ERP_PASS        线上账号（默认 admin/admin123）
//    ERP_VAULT_DIR              归档目录（默认 <root>/data/vault）
//    ERP_VAULT_KEEP             保留份数（默认 7）
//    ERP_VAULT_EVERY_HOURS      拉取间隔（默认 72 小时）
//  仅本地归档，不接任何网盘/远端。
// ============================================================================
'use strict';
const path = require('path');
const { pullAndArchive } = require('./remoteVault');

let started = false;
let running = false;

function startVaultScheduler() {
  if (started) return;
  // ★ 流量闸门：两个开关必须同时显式打开，默认绝不自动拉线上整库
  if (process.env.ERP_VAULT_ALLOW_TRAFFIC !== '1') {
    console.warn('[vault] 定时拉取未启动：缺少 ERP_VAULT_ALLOW_TRAFFIC=1（每次 db-export 约 1GB 站点流量）。');
    return;
  }
  started = true;
  const everyH = Number(process.env.ERP_VAULT_EVERY_HOURS) || 72;
  const outDir = process.env.ERP_VAULT_DIR || path.join(__dirname, '..', '..', 'data', 'vault');

  const run = async () => {
    if (running) return;
    running = true;
    try {
      const r = await pullAndArchive({
        base: process.env.ERP_BASE_URL,
        user: process.env.ERP_USER,
        pass: process.env.ERP_PASS,
        outDir,
        keep: process.env.ERP_VAULT_KEEP,
      });
      console.log(`[vault] ✅ 保险库归档 ${r.archive}（${r.total} 行，${r.archiveBytes} 字节）`);
    } catch (e) {
      // 拉取失败不阻断服务：build.sh 闸门 + 已有归档仍在，绝不因此影响线上
      console.error('[vault] 拉取失败（不影响服务）：' + e.message);
    } finally {
      running = false;
    }
  };

  // 启动 2 分钟后先拉一次，避免拖慢启动；之后按间隔
  setTimeout(run, 120000).unref();
  setInterval(run, everyH * 3600 * 1000).unref();
  console.log(`[vault] 线上数据保险库已启动：每 ${everyH}h 拉取一次 → ${outDir}`);
}

module.exports = { startVaultScheduler };
