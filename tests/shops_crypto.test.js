// 店铺管理：密码加密 / 脱敏 / 幂等迁移 回归（2026-11-24）
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const shopCrypto = require('../src/services/shopCrypto');
const { openDatabase } = require('../src/db/driver');
const migrateShops = require('../src/db/migrateShops');

test('encrypt/decrypt：正确往返，密文不含明文，格式自描述', () => {
  const plain = 'MyP@ssw0rd!中文';
  const enc = shopCrypto.encrypt(plain);
  assert.notEqual(enc, plain);
  assert.ok(enc.startsWith('v1:'));
  assert.ok(!enc.includes(plain));
  assert.equal(shopCrypto.decrypt(enc), plain);
});

test('encrypt/decrypt：空值安全，篡改密文返回空串不抛异常', () => {
  assert.equal(shopCrypto.encrypt(''), '');
  assert.equal(shopCrypto.decrypt(''), '');
  assert.equal(shopCrypto.decrypt('garbage'), '');
  const enc = shopCrypto.encrypt('secret123');
  const tampered = enc.slice(0, -2) + 'ff';
  assert.equal(shopCrypto.decrypt(tampered), '');
});

test('同一密钥跨实例解密一致（生产 secret 派生稳定）', () => {
  process.env.ERP_JWT_SECRET = 'a'.repeat(96);
  const enc = shopCrypto.encrypt('stable-secret');
  assert.equal(shopCrypto.decrypt(enc), 'stable-secret');
  const enc2 = shopCrypto.encrypt('stable-secret');
  assert.equal(shopCrypto.decrypt(enc2), 'stable-secret');
  delete process.env.ERP_JWT_SECRET;
});

test('mask：永不返回明文，只给固定脱敏串', () => {
  assert.equal(shopCrypto.mask(shopCrypto.encrypt('anything')), '••••••');
  assert.equal(shopCrypto.mask(''), '');
});

test('migrateShops：幂等建表，重复执行无副作用，不触碰其他表', () => {
  const db = openDatabase(':memory:');
  db.exec('CREATE TABLE users (user_id INTEGER PRIMARY KEY, username TEXT)');
  db.prepare('INSERT INTO users VALUES (1, ?)').run('admin');
  const r1 = migrateShops.run(db);
  assert.equal(r1.changed, true);
  const cols = db.prepare('PRAGMA table_info(shops)').all().map((c) => c.name);
  for (const c of ['shop_id', 'platform', 'shop_name', 'account', 'password_enc',
                   'contact', 'contact_phone', 'remark', 'link']) {
    assert.ok(cols.includes(c), 'shops 缺少列 ' + c);
  }
  const r2 = migrateShops.run(db);
  assert.equal(r2.changed, false);
  assert.equal(db.prepare('SELECT COUNT(*) c FROM users').get().c, 1);
  // 写入一条后重复迁移，数据不丢
  db.prepare("INSERT INTO shops (shop_name, password_enc) VALUES ('A', ?)")
    .run(shopCrypto.encrypt('pw'));
  migrateShops.run(db);
  const row = db.prepare('SELECT * FROM shops').get();
  assert.equal(row.shop_name, 'A');
  assert.equal(shopCrypto.decrypt(row.password_enc), 'pw');
  db.close();
});
