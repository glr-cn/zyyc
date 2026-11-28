// ============================================================================
//  菜单迁移容错 回归（2026-11-28）
// ----------------------------------------------------------------------------
//  背景：线上库曾因多个菜单迁移硬编码 menu_id / 用 ESM / 双引号字符串字面量，
//  连续触发外键与 SQL 错误，导致 runMigrations() 静默中断、后续迁移全不执行
//  （包括订单导入历史清理的 migrateOihPurge）。
//
//  本测试锁定修复后的行为：
//    1) migrateCrabCards：动态查 menu_id，复用已存在菜单，不硬编码 12
//    2) migrateMoveToDocs：按 menu_code 解析真实 ID，不硬编码 10/11/12
//    3) migrateStocktakeArchiveMenu：参数绑定（不用双引号字面量），补授权用真实 ID
//    4) migrateAddStocktakeWdt：CommonJS（可 require），path 唯一，有 fingerprint
//    5) 容错：表/菜单缺失时全部跳过而不是抛错
// ============================================================================
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { openDatabase } = require('../src/db/driver');

const crab = require('../src/db/migrateCrabCards');
const docs = require('../src/db/migrateMoveToDocs');
const archive = require('../src/db/migrateStocktakeArchiveMenu');
const wdt = require('../src/db/migrateAddStocktakeWdt');

function mkDb() {
  const db = openDatabase(':memory:');
  db.exec(`
    CREATE TABLE roles (role_id INTEGER PRIMARY KEY AUTOINCREMENT, role_code TEXT, role_name TEXT);
    CREATE TABLE menus (
      menu_id INTEGER PRIMARY KEY AUTOINCREMENT, menu_code TEXT NOT NULL UNIQUE,
      parent_id INTEGER, menu_name TEXT NOT NULL, path TEXT UNIQUE, icon TEXT, group_name TEXT,
      sort INTEGER NOT NULL DEFAULT 0, is_built INTEGER NOT NULL DEFAULT 1,
      is_enabled INTEGER NOT NULL DEFAULT 1, created_at TEXT
    );
    CREATE TABLE role_menus (
      role_id INTEGER NOT NULL REFERENCES roles(role_id),
      menu_id INTEGER NOT NULL REFERENCES menus(menu_id), PRIMARY KEY(role_id,menu_id)
    );
    CREATE TABLE _erp_migrations (name TEXT PRIMARY KEY, applied_at TEXT);
    INSERT INTO roles(role_id,role_code,role_name) VALUES (1,'super_admin','超级管理员');
    INSERT INTO menus(menu_id,menu_code,parent_id,menu_name,path,sort) VALUES
      (7,'docs',NULL,'单据',NULL,0),
      (710,'stocktake',7,'盘点单','stocktake',60),
      (711,'sima_jd',7,'西玛京东单','sima_jd',70),
      (712,'ocean_crab',7,'海洋演义蟹卡','ocean_crab',80),
      (715,'stocktake_archive',7,'盘点结果录入','stocktake_archive',65);
    INSERT INTO role_menus(role_id,menu_id) VALUES (1,710),(1,711),(1,712);
  `);
  return db;
}

// ===========================================================================
// 1) migrateCrabCards
// ===========================================================================
test('migrateCrabCards：复用真实 menu_id，不再硬编码 12，不误插', () => {
  const db = mkDb();
  assert.doesNotThrow(() => crab.run(db, { verbose: false }));
  // 真实菜单 712 仍在，未误插 menu_id=12
  assert.ok(db.prepare("SELECT 1 FROM menus WHERE menu_id=712 AND menu_code='ocean_crab'").get());
  assert.equal(db.prepare('SELECT 1 FROM menus WHERE menu_id=12').get(), undefined);
  // 超管授权存在
  assert.ok(db.prepare('SELECT 1 FROM role_menus WHERE role_id=1 AND menu_id=712').get());
});

test('migrateCrabCards：库里没有 ocean_crab 时新建（动态 ID）并授权', () => {
  const db = mkDb();
  // 先删授权再删菜单（role_menus 有外键指向 menus）
  db.prepare('DELETE FROM role_menus WHERE menu_id=712').run();
  db.prepare("DELETE FROM menus WHERE menu_code='ocean_crab'").run();
  assert.doesNotThrow(() => crab.run(db, { verbose: false }));
  const m = db.prepare("SELECT menu_id FROM menus WHERE menu_code='ocean_crab'").get();
  assert.ok(m);
  assert.notEqual(m.menu_id, 12, '不应硬编码 12');
  assert.ok(db.prepare('SELECT 1 FROM role_menus WHERE role_id=1 AND menu_id=?').get(m.menu_id));
});

test('migrateCrabCards：menus 表不存在时跳过不抛错', () => {
  const db = openDatabase(':memory:');
  assert.doesNotThrow(() => crab.run(db, { verbose: false }));
  // 业务表仍被创建
  assert.equal(db.prepare("SELECT COUNT(*) c FROM sqlite_master WHERE type='table' AND name LIKE 'crab_card_%'").get().c, 4);
});

// ===========================================================================
// 2) migrateMoveToDocs
// ===========================================================================
test('migrateMoveToDocs：按 menu_code 动态解析，不硬编码 10/11/12', () => {
  const db = mkDb();
  // 三个菜单已归属 docs(7) → 幂等跳过 UPDATE，但不抛错
  assert.doesNotThrow(() => docs.run(db, { verbose: false }));
  for (const id of [710, 711, 712]) {
    assert.equal(db.prepare('SELECT parent_id FROM menus WHERE menu_id=?').get(id).parent_id, 7);
  }
  // 未误插 10/11/12 的授权
  assert.equal(db.prepare('SELECT 1 FROM role_menus WHERE menu_id IN (10,11,12)').get(), undefined);
});

test('migrateMoveToDocs：菜单尚未归属 docs 时正确改父级并授权', () => {
  const db = mkDb();
  db.prepare('UPDATE menus SET parent_id=NULL WHERE menu_id=710').run();
  db.prepare('DELETE FROM role_menus WHERE menu_id=710').run();
  assert.doesNotThrow(() => docs.run(db, { verbose: false }));
  assert.equal(db.prepare('SELECT parent_id FROM menus WHERE menu_id=710').get().parent_id, 7);
  assert.ok(db.prepare('SELECT 1 FROM role_menus WHERE role_id=1 AND menu_id=710').get());
});

test('migrateMoveToDocs：docs 父菜单缺失时跳过不抛错', () => {
  const db = mkDb();
  db.prepare("DELETE FROM menus WHERE menu_code='docs'").run();
  assert.doesNotThrow(() => docs.run(db, { verbose: false }));
});

// ===========================================================================
// 3) migrateStocktakeArchiveMenu
// ===========================================================================
test('migrateStocktakeArchiveMenu：补授权用参数绑定（双引号字面量已修复）', () => {
  const db = mkDb();
  assert.doesNotThrow(() => archive.run(db, { verbose: false }));
  // 4 个角色？夹具只有 1 个（super_admin 拥有 710/711/712）→ 补 715 授权成功
  assert.ok(
    db.prepare('SELECT 1 FROM role_menus WHERE role_id=1 AND menu_id=715').get(),
    '应给拥有 stocktake 权限的角色补 715 授权'
  );
});

test('migrateStocktakeArchiveMenu：menus 表不存在时跳过不抛错', () => {
  const db = openDatabase(':memory:');
  assert.doesNotThrow(() => archive.run(db, { verbose: false }));
});

// ===========================================================================
// 4) migrateAddStocktakeWdt
// ===========================================================================
test('migrateAddStocktakeWdt：可 require（CommonJS），path 唯一，有 fingerprint', () => {
  const db = mkDb();
  assert.equal(typeof wdt.run, 'function', '必须是 CommonJS 可调用');
  assert.doesNotThrow(() => wdt.run(db, { verbose: false }));
  const m = db.prepare("SELECT menu_id,menu_code,path,parent_id FROM menus WHERE menu_code='stocktake_wdt'").get();
  assert.ok(m, '应创建 stocktake_wdt 菜单');
  assert.equal(m.path, 'stocktake_wdt', 'path 应唯一且等于 menu_code，不能是 stocktake');
  assert.equal(m.parent_id, 7);
  assert.ok(db.prepare("SELECT 1 FROM _erp_migrations WHERE name='stocktake_wdt_menu_20261126'").get());
});

test('migrateAddStocktakeWdt：幂等重跑不重复插菜单', () => {
  const db = mkDb();
  wdt.run(db, { verbose: false });
  wdt.run(db, { verbose: false });
  assert.equal(db.prepare("SELECT COUNT(*) c FROM menus WHERE menu_code='stocktake_wdt'").get().c, 1);
});

test('migrateAddStocktakeWdt：menus 表不存在时跳过不抛错', () => {
  const db = openDatabase(':memory:');
  assert.doesNotThrow(() => wdt.run(db, { verbose: false }));
});
