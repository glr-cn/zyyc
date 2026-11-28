// ============================================================================
//  优化 B2：启动完整性自检改为 opt-in / 延后，消除大库启动 ~90s 阻塞。
// ----------------------------------------------------------------------------
//  src/db/index.js 顶层两处 PRAGMA integrity_check 在 1GB 生产库上各需 ~90s，
//  且是同步调用阻塞事件循环，导致新实例冷启动 124s。备份链路
//  src/services/dbBackup.js 的 runBackup 已在每次快照后立即 integrity_check，
//  因此启动时的即时检查是冗余的。默认跳过；需要时：
//    ERP_DB_STARTUP_INTEGRITY_CHECK=1  同步检查（保留旧行为，排障用）
//    ERP_DB_STARTUP_INTEGRITY_CHECK=async  延后到 setImmediate（仅日志，不阻塞监听）
// ============================================================================
const fs = require('fs');
const path = require('path');

function extractIndexSource(indexFile) {
  return fs.readFileSync(indexFile, 'utf8');
}

function integrityCheckMode(env = process.env) {
  const v = String(env.ERP_DB_STARTUP_INTEGRITY_CHECK || '').toLowerCase();
  if (v === '1' || v === 'sync') return 'sync';
  if (v === 'async') return 'async';
  return 'off';
}

module.exports = { extractIndexSource, integrityCheckMode };
