// ============================================================================
//  migrateOihPurge.js · 「订单导入（新）」历史清理配套结构（2026-11-28）
// ----------------------------------------------------------------------------
//  为「保留批次统计信息」而加两列：
//    purged_rows  INTEGER NOT NULL DEFAULT 0  —— 被清理掉的行数（累加）
//    purged_at    TEXT                        —— 最近一次清理时间
//
//  为什么加列而不是实时 COUNT：
//    删掉 oih_rows 后 inserted_rows（如 117,703）与实际行数（0）不符，
//    批次列表会显示「成功 117,703」却查不到数据，容易被误判成 bug。
//    加两列后：inserted_rows 保留原值（这就是用户要保留的「批次统计信息」），
//    purged_rows 说明其中多少已被清理，前端可显示「（已清理 117,703）」。
//
//  安全：纯 ALTER TABLE ADD COLUMN（项目铁律优先 ADD COLUMN，不重建表）。
//        SQLite 的 ADD COLUMN + NOT NULL 必须带 DEFAULT，本文件已带 DEFAULT 0。
//
//  幂等：不依赖 _erp_migrations 指纹，而是直接 PRAGMA table_info 判断列是否存在。
//        原因：指纹表出现过「已标记但实际未生效」的历史问题（见 migrateOrdersRegion
//        的教训），列存在性检查是唯一可靠的事实来源。
//
//  ★ created_at 索引**不在本迁移里建**：242 万行建索引要 1.6 秒、+65MB，
//    不应放在每次启动的 runMigrations 里。改由清理脚本在低峰期显式创建，
//    见 src/services/oihPurge.js 的 ensureCreatedIndex()。
// ============================================================================

function tableExists(db, name) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
}

function columnExists(db, table, column) {
  try {
    return db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === column);
  } catch (e) {
    return false;
  }
}

/**
 * @param {object} db 数据库句柄（src/db 导出对象）
 * @param {{verbose?: boolean}} [opts]
 * @returns {{skipped: boolean, added: string[]}}
 */
function run(db, { verbose = false } = {}) {
  const log = (...a) => { if (verbose) console.log('[oih-purge-migrate]', ...a); };

  // oih_batches 由 schema.sql 建；若尚未建（极端情况），本次跳过，下次启动再补
  if (!tableExists(db, 'oih_batches')) {
    log('oih_batches 不存在，跳过（等 schema 建表后再跑）');
    return { skipped: true, added: [] };
  }

  const added = [];
  if (!columnExists(db, 'oih_batches', 'purged_rows')) {
    db.exec('ALTER TABLE oih_batches ADD COLUMN purged_rows INTEGER NOT NULL DEFAULT 0');
    added.push('purged_rows');
  }
  if (!columnExists(db, 'oih_batches', 'purged_at')) {
    db.exec('ALTER TABLE oih_batches ADD COLUMN purged_at TEXT');
    added.push('purged_at');
  }

  if (added.length) log('已新增列：' + added.join(', '));
  else log('列已存在，跳过');

  return { skipped: added.length === 0, added };
}

module.exports = { run, columnExists };
