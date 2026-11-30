// ============================================================================
//  充值记录 - 面单领用「领用人」字段迁移（幂等）
//  ----------------------------------------------------------------------------
//  给 rc_label_issues 增加 issued_by TEXT（领用人，手动输入）列。
//  铁律：只 ALTER TABLE ... ADD COLUMN（列不存在才加），绝不 DROP / 重建表。
//  历史数据默认空串，不影响任何既有领用记录（账目数量不变）。
//  由 src/db/index.js runMigrations() 调用；schema.sql 建表 DDL 已同步包含该列，
//  新库无需重复 ALTER。
// ============================================================================
'use strict';

function columns(db, table) {
  return db.prepare('PRAGMA table_info(' + table + ')').all().map((c) => c.name);
}

function run(db, { verbose = false } = {}) {
  const log = (...a) => { if (verbose) console.log('[recharge-issuedby-migrate]', ...a); };
  const added = [];
  const TABLE = 'rc_label_issues';
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(TABLE)) {
    log('表 ' + TABLE + ' 不存在，跳过（由 migrateRecharge 创建）');
    return { added };
  }
  const cols = columns(db, TABLE);
  if (!cols.includes('issued_by')) {
    db.exec("ALTER TABLE rc_label_issues ADD COLUMN issued_by TEXT NOT NULL DEFAULT ''");
    added.push(TABLE + '.issued_by');
    log('新增列 ' + TABLE + '.issued_by');
  } else {
    log('跳过已存在列 ' + TABLE + '.issued_by');
  }
  return { added };
}

module.exports = { run };
