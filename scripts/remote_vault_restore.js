#!/usr/bin/env node
// ============================================================================
//  线上数据保险库：从归档恢复到本地库（校验通过后覆盖）
//    node scripts/remote_vault_restore.js --archive <归档.db.gz> --target <目标.db> --yes
//  ⚠️ 默认不指定目标库，必须显式 --target 才能恢复（防止误覆盖当前工作库）。
//  ⚠️ 恢复会覆盖目标库，必须加 --yes 二次确认；服务端 restoreArchive 仍然校验 integrity/0行。
// ============================================================================
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { restoreArchive } = require('../src/services/remoteVault');

function arg(name, def) {
  const i = process.argv.indexOf('--' + name);
  return i > -1 && process.argv[i + 1] ? process.argv[i + 1] : def;
}
const ROOT = path.join(__dirname, '..');
const archive = path.resolve(arg('archive', path.join(ROOT, 'data', 'vault', 'LATEST.db.gz')));
const targetArg = arg('target', null);
const yes = process.argv.includes('--yes') || process.env.ERP_RESTORE_CONFIRM === '1';

(async () => {
  if (!targetArg) {
    throw new Error('必须显式指定 --target <目标库路径>（已取消默认 data/erp.db，防止误覆盖当前工作库）');
  }
  if (!fs.existsSync(archive)) throw new Error('归档不存在：' + archive);
  const target = path.resolve(targetArg);
  const digest = crypto.createHash('md5').update(fs.readFileSync(archive)).digest('hex');
  console.log('[vault] 归档：' + archive + '（md5 ' + digest + '）');
  console.log('[vault] 目标：' + target + (fs.existsSync(target) ? '（已存在，将被覆盖！请先停止服务并删除 erp.db-wal/erp.db-shm）' : '（不存在）'));
  if (!yes) {
    throw new Error('未确认：请核对上面两行后追加 --yes 重试（或设 ERP_RESTORE_CONFIRM=1）');
  }
  console.log('[vault] 从归档恢复：' + archive + ' → ' + target);
  const r = await restoreArchive(archive, target);
  console.log('[vault] ✅ 恢复完成：' + r.target + '（业务行 ' + r.total + '）');
  console.log('[vault]    行数：' + JSON.stringify(r.rows));
})().catch((e) => {
  console.error('[vault] ❌ 恢复失败（目标库未被改动）：' + e.message);
  process.exit(1);
});
