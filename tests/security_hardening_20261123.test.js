// 回归：2026-11-23 安全加固改动（静态源码断言，避免改动生产库/端口）
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

test('db-export 限流用 req.ip，不采信可伪造的 x-forwarded-for', () => {
  const src = read('src/routes/admin.js');
  assert.match(src, /const ip = req\.ip \|\| req\.socket\.remoteAddress/);
  assert.doesNotMatch(src, /headers\['x-forwarded-for'\]/);
  // 过期 key 清理条件不再是不可达的 v.length === 0
  assert.match(src, /alive\.length\)\s+_dbExportHits\.set\(k, alive\); else _dbExportHits\.delete\(k\)/);
});

test('日志 /operators 按 module 过滤，防止跨模块枚举操作人', () => {
  const src = read('src/routes/logs.js');
  const seg = src.slice(src.indexOf("router.get('/operators'"), src.indexOf('// ---------- 日志列表'));
  assert.match(seg, /WHERE module = \?/);
});

test('/api/health 对公网只返回精简状态，不泄露 dbPath/counts', () => {
  const src = read('src/server.js');
  const seg = src.slice(src.indexOf("app.get('/api/health'"), src.indexOf('// 全局错误处理'));
  assert.match(seg, /localProbe/);
  assert.match(seg, /return res\.json\(\{ status: 'ok', env:/);
  // 公网分支之后才有完整诊断；本地诊断的 dbDiag/disk 只在 healthSnapshot 内
  assert.doesNotMatch(seg, /dbDiag\(\)|diskDiag\(\)/);
});

test('/api/health 昂贵诊断已做 30s 缓存', () => {
  const src = read('src/server.js');
  assert.match(src, /HEALTH_CACHE_MS/);
  assert.match(src, /function healthSnapshot/);
  assert.match(src, /_healthCache\.data && HEALTH_CACHE_MS > 0/);
});

test('空库自愈不再扫描 homedir 持久目录的旧快照', () => {
  const src = read('src/db/dbPath.js');
  const seg = src.slice(src.indexOf('function listRestoreCandidates'), src.indexOf('function hasBusinessData'));
  assert.doesNotMatch(seg, /addFrom\(pd,/);
  assert.doesNotMatch(seg, /addFrom\(path\.join\(pd,/);
  assert.match(seg, /不再扫描/);
});

test('平台残留清理：无 WorkBuddy 云 SDK 外链、无旧域 CORS 正则', () => {
  const html = read('public/app.html');
  assert.doesNotMatch(html, /workbuddy-cloud-sdk/);
  assert.doesNotMatch(html, /js\/cloud\.js|js\/signoff\.js/);
  assert.doesNotMatch(html, /cloudState/);
  assert.ok(!fs.existsSync(path.join(root, 'public/js/cloud.js')), 'cloud.js 应已删除');
  assert.ok(!fs.existsSync(path.join(root, 'public/js/signoff.js')), 'signoff.js 应已删除');
  const server = read('src/server.js');
  assert.doesNotMatch(server, /workbuddy\.host|traesite\.cn/);
  assert.match(server, /ERP_ALLOWED_ORIGINS/);
});

test('持久目录名已去平台化：无 .wbapp-erp-data 残留（源码/测试）', () => {
  for (const f of ['src/db/dbPath.js', 'src/middleware/auth.js', 'scripts/test_db_path.js']) {
    assert.doesNotMatch(read(f), /\.wbapp-erp-data/, f);
  }
  assert.match(read('src/db/dbPath.js'), /\.light-erp-data/);
});

test('dashboard 客户主表补行级隔离 ownerScope', () => {
  const src = read('src/routes/dashboard.js');
  const seg = src.slice(src.indexOf('function buildShippingList'), src.indexOf('// 2. 本期、上期发货归档'));
  assert.match(seg, /ownerScope\(req\)/);
  assert.match(seg, /scopeSql/);
});

test('db.prepare 有界缓存已启用', () => {
  const src = read('src/db/index.js');
  assert.match(src, /PREPARE_CACHE_MAX/);
  assert.match(src, /_stmtCache/);
  assert.match(src, /prepare: prepareCached/);
});
