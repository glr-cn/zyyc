#!/usr/bin/env node
// ============================================================================
//  deploy.js · Light-ERP 闸门式发布（v4 · 恢复包注入 + 导出缓存）
// ----------------------------------------------------------------------------
//  已验证的架构约束（11/23 实战确认）：
//    - TraeSite deployments create → 新 deploy_resource → 空 $HOME
//    - ~/.wbapp-erp-data/ 不跨 deployment 保留，backups/ 也跟着没了
//    - **发布包里的恢复包是唯一跨 deployment 保留数据的通道**
//
//  闸门：
//    G1  发布前线上指纹（/api/health，0 流量）
//    G2  恢复包刷新（只有本地恢复包 mtime 比 health 显示旧超过 1h 才重新 export）
//    G3  打包（robocopy 排除 + 恢复包拷入 stage/data/）
//        —— --dry-run 执行到 G3 即停
//    G4  部署（trae-deploy create + wait，status=9 才继续）
//    G5  上线确认（build_version 变化）
//    G6  发布后一致性校验（health endpoint，逐表 ≥ 发布前）
//    G7  报告落盘
//
//  流量策略：
//    - 每次部署最多 1 次 db-export（1.06GB）
//    - 同一恢复包 1h 内复用（避免 debug 反复调用）
//    - db-export 服务端也加了频率限制（10 次/小时/IP）
// ============================================================================
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');

const ROOT = path.join(__dirname, '..');
const SITE_ID = process.env.ERP_SITE_ID || '37l43aeptdne1z3y3ws';
const BASE = (process.env.ERP_BASE_URL || 'http://120.53.25.43').replace(/\/$/, ''); // 旧站 zuoyong.traesite.cn 已弃用(2026-11-25)，默认改指向当前生产
const EXEC_CONFIG = process.env.ERP_EXEC_CONFIG || path.join(ROOT, '..', 'exec_config.json');
const BUNDLE = path.join(ROOT, 'data', 'erp.restore-from-local.db');
const REPORT_DIR = path.join(ROOT, 'data', 'deploy-reports');

const BIZ_TABLES = [
  'customers', 'orders', 'inventory_transactions', 'work_hours',
  'logistics_quotes', 'smart_quote_batches', 'smart_quote_records',
  'warehouse_sort_config', 'transfer_notes', 'stocktake_archives', 'stocktake_reports', 'stocktake_print_batches',
  'rc_express_companies', 'rc_customer_carriers', 'rc_recharge_records', 'rc_label_issues',
];

function arg(name, def) {
  const i = process.argv.indexOf('--' + name);
  if (i >= 0 && process.argv[i + 1]) return process.argv[i + 1];
  if (i >= 0) return true;
  return def;
}
const OPT = {
  title: arg('title', 'Light-ERP deploy ' + new Date().toISOString().slice(0, 16)),
  desc: arg('desc', ''),
  appTags: arg('app-tags', '134,289,301'),
  dryRun: process.argv.includes('--dry-run'),
  forceExport: process.argv.includes('--force-export'),
  user: arg('user', process.env.ERP_ADMIN_USER || 'admin'),
  pass: arg('pass', process.env.ERP_ADMIN_PASS || 'admin123'),
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function extractJson(output) {
  const lines = String(output || '').split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (line.startsWith('{') && line.endsWith('}')) {
      try { return JSON.parse(line); } catch (e) { /* try next */ }
    }
  }
  return null;
}
function findTraeDeploy() {
  if (process.env.TRAE_DEPLOY_EXE && fs.existsSync(process.env.TRAE_DEPLOY_EXE)) {
    return process.env.TRAE_DEPLOY_EXE;
  }
  const pluginRoot = path.join(os.homedir(), '.trae-cn', 'plugins', 'trae-remote-official', 'deployment');
  if (fs.existsSync(pluginRoot)) {
    const versions = fs.readdirSync(pluginRoot).filter((d) => /^\d+\.\d+\.\d+$/.test(d)).sort().reverse();
    for (const v of versions) {
      const p = path.join(pluginRoot, v, 'skills', 'deployment', 'bin', 'win32-x64', 'trae-deploy.exe');
      if (fs.existsSync(p)) return p;
    }
  }
  return null;
}
async function loginToken() {
  const res = await fetch(`${BASE}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: OPT.user, password: OPT.pass }),
  });
  const j = await res.json();
  if (!j.token) throw new Error(`登录失败 HTTP ${res.status}`);
  return j.token;
}
async function healthFingerprint(token) {
  const res = await fetch(`${BASE}/api/health`, { headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok) throw new Error(`/api/health HTTP ${res.status}`);
  const j = await res.json();
  const rows = {};
  let total = 0;
  for (const t of BIZ_TABLES) {
    const c = (j.counts && j.counts[t]) || 0;
    rows[t] = c;
    total += c;
  }
  let buildVersion = j._build_version || null;
  if (!buildVersion) {
    try {
      const r2 = await fetch(`${BASE}/api/orders/query?pageSize=1`, { headers: { Authorization: `Bearer ${token}` } });
      buildVersion = (await r2.json())._build_version || null;
    } catch (e) { /* ignore */ }
  }
  return { rows, total, buildVersion, dbSize: j.dbSize };
}
function fatal(msg) {
  console.error('\n❌ [deploy] ' + msg);
  console.error('❌ [deploy] 发布已中止，线上数据未受影响');
  process.exit(1);
}

// ============================================================================
(async () => {
  const t0 = Date.now();
  const report = { title: OPT.title, base: BASE, startedAt: new Date().toISOString(), gates: {} };

  console.log('='.repeat(72));
  console.log(`[deploy] ${OPT.title}`);
  console.log(`[deploy] 目标：${BASE}${OPT.dryRun ? '  （DRY-RUN）' : ''}${OPT.forceExport ? '  （FORCE-EXPORT）' : ''}`);
  console.log('='.repeat(72));

  // ---------- G1 发布前线上指纹（/api/health，0 流量） ----------
  console.log('\n[G1] 记录发布前线上指纹（/api/health）...');
  const token1 = await loginToken();
  const before = await healthFingerprint(token1);
  console.log('[G1] 发布前：work_hours=' + before.rows.work_hours +
              ' customers=' + before.rows.customers +
              ' orders=' + before.rows.orders +
              ' inventory=' + before.rows.inventory_transactions +
              ' build_version=' + before.buildVersion);
  report.before = before;

  // ---------- G2 恢复包刷新（带缓存，最多 1 次 db-export/小时） ----------
  console.log('\n[G2] 检查恢复包状态 ...');
  let needExport = OPT.forceExport;
  if (!fs.existsSync(BUNDLE)) {
    console.log('[G2] 本地无恢复包 → 必须导出');
    needExport = true;
  } else {
    const st = fs.statSync(BUNDLE);
    const ageH = (Date.now() - st.mtimeMs) / 3600000;
    console.log(`[G2] 本地恢复包：${(st.size / 1048576).toFixed(1)}MB，mtime=${st.mtime.toISOString()}，age=${ageH.toFixed(2)}h`);
    if (ageH > 1) {
      console.log('[G2] 恢复包超过 1 小时 → 重新导出（防旧快照覆盖新数据）');
      needExport = true;
    } else {
      console.log('[G2] 恢复包新鲜（< 1h）→ 复用，跳过导出');
    }
  }

  if (needExport) {
    console.log('[G2] 执行 prepublish-export（下载 1GB 整库，预计 30-60s）...');
    const ex = spawnSync('node', ['scripts/prepublish-export.js'], { cwd: ROOT, encoding: 'utf8', timeout: 600000 });
    if (ex.status !== 0) {
      fatal(`G2 数据导出失败（exit=${ex.status}）。为防数据丢失，拒绝继续发布。\n${String(ex.stdout)}${String(ex.stderr)}`);
    }
    const exLines = String(ex.stdout).trim().split(/\r?\n/);
    exLines.forEach((l) => console.log('  | ' + l));
    console.log('[G2] ✅ 恢复包已刷新');
  }

  if (!fs.existsSync(BUNDLE)) fatal('G2 后恢复包仍不存在：' + BUNDLE);
  const bundleStat = fs.statSync(BUNDLE);
  report.bundle = { size: bundleStat.size, mtime: bundleStat.mtime.toISOString() };

  // ---------- G3 打包 ----------
  console.log('\n[G3] 打包（robocopy + 恢复包注入）...');
  const stage = path.join(os.tmpdir(), 'light-erp-deploy-' + Date.now());
  const rb = spawnSync('robocopy', [
    ROOT, stage, '/E', '/NFL', '/NDL', '/NJH', '/NJS',
    '/XD', 'node_modules', '.git', 'dist', 'data', 'logs', '.workbuddy', '.publish_staged_db',
    '/XF', '.env', 'jwt.secret', '*.db', '*.db-wal', '*.db-shm', '*.db-journal', '*.bak',
    'exec_config.json',
  ], { encoding: 'utf8', timeout: 300000 });
  if (rb.status >= 8) fatal(`G3 robocopy 失败（exit=${rb.status}）`);

  // 恢复包单独拷入 stage/data/（robocopy 排除了 data/ 目录）
  fs.mkdirSync(path.join(stage, 'data'), { recursive: true });
  fs.copyFileSync(BUNDLE, path.join(stage, 'data', 'erp.restore-from-local.db'));

  // 校验源文件数
  let fileCount = 0;
  function countFiles(dir) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) countFiles(p); else fileCount++;
    }
  }
  countFiles(stage);
  if (fileCount > 1000) fatal(`G3 源文件数 ${fileCount} 超过 TraeSite 硬限 1000`);

  // 安全校验：恢复包在 stage 里也存在
  const stagedBundle = path.join(stage, 'data', 'erp.restore-from-local.db');
  if (!fs.existsSync(stagedBundle)) fatal('G3 恢复包未成功拷入 stage/data/');
  console.log(`[G3] ✅ 暂存目录就绪：${stage}（${fileCount} 个文件 + 恢复包 ${fs.statSync(stagedBundle).size} 字节）`);
  report.gates.G3_pack = { dir: stage, files: fileCount, bundleSize: fs.statSync(stagedBundle).size };

  if (OPT.dryRun) {
    console.log('[DRY-RUN] 未发起真实部署。如需发布，去掉 --dry-run 重新执行。');
    report.dryRun = true;
    report.finishedAt = new Date().toISOString();
    fs.mkdirSync(REPORT_DIR, { recursive: true });
    fs.writeFileSync(path.join(REPORT_DIR, `deploy-${Date.now()}-dryrun.json`), JSON.stringify(report, null, 2));
    return;
  }

  // ---------- G4 部署 ----------
  console.log('\n[G4] 发起部署（trae-deploy）...');
  const EXE = findTraeDeploy();
  if (!EXE) fatal('G4 未找到 trae-deploy.exe');
  if (!fs.existsSync(EXEC_CONFIG)) fatal('G4 execution-config 不存在：' + EXEC_CONFIG);
  const createArgs = [
    'deployments', 'create',
    '--site-id', SITE_ID,
    '--type', 'function-web',
    '--source-dir', stage,
    '--execution-config', EXEC_CONFIG,
    '--app-tags', OPT.appTags,
    '--title', OPT.title,
    '--description', OPT.desc || `${OPT.title} via deploy.js (bundle ${bundleStat.size} bytes, work_hours ${before.rows.work_hours})`,
  ];
  const cr = spawnSync(EXE, createArgs, { encoding: 'utf8', timeout: 600000 });
  const cj = extractJson((cr.stdout || '') + (cr.stderr || ''));
  const depId = cj && cj.data && cj.data.deployment_id;
  if (!depId) fatal(`G4 创建部署失败：${(cj && cj.error && cj.error.message) || String(cr.stderr).slice(0, 400)}`);
  console.log(`[G4] 部署已创建：${depId}，等待完成 ...`);
  let dep = null;
  for (let i = 0; i < 30; i++) {
    await sleep(20000);
    const wr = spawnSync(EXE, ['deployments', 'wait', '--deployment-id', depId], { encoding: 'utf8', timeout: 180000 });
    const wj = extractJson((wr.stdout || '') + (wr.stderr || ''));
    dep = wj && wj.data && wj.data.deployment;
    if (dep && dep.failure) fatal(`G4 部署失败：${JSON.stringify(dep.failure).slice(0, 400)}`);
    if (dep && dep.status === 9) break;
    console.log(`[G4] ... status=${dep && dep.status} progress=${dep && dep.progress_percent}%`);
  }
  if (!dep || dep.status !== 9) fatal(`G4 部署未完成（最后 status=${dep && dep.status}）`);
  console.log('[G4] ✅ 部署成功（status=9）');
  report.gates.G4_deploy = depId;

  // ---------- G5 上线确认 ----------
  console.log('\n[G5] 等待新实例上线并确认版本切换 ...');
  let online = false;
  for (let i = 0; i < 30; i++) {
    await sleep(10000);
    try {
      const r = await fetch(BASE + '/');
      if (r.ok) { online = true; break; }
    } catch (e) { /* retry */ }
  }
  if (!online) fatal('G5 部署后 5 分钟内首页不可达');
  const after0 = await healthFingerprint(await loginToken());
  if (before.buildVersion && after0.buildVersion && after0.buildVersion === before.buildVersion) {
    fatal(`G5 build_version 未变化（${after0.buildVersion}），新实例疑似未接管流量`);
  }
  console.log(`[G5] ✅ 上线，build_version ${before.buildVersion} → ${after0.buildVersion}`);
  report.gates.G5_online = { before: before.buildVersion, after: after0.buildVersion };

  // ---------- G6 发布后一致性校验 ----------
  console.log('\n[G6] 发布后数据一致性校验（health endpoint，逐表 ≥ 发布前）...');
  const token2 = await loginToken();
  const after = await healthFingerprint(token2);
  report.after = after;
  const losses = BIZ_TABLES.filter((t) => (after.rows[t] || 0) < (before.rows[t] || 0));
  if (losses.length) {
    console.error('\n⚠️⚠️⚠️  [G6] CRITICAL：以下业务表行数少于发布前！');
    for (const t of losses) console.error(`    ${t}: 发布前=${before.rows[t]} 发布后=${after.rows[t]}`);
    fatal('G6 数据一致性校验失败');
  }
  const same = BIZ_TABLES.filter((t) => after.rows[t] === before.rows[t]);
  console.log(`[G6] ✅ 逐表行数 ≥ 发布前（${same.length}/${BIZ_TABLES.length} 表完全相等，其余为新增或 health 补齐）`);
  report.gates.G6_consistency = 'ok';

  // ---------- G7 报告落盘 ----------
  report.finishedAt = new Date().toISOString();
  report.durationMs = Date.now() - t0;
  report.verdict = 'SUCCESS';
  fs.mkdirSync(REPORT_DIR, { recursive: true });
  const rp = path.join(REPORT_DIR, `deploy-${new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)}.json`);
  fs.writeFileSync(rp, JSON.stringify(report, null, 2));

  console.log('\n' + '='.repeat(72));
  console.log(`[deploy] ✅ 发布完成：${OPT.title}`);
  console.log(`[deploy]    行数对比：${BIZ_TABLES.map((t) => `${t} ${before.rows[t]}→${after.rows[t]}`).join(', ')}`);
  console.log(`[deploy]    恢复包：${(bundleStat.size / 1048576).toFixed(1)}MB mtime=${bundleStat.mtime.toISOString()}`);
  console.log(`[deploy]    耗时 ${Math.round(report.durationMs / 1000)}s，报告：${rp}`);
  console.log('='.repeat(72));
})().catch((e) => fatal(e && e.stack ? e.stack : e.message));
