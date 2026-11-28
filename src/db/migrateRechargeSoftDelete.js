// ============================================================================
//  充值记录软删除字段迁移（幂等）
//  ----------------------------------------------------------------------------
//  给 rc_recharge_records / rc_label_issues 增加 is_deleted / deleted_at 列。
//  铁律：只 ALTER TABLE ... ADD COLUMN（列不存在才加），绝不 DROP / 重建表。
//  已有行自动获得 is_deleted=0（可见），不影响任何历史数据。
//  由 src/db/index.js runMigrations() 调用；schema.sql 与 migrateRecharge.js
//  的建表 DDL 也已同步包含这些列，新库无需重复 ALTER。
// ============================================================================
'use strict';

function columns(db, table) {
  return db.prepare('PRAGMA table_info(' + table + ')').all().map((c) => c.name);
}

function run(db, { verbose = false } = {}) {
  const log = (...a) => { if (verbose) console.log('[recharge-softdel-migrate]', ...a); };
  const added = [];
  const specs = [
    { table: 'rc_recharge_records', adds: [
      ['is_deleted', "ALTER TABLE rc_recharge_records ADD COLUMN is_deleted INTEGER NOT NULL DEFAULT 0"],
      ['deleted_at', "ALTER TABLE rc_recharge_records ADD COLUMN deleted_at TEXT"],
    ] },
    { table: 'rc_label_issues', adds: [
      ['is_deleted', "ALTER TABLE rc_label_issues ADD COLUMN is_deleted INTEGER NOT NULL DEFAULT 0"],
      ['deleted_at', "ALTER TABLE rc_label_issues ADD COLUMN deleted_at TEXT"],
    ] },
  ];
  for (const spec of specs) {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(spec.table)) {
      log('表 ' + spec.table + ' 不存在，跳过（由 migrateRecharge 创建）');
      continue;
    }
    const cols = columns(db, spec.table);
    for (const [name, sql] of spec.adds) {
      if (!cols.includes(name)) {
        db.exec(sql);
        added.push(spec.table + '.' + name);
        log('新增列 ' + spec.table + '.' + name);
      } else {
        log('跳过已存在列 ' + spec.table + '.' + name);
      }
    }
  }
  return { added };
}

module.exports = { run };
