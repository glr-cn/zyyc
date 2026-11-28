// ============================================================================
// label-templates.js · 标签设计模板存取 API（2026-11-26）
// ----------------------------------------------------------------------------
// 供「快捷工具 → 条码设计」内嵌的 qrlayout 设计器使用：把设计好的布局 JSON
// 存到 SQLite，刷新/下次进入可继续调用（对应最初 7 条需求的第 3、4 条）。
//
//   GET    /api/label-templates              列表（id,name,updated_at）
//   GET    /api/label-templates/:id          单个完整布局
//   POST   /api/label-templates              新建 {name, layout}
//   PUT    /api/label-templates/:id          改名/改布局 {name?, layout?}
//   DELETE /api/label-templates/:id          删除
//
// 鉴权：所有请求需登录（auth）；读写都要求 tool_barcode 菜单权限（menuGate），
// 与「谁看得见条码设计菜单，谁能存模板」保持一致；写操作再叠加 readonlyGate。
// 表结构在模块加载时 CREATE TABLE IF NOT EXISTS 自举，无需改 schema.sql。
// ============================================================================
const express = require('express');
const router = express.Router();
const db = require('../db');
const { auth } = require('../middleware/auth');
const { menuGate, readonlyGate } = require('../middleware/rbac');
const auditLog = require('../services/auditLog');
const { sendServerError } = require('../utils/errorResponse');

// --- 自举建表（幂等；schema.sql 不需要改动）---
db.exec(`
  CREATE TABLE IF NOT EXISTS label_templates (
    id          TEXT PRIMARY KEY,
    name        TEXT NOT NULL,
    layout_json TEXT NOT NULL,
    created_by  TEXT,
    created_at  TEXT NOT NULL DEFAULT (datetime('now','localtime')),
    updated_at  TEXT NOT NULL DEFAULT (datetime('now','localtime'))
  );
`);

router.use(auth);
router.use(menuGate('tool_barcode'));

const LIST_SQL = 'SELECT id, name, created_by, created_at, updated_at FROM label_templates ORDER BY updated_at DESC, id DESC';
const asText = (v) => (v == null ? '' : String(v));

function fail(res, e) {
  if (e && /UNIQUE constraint|FOREIGN KEY/i.test(e.message || '')) {
    return res.status(400).json({ error: '数据冲突，请重试' });
  }
  return sendServerError(res, e);
}

// 列表
router.get('/', (req, res) => {
  try {
    res.json({ ok: true, list: db.prepare(LIST_SQL).all() });
  } catch (e) { fail(res, e); }
});

// 单个完整布局
router.get('/:id', (req, res) => {
  try {
    const row = db.prepare('SELECT * FROM label_templates WHERE id=?').get(req.params.id);
    if (!row) return res.status(404).json({ error: '模板不存在' });
    res.json({ ok: true, template: row });
  } catch (e) { fail(res, e); }
});

// 新建
router.post('/', readonlyGate, (req, res) => {
  try {
    const name = asText(req.body && req.body.name).trim() || '未命名标签';
    const layout = req.body && req.body.layout;
    if (!layout || typeof layout !== 'object') {
      return res.status(400).json({ error: '缺少布局数据 layout' });
    }
    const id = (globalThis.crypto && crypto.randomUUID)
      ? crypto.randomUUID()
      : ('tpl_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8));
    const user = req.user || {};
    db.prepare(`INSERT INTO label_templates (id, name, layout_json, created_by, created_at, updated_at)
                VALUES (?,?,?,?,datetime('now','localtime'),datetime('now','localtime'))`)
      .run(id, name.slice(0, 100), JSON.stringify(layout), user.username || user.user_id || null);
    auditLog.writeLog(req, { table: 'label_templates', action: 'create', targetId: id, content: { name } });
    res.status(201).json({ ok: true, id });
  } catch (e) { fail(res, e); }
});

// 改（名称/布局，可只改其一）
router.put('/:id', readonlyGate, (req, res) => {
  try {
    const row = db.prepare('SELECT * FROM label_templates WHERE id=?').get(req.params.id);
    if (!row) return res.status(404).json({ error: '模板不存在' });
    const name = req.body && req.body.name != null ? asText(req.body.name).trim().slice(0, 100) : row.name;
    let layoutJson = row.layout_json;
    if (req.body && req.body.layout && typeof req.body.layout === 'object') {
      layoutJson = JSON.stringify(req.body.layout);
    }
    db.prepare('UPDATE label_templates SET name=?, layout_json=?, updated_at=datetime(\'now\',\'localtime\') WHERE id=?')
      .run(name || row.name, layoutJson, req.params.id);
    auditLog.writeLog(req, { table: 'label_templates', action: 'update', targetId: req.params.id, content: { name } });
    res.json({ ok: true });
  } catch (e) { fail(res, e); }
});

// 删除
router.delete('/:id', readonlyGate, (req, res) => {
  try {
    const old = db.prepare('SELECT * FROM label_templates WHERE id=?').get(req.params.id);
    if (!old) return res.status(404).json({ error: '模板不存在' });
    // ★ 回收站留档：先快照再删除（old 已是完整行，直接复用）
    require('../services/recycleService').archiveRows({
      req, module: '条码设计', table: 'label_templates', recordId: req.params.id,
      label: old.name || String(req.params.id),
      tables: [{ table: 'label_templates', pk: 'id', rows: [old] }],
      note: '删除标签模板',
    });
    const info = db.prepare('DELETE FROM label_templates WHERE id=?').run(req.params.id);
    if (!info.changes) return res.status(404).json({ error: '模板不存在' });
    auditLog.writeLog(req, { table: 'label_templates', action: 'delete', targetId: req.params.id, content: {} });
    res.json({ ok: true });
  } catch (e) { fail(res, e); }
});

module.exports = router;
