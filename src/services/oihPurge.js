// ============================================================================
//  oihPurge.js · 「订单导入（新）」历史数据清理核心服务（2026-11-28）
// ----------------------------------------------------------------------------
//  CLI（scripts/purge-oih-history.js）与 HTTP 接口（routes/order-import-hub.js）
//  共用本文件，避免两套实现口径不一致。
//
//  ★ 设计约束（全部来自实测，见 历史数据清理方案_2026-11-28.md）：
//    1) 分块删除（默认 5 万行/轮、独立事务）：实测 179 万行 10.4 秒，
//       锁持有从「一次性 10 秒」切成 36 × ~280ms，WAL 峰值仅 21.7MB。
//    2) 绝不删 oih_batches 行：inserted_rows 保留原值，另记 purged_rows/purged_at。
//       原因：删行后 inserted_rows 与实际行数不符，批次列表会像出 bug。
//    3) oih_rejects / oih_dedup 只删「整批已清空」的批次：
//       部分清理时 rejects 仍有意义（记录该批次被跳过的行），保留。
//    4) oih_dash_cache 必须整表清空：聚合结果已失效，否则看板返回旧数字。
//    5) VACUUM 必须走独立子进程：实测期间事件循环 0 次定时器触发，
//       在主进程跑会让整站冻结 2~7 秒。
//    6) VACUUM 前必须检查磁盘：实测峰值临时文件约为库大小的 1.8 倍。
//    7) VACUUM 被 SIGKILL 是安全的：实测 integrity_check=ok、可重开、可写、无残留。
//       因此子进程崩溃无需特殊恢复，只需清锁 + 报错。
// ============================================================================
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

// ---------------------------------------------------------------------------
// 常量
// ---------------------------------------------------------------------------
const DEFAULT_BATCH_SIZE = 50000;
const VACUUM_TIMEOUT_MS = 30 * 60 * 1000;      // VACUUM 最长 30 分钟
const VACUUM_DISK_FACTOR = 2;                  // 需要 ≈ 库大小 × 2 的可用空间
const VACUUM_DISK_MARGIN = 200 * 1024 * 1024;  // 再留 200MB 余量

// order_date 合法形态（排除导入时 Excel 无日期产生的 'NA'）
const VALID_DATE_SQL = "order_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'";

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------
function pad(n) { return String(n).padStart(2, '0'); }

/** 本地日期 YYYY-MM-DD（不用 toISOString，避免 UTC 跨日偏移） */
function todayYMD(d = new Date()) {
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
}

/** 往前推 N 个月/年，返回 YYYY-MM-DD */
function shiftBack({ months = 0, years = 0 }, base = new Date()) {
  const d = new Date(base.getFullYear(), base.getMonth(), base.getDate());
  if (months) d.setMonth(d.getMonth() - months);
  if (years) d.setFullYear(d.getFullYear() - years);
  return todayYMD(d);
}

function mb(bytes) { return +(bytes / 1048576).toFixed(1); }

function tableExists(db, name) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
}

/** 数据库文件路径（兼容 src/db 导出对象与裸 driver 句柄） */
function dbPathOf(db) {
  return db.DB_PATH || db.path || db._path || (db._raw && db._raw._path) || null;
}

// ---------------------------------------------------------------------------
// 1) 清理口径解析 → 统一成 { mode, whereSql, args, label, cutoff, affectedBatchIds? }
// ---------------------------------------------------------------------------
/**
 * @param {object} db
 * @param {object} opts
 *   { months?:number, years?:number, before?:'YYYY-MM-DD',
 *     keepBatches?:number, beforeImport?:'YYYY-MM-DD',
 *     includeInvalidDate?:boolean }
 */
function resolveCriteria(db, opts = {}) {
  const o = opts || {};

  // ---- 模式 B：保留最近 N 个批次 ----
  if (o.keepBatches != null && o.keepBatches !== '') {
    const n = Math.max(0, Math.floor(Number(o.keepBatches)));
    if (!Number.isFinite(n)) throw new Error('keepBatches 参数无效');
    const keep = db.prepare(
      'SELECT batch_id FROM oih_batches ORDER BY batch_id DESC LIMIT ?'
    ).all(n).map((r) => Number(r.batch_id));

    const all = db.prepare('SELECT batch_id FROM oih_batches ORDER BY batch_id').all()
      .map((r) => Number(r.batch_id));
    const victims = all.filter((id) => !keep.includes(id));

    return {
      mode: 'keep-batches',
      label: n === 0
        ? '清空全部批次的明细（保留批次记录）'
        : `只保留最近 ${n} 个批次，清理更早的 ${victims.length} 个批次明细`,
      keepBatchIds: keep,
      affectedBatchIds: victims,
      whereSql: victims.length ? `batch_id IN (${victims.map(() => '?').join(',')})` : '0',
      args: victims,
      cutoff: null,
    };
  }

  // ---- 模式 C：按导入时间（created_at）----
  if (o.beforeImport) {
    const cutoff = String(o.beforeImport).slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(cutoff)) throw new Error('beforeImport 需为 YYYY-MM-DD');
    return {
      mode: 'before-import',
      label: `清理导入时间早于 ${cutoff} 的明细`,
      whereSql: 'created_at < ?',
      args: [cutoff],
      cutoff,
      needsCreatedIndex: true,
    };
  }

  // ---- 模式 A：按业务日期 ----
  let cutoff = null;
  let label = '';
  if (o.before) {
    cutoff = String(o.before).slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(cutoff)) throw new Error('before 需为 YYYY-MM-DD');
    label = `清理业务日期早于 ${cutoff} 的明细`;
  } else if (o.years) {
    const y = Number(o.years);
    cutoff = shiftBack({ years: y });
    label = `保留最近 ${y} 年（业务日期早于 ${cutoff} 的明细将被清理）`;
  } else if (o.months) {
    const m = Number(o.months);
    cutoff = shiftBack({ months: m });
    label = `保留最近 ${m} 个月（业务日期早于 ${cutoff} 的明细将被清理）`;
  } else {
    throw new Error('必须指定清理口径：months / years / before / keepBatches / beforeImport');
  }

  // 默认排除 'NA' 这类非法日期（它们是「日期缺失」而非「日期很旧」）。
  // ★ 注意 SQLite 的 BINARY 排序：'NA' 的 'N'(78) > '2'(50)，所以 'NA' > '2026-xx-xx'，
  //   单纯 `order_date < ?` **永远匹配不到 NA 行**。必须显式加 OR 非法日期条件。
  const dateCond = o.includeInvalidDate
    ? `(order_date < ? OR NOT (${VALID_DATE_SQL}))`
    : `order_date < ? AND ${VALID_DATE_SQL}`;
  return {
    mode: 'before-date',
    label,
    whereSql: dateCond,
    args: [cutoff],
    cutoff,
    includeInvalidDate: !!o.includeInvalidDate,
  };
}

// ---------------------------------------------------------------------------
// 2) 预览（dry-run）：只统计，不改任何数据
// ---------------------------------------------------------------------------
function preview(db, opts = {}) {
  const crit = resolveCriteria(db, opts);
  const path0 = dbPathOf(db);
  const fileSize = (() => { try { return fs.statSync(path0).size; } catch (e) { return 0; } })();

  const totalRows = db.prepare('SELECT COUNT(*) c FROM oih_rows').get().c;
  const totalBatches = db.prepare('SELECT COUNT(*) c FROM oih_batches').get().c;

  const willDelete = db.prepare(
    `SELECT COUNT(*) c FROM oih_rows WHERE ${crit.whereSql}`
  ).get(...crit.args).c;

  // 'NA' 等非法日期单独统计，避免用户困惑「为什么这些没被删」
  let invalidDateRows = 0;
  try {
    invalidDateRows = db.prepare(
      `SELECT COUNT(*) c FROM oih_rows WHERE NOT (${VALID_DATE_SQL})`
    ).get().c;
  } catch (e) { /* ignore */ }

  // 受影响批次（用于预估 rejects/dedup 清理量）
  let affectedBatches = [];
  if (crit.affectedBatchIds) {
    affectedBatches = crit.affectedBatchIds;
  } else {
    try {
      affectedBatches = db.prepare(
        `SELECT DISTINCT batch_id FROM oih_rows WHERE ${crit.whereSql}`
      ).all(...crit.args).map((r) => Number(r.batch_id));
    } catch (e) { /* ignore */ }
  }

  // 预估可回收空间：按「删除行数 / 总行数 × 当前库大小」粗算（含索引）
  const estFree = totalRows > 0 ? Math.round(fileSize * (willDelete / totalRows)) : 0;

  // 当前 freelist（VACUUM 至少能回收这部分 + 本次删除量）
  let freelistBytes = 0;
  try {
    const fl = db.prepare('PRAGMA freelist_count').get();
    const ps = db.prepare('PRAGMA page_size').get();
    const flc = fl ? (fl.freelist_count ?? Object.values(fl)[0]) : 0;
    const psz = ps ? (ps.page_size ?? Object.values(ps)[0]) : 0;
    freelistBytes = Number(flc) * Number(psz);
  } catch (e) { /* ignore */ }

  return {
    mode: crit.mode,
    label: crit.label,
    cutoff: crit.cutoff,
    whereSql: crit.whereSql,
    dbPath: path0,
    fileSizeBytes: fileSize,
    fileSizeMB: mb(fileSize),
    totalRows,
    totalBatches,
    willDeleteRows: willDelete,
    willKeepRows: totalRows - willDelete,
    affectedBatches: affectedBatches.length,
    affectedBatchIds: affectedBatches,
    invalidDateRows,
    includeInvalidDate: !!crit.includeInvalidDate,
    estReclaimBytes: estFree,
    estReclaimMB: mb(estFree),
    currentFreelistMB: mb(freelistBytes),
    needsCreatedIndex: !!crit.needsCreatedIndex,
  };
}

// ---------------------------------------------------------------------------
// 3) 批次行数快照（用于差分出 purged_rows）
// ---------------------------------------------------------------------------
function snapshotBatchCounts(db) {
  const map = new Map();
  try {
    for (const r of db.prepare('SELECT batch_id, COUNT(*) c FROM oih_rows GROUP BY batch_id').all()) {
      map.set(Number(r.batch_id), Number(r.c));
    }
  } catch (e) { /* ignore */ }
  return map;
}

// ---------------------------------------------------------------------------
// 4) 分块删除（异步，每轮之间让出事件循环）
// ---------------------------------------------------------------------------
/**
 * @param {object} db
 * @param {{whereSql:string, args:any[]}} crit
 * @param {{batchSize?:number, onProgress?:Function, shouldAbort?:Function}} [o]
 */
async function deleteChunked(db, crit, o = {}) {
  // 下限改为 1（不再强制 1000）：CLI 默认仍传 50000，生产行为不变；
  // 允许更小值是为了测试能验证「多轮分块 + 中断重跑」的真实路径。
  const batchSize = Math.max(1, Math.floor(o.batchSize || DEFAULT_BATCH_SIZE));
  const onProgress = typeof o.onProgress === 'function' ? o.onProgress : () => {};
  const shouldAbort = typeof o.shouldAbort === 'function' ? o.shouldAbort : () => false;

  const total = db.prepare(`SELECT COUNT(*) c FROM oih_rows WHERE ${crit.whereSql}`).get(...crit.args).c;
  let deleted = 0;
  let rounds = 0;

  const sql = `DELETE FROM oih_rows WHERE rowid IN (
      SELECT rowid FROM oih_rows WHERE ${crit.whereSql} LIMIT ?
    )`;

  onProgress({ phase: 'delete', deleted, total, rounds });

  while (true) {
    if (shouldAbort()) throw Object.assign(new Error('清理已被取消'), { code: 'ABORTED' });

    db.exec('BEGIN');
    let changes = 0;
    try {
      const r = db.prepare(sql).run(...crit.args, batchSize);
      changes = Number(r.changes) || 0;
      db.exec('COMMIT');
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch (e2) { /* ignore */ }
      throw e;
    }

    deleted += changes;
    rounds++;
    onProgress({ phase: 'delete', deleted, total, rounds });

    if (changes < batchSize) break;
    if (total > 0 && deleted >= total) break;
    if (rounds > 100000) break;              // 防御性上限
    // 让出事件循环：HTTP 场景下保持接口可响应；CLI 场景下几乎无成本
    await new Promise((r) => setImmediate(r));
  }

  return { deleted, rounds, total };
}

// ---------------------------------------------------------------------------
// 5) 清理附属表（整批已清空的批次 → 顺带删 rejects/dedup）
// ---------------------------------------------------------------------------
function purgeSideTables(db, batchIds) {
  const out = { rejects: 0, dedup: 0 };
  if (!batchIds || !batchIds.length) return out;

  // 只处理「现在已没有任何明细行」的批次
  const ph = batchIds.map(() => '?').join(',');
  const emptyBatchIds = db.prepare(
    `SELECT b.batch_id FROM oih_batches b
      WHERE b.batch_id IN (${ph})
        AND NOT EXISTS (SELECT 1 FROM oih_rows r WHERE r.batch_id = b.batch_id)`
  ).all(...batchIds).map((r) => Number(r.batch_id));

  if (!emptyBatchIds.length) return out;

  const ph2 = emptyBatchIds.map(() => '?').join(',');
  db.exec('BEGIN');
  try {
    if (tableExists(db, 'oih_rejects')) {
      out.rejects = Number(db.prepare(`DELETE FROM oih_rejects WHERE batch_id IN (${ph2})`).run(...emptyBatchIds).changes) || 0;
    }
    if (tableExists(db, 'oih_dedup')) {
      out.dedup = Number(db.prepare(`DELETE FROM oih_dedup WHERE batch_id IN (${ph2})`).run(...emptyBatchIds).changes) || 0;
    }
    db.exec('COMMIT');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch (e2) { /* ignore */ }
    throw e;
  }
  return out;
}

// ---------------------------------------------------------------------------
// 6) 标记批次已清理（保留原 inserted_rows，另记 purged_rows / purged_at）
// ---------------------------------------------------------------------------
function markPurged(db, beforeCounts, changedBatchIds) {
  const now = new Date();
  const ts = now.getFullYear() + '-' + pad(now.getMonth() + 1) + '-' + pad(now.getDate()) +
    ' ' + pad(now.getHours()) + ':' + pad(now.getMinutes()) + ':' + pad(now.getSeconds());

  const afterCounts = snapshotBatchCounts(db);
  let marked = 0;
  db.exec('BEGIN');
  try {
    const upd = db.prepare(
      `UPDATE oih_batches
          SET purged_rows = COALESCE(purged_rows, 0) + ?,
              purged_at   = ?
        WHERE batch_id = ?`
    );
    for (const bid of changedBatchIds) {
      const b = beforeCounts.get(bid) || 0;
      const a = afterCounts.get(bid) || 0;
      const diff = b - a;
      if (diff > 0) {
        upd.run(diff, ts, bid);
        marked++;
      }
    }
    db.exec('COMMIT');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch (e2) { /* ignore */ }
    throw e;
  }
  return { marked, at: ts };
}

// ---------------------------------------------------------------------------
// 7) created_at 索引（按需创建；242 万行实测 1.6 秒、+65MB）
// ---------------------------------------------------------------------------
function ensureCreatedIndex(db, { onStatus } = {}) {
  const has = db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type='index' AND name='idx_oih_created'"
  ).get();
  if (has) return { created: false, ms: 0 };

  if (typeof onStatus === 'function') onStatus({ phase: 'index', message: '正在为 created_at 建索引（大表约需数秒）' });
  const t0 = Date.now();
  db.exec('CREATE INDEX IF NOT EXISTS idx_oih_created ON oih_rows(created_at)');
  const ms = Date.now() - t0;
  if (typeof onStatus === 'function') onStatus({ phase: 'index', message: `索引已创建，用时 ${ms}ms` });
  return { created: true, ms };
}

// ---------------------------------------------------------------------------
// 8) 清看板缓存
// ---------------------------------------------------------------------------
function clearDashCache(db) {
  let n = 0;
  try {
    if (tableExists(db, 'oih_dash_cache')) {
      n = Number(db.prepare('DELETE FROM oih_dash_cache').run().changes) || 0;
    }
  } catch (e) { /* ignore */ }
  return n;
}

// ---------------------------------------------------------------------------
// 9) VACUUM（独立子进程 + 磁盘前置检查 + 超时/崩溃兜底）
// ---------------------------------------------------------------------------
function checkDiskSpace(dbPath) {
  let free = null;
  try {
    if (typeof fs.statfsSync === 'function') {
      const st = fs.statfsSync(path.dirname(dbPath));
      free = Number(st.bavail) * Number(st.bsize);
    }
  } catch (e) { /* 平台不支持则跳过检查 */ }

  let dbSize = 0;
  try { dbSize = fs.statSync(dbPath).size; } catch (e) { /* ignore */ }

  const need = dbSize * VACUUM_DISK_FACTOR + VACUUM_DISK_MARGIN;
  return {
    freeBytes: free,
    freeMB: free == null ? null : mb(free),
    dbSizeMB: mb(dbSize),
    requiredMB: mb(need),
    ok: free == null ? true : free >= need,   // 拿不到就放行，交给 VACUUM 自己报错
    checked: free != null,
  };
}

/**
 * 在独立子进程里执行 VACUUM。返回 Promise，resolve 为 { ok, ms, sizeBefore, sizeAfter, ... }。
 * 子进程崩溃/超时只会 reject，库本身安全（实测 SIGKILL 后 integrity_check=ok）。
 */
function runVacuum(dbPath, opts = {}) {
  const timeoutMs = opts.timeoutMs || VACUUM_TIMEOUT_MS;
  const worker = opts.workerScript || path.join(__dirname, '..', '..', 'scripts', 'vacuum-worker.js');
  const onStatus = typeof opts.onStatus === 'function' ? opts.onStatus : () => {};

  const disk = checkDiskSpace(dbPath);
  if (!disk.ok) {
    const err = new Error(
      `磁盘可用空间不足，已中止 VACUUM（可用 ${disk.freeMB}MB，需要约 ${disk.requiredMB}MB）。` +
      '请先清理空间再重试。'
    );
    err.code = 'DISK_FULL';
    return Promise.reject(err);
  }

  if (!fs.existsSync(worker)) {
    return Promise.reject(new Error('找不到 vacuum-worker.js：' + worker));
  }

  let sizeBefore = 0;
  try { sizeBefore = fs.statSync(dbPath).size; } catch (e) { /* ignore */ }

  onStatus({ phase: 'vacuum', message: 'VACUUM 进行中（独立进程）' });

  return new Promise((resolve, reject) => {
    let settled = false;
    const t0 = Date.now();

    const child = spawn(process.execPath, [worker, dbPath], {
      cwd: path.dirname(worker),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });

    let stdout = '';
    let stderr = '';
    if (child.stdout) child.stdout.on('data', (d) => { stdout += d.toString(); });
    if (child.stderr) child.stderr.on('data', (d) => { stderr += d.toString(); });

    const timer = setTimeout(() => {
      if (settled) return;
      try { child.kill('SIGKILL'); } catch (e) { /* ignore */ }
      settled = true;
      const err = new Error(`VACUUM 超时（>${Math.round(timeoutMs / 1000)}s），已终止子进程。数据库未被破坏，可稍后重试。`);
      err.code = 'VACUUM_TIMEOUT';
      reject(err);
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();

    child.on('error', (e) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error('无法启动 VACUUM 子进程：' + e.message));
    });

    child.on('exit', (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);

      let sizeAfter = sizeBefore;
      try { sizeAfter = fs.statSync(dbPath).size; } catch (e) { /* ignore */ }

      // 子进程输出里约定的成功标记（见 scripts/vacuum-worker.js）
      const success = code === 0 && /VACUUM_OK/.test(stdout);

      if (!success) {
        const detail = (stderr || stdout || '').trim().split('\n').slice(-4).join(' | ');
        const err = new Error(
          `VACUUM 子进程异常退出（code=${code}, signal=${signal || 'none'}）。` +
          (detail ? '输出：' + detail : '') +
          ' —— 数据库本身未被破坏（SQLite 事务保证），可直接重试。'
        );
        err.code = 'VACUUM_CHILD_FAILED';
        err.stdout = stdout;
        err.stderr = stderr;
        return reject(err);
      }

      resolve({
        ok: true,
        ms: Date.now() - t0,
        sizeBeforeBytes: sizeBefore,
        sizeAfterBytes: sizeAfter,
        sizeBeforeMB: mb(sizeBefore),
        sizeAfterMB: mb(sizeAfter),
        reclaimedBytes: Math.max(0, sizeBefore - sizeAfter),
        reclaimedMB: mb(Math.max(0, sizeBefore - sizeAfter)),
        disk,
      });
    });
  });
}

// ---------------------------------------------------------------------------
// 10) 一键流程：预览 → 备份 → 删 → 标记 → 清缓存（VACUUM 由调用方决定）
// ---------------------------------------------------------------------------
/**
 * @param {object} db
 * @param {object} opts resolveCriteria 的参数 + {
 *   batchSize, onProgress, shouldAbort, backupFn, skipBackup
 * }
 */
async function purge(db, opts = {}) {
  const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : () => {};
  const crit = resolveCriteria(db, opts);
  const dbPath = dbPathOf(db);

  // 0) 并发保护：有流式导入进行中时拒绝
  try {
    const streaming = db.prepare(
      "SELECT batch_id FROM oih_batches WHERE status IN ('streaming','processing') LIMIT 1"
    ).get();
    if (streaming) {
      const e = new Error('当前有导入任务正在进行（batch#' + streaming.batch_id + '），请等待结束后再清理。');
      e.code = 'IMPORT_IN_PROGRESS';
      throw e;
    }
  } catch (e) {
    if (e.code === 'IMPORT_IN_PROGRESS') throw e;
    /* 表结构异常则忽略 */
  }

  onProgress({ phase: 'prepare', message: '统计待清理数据…' });
  const before = preview(db, opts);
  if (before.willDeleteRows === 0) {
    return {
      ok: true, noop: true,
      message: '没有符合条件的数据需要清理',
      preview: before,
    };
  }

  // 1) created_at 索引（仅模式 C 需要）
  let indexInfo = { created: false, ms: 0 };
  if (crit.needsCreatedIndex) {
    indexInfo = ensureCreatedIndex(db, { onStatus: onProgress });
  }

  // 2) 整库备份（可回滚）
  let backupPath = null;
  if (!opts.skipBackup && typeof opts.backupFn === 'function') {
    onProgress({ phase: 'backup', message: '正在做整库备份（可回滚）…' });
    backupPath = opts.backupFn(dbPath);
    onProgress({ phase: 'backup', message: '备份完成：' + backupPath, backupPath });
  }

  // 3) 快照批次行数（用于差分 purged_rows）
  const beforeCounts = snapshotBatchCounts(db);

  // 4) 分块删除
  const del = await deleteChunked(db, crit, {
    batchSize: opts.batchSize,
    onProgress,
    shouldAbort: opts.shouldAbort,
  });

  // 5) 找出真正发生变化的批次
  const afterCounts = snapshotBatchCounts(db);
  const changed = [];
  for (const [bid, b] of beforeCounts) {
    const a = afterCounts.get(bid) || 0;
    if (a < b) changed.push(bid);
  }
  // 如果某批次被整批删光，它会从 afterCounts 里消失，也需计入
  for (const bid of beforeCounts.keys()) {
    if (!afterCounts.has(bid) && (beforeCounts.get(bid) || 0) > 0 && !changed.includes(bid)) changed.push(bid);
  }

  // 6) 附属表
  onProgress({ phase: 'side-tables', message: '清理异常明细与去重键…' });
  const side = purgeSideTables(db, changed);

  // 7) 标记批次
  const marked = markPurged(db, beforeCounts, changed);

  // 8) 清看板缓存
  const cacheCleared = clearDashCache(db);

  const after = preview(db, opts);

  return {
    ok: true,
    noop: false,
    mode: crit.mode,
    label: crit.label,
    cutoff: crit.cutoff,
    deletedRows: del.deleted,
    rounds: del.rounds,
    changedBatches: changed.length,
    purgedRejects: side.rejects,
    purgedDedup: side.dedup,
    markedBatches: marked.marked,
    purgedAt: marked.at,
    dashCacheCleared: cacheCleared,
    backupPath,
    indexInfo,
    before,
    after,
  };
}

module.exports = {
  DEFAULT_BATCH_SIZE,
  VACUUM_TIMEOUT_MS,
  VALID_DATE_SQL,
  todayYMD,
  shiftBack,
  resolveCriteria,
  preview,
  purge,
  deleteChunked,
  purgeSideTables,
  markPurged,
  snapshotBatchCounts,
  ensureCreatedIndex,
  clearDashCache,
  checkDiskSpace,
  runVacuum,
  dbPathOf,
  mb,
};
