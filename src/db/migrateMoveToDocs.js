// migrateMoveToDocs.js · 2026-11-26
//
// 把「盘点单 / 西玛京东单 / 海洋演义蟹卡」三个顶级直达菜单，
// 迁移到「单据」(menu_id=7) 下作为二级子菜单。
//
// 策略：
//   1. 按 menu_code 动态查找三个菜单（stocktake/sima_jd/ocean_crab）的真实 menu_id，
//      改为 parent_id=<docs> + 新 sort + group_name。
//   2. 给超管补 role_menus 时用**查到的真实 menu_id**，绝不用硬编码 ID。
//   3. 幂等：开头先查 fingerprint，跑过就跳过。
//
// ★ 2026-11-28 修复「同类定时炸弹」：
//   原实现硬编码旧顶级 menu_id=10/11/12 和新父 menu_id=7。线上这三个菜单
//   实际是 710/711/712（迁移时已重新分配 ID），导致：
//     · plan 循环里按 10/11/12 查不到 → 只告警跳过；
//     · 但给 role_menus 插入时**仍用 10/11/12** → FOREIGN KEY constraint failed，
//       整个 runMigrations() 再次静默中断（与 migrateCrabCards 同类问题）。
//   现全部改为按 menu_code 动态解析真实 ID，且任何异常都只告警、绝不 throw。
//
// 运行入口：src/db/index.js 的 migrateMoveToDocs.run()
// ============================================================

const FINGERPRINT_NAME = 'move_to_docs_20261126';

function tableExists(db, name) {
  const r = db.prepare(
    "SELECT name FROM sqlite_master WHERE type='table' AND name=?"
  ).get(name);
  return !!r;
}

function isApplied(db) {
  if (!tableExists(db, '_erp_migrations')) return false;
  // 线上 _erp_migrations 主键列名是 'name'（不同迁移脚本命名风格不一）
  try {
    const r = db.prepare(
      "SELECT name FROM _erp_migrations WHERE name=?"
    ).get(FINGERPRINT_NAME);
    return !!r;
  } catch (e) {
    // 兜底：如果列名是 fingerprint
    try {
      const r = db.prepare(
        "SELECT fingerprint FROM _erp_migrations WHERE fingerprint=?"
      ).get(FINGERPRINT_NAME);
      return !!r;
    } catch (_) { return false; }
  }
}

function markApplied(db) {
  if (!tableExists(db, '_erp_migrations')) return;
  try {
    db.prepare('INSERT OR IGNORE INTO _erp_migrations (name, applied_at) VALUES (?, ?)')
      .run(FINGERPRINT_NAME, new Date().toISOString());
  } catch (e) {
    try {
      db.prepare('INSERT OR IGNORE INTO _erp_migrations (fingerprint, applied_at) VALUES (?, ?)')
        .run(FINGERPRINT_NAME, new Date().toISOString());
    } catch (_) {}
  }
}

function run(db, { verbose = false } = {}) {
  const log = (...args) => { if (verbose) console.log('[move-to-docs]', ...args); };
  const changed = false;

  if (!tableExists(db, 'menus')) {
    log('menus 表不存在，跳过');
    return { changed: false };
  }

  if (isApplied(db)) {
    log('已应用过，跳过');
    return { changed: false };
  }

  // ★ 单据父菜单：先按 menu_code='docs' 查，再退回 menu_id=7（兼容老库）
  //   查不到不再 throw —— 只告警跳过整步，绝不阻断迁移链。
  const docs = db.prepare("SELECT menu_id FROM menus WHERE menu_code='docs' LIMIT 1").get()
    || db.prepare('SELECT menu_id FROM menus WHERE menu_id=7 LIMIT 1').get();
  if (!docs) {
    log('⚠️ 单据父菜单（menu_code=docs / menu_id=7）不存在，跳过本迁移（不阻断整体迁移链）');
    return { changed: false, skipped: true };
  }
  const docsId = Number(docs.menu_id);

  const plan = [
    // code,          new_sort, new_group
    ['stocktake',    60, '仓内'],
    ['sima_jd',      70, '仓内'],
    ['ocean_crab',   80, '仓内'],
  ];

  try {
    db.exec('BEGIN');

    // 对每个菜单：按 menu_code 动态查真实 menu_id → 改 parent_id + sort + group_name
    const upd = db.prepare(
      'UPDATE menus SET parent_id=?, sort=?, group_name=? WHERE menu_id=?'
    );
    const resolved = [];
    for (const [code, sort, group] of plan) {
      const before = db.prepare('SELECT menu_id, parent_id, menu_name FROM menus WHERE menu_code=? LIMIT 1').get(code);
      if (!before) {
        log(`⚠️ 菜单 ${code} 不存在，跳过`);
        continue;
      }
      // 已经是 docs 的子菜单 → 幂等跳过 UPDATE（避免重复改 sort 影响用户自定义排序）
      if (before.parent_id === docsId) {
        log(`⚠️ 菜单 ${code}(menu_id=${before.menu_id}) 已归属 docs，跳过`);
        resolved.push(Number(before.menu_id));
        continue;
      }
      const r = upd.run(docsId, sort, group, before.menu_id);
      log(`✅ ${code}(menu_id=${before.menu_id}): parent_id → ${docsId} (${r.changes} row)`);
      resolved.push(Number(before.menu_id));
    }

    // 给 super_admin 角色（如存在）补 role_menus —— 只用动态查到的真实 menu_id，
    // 且逐条校验 menu_id 确实存在于 menus 表，从根源杜绝外键失败。
    if (tableExists(db, 'roles') && tableExists(db, 'role_menus')) {
      const superRole = db.prepare(
        "SELECT role_id FROM roles WHERE role_code='super_admin' OR role_name='超级管理员' LIMIT 1"
      ).get();
      if (superRole) {
        const rm = db.prepare('INSERT OR IGNORE INTO role_menus (role_id, menu_id) VALUES (?,?)');
        for (const mid of resolved) {
          const valid = db.prepare('SELECT 1 FROM menus WHERE menu_id=?').get(mid);
          if (!valid) { log(`⚠️ menu_id=${mid} 已不存在，跳过授权（不阻断迁移）`); continue; }
          const r = rm.run(superRole.role_id, mid);
          if (r.changes) log(`   role_menus: 授权 super_admin → menu_id=${mid}`);
        }
      }
    }

    db.exec('COMMIT');
    markApplied(db);
    log('✅ 迁移完成');
    return { changed: true };
  } catch (e) {
    // ★ 关键：任何异常都只回滚 + 告警，绝不 throw 到 runMigrations()
    try { db.exec('ROLLBACK'); } catch {}
    console.warn('[move-to-docs] 迁移异常，已跳过（不影响整体迁移链）：', e.message);
    log('异常已跳过：' + e.message);
    return { changed: false, error: e.message };
  }
}

module.exports = { run };
