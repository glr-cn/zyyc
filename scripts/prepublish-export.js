#!/usr/bin/env node
/**
 * 发布前「线上数据安全导出」脚本 —— 防止再次出现「发布后客户资料丢失」。
 *
 * 背景（历史，2026-11-20 事故）：
 *   当时 TraeSite 部署平台每次发布使用全新临时存储，包内恢复包是唯一数据通道。
 *   ★ 2026-11-23 生产已迁移到自有阿里云服务器，库落在 /var/lib/light-erp/erp.db
 *   （代码包之外），发布用 scripts/deploy_aliyun.ps1，数据不再依赖恢复包。
 *   本脚本保留仅用于「首次部署 / 重建站点」时生成一次性恢复包，或人工排查导出快照。
 *
 * 本脚本做的事：登录线上 → 调 /api/admin/db-export 拉一份一致快照
 *   → 校验业务行数 → 覆盖 data/erp.restore-from-local.db。
 *   ⚠️ 每次导出约 1GB，消耗站点上行流量，非必要勿跑。
 *
 * 安全阀：
 *   - 线上业务表全空（0 行）时**拒绝覆盖**已有非空恢复包（否则会把好数据替换成空库）。
 *   - **逐表归零保护**：某张表在恢复包中非空、线上却变成 0 行 → 默认拒绝覆盖
 *     （2026-11-21 教训：工时被批量误删后，导出把恢复包里的 33 行覆盖成 0 行）。
 *     确属人工清空时用 --allow-empty=work_hours 显式放行。
 *   - 线上数据行数比现有恢复包少时给出明显告警（不阻断，但需要人工确认）。
 *
 * 用法：
 *   node scripts/prepublish-export.js
 *   node scripts/prepublish-export.js --base http://120.53.25.43/ --user admin --pass <强口令>
 *
 * ★ 2026-11-23 架构最终版（阿里云自有服务器）：
 *   生产库在 /var/lib/light-erp/erp.db（代码包外），发布用 scripts/deploy_aliyun.ps1，
 *   数据由服务器本地 backupScheduler 自动备份保障。**日常发布不调用本脚本**——
 *   每次导出 1GB 恢复包会浪费大量流量（TraeSite 时代已累计 8.8GB 爆过额度）。
 *   本脚本现在仅用于「首次部署 / 重建站点」或人工排查时手动导出快照。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { openDatabase } = require('../src/db/driver');

const BIZ_TABLES = ['customers', 'warehouse_sort_config', 'work_hours', 'orders',
  'inventory_transactions', 'logistics_quotes', 'smart_quote_batches', 'smart_quote_records', 'transfer_notes', 'stocktake_archives', 'stocktake_reports', 'stocktake_print_batches'];

function arg(name, def) {
  const i = process.argv.indexOf('--' + name);
  return i > -1 && process.argv[i + 1] ? process.argv[i + 1] : def;
}
const BASE = (arg('base', process.env.ERP_BASE_URL || 'http://127.0.0.1:80')).replace(/\/$/, '');
const USER = arg('user', process.env.ERP_USER || 'admin');
// ★ M16 安全提示：默认 admin123 仅用于连接既有线上账号；请用 --pass 或 ERP_PASS 传强口令。
const PASS = arg('pass', process.env.ERP_PASS || 'admin123');

const root = path.join(__dirname, '..');
const bundle = path.join(root, 'data', 'erp.restore-from-local.db');

function countBiz(file) {
  const out = {};
  let total = 0;
  const db = openDatabase(file, { readOnly: true });
  const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name));
  for (const t of BIZ_TABLES) {
    if (!tables.has(t)) continue;
    try {
      const c = db.prepare(`SELECT COUNT(*) c FROM "${t}"`).get().c;
      out[t] = c;
      total += c;
    } catch (e) { /* ignore */ }
  }
  db.close();
  return { rows: out, total };
}

(async () => {
  console.log(`[export] 目标：${BASE}`);
  const loginRes = await fetch(`${BASE}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: USER, password: PASS }),
  });
  if (!loginRes.ok) throw new Error(`登录失败 HTTP ${loginRes.status}`);
  const login = await loginRes.json();
  const token = login.token;
  if (!token) throw new Error('登录响应中没有 token');

  const tmp = path.join(os.tmpdir(), `erp-online-${Date.now()}.db`);
  const res = await fetch(`${BASE}/api/admin/db-export`, { headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok) throw new Error(`导出失败 HTTP ${res.status}`);
  fs.writeFileSync(tmp, Buffer.from(await res.arrayBuffer()));

  const online = countBiz(tmp);
  console.log('[export] 线上业务行数：', JSON.stringify(online.rows), '总计', online.total);

  let local = { rows: {}, total: 0 };
  if (fs.existsSync(bundle)) {
    local = countBiz(bundle);
    console.log('[export] 现有恢复包：', JSON.stringify(local.rows), '总计', local.total);
  } else {
    console.log('[export] 现有恢复包：不存在');
  }

  if (online.total === 0) {
    if (local.total > 0) {
      fs.unlinkSync(tmp);
      console.error('[export] ❌ 线上业务数据为 0，但现有恢复包有数据 —— 拒绝用空库覆盖！');
      console.error('[export]    请先确认为什么线上是空的（是否上一次发布没带恢复包）。');
      process.exit(1);
    }
    console.log('[export] ⚠️ 线上与恢复包都是空库，仍写入（保持空状态一致）');
  } else if (online.total < local.total) {
    console.warn(`[export] ⚠️ 线上业务行数(${online.total}) 少于现有恢复包(${local.total})，请人工确认是否继续`);
  }

  // ★ 逐表归零保护：恢复包非空、线上变 0 行 → 拒绝覆盖（避免把最后一份完整数据替换为空表）
  const allowEmpty = (arg('allow-empty', '') || '').split(',').map((s) => s.trim()).filter(Boolean);
  const zeroed = BIZ_TABLES.filter((t) => (local.rows[t] || 0) > 0 && (online.rows[t] || 0) === 0);
  const blocked = zeroed.filter((t) => !allowEmpty.includes(t));
  if (blocked.length) {
    fs.unlinkSync(tmp);
    console.error(`[export] ❌ 以下业务表在恢复包中有数据、线上却为 0 行：${blocked.join('、')}`);
    console.error('[export]    恢复包：' + JSON.stringify(local.rows));
    console.error('[export]    线上  ：' + JSON.stringify(online.rows));
    console.error('[export]    已拒绝覆盖（保护最后一份完整数据）。确属人工清空请加 --allow-empty=' + blocked.join(','));
    process.exit(1);
  }

  fs.mkdirSync(path.join(root, 'data'), { recursive: true });
  fs.copyFileSync(tmp, bundle);
  fs.unlinkSync(tmp);
  console.log('[export] ✅ 已更新恢复包：', bundle);
  console.log('[export]    发布时该文件必须随包上传到 data/erp.restore-from-local.db');
})().catch((e) => {
  console.error('[export] 失败：', e.message);
  process.exit(1);
});
