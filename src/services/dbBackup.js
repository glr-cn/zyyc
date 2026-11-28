// ============================================================================
//  数据库快照（唯一实现，CLI 与进程内定时任务共用）
// ----------------------------------------------------------------------------
//  VACUUM INTO：由 SQLite 保证快照一致性，不阻塞业务写入，不会拷到半写事务。
//  快照后立即 integrity_check + 关键表计数；不合格则删除，绝不留下坏文件。
//
//  ★ 2026-11-28 备份轮转与压缩改造（修复 5 个缺陷）：
//    A. 原 NAME_RE = /^erp-\d{8}-\d{6}\.db$/ 只能匹配「无后缀定时备份」，
//       -pre-migrate / -vacuum-xxx / <任意 reason> 全部对轮转不可见 → 永不删除。
//       现改为 SNAPSHOT_RE，统一识别下面两种时间戳形态 + 任意 reason + 可选 .gz：
//         erp-20261128-085513.db          （dbBackup 定时快照，带横线）
//         erp-20261128141900-pre-migrate.db（snapshotDb，14 位紧凑）
//         erp-vacuum-20261127a.db          （人工产物，无标准时间戳 → 兜底规则）
//    B. 保留份数原为硬编码（index.js 里 trim(pre,3) / trim(scheduled,20)），
//       ERP_BACKUP_KEEP 实际无效。现统一由 pruneBackups() 按 keep 执行。
//    C. snapshotDb(reason) 的 reason 定制文件两个过滤器都不匹配 → 永久残留。
//    D. backupWholeDb() 落在库同级目录、命名 .pre-drop-<ts>.db，不在任何轮转范围。
//       现统一落在 backups/ 并纳入轮转（见 src/db/safety.js）。
//    E. 全链路无压缩 → 2GB/份。现支持 gzip（子进程 + nice，见 compressFile）。
//
//  ★ 安全红线：空库自愈（src/db/dbPath.js listRestoreCandidates）只认 .db，
//    因此「最新的 N 份未压缩快照」必须保留（ERP_BACKUP_UNCOMPRESSED_KEEP，默认 1）。
//    压缩只作用于「锚点之外」的快照，自愈路径零改动。
//
//  ★ mtime 必须保真：gzip 产物默认 mtime=now，会打乱「按 mtime 排新旧」的
//    全部下游逻辑（轮转、定时备份判龄、自愈挑最新）。压缩后用 utimesSync
//    把源文件 mtime 写回 .gz，见 compressFile()。
// ============================================================================
const fs = require('fs');
const path = require('path');
const { openDatabase } = require('../db/driver');

const COUNT_TABLES = ['customers', 'orders', 'inventory_transactions', 'work_hours', 'logistics_quotes', 'users'];

// ---------------------------------------------------------------------------
//  命名识别
// ---------------------------------------------------------------------------
//  ts 支持两种形态：YYYYMMDD-HHMMSS（带横线）或 YYYYMMDDHHMMSS（14 位紧凑）
const SNAPSHOT_RE = /^(?:.+-)?(\d{8}-?\d{6})(?:-([A-Za-z0-9_-]+))?\.db(\.gz)?$/;
// 旧版 backupWholeDb 的历史命名：<库名>.db.pre-drop-<YYYYMMDD-HHMMSS>.db
// （如 erp.db.pre-drop-20261128-141900.db，落在库同级目录；本次改造后不再产生，
//  但历史残留文件需能被识别，否则永远清不掉。必须排在 SNAPSHOT_RE 之前判断，
//  否则会被宽松匹配成 scheduled 而误入定时备份判龄。）
const LEGACY_PREDROP_RE = /\.db\.pre-drop-\d{8}-\d{6}\.db(\.gz)?$/i;
// 人工/异形快照兜底：erp-vacuum-20261127a.db / erp-manual-xxx.db / erp-snapshot-xxx.db
const LOOSE_SNAPSHOT_RE = /^erp-(?:vacuum|manual|snapshot)-[A-Za-z0-9_-]+?\.db(\.gz)?$/i;

function pad(n) { return String(n).padStart(2, '0'); }
function stamp(d) {
  return d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) + '-' + pad(d.getHours()) + pad(d.getMinutes()) + pad(d.getSeconds());
}

/**
 * 解析一个备份文件名。
 * @returns {{ts:string|null, reason:string, gz:boolean}|null}
 */
function parseName(name) {
  // 旧版同目录 pre-drop 备份（形如 erp.db.pre-drop-<ts>.db）优先识别，
  // 不能让下面的 SNAPSHOT_RE 把它宽松匹配成 scheduled。
  const legacy = LEGACY_PREDROP_RE.exec(name);
  if (legacy) {
    const m2 = /pre-drop-(\d{8}-\d{6})/.exec(name);
    return { ts: m2 ? m2[1] : null, reason: 'pre-drop', gz: !!legacy[1] };
  }
  const m = SNAPSHOT_RE.exec(name);
  if (m) {
    const reason = m[2] || 'scheduled';
    // 同秒撞车时的去重后缀（erp-<ts>-01.db / -02 …）仍是「定时快照」，
    // 不能算成自定义 reason，否则会被 listScheduledSnapshots 漏掉而重复备份。
    const norm = /^\d+$/.test(reason) ? 'scheduled' : reason;
    return { ts: m[1], reason: norm, gz: !!m[3] };
  }
  const loose = LOOSE_SNAPSHOT_RE.exec(name);
  if (loose) return { ts: null, reason: 'manual', gz: !!loose[1] };
  return null;
}

/** 是否是本模块认可的快照文件名（.db 或 .db.gz） */
function isSnapshotName(name) { return parseName(name) !== null; }

/** 列出已有快照（新→旧，按 mtime），含 .db 与 .db.gz */
function listSnapshots(dir) {
  if (!dir || !fs.existsSync(dir)) return [];
  let names = [];
  try { names = fs.readdirSync(dir); } catch (e) { return []; }
  const out = [];
  for (const f of names) {
    const meta = parseName(f);
    if (!meta) continue;
    const full = path.join(dir, f);
    let st;
    try { st = fs.statSync(full); } catch (e) { continue; }
    if (!st.isFile()) continue;
    out.push({
      file: full, name: f, ts: meta.ts, reason: meta.reason, gz: meta.gz,
      size: st.size, mtimeMs: st.mtimeMs,
    });
  }
  out.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return out;
}

/** 只要「定时备份」（无 reason 后缀），供 backupScheduler 判龄 */
function listScheduledSnapshots(dir) {
  return listSnapshots(dir).filter((s) => s.reason === 'scheduled');
}

// ---------------------------------------------------------------------------
//  轮转计划（纯函数，便于单测）
// ---------------------------------------------------------------------------
/**
 * 计算应保留哪些快照、删除哪些。
 *
 * 规则：
 *   1) 先取最新 keep 份（无论压缩与否）。
 *   2) 若其中未压缩份数 < keepUncompressed，从全局最新的未压缩快照里补足
 *      —— 这些「锚点」受保护，即使总数超出 keep 也不删。
 *   3) 其余全部删除。
 *
 * @param {Array} all                listSnapshots() 的返回（新→旧）
 * @param {number} keep              总保留份数
 * @param {number} keepUncompressed  必须保留的未压缩份数（自愈锚点）
 * @returns {{keep:Array, remove:Array}}
 */
function planPrune(all, keep, keepUncompressed) {
  const total = Math.max(1, Number(keep) || 1);
  const ucWant = Math.max(0, Number(keepUncompressed) || 0);

  const kept = all.slice(0, total);
  const keptNames = new Set(kept.map((s) => s.name));

  if (ucWant > 0) {
    let ucHave = kept.filter((s) => !s.gz).length;
    if (ucHave < ucWant) {
      for (const s of all) {
        if (ucHave >= ucWant) break;
        if (s.gz || keptNames.has(s.name)) continue;
        kept.push(s); keptNames.add(s.name); ucHave++;
      }
    }
  }

  return { keep: kept, remove: all.filter((s) => !keptNames.has(s.name)) };
}

/** 按计划执行删除；单个失败不影响其它 */
function applyPrune(dir, plan) {
  const removed = [];
  const failed = [];
  for (const s of plan.remove) {
    try { fs.unlinkSync(path.join(dir, s.name)); removed.push(s.name); }
    catch (e) { failed.push({ name: s.name, error: e.message }); }
  }
  return { removed, failed };
}

/** 集中读取环境配置，避免各调用点各写一份默认值 */
function backupConfig(env = process.env) {
  const posInt = (v, d) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? Math.floor(n) : d; };
  return {
    keep: posInt(env.ERP_BACKUP_KEEP, 5),
    keepUncompressed: (() => {
      const n = Number(env.ERP_BACKUP_UNCOMPRESSED_KEEP);
      return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 1;
    })(),
    compress: String(env.ERP_BACKUP_COMPRESS || '1') !== '0',
    level: Math.min(9, Math.max(1, posInt(env.ERP_BACKUP_COMPRESS_LEVEL, 6))),
  };
}

/**
 * 统一轮转：删除超出 keep 的快照（保护未压缩锚点）。
 * @returns {{kept:number, removed:string[], failed:Array}}
 */
function pruneBackups(dir, opts = {}) {
  const cfg = backupConfig();
  const keep = Number.isFinite(Number(opts.keep)) ? Math.max(1, Math.floor(Number(opts.keep))) : cfg.keep;
  const keepUncompressed = Number.isFinite(Number(opts.keepUncompressed))
    ? Math.max(0, Math.floor(Number(opts.keepUncompressed))) : cfg.keepUncompressed;

  const all = listSnapshots(dir);
  const plan = planPrune(all, keep, keepUncompressed);
  const { removed, failed } = applyPrune(dir, plan);
  return { kept: all.length - removed.length, removed, failed };
}

// ---------------------------------------------------------------------------
//  压缩：子进程 + nice，绝不占用事件循环
// ---------------------------------------------------------------------------
//  为什么不用 zlib：压缩是 CPU 密集的；即使走 libuv 线程池，CPU 打满时仍会与
//  业务 I/O 抢线程。gzip 子进程是独立进程，配合 nice -n 10 让业务请求优先，
//  且是流式处理（实测 2GB 库 maxRSS ≈ 2MB），内存不随库增长。
const { spawn } = require('child_process');

function pickBin(candidates, fallback) {
  for (const p of candidates) {
    try { if (fs.existsSync(p)) return p; } catch (e) { /* ignore */ }
  }
  return process.platform === 'win32' ? null : fallback;
}

// ERP_GZIP_BIN：显式指定 gzip 路径。Linux 生产无需设置；Windows 开发机若有
// Git for Windows 可设为 <Git>\usr\bin\gzip.exe 以便本地验证压缩链路。
function gzipBin() {
  const explicit = String(process.env.ERP_GZIP_BIN || '').trim();
  if (explicit && fs.existsSync(explicit)) return explicit;
  return pickBin(['/usr/bin/gzip', '/bin/gzip'], 'gzip');
}
function niceBin() { return pickBin(['/usr/bin/nice', '/bin/nice'], 'nice'); }

/**
 * 用子进程把 src 压缩为 src + '.gz'（异步、nice 降优先级、流式）。
 * 成功后删除源文件并把源文件 mtime 写回 .gz；任何一步失败都保留源文件并 reject。
 *
 * @param {string} src
 * @param {number} level gzip 级别 1-9
 * @param {{timeoutMs?:number, nice?:number}} [opts]
 * @returns {Promise<{gz:string, srcSize:number, gzSize:number}>}
 */
function compressFile(src, level, opts = {}) {
  return new Promise((resolve, reject) => {
    const gzBin = gzipBin();
    if (!gzBin) return reject(new Error('系统未提供 gzip，跳过压缩'));

    const useNice = opts.nice !== 0;
    const niceVal = Number.isFinite(opts.nice) ? opts.nice : 10;
    const nBin = useNice ? niceBin() : null;

    // 记录源 mtime：gzip 产物默认 mtime=now，会让「按 mtime 排新旧」全部失真
    let srcMtimeMs = Date.now();
    try { srcMtimeMs = fs.statSync(src).mtimeMs; } catch (e) { /* ignore */ }

    const out = src + '.gz';
    let fd;
    try { fd = fs.openSync(out, 'w'); } catch (e) { return reject(e); }

    const argv = [];
    if (nBin) argv.push(nBin, '-n', String(niceVal));
    argv.push(gzBin, '-' + Math.min(9, Math.max(1, Number(level) || 6)), '-c', src);

    let child;
    try {
      child = spawn(argv[0], argv.slice(1), { stdio: ['ignore', fd, 'ignore'] });
    } catch (e) {
      try { fs.closeSync(fd); } catch (_) {}
      try { fs.unlinkSync(out); } catch (_) {}
      return reject(e);
    }

    let settled = false;
    const finish = (err, res) => {
      if (settled) return;
      settled = true;
      try { fs.closeSync(fd); } catch (_) {}
      if (err) { try { fs.unlinkSync(out); } catch (_) {} return reject(err); }
      resolve(res);
    };

    const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 30 * 60 * 1000;
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch (e) { /* ignore */ }
      finish(new Error('压缩超时（' + Math.round(timeoutMs / 1000) + 's）'));
    }, timeoutMs);
    if (timer.unref) timer.unref();

    child.on('error', (e) => { clearTimeout(timer); finish(e); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) return finish(new Error('gzip 退出码 ' + code));

      let srcSize = 0, gzSize = 0;
      try { srcSize = fs.statSync(src).size; } catch (e) { /* ignore */ }
      try { gzSize = fs.statSync(out).size; } catch (e) { /* ignore */ }
      if (gzSize <= 0) return finish(new Error('压缩产物为空'));

      // gzip 头魔数 1f 8b 校验（轻量完整性检查）
      try {
        const head = Buffer.alloc(2);
        const hfd = fs.openSync(out, 'r');
        try { fs.readSync(hfd, head, 0, 2, 0); } finally { fs.closeSync(hfd); }
        if (!(head[0] === 0x1f && head[1] === 0x8b)) return finish(new Error('压缩产物 gzip 头校验失败'));
      } catch (e) { /* 校验本身异常不阻断，留给人工核实 */ }

      // 关键：把源 mtime 写回 .gz，保持「新旧顺序」不变
      try { fs.utimesSync(out, new Date(srcMtimeMs), new Date(srcMtimeMs)); } catch (e) { /* ignore */ }
      try { fs.unlinkSync(src); } catch (e) { /* 删源失败不致命，下次轮转会处理 */ }

      resolve({ gz: out, srcSize, gzSize });
    });
  });
}

/**
 * 压缩「锚点之外」的未压缩快照（串行，避免一次抢占多核）。
 * 锚点 = 最新的 keepUncompressed 份未压缩快照，永不压缩。
 *
 * @returns {Promise<{compressed:string[], failed:Array, skipped:string}>}
 */
async function compressOldSnapshots(dir, opts = {}) {
  const cfg = backupConfig();
  const result = { compressed: [], failed: [], skipped: '' };
  if (!cfg.compress) { result.skipped = 'ERP_BACKUP_COMPRESS=0'; return result; }

  const all = listSnapshots(dir);
  const ucWant = cfg.keepUncompressed;
  const anchorNames = new Set(all.filter((s) => !s.gz).slice(0, ucWant).map((s) => s.name));
  const targets = all.filter((s) => !s.gz && !anchorNames.has(s.name));

  for (const s of targets) {
    try {
      const r = await compressFile(s.file, cfg.level, opts);
      result.compressed.push(path.basename(r.gz));
    } catch (e) {
      result.failed.push({ name: s.name, error: e.message });
    }
  }
  return result;
}

// ---------------------------------------------------------------------------
//  生成快照
// ---------------------------------------------------------------------------
function _createSnapshot(dbFile, dir) {
  if (!dbFile || !fs.existsSync(dbFile)) throw new Error('数据库不存在：' + dbFile);
  fs.mkdirSync(dir, { recursive: true });

  // ★ 2026-11-28 修复：原实现命中同名直接抛错（「快照文件已存在，请稍后重试」）。
  //   由于文件名只精确到秒，同一秒内二次备份（定时任务与手动/迁移前快照撞车、
  //   或 API 连点）会让这一次备份被整体丢弃 —— 备份静默缺失比多一个文件危险得多。
  //   现改为：同名已存在时改用带序号后缀的名字（-01、-02…），永不因命名冲突丢备份。
  //   命名仍满足 SNAPSHOT_RE（ts 后接 reason），可被轮转正常识别与清理。
  const tsStr = stamp(new Date());
  let target = path.join(dir, 'erp-' + tsStr + '.db');
  if (fs.existsSync(target)) {
    let n = 1;
    let cand;
    do {
      cand = path.join(dir, 'erp-' + tsStr + '-' + String(n).padStart(2, '0') + '.db');
      n++;
    } while (fs.existsSync(cand) && n < 100);
    target = cand;
    console.log('[db-snapshot] 同秒已有快照，改用 ' + path.basename(target));
  }

  const db = openDatabase(dbFile);
  try {
    db.exec("VACUUM INTO '" + target.replace(/'/g, "''") + "'");
  } finally {
    db.close();
  }

  // ---- 校验：损坏即删除 ----
  const counts = {};
  const snap = openDatabase(target, { readOnly: true, fileMustExist: true });
  try {
    const integrity = snap.prepare('PRAGMA integrity_check').get();
    const ok = integrity && (integrity.integrity_check === 'ok' || integrity['integrity_check'] === 'ok');
    if (!ok) {
      snap.close();
      fs.unlinkSync(target);
      throw new Error('integrity_check 未通过：' + JSON.stringify(integrity));
    }
    const existing = new Set(snap.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name));
    for (const t of COUNT_TABLES) {
      if (existing.has(t)) counts[t] = snap.prepare('SELECT COUNT(*) c FROM ' + t).get().c;
    }
  } finally {
    try { snap.close(); } catch (e) { /* ignore */ }
  }
  return { target, counts };
}

/**
 * 生成一份一致性快照（同步版本：VACUUM INTO + 校验 + 轮转，不压缩）。
 * 保留此入口是为了兼容既有调用方（要求返回值同步可得）。
 *
 * @param {{dbFile:string, dir?:string, keep?:number, keepUncompressed?:number}} opts
 * @returns {{ok:true,file:string,sizeMB:number,counts:object,kept:number,removed:string[]}}
 */
function runBackup(opts) {
  const dbFile = opts.dbFile;
  const dir = opts.dir || path.join(path.dirname(dbFile), 'backups');
  const { target, counts } = _createSnapshot(dbFile, dir);
  const pruned = pruneBackups(dir, { keep: opts.keep, keepUncompressed: opts.keepUncompressed });

  return {
    ok: true,
    file: target,
    sizeMB: +(fs.statSync(target).size / 1048576).toFixed(2),
    counts,
    kept: pruned.kept,
    removed: pruned.removed,
  };
}

/**
 * 生成快照 + 压缩旧快照（异步版本，推荐入口）。
 * 压缩在返回前完成，但全程不占用事件循环；失败只记录不抛错。
 *
 * @returns {Promise<{ok:true,file:string,sizeMB:number,counts:object,kept:number,removed:string[],compression:object}>}
 */
async function runBackupAsync(opts) {
  const dbFile = opts.dbFile;
  const dir = opts.dir || path.join(path.dirname(dbFile), 'backups');

  const { target, counts } = _createSnapshot(dbFile, dir);
  const pruned = pruneBackups(dir, { keep: opts.keep, keepUncompressed: opts.keepUncompressed });

  let compression = { compressed: [], failed: [], skipped: 'disabled' };
  try {
    compression = await compressOldSnapshots(dir, opts.compressOpts || {});
  } catch (e) {
    compression = { compressed: [], failed: [{ name: '(all)', error: e.message }], skipped: '' };
  }

  return {
    ok: true,
    file: target,
    sizeMB: +(fs.statSync(target).size / 1048576).toFixed(2),
    counts,
    kept: pruned.kept,
    removed: pruned.removed,
    compression,
  };
}

module.exports = {
  COUNT_TABLES,
  SNAPSHOT_RE,
  parseName,
  isSnapshotName,
  listSnapshots,
  listScheduledSnapshots,
  planPrune,
  applyPrune,
  backupConfig,
  pruneBackups,
  compressFile,
  compressOldSnapshots,
  runBackup,
  runBackupAsync,
};
