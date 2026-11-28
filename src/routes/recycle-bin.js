// ============================================================================
//  回收站 API（2026-11-26）
//  ----------------------------------------------------------------------------
//  GET    /api/recycle-bin/list          列表（按角色隔离：超管/管理员看全部，其他非只读角色只看自己删的）
//  GET    /api/recycle-bin/stats         统计（总数 / 即将过期数 / 按模块分布）
//  POST   /api/recycle-bin/:id/restore   恢复原数据
//  DELETE /api/recycle-bin/:id           彻底删除快照（永久清理）
//
//  鉴权：所有请求需登录 + recycle_bin 菜单权限；只读角色仅可查看，写操作叠加 readonlyGate。
//  与其他菜单一致：超级管理员短路所有 gate；管理员默认全量授权，其他非只读角色
//  由 seed.js 补授权，但这里按 deleted_by 做行级隔离。
// ============================================================================
const express = require('express');
const router = express.Router();
const db = require('../db');
const { auth } = require('../middleware/auth');
const { menuGate, readonlyGate } = require('../middleware/rbac');
const svc = require('../services/recycleService');
const auditLog = require('../services/auditLog');
const { sendServerError } = require('../utils/errorResponse');

router.use(auth);
router.use(menuGate('recycle_bin'));

// 列表查询范围：超管/admin 看全部；其他角色只看自己删除的
function scopeOf(req) {
  const u = req.user || {};
  if (u.role_code === 'super_admin' || u.role_code === 'admin') return { sql: '1=1', params: [] };
  return { sql: 'deleted_by=?', params: [u.user_id] };
}

const PUBLIC_FIELDS = `id, module, table_name, record_id, label, delete_mode,
  deleted_by, deleted_by_name, deleted_at, expires_at, restored_at`;

function parseMeta(text) {
  try { return JSON.parse(text || '{}'); } catch (_) { return {}; }
}

router.get('/list', (req, res) => {
  try {
    const scope = scopeOf(req);
    const module = String((req.query && req.query.module) || '').slice(0, 60);
    const includeRestored = String((req.query && req.query.includeRestored) || '') === '1';
    const clauses = [scope.sql];
    const params = scope.params.slice();
    if (module) { clauses.push('module=?'); params.push(module); }
    if (!includeRestored) clauses.push('restored_at IS NULL');
    const where = clauses.length ? 'WHERE ' + clauses.join(' AND ') : '';
    const rows = db.prepare(`
      SELECT ${PUBLIC_FIELDS}, meta FROM recycle_bin ${where}
      ORDER BY (expires_at < datetime('now','localtime')) ASC, deleted_at DESC, id DESC
    `).all(...params).map((r) => {
      const meta = parseMeta(r.meta);
      return {
        id: r.id, module: r.module, tableName: r.table_name, recordId: r.record_id,
        label: r.label, deleteMode: r.delete_mode, deletedBy: r.deleted_by_name,
        deletedAt: r.deleted_at, expiresAt: r.expires_at, restoredAt: r.restored_at,
        note: meta.note || '',
      };
    });
    res.json({ ok: true, list: rows, retentionDays: svc.RETENTION_DAYS });
  } catch (e) { sendServerError(res, e); }
});

router.get('/stats', (req, res) => {
  try {
    const scope = scopeOf(req);
    const where = scope.sql === '1=1' ? '' : 'WHERE ' + scope.sql;
    const p = scope.params;
    const total = db.prepare(`SELECT COUNT(*) c FROM recycle_bin ${where}`).get(...p).c;
    const active = db.prepare(`SELECT COUNT(*) c FROM recycle_bin ${where}${where ? ' AND' : ' WHERE'} restored_at IS NULL`).get(...p).c;
    const expiring = db.prepare(`SELECT COUNT(*) c FROM recycle_bin ${where}${where ? ' AND' : ' WHERE'} restored_at IS NULL AND expires_at < datetime('now','localtime','+3 days')`).get(...p).c;
    const byModule = db.prepare(`SELECT module, COUNT(*) c FROM recycle_bin ${where}${where ? ' AND' : ' WHERE'} restored_at IS NULL GROUP BY module ORDER BY c DESC`).all(...p);
    res.json({ ok: true, total, active, expiringSoon: expiring, byModule, retentionDays: svc.RETENTION_DAYS });
  } catch (e) { sendServerError(res, e); }
});

// 恢复：按 delete_mode 走软还原或整行重插
router.post('/:id/restore', readonlyGate, (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isFinite(id) || id <= 0) return res.status(400).json({ error: '非法回收站记录 id' });
    const scope = scopeOf(req);
    const row = db.prepare(`SELECT id FROM recycle_bin WHERE id=? AND ${scope.sql}`).get(id, ...scope.params);
    if (!row) return res.status(404).json({ error: '回收站记录不存在或无权操作' });
    const result = svc.restore(id);
    if (!result.ok) return res.status(result.code || 500).json({ error: result.error });
    auditLog.writeLog(req, {
      table: 'recycle_bin', module: '回收站', action: 'restore', targetId: id,
      content: { restoredTables: result.restoredTables, soft: result.soft },
    });
    res.json({ ok: true, ...result });
  } catch (e) { sendServerError(res, e); }
});

// 彻底删除（永久清理该快照）
router.delete('/:id', readonlyGate, (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isFinite(id) || id <= 0) return res.status(400).json({ error: '非法回收站记录 id' });
    const scope = scopeOf(req);
    const row = db.prepare(`SELECT id FROM recycle_bin WHERE id=? AND ${scope.sql}`).get(id, ...scope.params);
    if (!row) return res.status(404).json({ error: '回收站记录不存在或无权操作' });
    if (!svc.purge(id)) return res.status(404).json({ error: '回收站记录不存在' });
    auditLog.writeLog(req, {
      table: 'recycle_bin', module: '回收站', action: 'force_delete', targetId: id,
      content: {},
    });
    res.json({ ok: true });
  } catch (e) { sendServerError(res, e); }
});

module.exports = router;
