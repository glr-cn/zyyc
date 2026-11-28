// ============================================================================
//  oihReclassifyJob.js · 手动重新归类任务锁（2026-11-28）
// ----------------------------------------------------------------------------
//  仿 oihStatsJob.js 的单例状态机，额外带进度字段：
//   · 单飞：同一时刻全局只允许一个「刷新订单分类」任务（含子进程任务）
//   · finally 释放：worker 崩溃 / 请求异常都会安全释放，界面不会卡「刷新中」
//   · 进度：{ processed, total, updated, pct } 由路由层在收到 worker 进度行时更新
// ============================================================================
'use strict';

let current = null;   // { id, startedAt, status, phase, message, progress, error, meta }

function isRunning() { return !!current && current.status === 'running'; }
function get() { return current; }

function begin(meta) {
  if (isRunning()) return null;
  current = {
    id: 'reclass-' + Date.now(),
    startedAt: new Date().toISOString(),
    status: 'running',
    phase: 'prepare',
    message: '准备中…',
    progress: { processed: 0, total: 0, updated: 0, pct: 0 },
    error: null,
    result: null,
    meta: meta || {},
  };
  return current;
}

function update(patch) {
  if (!current) return;
  Object.assign(current, patch);
}

function setProgress(processed, total, updated, message) {
  if (!current) return;
  current.phase = 'reclassify';
  current.progress = {
    processed: Number(processed) || 0,
    total: Number(total) || 0,
    updated: Number(updated) || 0,
    pct: total > 0 ? Math.min(100, Math.round((Number(processed) / Number(total)) * 100)) : 0,
  };
  if (message) current.message = message;
}

function finish(status, { result = null, error = null } = {}) {
  if (!current) return;
  current.status = status;                 // done | failed
  current.finishedAt = new Date().toISOString();
  if (result) current.result = result;
  if (error) current.error = typeof error === 'string' ? error : (error.message || String(error));
}

module.exports = { isRunning, get, begin, update, setProgress, finish };
