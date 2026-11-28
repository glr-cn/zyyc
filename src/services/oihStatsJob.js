// ============================================================================
//  oihStatsJob.js · 统计重建任务单例（2026-11-28）
// ----------------------------------------------------------------------------
//  比 oihPurgeJob 更轻：只需要「是否正在重建」+ 状态，不需要进度轮询细节。
//  · 单飞（single-flight）：同一时刻只允许一个重建任务
//  · finally 释放标志：崩溃/超时不会让界面永远显示「重建中」
// ============================================================================
'use strict';

let current = null;   // { id, startedAt, status }

function isRunning() { return !!current && current.status === 'running'; }
function get() { return current; }

function begin() {
  if (isRunning()) return null;
  current = { id: 'stats-' + Date.now(), startedAt: Date.now(), status: 'running', error: null };
  return current;
}

function finish(status, error) {
  if (!current) return;
  current.status = status;
  current.finishedAt = Date.now();
  if (error) current.error = typeof error === 'string' ? error : (error.message || String(error));
}

module.exports = { isRunning, get, begin, finish };
