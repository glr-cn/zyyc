// B5 回归：路由层 5xx 统一脱敏出口，内部错误细节不回显到响应体。
const test = require('node:test');
const assert = require('node:assert/strict');
const { sendServerError, GENERIC_500 } = require('../src/utils/errorResponse');

function fakeRes() {
  return {
    statusCode: null,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(obj) { this.body = obj; return this; },
  };
}

test('sendServerError 默认不回显 e.message', () => {
  const res = fakeRes();
  const err = new Error('SQLITE_ERROR: no such table: secret_users at /srv/db/path');
  sendServerError(res, err);
  assert.equal(res.statusCode, 500);
  assert.equal(res.body.error, GENERIC_500);
  assert.ok(!JSON.stringify(res.body).includes('secret_users'));
  assert.ok(!JSON.stringify(res.body).includes('/srv/db/path'));
});

test('sendServerError 保留 extra 字段且仍脱敏', () => {
  const res = fakeRes();
  sendServerError(res, new Error('DROP TABLE customers failed'), { ok: false, preDropBackup: '/backups/x.db' });
  assert.equal(res.statusCode, 500);
  assert.equal(res.body.ok, false);
  assert.equal(res.body.preDropBackup, '/backups/x.db');
  assert.equal(res.body.error, GENERIC_500);
  assert.ok(!JSON.stringify(res.body.error).includes('DROP TABLE'));
});

test('sendServerError expose=true 时才回显（业务校验错误）', () => {
  const res = fakeRes();
  sendServerError(res, new Error('第3行客户名称为空'), { expose: true, message: '导入失败：' });
  assert.equal(res.body.error, '导入失败：第3行客户名称为空');
});

test('路由文件不再有裸 e.message 的 500 响应', () => {
  const fs = require('fs');
  const path = require('path');
  const dir = path.join(__dirname, '..', 'src', 'routes');
  const leaked = [];
  for (const f of fs.readdirSync(dir).filter(x => x.endsWith('.js'))) {
    const src = fs.readFileSync(path.join(dir, f), 'utf8');
    const lines = src.split(/\r?\n/);
    lines.forEach((line, i) => {
      if (/status\(500\)/.test(line) && /\b(e|error)\.message\b/.test(line)) leaked.push(`${f}:${i + 1}`);
    });
  }
  assert.deepEqual(leaked, [], `仍有裸 5xx 回显: ${leaked.join(', ')}`);
});
