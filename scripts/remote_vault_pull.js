#!/usr/bin/env node
// ============================================================================
//  线上数据保险库：拉取一次（本地运行）
//    node scripts/remote_vault_pull.js
//    node scripts/remote_vault_pull.js --base http://120.53.25.43/ --keep 7
//  环境变量：ERP_BASE_URL / ERP_USER / ERP_PASS / ERP_VAULT_DIR / ERP_VAULT_KEEP
//  默认从本机生产（127.0.0.1:80）拉取，不耗公网流量；旧 TraeSite 站点已停用。
//  仅本地归档，不接任何网盘/远端。
// ============================================================================
const path = require('path');
const { pullAndArchive } = require('../src/services/remoteVault');

function arg(name, def) {
  const i = process.argv.indexOf('--' + name);
  return i > -1 && process.argv[i + 1] ? process.argv[i + 1] : def;
}
const opts = {
  base: arg('base', process.env.ERP_BASE_URL || undefined),
  user: arg('user', process.env.ERP_USER || undefined),
  pass: arg('pass', process.env.ERP_PASS || undefined),
  outDir: arg('dir', process.env.ERP_VAULT_DIR || undefined),
  keep: arg('keep', process.env.ERP_VAULT_KEEP || undefined),
};

(async () => {
  console.warn('[vault] ⚠️ 流量提醒：本次将从线上 db-export 下载约 1GB 完整库，消耗站点上行流量。');
  console.warn('[vault]    11/23 单日流量爆 14GB 的主因就是反复调用 db-export。非必要请勿频繁执行。');
  console.log('[vault] 从线上拉取最新数据到保险库…');
  const r = await pullAndArchive(opts);
  console.log('[vault] ✅ 归档完成：' + r.archive);
  console.log('[vault]    业务行总数 ' + r.total + '，归档 ' + r.archiveBytes + ' 字节，md5=' + r.archiveMd5);
  console.log('[vault]    LATEST 已更新，保留 ' + r.kept + ' 份，manifest.json 已写入');
})().catch((e) => {
  console.error('[vault] ❌ 拉取失败：' + e.message);
  process.exit(1);
});
