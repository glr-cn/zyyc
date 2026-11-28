// 进入记录（last_enter_*）回归测试：migrateShops 幂等补列 + POST /:id/enter 写入 + GET / 带出
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');

test('migrateShops: 旧表（无进入记录列）幂等补列，新表建表含列', () => {
  const { DatabaseSync } = require('node:sqlite');
  const mig = require(path.join(ROOT, 'src/db/migrateShops.js'));
  // 场景1：全新建表
  const db1 = new DatabaseSync(':memory:');
  mig.run(db1);
  const cols1 = db1.prepare('PRAGMA table_info(shops)').all().map((c) => c.name);
  for (const c of ['last_enter_by', 'last_enter_by_id', 'last_enter_at']) assert.ok(cols1.includes(c), '新表应含 ' + c);
  // 场景2：旧结构表（无三列）→ run 补列；重复 run 无副作用
  const db2 = new DatabaseSync(':memory:');
  db2.exec(`CREATE TABLE shops (shop_id INTEGER PRIMARY KEY AUTOINCREMENT, platform TEXT NOT NULL DEFAULT '',
    shop_name TEXT NOT NULL DEFAULT '', account TEXT NOT NULL DEFAULT '', password_enc TEXT NOT NULL DEFAULT '',
    contact TEXT NOT NULL DEFAULT '', contact_phone TEXT NOT NULL DEFAULT '', remark TEXT NOT NULL DEFAULT '',
    link TEXT NOT NULL DEFAULT '', sort_order INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL DEFAULT '')`);
  mig.run(db2); mig.run(db2); // 幂等：跑两次
  const cols2 = db2.prepare('PRAGMA table_info(shops)').all().map((c) => c.name);
  for (const c of ['last_enter_by', 'last_enter_by_id', 'last_enter_at']) assert.ok(cols2.includes(c), '旧表补列应含 ' + c);
  const cnt = db2.prepare('PRAGMA table_info(shops)').all().length;
  assert.strictEqual(cnt, 15, '不应重复加列（15 列=原12+3）');
});

test('migrateShops: 绝不 DROP TABLE（铁律静态断言）', () => {
  const raw = fs.readFileSync(path.join(ROOT, 'src/db/migrateShops.js'), 'utf8');
  const src = raw.replace(/\/\/.*$/gm, ''); // 去注释后再断言（注释里可提及铁律）
  assert.ok(!/DROP TABLE/i.test(src), '迁移文件不得包含 DROP TABLE 语句');
});

test('routes/shops.js: enter 端点存在且列表 SELECT 带出 last_enter_*（★前端展示已按用户要求移除，仅后台留存）', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src/routes/shops.js'), 'utf8');
  assert.ok(src.includes("/:id/enter"), '应有 POST /:id/enter 进入记录端点');
  assert.ok(/last_enter_by=\?, last_enter_by_id=\?, last_enter_at=datetime\('now','localtime'\)/.test(src), 'enter 应写入进入人+时间');
  assert.ok(/SELECT shop_id, platform[\s\S]*last_enter_by, last_enter_at/.test(src), '列表 SELECT 应带出 last_enter_*');
  // enter 端点必须在 roleGate 详情路由之前注册（Express 顺序敏感）
  const enterPos = src.indexOf("/:id/enter");
  const detailPos = src.indexOf("/:id', roleGate");
  assert.ok(enterPos > -1 && detailPos > enterPos, 'enter 端点应注册在 GET /:id 之前');
});

test('shops.js 前端：不再展示「上次进入」列与内嵌顶栏提示（用户 m07465：列没用，删除）', () => {
  const src = fs.readFileSync(path.join(ROOT, 'public/js/shops.js'), 'utf8');
  assert.ok(!src.includes('上次进入'), '前端不得再渲染「上次进入」列/提示');
  assert.ok(!src.includes('shop-lastenter') && !src.includes('shop-embed-lastenter'), '前端不得再引用 lastenter 样式类');
  // ★ 2026-11-24 登录隔离 v2：进入动作=浏览器直连本机助手 + 后端 /enter 登记；服务端 /launch 保留备用
  assert.ok(src.includes("'/shops/' + id + '/launch'") || src.includes("'/shops/' + id + '/enter'"),
    '进入动作应经 launch（v1 备用）或 enter（v2 服务端登记）端点');
  const css = fs.readFileSync(path.join(ROOT, 'public/css/style.css'), 'utf8');
  assert.ok(!/\.shop-lastenter|\.shop-embed-lastenter/.test(css), 'CSS 不得残留 lastenter 规则');
});
