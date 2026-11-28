// ============================================================================
//  remoteVault.js · 线上数据「本地归档」（2026-11-23）
// ----------------------------------------------------------------------------
//  目的：需要时手动把线上数据抓回本地留一份校验过的归档。
//  思路：本服务跑在【本地电脑】上，通过线上 /api/admin/db-export 拉取一致性
//        快照，压缩成不可变归档 + 固定名 latest，写清单并校验。
//
//  ⚠️ 边界（必须清楚）：
//   - 用户已明确【不使用任何网盘】（含 115）做备份目的地：本服务只写本地文件，
//     不接任何远端/网盘/rclone，不做异地副本。
//   - db-export 每次约 1GB 站点上行流量，禁止频繁/定时调用；只在需要时手动跑。
//   - 线上数据由持久目录 + backupScheduler 保障，本工具是额外的人工归档。
//
//  产出目录结构（默认 data/vault）：
//    erp-20261123-140000.db.gz   不可变快照（按时间，保留 N 份）
//    LATEST.db.gz                固定名，永远等于最新一份
//    manifest.json               归档清单：时间/行数/校验值/站点
// ============================================================================
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const zlib = require('zlib');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');
const crypto = require('crypto');
const { openDatabase } = require('../db/driver');
const { BIZ_TABLES } = require('../db/restoreGuard');
const { isProduction, fatalMissingSecret } = require('../utils/env'); // ★ 第三批：生产环境强校验

// ★ 2026-11-23 迁移阿里云后：保险库默认从本机生产站点拉取（走 127.0.0.1 不耗公网流量）；
//   旧值 https://zuoyong.traesite.cn（TraeSite）已停用。需要指定其它来源用 opts.base 或 ERP_BASE_URL。
const DEFAULT_BASE = process.env.ERP_BASE_URL || 'http://127.0.0.1:80';
const NAME_RE = /^erp-\d{8}-\d{6}\.db\.gz$/;

function pad(n) { return String(n).padStart(2, '0'); }
function stamp(d) {
  return d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) + '-' + pad(d.getHours()) + pad(d.getMinutes()) + pad(d.getSeconds());
}

async function login(base, user, pass) {
  const res = await fetch(base.replace(/\/$/, '') + '/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: user, password: pass }),
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok || !j.token) throw new Error(`登录失败 HTTP ${res.status}${j.error ? '：' + j.error : ''}`);
  return j.token;
}

async function fetchExportResponse(base, token) {
  const res = await fetch(base.replace(/\/$/, '') + '/api/admin/db-export', {
    headers: { Authorization: 'Bearer ' + token },
  });
  if (!res.ok) throw new Error(`线上导出失败 HTTP ${res.status}`);
  return res;
}

/** 只读校验一个 .db 文件：integrity_check + 逐业务表行数。 */
function inspectDb(dbFile) {
  const db = openDatabase(dbFile, { readOnly: true, fileMustExist: true });
  try {
    const chk = db.prepare('PRAGMA integrity_check').get();
    const integrity = chk && (chk.integrity_check === 'ok' || chk['integrity_check'] === 'ok');
    const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name));
    const rows = {};
    let total = 0;
    for (const t of BIZ_TABLES) {
      let c = 0;
      if (tables.has(t)) { try { c = db.prepare(`SELECT COUNT(*) c FROM "${t}"`).get().c; } catch (e) { c = 0; } }
      rows[t] = c; total += c;
    }
    return { integrity: !!integrity, rows, total };
  } finally {
    try { db.close(); } catch (e) { /* ignore */ }
  }
}

/** 解压归档到临时 .db 并校验；不合格抛错。返回 {rows,total,integrity}。 */
async function verifyArchive(archiveFile, workDir) {
  const dir = workDir || fs.mkdtempSync(path.join(os.tmpdir(), 'erp-vault-verify-'));
  const tmpDb = path.join(dir, 'verify-' + process.pid + '-' + Date.now() + '.db');
  try {
    await pipeline(
      fs.createReadStream(archiveFile),
      zlib.createGunzip(),
      fs.createWriteStream(tmpDb)
    );
    const info = inspectDb(tmpDb);
    if (!info.integrity) throw new Error('归档 integrity_check 未通过，已拒绝入保险库');
    return info;
  } finally {
    try { fs.unlinkSync(tmpDb); } catch (e) { /* ignore */ }
  }
}

function listArchives(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir)
    .filter((f) => NAME_RE.test(f))
    .map((f) => ({ file: path.join(dir, f), name: f, mtimeMs: fs.statSync(path.join(dir, f)).mtimeMs }))
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
}

function pruneArchives(dir, keep) {
  const limit = Math.max(1, Number(keep) || 7);
  const removed = [];
  for (const a of listArchives(dir).slice(limit)) {
    try { fs.unlinkSync(a.file); removed.push(a.name); } catch (e) { /* ignore */ }
  }
  return removed;
}

function md5(file) {
  return crypto.createHash('md5').update(fs.readFileSync(file)).digest('hex');
}

/**
 * 从线上拉一份最新数据 → 压缩归档 → 校验 → 更新 latest + manifest → 轮转。
 * @param {{base?:string,user?:string,pass?:string,outDir?:string,keep?:number}} opts
 */
async function pullAndArchive(opts = {}) {
  const base = opts.base || DEFAULT_BASE;
  const user = opts.user || process.env.ERP_USER || 'admin';
  // ★ 2026-11-28 第三批：生产环境必须显式提供线上口令（ERP_PASS 或 opts.pass），
  //   不再回退公开的 admin123。非生产（test/本地）仍回退，保证测试与本地演练可用。
  const envPass = process.env.ERP_PASS || '';
  let pass = opts.pass || envPass;
  if (!pass) {
    if (isProduction()) {
      throw fatalMissingSecret('ERP_PASS',
        '该口令用于「保险库」从线上拉取数据备份。请写入 /etc/light-erp.env 后重启。');
    }
    pass = 'admin123';
    console.warn('[security][WARN] 保险库拉取使用默认口令 admin123（仅限非生产环境）。');
  }
  const outDir = opts.outDir || path.join(__dirname, '..', '..', 'data', 'vault');
  const keep = Math.max(1, Number(opts.keep) || 7);
  fs.mkdirSync(outDir, { recursive: true });

  const token = await login(base, user, pass);
  const res = await fetchExportResponse(base, token);
  if (!res.body) throw new Error('线上导出响应无数据流');

  const now = new Date();
  const name = 'erp-' + stamp(now) + '.db.gz';
  const finalFile = path.join(outDir, name);
  const partial = path.join(outDir, '.partial-' + process.pid + '-' + Date.now() + '.gz');
  try {
    // 流式压缩，避免把 1GB 库整个读进内存
    await pipeline(
      Readable.fromWeb(res.body),
      zlib.createGzip({ level: 6 }),
      fs.createWriteStream(partial)
    );
    const info = await verifyArchive(partial, outDir);
    if (info.total === 0) throw new Error('线上导出为 0 行业务数据，已拒绝归档（防止用空库覆盖保险库）');
    fs.renameSync(partial, finalFile);

    const latest = path.join(outDir, 'LATEST.db.gz');
    const latestTmp = path.join(outDir, '.LATEST-' + process.pid + '.gz');
    fs.copyFileSync(finalFile, latestTmp);
    fs.renameSync(latestTmp, latest);

    const removed = pruneArchives(outDir, keep);
    const manifest = {
      generatedAt: now.toISOString(),
      base: base.replace(/\/$/, ''),
      archive: name,
      archiveBytes: fs.statSync(finalFile).size,
      archiveMd5: md5(finalFile),
      latestMd5: md5(latest),
      total: info.total,
      rows: info.rows,
      integrity: info.integrity,
      kept: listArchives(outDir).length,
      removed,
    };
    fs.writeFileSync(path.join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2));

    // 仅本地归档：不接任何网盘/远端（用户已明确不考虑网盘）
    return { ok: true, ...manifest };
  } catch (e) {
    try { fs.unlinkSync(partial); } catch (_) { /* ignore */ }
    throw e;
  }
}

/** 从归档恢复到目标库文件（先校验再覆盖，绝不用坏档/空档覆盖）。 */
async function restoreArchive(archiveFile, targetDb) {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'erp-vault-restore-'));
  const tmpDb = path.join(workDir, 'restored.db');
  try {
    await pipeline(
      fs.createReadStream(archiveFile),
      zlib.createGunzip(),
      fs.createWriteStream(tmpDb)
    );
    const info = inspectDb(tmpDb);
    if (!info.integrity) throw new Error('归档 integrity_check 未通过，拒绝恢复');
    if (info.total === 0) throw new Error('归档业务数据为 0 行，拒绝恢复（防止覆盖成空库）');
    fs.mkdirSync(path.dirname(targetDb), { recursive: true });
    fs.copyFileSync(tmpDb, targetDb);
    return { ok: true, target: targetDb, total: info.total, rows: info.rows };
  } finally {
    try { fs.unlinkSync(tmpDb); } catch (e) { /* ignore */ }
    try { fs.rmdirSync(workDir); } catch (e) { /* ignore */ }
  }
}

module.exports = {
  DEFAULT_BASE, NAME_RE,
  login, fetchExportResponse, inspectDb, verifyArchive,
  listArchives, pruneArchives, pullAndArchive, restoreArchive,
};
