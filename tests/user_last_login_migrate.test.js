// 用户「最后登录时间」字段迁移回归：migrateUserLastLogin.run()
// 铁律：只加列、不重建表、不动业务数据；新库（schema.sql 已含列）幂等跳过。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { openDatabase } = require('../src/db/driver');
const migrate = require('../src/db/migrateUserLastLogin');

const schema = fs.readFileSync(path.join(__dirname, '..', 'src', 'db', 'schema.sql'), 'utf8');

function colsOf(db, table) {
  return db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
}

test('旧库（无 last_login_at）加列成功，原有用户数据零改动', () => {
  const db = openDatabase(':memory:');
  // 建一个「旧结构」users 表（刻意不含 last_login_at）
  db.exec(`CREATE TABLE roles(role_id INTEGER PRIMARY KEY, role_code TEXT, role_name TEXT, data_scope TEXT, is_readonly INTEGER, is_system INTEGER, sort INTEGER);
    CREATE TABLE users(user_id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL,
      display_name TEXT, role_id INTEGER NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')));`);
  db.prepare('INSERT INTO roles(role_id,role_code,role_name,data_scope,is_readonly) VALUES(1,?,?,?,?)')
    .run('super_admin', '超级管理员', 'all', 0);
  const ins = db.prepare('INSERT INTO users(username,password_hash,display_name,role_id,created_at) VALUES(?,?,?,?,?)');
  ins.run('admin', 'hash1', '管理员', 1, '2026-01-01 10:00:00');
  ins.run('op', 'hash2', '业务员', 1, '2026-01-02 11:00:00');
  const before = db.prepare('SELECT user_id,username,password_hash,display_name,role_id,created_at FROM users ORDER BY user_id').all();

  const report = migrate.run(db, { verbose: false });

  assert.equal(report.changed, true, '旧库应触发加列');
  assert.deepEqual(report.addedColumns, ['users.last_login_at']);
  assert.equal(report.users, 2);
  assert.ok(colsOf(db, 'users').includes('last_login_at'), '列已加上');
  const after = db.prepare('SELECT user_id,username,password_hash,display_name,role_id,created_at FROM users ORDER BY user_id').all();
  assert.deepEqual(after, before, '原有业务数据逐字段不变');
  const ll = db.prepare('SELECT last_login_at FROM users ORDER BY user_id').all();
  assert.ok(ll.every((r) => r.last_login_at == null), '历史用户 last_login_at 为 NULL');
  db.close();
});

test('新库（schema.sql 已含 last_login_at）迁移幂等跳过', () => {
  const db = openDatabase(':memory:');
  db.exec(schema);
  assert.ok(colsOf(db, 'users').includes('last_login_at'), 'schema.sql 应已含该列');
  const r1 = migrate.run(db);
  assert.equal(r1.changed, false);
  assert.deepEqual(r1.addedColumns, []);
  // 再跑一次仍跳过
  const r2 = migrate.run(db);
  assert.equal(r2.changed, false);
  db.close();
});

test('加列后写入登录时间可正常读回（datetime 本地时间格式）', () => {
  const db = openDatabase(':memory:');
  db.exec(schema);
  db.prepare("INSERT INTO roles(role_id,role_code,role_name,data_scope,is_readonly) VALUES(1,'super_admin','超级管理员','all',0)").run();
  db.prepare('INSERT INTO users(username,password_hash,role_id) VALUES(?,?,1)').run('admin', 'h');
  db.prepare("UPDATE users SET last_login_at = datetime('now','localtime') WHERE user_id=1").run();
  const row = db.prepare('SELECT last_login_at FROM users WHERE user_id=1').get();
  assert.match(row.last_login_at, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/, '应为 yyyy-MM-dd HH:mm:ss');
  db.close();
});
