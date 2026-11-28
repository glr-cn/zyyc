// 优化 B2：启动 integrity_check 模式开关（src/db/startupIntegrity.js）单测
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { integrityCheckMode } = require('../src/db/startupIntegrity');

test('默认关闭：无环境变量 → off', () => {
  assert.equal(integrityCheckMode({}), 'off');
  assert.equal(integrityCheckMode({ ERP_DB_STARTUP_INTEGRITY_CHECK: '' }), 'off');
  assert.equal(integrityCheckMode({ ERP_DB_STARTUP_INTEGRITY_CHECK: 'garbage' }), 'off');
});

test('=1 或 sync → 同步检查（保留旧行为）', () => {
  assert.equal(integrityCheckMode({ ERP_DB_STARTUP_INTEGRITY_CHECK: '1' }), 'sync');
  assert.equal(integrityCheckMode({ ERP_DB_STARTUP_INTEGRITY_CHECK: 'SYNC' }), 'sync');
});

test('=async → 延后检查（不阻塞监听）', () => {
  assert.equal(integrityCheckMode({ ERP_DB_STARTUP_INTEGRITY_CHECK: 'async' }), 'async');
  assert.equal(integrityCheckMode({ ERP_DB_STARTUP_INTEGRITY_CHECK: 'ASYNC' }), 'async');
});
