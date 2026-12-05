// ============================================================================
//  pre-migrate 快照触发判定（纯函数，可独立单测）
// ----------------------------------------------------------------------------
//  背景：旧逻辑用「DB mtime > 最新 pre-migrate 快照 mtime」做触发条件。
//  生产库业务写入极其频繁，重启时 mtime 几乎必然比快照新，于是每次启动都会
//  fs.copyFileSync 整个 1.07 GB 库，阻塞 app.listen() 约 126 秒。
//
//  新语义：快照点应该跟「代码里的迁移集合」绑定，而不是跟「数据写入」绑定。
//  只有迁移模块新增/删除/内容变化时，才需要留一份迁移前的回滚点。
//  快照成功后再把新指纹写入 <backupsDir>/.pre-migrate-fp；下次启动指纹一致即跳过。
//  marker 必须放在 DB 的持久化 backups 目录（库文件同级），跨发布保留，
//  这样部署后「新代码指纹 != marker」才会正确触发迁移前快照。
//
//  注：周期备份由 backupScheduler 负责（每 6h 检查 / 超过 23h 做一次），
//      因此这里不再保留 24h 的 time-based pre-migrate 触发。
// ============================================================================
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

// 必须与 src/db/index.js 中 runMigrations() 里 require 的迁移模块一一对应。
// 用显式清单而不是 glob('migrate*.js')，避免无关脚本变动造成误触发。
// ★ 每次给 runMigrations() 新增/删除迁移模块时，务必同步维护本清单。
const MIGRATION_MODULES = [
  'migrateAuditLogs.js',
  'migrateCustomerLink.js',
  'migrateWorkhoursStatus.js',
  'migrateWorkhoursSubmitter.js',
  'migrateWorkhoursWorkload.js',
  'migrateCustomersDefaultUnit.js',
  'migrateCustomersRemoveUnique.js',
  'migrateWscRemoveFk.js',
  'migrateRemoveStockMenus.js',
  'migrateOrdersRegion.js',
  'migrateInvRemoveFk.js',
  'migrateOrdersRemoveFk.js',
  'migrateDashboardSubmenus.js',
  'migrateAddOrderMenus.js',
  'migrateOrderQueryMenu.js',
  'migrateRemoveOldOrderMenus.js',
  'migrateRemoveDataMigrationMenu.js',
  'migrateRemoveReturnMenu.js',
  'migrateExpressWaybill.js',
  'migrateExpressRegion.js',
  'migrateShipOrdersInt.js',
  'migrateUserLastLogin.js',
  'migrateShops.js',
  'migrateTransferNotes.js',
  'migrateStocktakes.js',
  'migrateRecharge.js',
  'migrateRechargeSoftDelete.js',
  'migrateRechargeIssuedBy.js',
  'migrateRechargeAccounts.js',
  'migrateRolesCleanup.js',
];

const MARKER_FILE = '.pre-migrate-fp';
const FORCE_ENV = 'ERP_FORCE_PRE_MIGRATE_SNAPSHOT';

function markerPath(backupsDir) {
  return path.join(backupsDir, MARKER_FILE);
}

/**
 * 计算「迁移代码集」指纹：sha256(sorted(name + '\0' + content))。
 * 缺失的迁移文件按空内容处理，保证指纹稳定可复现（不抛异常、不阻断启动）。
 *
 * @param {string} migrationsDir src/db 目录（迁移模块所在目录）
 * @param {string[]} modules 可选，迁移模块文件名清单（默认 MIGRATION_MODULES）
 * @returns {string} 十六进制 sha256
 */
function computeMigrationFingerprint(migrationsDir, modules = MIGRATION_MODULES) {
  const hash = crypto.createHash('sha256');
  const names = [...modules].sort();
  for (const name of names) {
    let content = '';
    try {
      content = fs.readFileSync(path.join(migrationsDir, name), 'utf8');
    } catch (e) { /* 文件缺失：按空内容参与指纹，保持确定性 */ }
    hash.update(name + '\0' + content);
  }
  return hash.digest('hex');
}

/** 读取 marker；不存在/不可读返回 null */
function readMarker(backupsDir) {
  try {
    return fs.readFileSync(markerPath(backupsDir), 'utf8').trim();
  } catch (e) {
    return null;
  }
}

/** 快照成功后写入新指纹（自动创建 backups 目录） */
function writeMarker(backupsDir, fingerprint) {
  fs.mkdirSync(backupsDir, { recursive: true });
  fs.writeFileSync(markerPath(backupsDir), String(fingerprint));
}

/**
 * 判断本次启动是否需要做 pre-migrate 快照（纯判定，不写任何文件）。
 *
 * @param {string} migrationsDir src/db 目录（迁移模块所在目录）
 * @param {string} backupsDir    DB 的 backups 目录（marker 所在处）
 * @param {object} env           环境变量对象（默认 process.env）
 * @returns {{needed:boolean, reason:string, fingerprint:string, forced:boolean}}
 */
function shouldSnapshot(migrationsDir, backupsDir, env = process.env) {
  const fingerprint = computeMigrationFingerprint(migrationsDir);
  const forced = !!(env && env[FORCE_ENV] === '1');
  if (forced) {
    return { needed: true, reason: `${FORCE_ENV}=1（强制）`, fingerprint, forced: true };
  }
  const marker = readMarker(backupsDir);
  if (marker === null) {
    return { needed: true, reason: '首次启动（无指纹标记）', fingerprint, forced: false };
  }
  if (marker !== fingerprint) {
    return { needed: true, reason: '迁移代码集已变更', fingerprint, forced: false };
  }
  return { needed: false, reason: '迁移代码集未变更', fingerprint, forced: false };
}

module.exports = {
  MIGRATION_MODULES,
  MARKER_FILE,
  FORCE_ENV,
  markerPath,
  computeMigrationFingerprint,
  readMarker,
  writeMarker,
  shouldSnapshot,
};
