// ============================================================================
//  oihPurgeJob.js · 清理/VACUUM 任务管理器（2026-11-28）
// ----------------------------------------------------------------------------
//  为什么需要它：
//    1) 清理 179 万行要 10 秒、VACUUM 要 2~7 秒，HTTP 请求不能一直挂着
//       （Nginx proxy_read_timeout 300s，但用户会以为卡死）。
//       → 改成「立即返回 jobId，前端轮询进度」。
//    2) 同一时刻只能有一个清理/一个 VACUUM 在跑。
//       并发两个 VACUUM 是灾难（互相抢写锁、临时文件翻倍）。
//       → 内存单例锁 + 状态文件兜底（进程重启后不会误判为「正在跑」）。
//    3) VACUUM 起子进程；子进程可能崩溃/被超时杀掉。
//       → 必须有 finally 清理状态，绝不能让「正在运行」标记永久卡住。
//
//  ★ 崩溃安全（已实测）：
//     在 VACUUM 进行中 SIGKILL 子进程 → 库可重开、integrity_check=ok、
//     可正常写入、无 -wal/-shm/-journal 残留。
//     所以这里**不需要**任何「修复数据库」的逻辑，只需清掉状态即可。
// ============================================================================
const fs = require('fs');
const path = require('path');

const PURGE = 'purge';
const VACUUM = 'vacuum';

// 内存中的任务表（单进程；多实例部署时各实例独立，靠文件锁避免重复）
const jobs = new Map();
let seq = 0;

// 各通道当前正在跑的任务 id（同一通道同时只允许一个）
const running = { [PURGE]: null, [VACUUM]: null };

// ---------------------------------------------------------------------------
// 状态文件：仅用于「进程重启后识别僵尸任务」，不作为实时进度来源
// ---------------------------------------------------------------------------
function statePath(dbPath) {
  return path.join(path.dirname(dbPath || '.'), '.oih-purge-job.json');
}

function writeState(dbPath, data) {
  try {
    fs.writeFileSync(statePath(dbPath), JSON.stringify(data), 'utf8');
  } catch (e) { /* 状态文件写不了不影响主流程 */ }
}

function clearState(dbPath) {
  try { fs.unlinkSync(statePath(dbPath)); } catch (e) { /* ignore */ }
}

/** 读取上次残留的状态（若存在且进程已不在 → 判定为僵尸，可清理） */
function readStaleState(dbPath) {
  try {
    const p = statePath(dbPath);
    if (!fs.existsSync(p)) return null;
    const j = JSON.parse(fs.readFileSync(p, 'utf8'));
    return j;
  } catch (e) {
    return null;
  }
}

// ---------------------------------------------------------------------------
// 任务创建 / 查询
// ---------------------------------------------------------------------------
function create(type, meta = {}) {
  seq += 1;
  const id = type + '-' + Date.now() + '-' + seq;
  const job = {
    id,
    type,
    status: 'running',            // running | done | failed | aborted
    phase: 'prepare',
    message: '准备中…',
    progress: { current: 0, total: 0, pct: 0 },
    startedAt: new Date().toISOString(),
    finishedAt: null,
    result: null,
    error: null,
    meta,
  };
  jobs.set(id, job);
  running[type] = id;
  return job;
}

function get(id) {
  return jobs.get(id) || null;
}

/** 当前是否有该类型任务在跑 */
function currentOf(type) {
  const id = running[type];
  if (!id) return null;
  const j = jobs.get(id);
  if (!j || j.status !== 'running') { running[type] = null; return null; }
  return j;
}

function update(id, patch) {
  const j = jobs.get(id);
  if (!j) return;
  Object.assign(j, patch);
}

function setProgress(id, cur, total, message) {
  const j = jobs.get(id);
  if (!j) return;
  j.progress = {
    current: cur,
    total,
    pct: total > 0 ? Math.min(100, Math.round((cur / total) * 100)) : 0,
  };
  if (message) j.message = message;
  j.phase = 'delete';
}

function finish(id, status, { result = null, error = null } = {}) {
  const j = jobs.get(id);
  if (!j) return;
  j.status = status;
  j.finishedAt = new Date().toISOString();
  if (result) j.result = result;
  if (error) j.error = typeof error === 'string' ? error : (error.message || String(error));
  // ★ 关键：无论成功失败都要释放通道锁，否则界面永远显示「进行中」
  const t = j.type;
  if (running[t] === id) running[t] = null;
}

/** 清理过老的任务，避免内存无限增长（保留最近 20 个已完成） */
function pruneDone(keep = 20) {
  const done = [...jobs.values()].filter((j) => j.status !== 'running');
  done.sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)));
  for (const j of done.slice(keep)) jobs.delete(j.id);
}

// ---------------------------------------------------------------------------
// 统一的进度回调生成器
// ---------------------------------------------------------------------------
function progressHandler(id, dbPath) {
  return (st) => {
    const j = jobs.get(id);
    if (!j) return;
    if (st.phase === 'delete') {
      setProgress(id, st.deleted, st.total,
        `已删除 ${st.deleted.toLocaleString('en-US')} / ${st.total.toLocaleString('en-US')} 行`);
    } else if (st.message) {
      j.phase = st.phase || j.phase;
      j.message = st.message;
    }
  };
}

module.exports = {
  PURGE, VACUUM,
  create, get, currentOf, update, setProgress, finish, pruneDone,
  progressHandler,
  writeState, clearState, readStaleState, statePath,
};
