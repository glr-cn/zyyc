'use strict';
// 店铺「进入」最终版测试（用户 m07760：取消助手/登录隔离，回归新标签页+剪贴板方案）
const test = require('node:test');
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

test('public/js/shops.js: 进入=新标签页打开网址+自动复制账密（助手方案已废弃）', () => {
  const src = fs.readFileSync(path.join(ROOT, 'public/js/shops.js'), 'utf8');
  assert.ok(src.includes("window.open(link, '_blank')"), '应新标签页打开店铺网址');
  assert.ok(src.includes("copyText(d.account || '')"), '应自动复制账号');
  assert.ok(src.includes("copyText(d.password || '')"), '应自动复制密码（详情接口已解密，无权角色空串）');
  assert.ok(src.includes("'/shops/' + id + '/enter'"), '进入记录仍登记');
  // 助手方案残留必须清干净
  assert.ok(!src.includes('17777'), '不得残留助手地址');
  assert.ok(!src.includes('assistantOpen'), '不得残留助手直连函数');
  assert.ok(!src.includes('未检测到本机店铺助手'), '不得残留助手降级提示');
  // 剪贴板密码残留清理（30s 后尝试清空）
  assert.ok(src.includes('30000') || src.includes('30_000'), '密码剪贴板应有定时清理');
});

test('routes/shops.js: /launch 备用端点保留但前端不再调用；/enter 端点存在', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src/routes/shops.js'), 'utf8');
  assert.ok(src.includes("/:id/launch"), '服务端 /launch 端点保留（备用）');
  assert.ok(src.includes("/:id/enter"), '应有 POST /:id/enter 进入记录端点');
  const launchPos = src.indexOf("/:id/launch");
  const detailPos = src.indexOf("/:id', roleGate");
  assert.ok(launchPos > -1 && detailPos > launchPos, 'launch 应注册在详情路由之前');
  assert.ok(!/writeLog[\s\S]{0,200}password/.test(src), '密码不得进入审计日志');
});
