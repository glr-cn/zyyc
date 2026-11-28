// 生产环境 /api/dev/info 不再 404（前端热更新探测不再在控制台抛红字）
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const src = fs.readFileSync(path.join(root, 'src/server.js'), 'utf8');

test('server.js：非 dev 分支也注册 /api/dev/info，返回 isDev:false 空对象', () => {
  // dev 端点位于 if (IS_DEV) 块内（isDev:true）；生产端点在块外由 if (!IS_DEV) 守卫
  const devBlock = src.match(/app\.get\('\/api\/dev\/info'[\s\S]*?isDev: true[\s\S]*?\}\);/);
  assert.ok(devBlock, '开发 dev/info 端点应保留 isDev:true');

  const prodGuard = src.indexOf('if (!IS_DEV) {', src.indexOf("app.get('/api/dev/info'"));
  assert.ok(prodGuard >= 0, 'server.js 应在 dev 块之后有 if (!IS_DEV) 生产守卫');

  const prodBlock = src.slice(prodGuard, prodGuard + 400);
  assert.match(prodBlock, /app\.get\('\/api\/dev\/info'/, '生产分支应注册同名端点');
  assert.match(prodBlock, /isDev:\s*false/, '生产响应 isDev:false，前端据此跳过 DEV 横幅/SSE');
  assert.match(prodBlock, /ok:\s*true/, '生产响应含 ok:true 空对象');
});

test('前端两个页面仍通过 isDev 字段判断是否启用热更新（契约兼容）', () => {
  for (const f of ['public/app.html', 'public/login.html']) {
    const html = fs.readFileSync(path.join(root, f), 'utf8');
    assert.match(html, /fetch\('\/api\/dev\/info'/, f + ' 应探测 dev/info');
    assert.match(html, /!info \|\| !info\.isDev\) return/, f + ' 应在 isDev 为 false 时跳过');
  }
});
