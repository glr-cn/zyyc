// ============================================================================
// 第三批（安全配置收口）回归
//   A. isProduction() 判定矩阵：双判据（NODE_ENV / ERP_LOCAL_DEV）+ 三种豁免
//   B. opPasscode：生产缺失 → 进程拒绝启动；生产已配置 → 正常；非生产 → 回退 BEST
//   C. seed：生产 + 空 users + 无 ERP_BOOTSTRAP_PASS → FATAL；
//            生产 + 有 users → 正常启动（保护现有线上）；非生产 → 回退 admin123
//   D. shopCrypto：生产缺 ERP_JWT_SECRET → 抛错；非生产 → fallback；派生稳定
//   E. BOM 修复：环境文件不得以 UTF-8 BOM 开头（回归 2026-11-28 事故）
//
// 用 child_process 隔离环境变量，避免污染同进程其他测试（照 jwt_strong_secret_prod.test.js）。
// ============================================================================
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const STRONG = 'b'.repeat(96);

// 在干净子进程里执行一段代码，返回退出码与输出
function runInChild(code, env) {
  const r = spawnSync(process.execPath, ['-e', code], {
    cwd: ROOT,
    env: { ...process.env, ...env },
    encoding: 'utf8',
  });
  return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
}
// 清空所有相关环境变量，只留显式传入的，避免宿主机环境污染
function cleanEnv(extra) {
  const e = { ...process.env };
  for (const k of ['NODE_ENV', 'ERP_LOCAL_DEV', 'ERP_ALLOW_WEAK_SECRETS', 'ERP_ALLOW_WEAK_JWT',
    'ERP_OP_PASSCODE', 'ERP_BOOTSTRAP_PASS', 'ERP_JWT_SECRET', 'ERP_PASS']) delete e[k];
  return { ...e, ...extra };
}
function runClean(code, extra) {
  const r = spawnSync(process.execPath, ['-e', code], { cwd: ROOT, env: cleanEnv(extra), encoding: 'utf8' });
  return { status: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
}

// ---------------- A. isProduction 判定矩阵 ----------------
test('isProduction：双判据 + 三种豁免', () => {
  const envPath = JSON.stringify(path.join(ROOT, 'src/utils/env.js'));
  const probe = (extra) => runClean(`console.log(require(${envPath}).isProduction())`, extra);
  const cases = [
    [{}, 'false', '无任何环境变量 → 非生产'],
    [{ ERP_LOCAL_DEV: '0' }, 'true', 'ERP_LOCAL_DEV=0 → 生产（BOM 兜底判据）'],
    [{ NODE_ENV: 'production' }, 'true', 'NODE_ENV=production → 生产'],
    [{ NODE_ENV: 'production', ERP_LOCAL_DEV: '0' }, 'true', '双判据同时成立 → 生产'],
    [{ NODE_ENV: 'test' }, 'false', 'NODE_ENV=test → 非生产（最高优先，测试永不受影响）'],
    [{ NODE_ENV: 'test', ERP_LOCAL_DEV: '0' }, 'false', 'test 豁免优先于 ERP_LOCAL_DEV=0'],
    [{ NODE_ENV: 'production', ERP_LOCAL_DEV: '1' }, 'false', '显式本地开发豁免'],
    [{ NODE_ENV: 'production', ERP_ALLOW_WEAK_SECRETS: '1' }, 'false', '应急放行豁免'],
  ];
  for (const [env, want, label] of cases) {
    const r = probe(env);
    assert.equal(r.stdout.trim(), want, label + '（实际输出 ' + r.stdout.trim() + '）');
  }
});

// ---------------- B. opPasscode ----------------
test('opPasscode：生产 + 未配置 ERP_OP_PASSCODE → 进程拒绝启动', () => {
  const p = JSON.stringify(path.join(ROOT, 'src/services/opPasscode.js'));
  const r = runClean(`require(${p}); console.log('LOADED')`, { ERP_LOCAL_DEV: '0', ERP_JWT_SECRET: STRONG });
  assert.notEqual(r.status, 0, '应拒绝启动');
  assert.match(r.stderr + r.stdout, /ERP_OP_PASSCODE/, '错误信息应指出缺失的变量');
  assert.match(r.stderr + r.stdout, /FATAL/, '应为 FATAL 级别');
  assert.doesNotMatch(r.stdout, /LOADED/, '不得加载成功');
});

test('opPasscode：生产 + 已配置 → 正常加载且口令生效', () => {
  const p = JSON.stringify(path.join(ROOT, 'src/services/opPasscode.js'));
  const r = runClean(
    `const s=require(${p});console.log(JSON.stringify({ok:s.checkOpPasscode('my-strong-pass'),no:s.checkOpPasscode('BEST'),cfg:s.isConfigured}))`,
    { ERP_LOCAL_DEV: '0', ERP_JWT_SECRET: STRONG, ERP_OP_PASSCODE: 'my-strong-pass' }
  );
  assert.equal(r.status, 0, r.stderr);
  const j = JSON.parse(r.stdout.trim().split('\n').pop());
  assert.equal(j.ok, true, '配置的口令应可用');
  assert.equal(j.no, false, '配置后 BEST 不再可用');
  assert.equal(j.cfg, true);
});

test('opPasscode：非生产（test）未配置 → 回退 BEST，不报错', () => {
  const p = JSON.stringify(path.join(ROOT, 'src/services/opPasscode.js'));
  const r = runClean(`const s=require(${p});console.log(String(s.checkOpPasscode('BEST')))`, { NODE_ENV: 'test' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim().split('\n').pop(), 'true', '测试环境必须仍可用 BEST');
});

// ---------------- C. seed 精确触发 ----------------
test('seed：生产 + 空 users + 无 ERP_BOOTSTRAP_PASS → FATAL', () => {
  const seedPath = JSON.stringify(path.join(ROOT, 'src/db/seed.js'));
  const dbPath = JSON.stringify(path.join(ROOT, 'src/db/driver.js'));
  const schema = JSON.stringify(path.join(ROOT, 'src/db/schema.sql'));
  const code = `
    const {openDatabase}=require(${dbPath});
    const fs=require('fs');
    const db=openDatabase(':memory:');
    db.exec(fs.readFileSync(${schema},'utf8'));
    const {runSeed}=require(${seedPath});
    try { runSeed(db); console.log('SEED_OK'); } catch(e){ console.error('FATAL:'+e.message); process.exit(3); }
  `;
  const r = runClean(code, { ERP_LOCAL_DEV: '0', ERP_JWT_SECRET: STRONG });
  assert.notEqual(r.status, 0, '空 users 的生产环境应拒绝初始化');
  assert.match(r.stderr + r.stdout, /ERP_BOOTSTRAP_PASS/, '应指出缺失变量');
});

test('seed：生产 + 已有用户 → 正常启动（不因缺 ERP_BOOTSTRAP_PASS 而失败）', () => {
  const seedPath = JSON.stringify(path.join(ROOT, 'src/db/seed.js'));
  const dbPath = JSON.stringify(path.join(ROOT, 'src/db/driver.js'));
  const schema = JSON.stringify(path.join(ROOT, 'src/db/schema.sql'));
  const code = `
    const {openDatabase}=require(${dbPath});
    const fs=require('fs');
    const bcrypt=require('bcryptjs');
    const db=openDatabase(':memory:');
    db.exec(fs.readFileSync(${schema},'utf8'));
    db.prepare("INSERT INTO roles(role_id,role_code,role_name,data_scope,is_readonly,is_system,sort) VALUES(1,'super_admin','超管','all',0,1,0)").run();
    db.prepare("INSERT INTO users(username,password_hash,display_name,role_id) VALUES('existing',?, 'x', 1)").run(bcrypt.hashSync('pw',8));
    const {runSeed}=require(${seedPath});
    runSeed(db);
    console.log('SEED_OK users=' + db.prepare('SELECT COUNT(*) c FROM users').get().c);
  `;
  const r = runClean(code, { ERP_LOCAL_DEV: '0', ERP_JWT_SECRET: STRONG });
  assert.equal(r.status, 0, '已有用户时不应报错：' + r.stderr);
  assert.match(r.stdout, /SEED_OK users=1/, '不得新增用户');
});

test('seed：非生产 + 空 users → 回退 admin123 正常创建', () => {
  const seedPath = JSON.stringify(path.join(ROOT, 'src/db/seed.js'));
  const dbPath = JSON.stringify(path.join(ROOT, 'src/db/driver.js'));
  const schema = JSON.stringify(path.join(ROOT, 'src/db/schema.sql'));
  const code = `
    const {openDatabase}=require(${dbPath});
    const fs=require('fs');
    const bcrypt=require('bcryptjs');
    const db=openDatabase(':memory:');
    db.exec(fs.readFileSync(${schema},'utf8'));
    const {runSeed}=require(${seedPath});
    runSeed(db);
    const u=db.prepare("SELECT password_hash FROM users WHERE username='admin'").get();
    console.log('CREATED admin123=' + (u ? bcrypt.compareSync('admin123', u.password_hash) : false));
  `;
  const r = runClean(code, { NODE_ENV: 'test' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /CREATED admin123=true/, '非生产应仍用 admin123');
});

// ---------------- D. shopCrypto ----------------
test('shopCrypto：生产缺 ERP_JWT_SECRET → 加密时抛 FATAL（不使用公开 fallback）', () => {
  const p = JSON.stringify(path.join(ROOT, 'src/services/shopCrypto.js'));
  const r = runClean(
    `const c=require(${p}); try{ c.encrypt('x'); console.log('NO_THROW'); }catch(e){ console.error('THREW:'+e.message); process.exit(4); }`,
    { ERP_LOCAL_DEV: '0', ERP_JWT_SECRET: '' }
  );
  assert.notEqual(r.status, 0, '生产缺密钥时不得静默用 fallback 加密');
  assert.match(r.stderr + r.stdout, /ERP_JWT_SECRET/);
});

test('shopCrypto：非生产可用 fallback；配置密钥后往返一致', () => {
  const p = JSON.stringify(path.join(ROOT, 'src/services/shopCrypto.js'));
  const r = runClean(
    `const c=require(${p});const e=c.encrypt('pw');console.log('ROUND='+c.decrypt(e))`,
    { NODE_ENV: 'test' }
  );
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /ROUND=pw/);

  const r2 = runClean(
    `const c=require(${p});const e=c.encrypt('pw');console.log('ROUND='+c.decrypt(e))`,
    { ERP_LOCAL_DEV: '0', ERP_JWT_SECRET: STRONG }
  );
  assert.equal(r2.status, 0, r2.stderr);
  assert.match(r2.stdout, /ROUND=pw/);
});

// ---------------- E. 环境文件 BOM 回归 ----------------
test('仓库内不得存在带 UTF-8 BOM 的环境/配置样例文件', () => {
  // 2026-11-28 事故：/etc/light-erp.env 首行 BOM 导致 NODE_ENV=production 从未生效。
  // 这里对仓库内所有 env 样例与启动脚本做静态检查，防止再次引入。
  const BOM = Buffer.from([0xef, 0xbb, 0xbf]);
  const candidates = [];
  for (const dir of ['.', 'scripts', 'src']) {
    const abs = path.join(ROOT, dir);
    if (!fs.existsSync(abs)) continue;
    for (const f of fs.readdirSync(abs)) {
      if (/^\.env|\.env$|\.env\./.test(f) || /\.sh$/.test(f)) candidates.push(path.join(abs, f));
    }
  }
  const bad = candidates.filter((p) => {
    try {
      const buf = fs.readFileSync(p);
      return buf.length >= 3 && buf.slice(0, 3).equals(BOM);
    } catch (e) { return false; }
  });
  assert.deepEqual(bad.map((p) => path.relative(ROOT, p)), [], '这些文件带 BOM，会导致 systemd/脚本解析失败');
});

test('运维脚本：修 BOM 的命令已固化为可复用脚本', () => {
  const p = path.join(ROOT, 'scripts', 'fix-env-bom.sh');
  assert.ok(fs.existsSync(p), '应提供 scripts/fix-env-bom.sh');
  const src = fs.readFileSync(p, 'utf8');
  assert.match(src, /NODE_ENV/, '脚本应说明修复 NODE_ENV 的场景');
  assert.match(src, /\\xEF\\xBB\\xBF|xEF|xef/i, '脚本应处理 UTF-8 BOM 字节');
  assert.match(src, /--dry-run|DRY_RUN|dry/, '应支持 dry-run 预览');
});
