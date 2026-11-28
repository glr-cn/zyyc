// B9 回归：恢复脚本必须显式 --target + --yes 才执行，拒绝默认值和缺确认。
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('path');
const script = path.join(__dirname, '..', 'scripts', 'remote_vault_restore.js');
const cwd = path.join(__dirname, '..');

function run(args) {
  return spawnSync(process.execPath, [script, ...args], { cwd, encoding: 'utf8' });
}

test('无 --target → 拒绝执行', () => {
  const r = run(['--yes']);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr + r.stdout, /必须显式指定 --target/);
});

test('有 --target 但无 --yes → 拒绝执行（不碰目标库）', () => {
  const r = run(['--target', path.join(cwd, 'data', 'erp.db')]);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr + r.stdout, /未确认|追加 --yes/);
});

test('缺归档文件时即使 --yes 也拒绝（先校验归档存在）', () => {
  const r = run(['--target', path.join(cwd, 'data', 'erp.db'), '--archive', 'not-exist.db.gz', '--yes']);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr + r.stdout, /归档不存在/);
});
