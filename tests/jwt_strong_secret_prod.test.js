// B6 回归：生产环境弱/占位/随机 JWT 密钥必须拒启；开发/测试/显式放行不受影响。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

// 通过 child_process 隔离环境变量，避免污染同进程其他测试
const { spawnSync } = require('node:child_process');
const authPath = path.join(__dirname, '..', 'src', 'middleware', 'auth.js');

function runAuthWith(env) {
  const code = `require(${JSON.stringify(authPath)}); console.log('LOADED_OK')`;
  const r = spawnSync(process.execPath, ['-e', code], {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, ...env },
    encoding: 'utf8',
  });
  return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
}

test('生产 + 弱 ERP_JWT_SECRET → 进程拒绝启动', () => {
  const r = runAuthWith({
    NODE_ENV: 'production', ERP_LOCAL_DEV: '0', ERP_ALLOW_WEAK_JWT: '',
    ERP_JWT_SECRET: 'changeme',
  });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr + r.stdout, /弱\/占位\/随机 JWT 密钥|FATAL/);
});

test('生产 + 强 ERP_JWT_SECRET → 正常加载', () => {
  const strong = require('node:crypto').randomBytes(48).toString('hex');
  const r = runAuthWith({ NODE_ENV: 'production', ERP_LOCAL_DEV: '0', ERP_JWT_SECRET: strong });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /LOADED_OK/);
});

test('生产 + 弱密钥但 ERP_ALLOW_WEAK_JWT=1 → 显式放行', () => {
  const r = runAuthWith({
    NODE_ENV: 'production', ERP_LOCAL_DEV: '0', ERP_ALLOW_WEAK_JWT: '1',
    ERP_JWT_SECRET: 'short',
  });
  assert.equal(r.status, 0, r.stderr);
});

test('非生产（测试）弱密钥不拒启', () => {
  const r = runAuthWith({
    NODE_ENV: 'test', ERP_LOCAL_DEV: '', ERP_ALLOW_WEAK_JWT: '',
    ERP_JWT_SECRET: 'changeme',
  });
  assert.equal(r.status, 0, r.stderr);
});
