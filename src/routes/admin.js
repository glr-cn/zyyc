// ============================================================================
//  系统管理路由（仅超级管理员可访问）
//  ----------------------------------------------------------------------------
//  路由挂载点：/api/admin
//  所有子路由先过 roleGate('super_admin')，非超管返回 403 + 明确提示。
//  当前包含：菜单排序、业务数据清理、历史订单回填等超管工具
//  （原 customers.sort_order 手动迁移工具已于 2026-11-24 移除——一次性历史工具，数据已固化）
// ============================================================================
const express = require('express');
const router = express.Router();
const db = require('../db');
const { auth } = require('../middleware/auth');
const { roleGate } = require('../middleware/rbac');
const audit = require('../services/auditLog');
// ★ 修复 F15：数据清理接口遵守数据安全铁律——破坏前先整库备份
const { backupWholeDb } = require('../db/safety');

// 统一先做登录 + 角色拦截（超管才能进这个路由组）
router.use(auth);
router.use(roleGate('super_admin'));

const { sendServerError } = require('../utils/errorResponse');
// ★ 高危批量清空：任何人（含超管）须在请求体带 opPassword 才允许执行（前端弹窗只是体验层）
const { checkOpPasscode } = require('../services/opPasscode');

// ---------- 导出整库（部署前数据快照） ----------
// GET /api/admin/db-export
// 用 VACUUM INTO 生成一致性快照后以附件返回，供发布前备份线上数据。
//
// ★ 频率限制（2026-11-23 11/21 事件后）：
//   每 IP 每小时最多 10 次。每次下载约 1GB 整库，滥用会瞬间吃爆服务器带宽/流量，
//   之前 debug 时 97 次调用直接把 TraeSite 单日流量额度顶爆。
//   ★ 2026-11-23 加固：① IP 改用 req.ip（x-forwarded-for 可任意伪造，不采信）；
//   ② 限流 Map 每次写入时按窗口过滤并回写，过期 key 立即删除，杜绝无界增长。
const _dbExportHits = new Map(); // ip → [timestamp, ...]
const DB_EXPORT_WINDOW_MS = 3600_000; // 1 hour
const DB_EXPORT_MAX_PER_WINDOW = 10;

router.get('/db-export', (req, res) => {
  // --- 频率限制检查 ---
  // 不用 x-forwarded-for：客户端可任意伪造该头绕过限流；req.ip 仅在 server.js
  // 显式配置 trust proxy 时才按可信代理链解析，否则取真实 TCP 对等端。
  const ip = req.ip || req.socket.remoteAddress || 'unknown';
  const now = Date.now();
  const recent = (_dbExportHits.get(ip) || []).filter((t) => now - t < DB_EXPORT_WINDOW_MS);
  if (recent.length >= DB_EXPORT_MAX_PER_WINDOW) {
    const retryAfterSec = Math.ceil((recent[0] + DB_EXPORT_WINDOW_MS - now) / 1000);
    console.warn(`[db-export] ⚠️ 频率限制触发：ip=${ip} count=${recent.length}, retry-after=${retryAfterSec}s`);
    res.set('Retry-After', String(retryAfterSec));
    return res.status(429).json({
      ok: false,
      error: `导出过于频繁（最近 1h 已导出 ${recent.length} 次，上限 ${DB_EXPORT_MAX_PER_WINDOW}），请等待 ${retryAfterSec}s 后重试`,
    });
  }
  recent.push(now);
  _dbExportHits.set(ip, recent);
  // 每次写入顺带清理所有过期 key（避免 Map 无限增长；原逻辑只在 length===0 时删，永不触发）
  if (_dbExportHits.size > 1000) {
    for (const [k, v] of _dbExportHits) {
      const alive = v.filter((t) => now - t < DB_EXPORT_WINDOW_MS);
      if (alive.length) _dbExportHits.set(k, alive); else _dbExportHits.delete(k);
    }
  }

  const fs = require('fs');
  const os = require('os');
  const path = require('path');
  const tmp = path.join(os.tmpdir(), `erp-export-${Date.now()}-${process.pid}.db`);
  try {
    db._raw.exec(`VACUUM INTO '${tmp.replace(/'/g, "''")}'`);
    audit.writeLog(req, {
      table: 'system',
      module: '系统/权限',
      action: 'export',
      targetId: 'db_export',
      content: { op: 'db_export', operator: req.user && req.user.username, file: path.basename(tmp) },
    });
    res.download(tmp, 'erp.db', (err) => {
      try { fs.unlinkSync(tmp); } catch (_) {}
      if (err && !res.headersSent) res.status(500).end();
    });
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (_) {}
    sendServerError(res, e, { ok: false });
  }
});

// ============================================================
//  菜单排序（父级 + 子级 sort 批量调整）
// ============================================================

// ---------- GET /api/admin/menus/tree ----------
// 返回完整两级菜单树（含 sort 值），供排序管理页面使用
router.get('/menus/tree', (req, res) => {
  try {
    const all = db.prepare(
      'SELECT menu_id, menu_code, parent_id, menu_name, path, icon, group_name, sort, is_built, is_enabled FROM menus ORDER BY sort, menu_id'
    ).all();
    const byParent = new Map();
    for (const m of all) {
      const k = m.parent_id ?? '__root__';
      if (!byParent.has(k)) byParent.set(k, []);
      byParent.get(k).push(m);
    }
    const parents = (byParent.get('__root__') || []).map((p) => ({
      ...p,
      children: (byParent.get(p.menu_id) || []).sort((a, b) => a.sort - b.sort || a.menu_id - b.menu_id),
    }));
    res.json({ ok: true, data: parents });
  } catch (e) {
    sendServerError(res, e, { ok: false });
  }
});

// ---------- PUT /api/admin/menus/reorder ----------
// 批量更新菜单 sort 值。
// body 格式：{ items: [{ menu_id: number, sort: number }, ...] }
// 约束：menu_id 必须都存在于 menus 表；sort 为整数，负数允许。
router.put('/menus/reorder', (req, res) => {
  const { items } = req.body || {};
  if (!Array.isArray(items) || items.length === 0) {
    return res.status(400).json({ ok: false, error: 'items 数组不能为空' });
  }
  if (items.length > 1000) {
    return res.status(400).json({ ok: false, error: 'items 超过单次最大 1000 条' });
  }

  // 校验：所有 menu_id 必须存在；sort 必须是整数
  const validMap = new Map();
  const allIds = db.prepare('SELECT menu_id, menu_code, parent_id, sort FROM menus').all();
  const byId = new Map(allIds.map((r) => [r.menu_id, r]));
  for (const it of items) {
    if (!byId.has(it.menu_id)) {
      return res.status(400).json({ ok: false, error: `menu_id=${it.menu_id} 不存在` });
    }
    const sort = Number(it.sort);
    if (!Number.isFinite(sort) || !Number.isInteger(sort)) {
      return res.status(400).json({ ok: false, error: `menu_id=${it.menu_id} 的 sort 不是整数` });
    }
    validMap.set(it.menu_id, sort);
  }

  // 校验通过 → 事务更新
  const stmt = db.prepare('UPDATE menus SET sort=? WHERE menu_id=?');
  db.exec('BEGIN');
  try {
    const before = db.prepare('SELECT menu_id, menu_name, sort FROM menus WHERE menu_id IN (' + items.map(() => '?').join(',') + ')')
      .all(...items.map((i) => i.menu_id));
    for (const [mid, sort] of validMap) {
      stmt.run(sort, mid);
    }
    db.exec('COMMIT');

    // 审计日志：记录每个菜单的 sort 变更
    const after = db.prepare('SELECT menu_id, menu_name, sort FROM menus WHERE menu_id IN (' + items.map(() => '?').join(',') + ')')
      .all(...items.map((i) => i.menu_id));
    const changes = before.map((b) => {
      const a = after.find((x) => x.menu_id === b.menu_id);
      return { menu_id: b.menu_id, menu_name: b.menu_name, before: b.sort, after: a ? a.sort : b.sort };
    }).filter((c) => c.before !== c.after);

    audit.writeLog(req, {
      table: 'menus',
      module: '系统/权限',
      action: 'update',
      targetId: 'menu_reorder',
      content: {
        op: 'reorder_menus',
        operator: req.user.username,
        changedCount: changes.length,
        changes,
      },
    });

    res.json({
      ok: true,
      message: `菜单排序已保存，${changes.length} 项变更，${items.length - changes.length} 项无变化`,
      changedCount: changes.length,
    });
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch (_) {}
    sendServerError(res, e, { ok: false });
  }
});

// ---------- DELETE /api/admin/business-data ----------
// ⚠️ 批量删除业务数据（工时 + 客户 + 排序配置）。保留表结构 + 用户/角色/菜单。
// 仅限 super_admin，操作写审计日志。
// body: { confirm: 'YES' }
router.delete('/business-data', (req, res) => {
  // ★ 高危批量清空：口令校验优先于 confirm，任何人（含超管）都必须输入正确口令
  if (!checkOpPasscode((req.body || {}).opPassword)) {
    return res.status(403).json({ ok: false, error: '清空业务数据需要输入正确的确认口令' });
  }
  if ((req.body || {}).confirm !== 'YES') {
    return res.status(400).json({ ok: false, error: '必须传 { confirm: "YES" }' });
  }
  // ★ 修复 F15：清空前先整库备份 + 事务包裹（原来三条 DELETE 无备份无事务，中途失败留半套状态）
  const preDropBackup = backupWholeDb(db.DB_PATH);
  const before = {
    customers: db.prepare('SELECT COUNT(*) c FROM customers').get().c,
    work_hours: db.prepare('SELECT COUNT(*) c FROM work_hours').get().c,
    warehouse_sort_config: db.prepare('SELECT COUNT(*) c FROM warehouse_sort_config').get().c,
  };
  // ★ 回收站留档（仅摘要）：全表清空数据量不可控，不做逐行快照；整库备份路径随快照保存，
  //   tables 为空 → 恢复会提示需从 preDropBackup 整库备份恢复。
  require('../services/recycleService').archiveRows({
    req, module: '系统/数据清理', table: 'customers', recordId: 'business-data',
    label: '清空业务数据',
    tables: [],
    extras: { counts: before, preDropBackup, summaryOnly: true },
    note: '清空业务数据（全库已备份，快照仅保留摘要，请用 preDropBackup 恢复）',
  });
  db._raw.exec('BEGIN');
  try {
    db._raw.exec('DELETE FROM work_hours');
    db._raw.exec('DELETE FROM warehouse_sort_config');
    db._raw.exec('DELETE FROM customers');
    db._raw.exec('COMMIT');
  } catch (e) {
    try { db._raw.exec('ROLLBACK'); } catch (_) { /* ignore */ }
    return sendServerError(res, e, { ok: false, preDropBackup });
  }
  const after = {
    customers: db.prepare('SELECT COUNT(*) c FROM customers').get().c,
    work_hours: db.prepare('SELECT COUNT(*) c FROM work_hours').get().c,
  };
  // ★ 修复 M18：writeLog 只认 action/content，原 operation/details 被忽略 → 日志显示"历史未知操作"且无内容。
  audit.writeLog(req, { table: 'customers,work_hours', module: '系统/数据清理', action: 'delete', content: { before, after, preDropBackup } });
  res.json({ ok: true, before, after, preDropBackup });
});

// ---------- POST /api/admin/backfill-waybill ----------
// 历史订单「电子面单类型」定向回填（2026-11-20）
// 安全约束：只 UPDATE、绝不 INSERT；只填空值、绝不覆盖已有值；单次 ≤ 20000 条。
// body: { items: [{ orderNo, waybillType }] }
router.post('/backfill-waybill', (req, res) => {
  const items = Array.isArray((req.body || {}).items) ? req.body.items : null;
  if (!items) return res.status(400).json({ error: 'items 必须为数组' });
  if (!items.length) return res.json({ received: 0, updated: 0, skipped: 0 });
  if (items.length > 20000) return res.status(400).json({ error: '单次最多 20000 条，请分批提交' });

  let stmt;
  try {
    stmt = db.prepare(
      "UPDATE orders SET waybill_type=? WHERE order_no=? AND (waybill_type IS NULL OR TRIM(waybill_type)='')"
    );
  } catch (e) {
    return sendServerError(res, e);
  }

  let updated = 0, skipped = 0, invalid = 0;
  db.exec('BEGIN');
  try {
    for (const it of items) {
      const no = String((it && it.orderNo) || '').trim();
      const type = String((it && it.waybillType) || '').trim().slice(0, 40);
      if (!no || !type) { invalid++; continue; }
      const r = stmt.run(type, no);
      if (r.changes > 0) updated++; else skipped++;
    }
    db.exec('COMMIT');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch (_) { /* ignore */ }
    return sendServerError(res, e);
  }

  audit.writeLog(req, {
    table: 'orders', module: '系统管理', action: 'update',
    targetId: 'backfill_waybill',
    content: { op: 'backfill_waybill', received: items.length, updated, skipped, invalid },
  });
  res.json({ received: items.length, updated, skipped, invalid });
});

// ---------- DELETE /api/admin/imported-orders ----------
// ⚠️ 清空订单导入业务数据：orders 全表 + inventory_transactions 中挂在订单上的自动出库流水。
//    仅删有 order_id 关联的流水，历史遗留无关联流水不受影响；客户资料/表结构/用户权限全部保留。
//    （2026-11-20 发货时间修复配套：清掉日期错为导入当天的旧导入数据，供原文件重新导入）
// 仅限 super_admin，操作写审计日志。body: { confirm: 'YES' }
router.delete('/imported-orders', (req, res) => {
  // ★ 高危批量清空：口令校验优先于 confirm，任何人（含超管）都必须输入正确口令
  if (!checkOpPasscode((req.body || {}).opPassword)) {
    return res.status(403).json({ ok: false, error: '清空导入订单需要输入正确的确认口令' });
  }
  if ((req.body || {}).confirm !== 'YES') {
    return res.status(400).json({ ok: false, error: '必须传 { confirm: "YES" }' });
  }
  // ★ 修复 F15：清空订单前先整库备份
  const preDropBackup = backupWholeDb(db.DB_PATH);
  const before = {
    orders: db.prepare('SELECT COUNT(*) c FROM orders').get().c,
    inventory_transactions: db.prepare('SELECT COUNT(*) c FROM inventory_transactions').get().c,
  };
  // ★ 回收站留档（仅摘要）：全表清空数据量不可控，不做逐行快照；整库备份路径随快照保存，
  //   tables 为空 → 恢复会提示需从 preDropBackup 整库备份恢复。
  require('../services/recycleService').archiveRows({
    req, module: '系统/数据清理', table: 'orders', recordId: 'imported-orders',
    label: '清空导入订单',
    tables: [],
    extras: { counts: before, preDropBackup, summaryOnly: true },
    note: '清空导入订单（全库已备份，快照仅保留摘要，请用 preDropBackup 恢复）',
  });
  db._raw.exec('BEGIN');
  try {
    db._raw.exec('DELETE FROM inventory_transactions WHERE order_id IN (SELECT order_id FROM orders)');
    db._raw.exec('DELETE FROM orders');
    db._raw.exec('COMMIT');
  } catch (e) {
    try { db._raw.exec('ROLLBACK'); } catch (_) { /* ignore */ }
    return sendServerError(res, e, { ok: false, preDropBackup });
  }
  const after = {
    orders: db.prepare('SELECT COUNT(*) c FROM orders').get().c,
    inventory_transactions: db.prepare('SELECT COUNT(*) c FROM inventory_transactions').get().c,
  };
  // ★ 修复 M18：改 action/content（原 operation/details 被忽略，日志失真）。
  audit.writeLog(req, { table: 'orders,inventory_transactions', module: '系统/数据清理', action: 'delete', content: { before, after, preDropBackup } });
  res.json({ ok: true, before, after, preDropBackup });
});

// ---------- DELETE /api/admin/backups ----------
// ⚠️ 清空持久目录 backups/ 下所有快照文件。仅限 super_admin，需 confirm=YES。
router.delete('/backups', (req, res) => {
  const fs = require('fs');
  const path = require('path');
  // ★ 高危批量清空：口令校验优先于 confirm，任何人（含超管）都必须输入正确口令
  if (!checkOpPasscode((req.body || {}).opPassword)) {
    return res.status(403).json({ ok: false, error: '清空备份快照需要输入正确的确认口令' });
  }
  if ((req.body || {}).confirm !== 'YES') {
    return res.status(400).json({ ok: false, error: '必须传 { confirm: "YES" }' });
  }
  const bakDir = path.join(path.dirname(db.DB_PATH), 'backups');
  if (!fs.existsSync(bakDir)) {
    return res.json({ ok: true, cleared: 0, dir: bakDir, note: '目录不存在' });
  }
  // ★ 修复 F15：快照是空库自愈的唯一来源，绝不删光——按 mtime 保留最新 1 份有效快照。
  // ★ 2026-11-28：改为用 dbBackup 的统一命名识别（原 endsWith('.db') 漏掉 .db.gz，
  //   且会把 erp-vacuum-* 之类异形快照当作可删对象）。保留规则：最新 1 份「未压缩」.db
  //   —— 空库自愈（dbPath.listRestoreCandidates）只认 .db，压缩件不能作为恢复源。
  const { listSnapshots } = require('../services/dbBackup');
  const all = listSnapshots(bakDir);
  const anchor = all.find((s) => !s.gz) || null;
  const kept = anchor ? anchor.name : null;
  let cleared = 0;
  const keptSet = new Set(kept ? [kept] : []);
  for (const s of all) {
    if (keptSet.has(s.name)) continue;
    try { fs.unlinkSync(path.join(bakDir, s.name)); cleared++; } catch (e) { /* ignore */ }
  }
  // ★ 修复 M18：改 action/content（原 operation/details 被忽略，日志失真）。
  audit.writeLog(req, { table: 'backups', module: '系统/数据清理', action: 'delete', content: { cleared, dir: bakDir, kept } });
  res.json({ ok: true, cleared, dir: bakDir, kept, note: '已保留最新 1 份快照用于空库自愈' });
});

module.exports = router;