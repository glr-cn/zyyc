// ============================================================================
// 海洋演义蟹卡 · 路由
// ============================================================================

const express = require('express');
const router = express.Router();
const db = require('../db');
const { auth } = require('../middleware/auth');
const { menuGate, readonlyGate } = require('../middleware/rbac');
const auditLog = require('../services/auditLog');
const { sendServerError } = require('../utils/errorResponse');
// ★ 高危删除/清空：任何人须在请求体带 opPassword 才允许执行（前端弹窗只是体验层）
const { checkOpPasscode } = require('../services/opPasscode');
const multer = require('multer');
const crabSvc = require('../services/crabCards');
const xlsx = require('xlsx');
const { escLike } = require('../utils/likeEscape');

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 20 * 1024 * 1024 } });

// ---------- 中间件 ----------
router.use(auth);
router.use(menuGate('ocean_crab'));
router.use(readonlyGate);

function opLog(req, action, target = '', detail = '') {
  // ★ 修复：auditLog 没有 write 方法，统一走 writeLog（内部 try/catch，审计失败不阻断业务）
  auditLog.writeLog(req, {
    table: 'crab_card',
    module: '蟹卡',
    action,
    targetId: target,
    content: { detail },
  });
}

// ============================================================================
// 库存管理
// ============================================================================

// GET /api/ocean-crab/inventory?product_code=xxx&status=available&page=1&pageSize=20&keyword=xxx&startDate=&endDate=
// ★ 分页：默认 pageSize=20，前端打开弹窗时只拉 20 条，翻页时再请求下一页，提升大库存加载速度
// 搜索 keyword 匹配卡号/货物代码/货物名称（后端做 LIKE，搜索范围覆盖全量数据）
// ★ 入库时间范围（2026-11-30）：startDate/endDate 为 YYYY-MM-DD，过滤 created_at
//   起始日 00:00:00、结束日 23:59:59；created_at 已是本地时间字符串，直接字符串比较即可
router.get('/inventory', menuGate('ocean_crab'), (req, res) => {
  try {
    const { product_code, status, keyword, startDate, endDate } = req.query;
    const page = Math.max(1, Number(req.query.page) || 1);
    const pageSize = Math.min(500, Math.max(1, Number(req.query.pageSize) || 20));
    const offset = (page - 1) * pageSize;

    let base = `FROM crab_card_inventory WHERE 1=1`;
    const params = [];
    if (product_code) { base += ' AND product_code=?'; params.push(product_code); }
    if (status) { base += ' AND status=?'; params.push(status); }
    if (keyword) {
      base += ' AND (card_no LIKE ? ESCAPE char(92) OR product_code LIKE ? ESCAPE char(92) OR product_name LIKE ? ESCAPE char(92))';
      const k = `%${escLike(keyword)}%`;
      params.push(k, k, k);
    }
    if (startDate) { base += ' AND created_at >= ?'; params.push(startDate + ' 00:00:00'); }
    if (endDate) { base += ' AND created_at <= ?'; params.push(endDate + ' 23:59:59'); }

    const { cnt } = db.prepare(`SELECT COUNT(*) AS cnt ${base}`).get(...params);
    const rows = db.prepare(
      `SELECT * ${base} ORDER BY id ASC LIMIT ? OFFSET ?`
    ).all(...params, pageSize, offset);

    res.json({ rows, total: cnt, page, pageSize });
  } catch (e) { sendServerError(res, e); }
});

// GET /api/ocean-crab/inventory/export?status=available&keyword=xxx
// ★ 按当前查询条件导出全量卡号（不受分页限制，一次拉全）
router.get('/inventory/export', menuGate('ocean_crab'), async (req, res) => {
  try {
    const { product_code, status, keyword, startDate, endDate } = req.query;
    let base = `FROM crab_card_inventory WHERE 1=1`;
    const params = [];
    if (product_code) { base += ' AND product_code=?'; params.push(product_code); }
    if (status && status !== 'all') { base += ' AND status=?'; params.push(status); }
    if (keyword) {
      base += ' AND (card_no LIKE ? ESCAPE char(92) OR product_code LIKE ? ESCAPE char(92) OR product_name LIKE ? ESCAPE char(92))';
      const k = `%${escLike(keyword)}%`;
      params.push(k, k, k);
    }
    if (startDate) { base += ' AND created_at >= ?'; params.push(startDate + ' 00:00:00'); }
    if (endDate) { base += ' AND created_at <= ?'; params.push(endDate + ' 23:59:59'); }
    const rows = db.prepare(
      `SELECT card_no, product_code, product_name, status, created_at ${base} ORDER BY id ASC`
    ).all(...params);

    // ★ 全单元格锁文本（numFmt='@' + String），卡号/货物代码等长数字不再被科学计数法
    const STATUS_LABEL = { available: '可用', assigned: '已分配', archived: '已归档' };
    const header = ['卡号（溯源码）', '货物代码', '货物名称', '状态', '入库时间'];
    const body = rows.map(r => [r.card_no, r.product_code, r.product_name, STATUS_LABEL[r.status] || r.status, r.created_at]);
    const buf = await crabSvc.buildTextSheetBuffer('卡号库存', header, body);

    const now = new Date();
    const p = (n) => String(n).padStart(2, '0');
    const fname = `蟹卡库存明细-${now.getFullYear()}${p(now.getMonth()+1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}.xlsx`;
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(fname)}"`);
    opLog(req, '导出库存明细', '', `条件 status=${status||'全部'} keyword=${keyword||''}，导出 ${rows.length} 条`);
    res.send(Buffer.from(buf));
  } catch (e) { sendServerError(res, e); }
});

// POST /api/ocean-crab/inventory/import — 导入卡号库存 Excel
router.post('/inventory/import', menuGate('ocean_crab'), upload.single('file'), (req, res) => {
  try {
    const buf = req.file?.buffer;
    if (!buf) return res.status(400).json({ error: '缺少文件' });
    const items = crabSvc.parseInventoryExcel(buf);

    db.exec('BEGIN');
    const ins = db.prepare(
      `INSERT OR IGNORE INTO crab_card_inventory (card_no, product_code, product_name) VALUES (?,?,?)`
    );
    let added = 0;
    let dup = 0;
    for (const it of items) {
      const r = ins.run(it.card_no, it.product_code, it.product_name);
      if (r.changes > 0) added++; else dup++;
    }
    db.exec('COMMIT');

    opLog(req, '导入库存', '', `新增${added}条，重复${dup}条`);
    res.json({ ok: true, total: items.length, added, dup });
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch {}
    sendServerError(res, e);
  }
});

// POST /api/ocean-crab/inventory/batch-delete — 批量删除（仅 available；body: { ids: [...] }）
router.post('/inventory/batch-delete', menuGate('ocean_crab'), (req, res) => {
  // ★ 高危批量删除：口令校验，前端弹窗只是体验层
  if (!checkOpPasscode((req.body || {}).opPassword)) {
    return res.status(403).json({ error: '批量删除卡号需要输入正确的确认口令' });
  }
  try {
    const ids = req.body?.ids;
    if (!Array.isArray(ids) || ids.length === 0) return res.status(400).json({ error: '请选择要删除的卡号' });
    const placeholders = ids.map(() => '?').join(',');
    // ★ 回收站留档：先快照将被删的 available 卡号，再删除（复用同一 placeholders）
    const picked = db.prepare(
      `SELECT * FROM crab_card_inventory WHERE status='available' AND id IN (${placeholders})`
    ).all(...ids);
    require('../services/recycleService').archiveRows({
      req, module: '蟹卡', table: 'crab_card_inventory', recordId: ids.join(','),
      label: `批量删除${ids.length}个卡号`,
      tables: [{ table: 'crab_card_inventory', pk: 'id', rows: picked }],
      note: `批量删除卡号（选中${ids.length}条，实际可删${picked.length}条）`,
    });
    // 只删 available 的，已分配/已归档的自动跳过
    const r = db.prepare(
      `DELETE FROM crab_card_inventory WHERE status='available' AND id IN (${placeholders})`
    ).run(...ids);
    opLog(req, '批量删除卡号', '', `选中${ids.length}条，实际删除${r.changes}条`);
    res.json({ ok: true, deleted: r.changes, skipped: ids.length - r.changes });
  } catch (e) { sendServerError(res, e); }
});

// GET /api/ocean-crab/inventory/summary — 库存汇总（按货物代码）
// ★ 盘盈盘亏（2026-11-30）：账面可用 = available 卡行数 + 盘盈合计 - 盘亏合计
//   盘盈/盘亏来自独立流水表 crab_card_adjustments，老 SKU 无记录 COALESCE→0
router.get('/inventory/summary', menuGate('ocean_crab'), (req, res) => {
  try {
    const rows = db.prepare(
      `SELECT inv.product_code, inv.product_name,
              COUNT(*) AS total,
              SUM(CASE WHEN inv.status='available' THEN 1 ELSE 0 END) AS available,
              SUM(CASE WHEN inv.status='assigned' THEN 1 ELSE 0 END) AS assigned,
              SUM(CASE WHEN inv.status='archived' THEN 1 ELSE 0 END) AS archived,
              COALESCE(adj.surplus, 0) AS surplus,
              COALESCE(adj.deficit, 0) AS deficit,
              SUM(CASE WHEN inv.status='available' THEN 1 ELSE 0 END)
                + COALESCE(adj.surplus, 0) - COALESCE(adj.deficit, 0) AS book_available
       FROM crab_card_inventory inv
       LEFT JOIN (
         SELECT product_code,
                SUM(CASE WHEN adjust_type='surplus' THEN qty ELSE 0 END) AS surplus,
                SUM(CASE WHEN adjust_type='deficit' THEN qty ELSE 0 END) AS deficit
         FROM crab_card_adjustments GROUP BY product_code
       ) adj ON adj.product_code = inv.product_code
       GROUP BY inv.product_code
       ORDER BY inv.product_code`
    ).all();
    res.json({ rows });
  } catch (e) { sendServerError(res, e); }
});

// GET /api/ocean-crab/adjustments?product_code=xxx — 查某 SKU 的盘盈盘亏流水（最近 100 条）
router.get('/adjustments', menuGate('ocean_crab'), (req, res) => {
  try {
    const { product_code } = req.query;
    let sql = 'SELECT * FROM crab_card_adjustments WHERE 1=1';
    const params = [];
    if (product_code) { sql += ' AND product_code=?'; params.push(product_code); }
    sql += ' ORDER BY id DESC LIMIT 100';
    const rows = db.prepare(sql).all(...params);
    res.json({ rows });
  } catch (e) { sendServerError(res, e); }
});

// POST /api/ocean-crab/adjustments — 提交盘盈/盘亏（纯账面记账，写独立流水表，不动实体卡行）
// body: { product_code, product_name, adjust_type:'surplus'|'deficit', qty, reason }
// ★ 2026-11-30 调整：移除操作口令校验（业务反馈繁琐）；防误触由前端随机验证码承担
router.post('/adjustments', menuGate('ocean_crab'), (req, res) => {
  try {
    const b = req.body || {};
    const product_code = String(b.product_code || '').trim();
    const product_name = String(b.product_name || '').trim();
    const adjust_type = String(b.adjust_type || '');
    const qty = Number(b.qty);
    const reason = String(b.reason || '').trim();
    if (!product_code) return res.status(400).json({ error: '缺少货物代码' });
    if (adjust_type !== 'surplus' && adjust_type !== 'deficit') {
      return res.status(400).json({ error: '调整类型只能是盘盈或盘亏' });
    }
    if (!Number.isInteger(qty) || qty <= 0) return res.status(400).json({ error: '数量必须为正整数' });
    if (!reason) return res.status(400).json({ error: '请填写调整原因' });
    // ★ 自定义原因为自由文本，限长防止超长脏数据（合法落库，无枚举限制）
    if (reason.length > 200) return res.status(400).json({ error: '调整原因不能超过 200 字' });

    // 盘亏不得大于当前账面可用（防止账面变负）
    const agg = db.prepare(
      `SELECT COALESCE(SUM(CASE WHEN status='available' THEN 1 ELSE 0 END),0)
             + COALESCE((SELECT SUM(CASE WHEN adjust_type='surplus' THEN qty ELSE -qty END)
                         FROM crab_card_adjustments WHERE product_code=?),0) AS book_available
       FROM crab_card_inventory WHERE product_code=?`
    ).get(product_code, product_code);
    const bookAvailable = agg ? agg.book_available : 0;
    if (adjust_type === 'deficit' && qty > bookAvailable) {
      return res.status(400).json({ error: `盘亏数量(${qty})不能大于当前账面可用(${bookAvailable})` });
    }

    db.prepare(
      `INSERT INTO crab_card_adjustments (product_code, product_name, adjust_type, qty, reason, operator, operator_id)
       VALUES (?,?,?,?,?,?,?)`
    ).run(product_code, product_name, adjust_type, qty, reason,
      req.user?.username || '', req.user?.user_id || null);

    opLog(req, adjust_type === 'surplus' ? '盘盈' : '盘亏', product_code,
      `${product_code} ${adjust_type==='surplus'?'+':'-'}${qty}，原因：${reason}，账面可用 ${bookAvailable}→${adjust_type==='surplus'?bookAvailable+qty:bookAvailable-qty}`);
    res.json({ ok: true, book_available: adjust_type === 'surplus' ? bookAvailable + qty : bookAvailable - qty });
  } catch (e) { sendServerError(res, e); }
});

// DELETE /api/ocean-crab/adjustments/:id — 撤销单条盘盈/盘亏流水
// ★ 删除后该 SKU 的账面可用自动重算（少一条盘盈则减、少一条盘亏则加）
router.delete('/adjustments/:id', menuGate('ocean_crab'), (req, res) => {
  try {
    const id = Number(req.params.id);
    const row = db.prepare('SELECT * FROM crab_card_adjustments WHERE id=?').get(id);
    if (!row) return res.status(404).json({ error: '流水不存在' });
    db.prepare('DELETE FROM crab_card_adjustments WHERE id=?').run(id);
    // 重算账面可用：available 卡行数 + 剩余盘盈 - 剩余盘亏
    const agg = db.prepare(
      `SELECT COALESCE(SUM(CASE WHEN status='available' THEN 1 ELSE 0 END),0)
             + COALESCE((SELECT SUM(CASE WHEN adjust_type='surplus' THEN qty ELSE -qty END)
                         FROM crab_card_adjustments WHERE product_code=?),0) AS book_available
       FROM crab_card_inventory WHERE product_code=?`
    ).get(row.product_code, row.product_code);
    opLog(req, '撤销盘盈盘亏', row.product_code,
      `撤销 ${row.adjust_type==='surplus'?'盘盈+':'盘亏-'}${row.qty}，原因：${row.reason}，账面可用=${agg ? agg.book_available : 0}`);
    res.json({ ok: true, book_available: agg ? agg.book_available : 0 });
  } catch (e) { sendServerError(res, e); }
});

// GET /api/ocean-crab/inventory/:id — 卡号详情（含关联订单的快递单号）
router.get('/inventory/:id', menuGate('ocean_crab'), (req, res) => {
  try {
    const id = Number(req.params.id);
    const row = db.prepare(
      `SELECT inv.*,
              o.id AS order_id, o.so_no, o.carrier, o.tracking_no, o.grid_order,
              o.product_code AS order_product_code, o.product_name AS order_product_name
       FROM crab_card_inventory inv
       LEFT JOIN crab_card_order_cards oc ON oc.inventory_id = inv.id
       LEFT JOIN crab_card_orders o ON o.id = oc.order_id
       WHERE inv.id=?`
    ).get(id);
    if (!row) return res.status(404).json({ error: '卡号不存在' });
    res.json({ row });
  } catch (e) { sendServerError(res, e); }
});

// PUT /api/ocean-crab/inventory/:id — 编辑卡号（仅 available 可编辑）
router.put('/inventory/:id', menuGate('ocean_crab'), (req, res) => {
  try {
    const id = Number(req.params.id);
    const row = db.prepare('SELECT * FROM crab_card_inventory WHERE id=?').get(id);
    if (!row) return res.status(404).json({ error: '卡号不存在' });
    if (row.status !== 'available') return res.status(400).json({ error: '已分配/已归档的卡号不能编辑' });
    const cardNo = String(req.body?.card_no ?? row.card_no).trim();
    const code = String(req.body?.product_code ?? row.product_code).trim();
    const name = String(req.body?.product_name ?? row.product_name).trim();
    if (!cardNo) return res.status(400).json({ error: '卡号不能为空' });
    // 唯一性校验（改卡号时）
    const dup = db.prepare('SELECT id FROM crab_card_inventory WHERE card_no=? AND id<>?').get(cardNo, id);
    if (dup) return res.status(400).json({ error: '卡号已存在' });
    db.prepare('UPDATE crab_card_inventory SET card_no=?, product_code=?, product_name=? WHERE id=?')
      .run(cardNo, code, name, id);
    opLog(req, '编辑卡号', String(id), `${row.card_no} -> ${cardNo}`);
    res.json({ ok: true });
  } catch (e) { sendServerError(res, e); }
});

// DELETE /api/ocean-crab/inventory/clear — 清空库存明细（body: { opPassword }）
// ★ 只清空 available 状态的卡号（未分配/未归档）；已分配/已归档的有外键关联，不允许删
// ★ 必须排在 DELETE /inventory/:id 之前，否则 Express 把 clear 当 :id 吃掉
router.delete('/inventory/clear', menuGate('ocean_crab'), (req, res) => {
  if (!checkOpPasscode((req.body || {}).opPassword)) {
    return res.status(403).json({ error: '清空库存需要输入正确的确认口令' });
  }
  try {
    const { cnt } = db.prepare(`SELECT COUNT(*) AS cnt FROM crab_card_inventory WHERE status='available'`).get();
    if (cnt === 0) return res.json({ ok: true, deleted: 0, msg: '暂无可清空的可用卡号' });

    // ★ 回收站留档：先快照所有 available 卡号，再删除（超大清空由服务自动截断并标记不可恢复）
    const picked = db.prepare(`SELECT * FROM crab_card_inventory WHERE status='available'`).all();
    require('../services/recycleService').archiveRows({
      req, module: '蟹卡', table: 'crab_card_inventory', recordId: 'clear',
      label: `清空库存(${cnt}条)`,
      tables: [{ table: 'crab_card_inventory', pk: 'id', rows: picked }],
      note: `清空可用卡号库存（${cnt}条）`,
    });
    const info = db.prepare(`DELETE FROM crab_card_inventory WHERE status='available'`).run();
    opLog(req, '清空库存', 'available', `删除${info.changes}条`);
    res.json({ ok: true, deleted: info.changes });
  } catch (e) { sendServerError(res, e); }
});

// DELETE /api/ocean-crab/inventory/:id — 删除单个卡号（仅 available 可删）
router.delete('/inventory/:id', menuGate('ocean_crab'), (req, res) => {
  // ★ 高危删除：口令校验，前端弹窗只是体验层
  if (!checkOpPasscode((req.body || {}).opPassword)) {
    return res.status(403).json({ error: '删除卡号需要输入正确的确认口令' });
  }
  try {
    const id = Number(req.params.id);
    const row = db.prepare('SELECT * FROM crab_card_inventory WHERE id=?').get(id);
    if (!row) return res.status(404).json({ error: '卡号不存在' });
    if (row.status !== 'available') return res.status(400).json({ error: '已分配/已归档的卡号不能删除' });
    // ★ 回收站留档：先快照再删除（row 已是完整行，直接复用）
    require('../services/recycleService').archiveRows({
      req, module: '蟹卡', table: 'crab_card_inventory', recordId: id,
      label: row.card_no || String(id),
      tables: [{ table: 'crab_card_inventory', pk: 'id', rows: [row] }],
      note: '删除单个卡号',
    });
    db.prepare('DELETE FROM crab_card_inventory WHERE id=?').run(id);
    opLog(req, '删除卡号', String(id), row.card_no);
    res.json({ ok: true });
  } catch (e) { sendServerError(res, e); }
});

// ============================================================================
// 订单（导入 Excel）
// ============================================================================

// GET /api/ocean-crab/orders?archived=0
router.get('/orders', menuGate('ocean_crab'), (req, res) => {
  const archived = req.query.archived;
  let sql = `SELECT o.*,
             (SELECT COUNT(*) FROM crab_card_order_cards oc WHERE oc.order_id=o.id) AS card_count
             FROM crab_card_orders o WHERE 1=1`;
  const params = [];
  if (archived != null) { sql += ' AND o.archived=?'; params.push(Number(archived)); }
  // ★ 按格子顺序排序：SO01/SO02/SO03 自然数排序；无格子顺序的老数据排在后面
  sql += ` ORDER BY
     CASE WHEN o.grid_order IS NULL OR o.grid_order='' THEN 1 ELSE 0 END ASC,
     LENGTH(o.grid_order) ASC,
     o.grid_order ASC,
     o.id ASC
   LIMIT 5000`;
  try {
    const rows = db.prepare(sql).all(...params);
    res.json({ rows });
  } catch (e) { sendServerError(res, e); }
});

// POST /api/ocean-crab/orders/import — 导入订单 Excel（so_no 重复自动跳过，与 workhours/transfer-notes 导入模型一致）
router.post('/orders/import', menuGate('ocean_crab'), upload.single('file'), (req, res) => {
  try {
    const buf = req.file?.buffer;
    if (!buf) return res.status(400).json({ error: '缺少文件' });
    const { orders, skippedSleeve } = crabSvc.parseOrderExcel(buf);

    if (!orders.length) {
      return res.json({ ok: true, imported: 0, skippedSleeve: skippedSleeve.length, skippedList: skippedSleeve });
    }

    // ★ 重复检测：so_no 是订单唯一业务键（出库单号）
    //   文件内先出现即锁定 → 后续同 so_no 跳过
    //   库内已存在 → 跳过
    const findSoNo = db.prepare(`SELECT id, so_no FROM crab_card_orders WHERE so_no=? LIMIT 1`);
    const seenFile = new Set();
    const inserted = [];
    const skipped = []; // { so_no, reason }

    for (const o of orders) {
      if (!o.so_no) { skipped.push({ so_no: '(空)', reason: 'so_no 为空' }); continue; }
      const sn = String(o.so_no).trim();

      if (seenFile.has(sn)) {
        skipped.push({ so_no: sn, reason: '文件内重复' });
        continue;
      }
      seenFile.add(sn);

      const dbHit = findSoNo.get(sn);
      if (dbHit) {
        skipped.push({ so_no: sn, reason: `库中已存在 id=${dbHit.id}` });
        continue;
      }

      inserted.push(o);
    }

    db.exec('BEGIN');
    try {
      const ins = db.prepare(
        `INSERT INTO crab_card_orders (grid_order, so_no, carrier, tracking_no, product_code, product_name, expected_qty, ship_date, customer_no)
         VALUES (?,?,?,?,?,?,?,?,?)`
      );
      for (const o of inserted) {
        ins.run(o.grid_order, o.so_no, o.carrier, o.tracking_no, o.product_code, o.product_name, o.expected_qty,
          o.ship_date || '', o.customer_no || '');
      }
      db.exec('COMMIT');
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch {}
      throw e;
    }

    opLog(req, '导入订单', '', `导入${inserted.length}条，跳过重复${skipped.length}条${skippedSleeve.length ? `，卡套${skippedSleeve.length}条` : ''}`);
    res.json({
      ok: true,
      imported: inserted.length,
      skipped_duplicate: skipped.length,
      skipped_list: skipped.slice(0, 100),
      skippedSleeve: skippedSleeve.length,
      skippedList: skippedSleeve,
    });
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch {}
    sendServerError(res, e);
  }
});

// POST /api/ocean-crab/assign — 分配卡号（body: { order_ids: [1,2,3] }）
router.post('/assign', menuGate('ocean_crab'), (req, res) => {
  try {
    const orderIds = req.body?.order_ids;
    if (!Array.isArray(orderIds) || orderIds.length === 0) {
      return res.status(400).json({ error: '请选择要分配卡号的订单' });
    }
    db.exec('BEGIN');
    const result = crabSvc.assignCards(db, orderIds);
    db.exec('COMMIT');

    opLog(req, '分配卡号', '', `分配${result.totalAssigned}张卡${result.insufficient > 0 ? `，${result.insufficient}个订单库存不足` : ''}`);
    res.json({ ok: true, ...result });
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch {}
    sendServerError(res, e);
  }
});

// DELETE /api/ocean-crab/orders — 清空（body: { scope: 'pending'|'all' }）
router.delete('/orders', menuGate('ocean_crab'), (req, res) => {
  // 前端用随机 4 位数字做防误触确认（不提交后端），后端做菜单权限校验
  try {
    const scope = req.body?.scope || 'pending';
    // ★ 回收站留档：在 BEGIN 之前先快照将被删除的订单 + 卡号关联。
    //   库存行不重插（它只是被 UPDATE 成 available），用 restoreUpdates 把 status/assigned_to 改回去。
    const scopeWhere = scope === 'all' ? '1=1' : 'archived=0';
    const ordersRows = db.prepare(`SELECT * FROM crab_card_orders WHERE ${scopeWhere}`).all();
    const orderIds = ordersRows.map((o) => o.id);
    const cardsRows = orderIds.length
      ? db.prepare(`SELECT * FROM crab_card_order_cards WHERE order_id IN (${orderIds.map(() => '?').join(',')})`).all(...orderIds)
      : [];
    const restoreUpdates = cardsRows
      .filter((c) => c.inventory_id)
      .map((c) => ({
        table: 'crab_card_inventory',
        set: "status='assigned', assigned_to=?",
        where: 'id=?',
        params: [c.id, c.inventory_id],
      }));
    require('../services/recycleService').archiveRows({
      req, module: '蟹卡', table: 'crab_card_orders', recordId: 'orders-' + scope,
      label: `清空${scope === 'all' ? '全部' : '未归档'}订单(${ordersRows.length}条)`,
      tables: [
        { table: 'crab_card_orders', pk: 'id', rows: ordersRows },
        { table: 'crab_card_order_cards', pk: 'id', rows: cardsRows },
      ],
      extras: { scope, orderIds, cardCount: cardsRows.length },
      restoreUpdates,
      note: '清空蟹卡订单（库存状态通过 restoreUpdates 还原）',
    });
    db.exec('BEGIN');
    // 先把关联的库存恢复 available
    db.exec(
      `UPDATE crab_card_inventory SET status='available', assigned_to=NULL
       WHERE assigned_to IN (
         SELECT oc.id FROM crab_card_order_cards oc
         JOIN crab_card_orders o ON o.id = oc.order_id
         WHERE ${scope === 'all' ? '1=1' : 'o.archived=0'}
       )`
    );
    // 删关联
    db.exec(
      `DELETE FROM crab_card_order_cards WHERE order_id IN (
         SELECT id FROM crab_card_orders WHERE ${scope === 'all' ? '1=1' : 'archived=0'}
       )`
    );
    // 删订单（★ 修复：必须用 prepare().run() 才有 .changes；db.exec() 返回 undefined）
    const info = db.prepare(
      `DELETE FROM crab_card_orders WHERE ${scope === 'all' ? '1=1' : 'archived=0'}`
    ).run();
    db.exec('COMMIT');

    opLog(req, '清空订单', scope, `删除${info.changes}条`);
    res.json({ ok: true, deleted: info.changes });
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch {}
    sendServerError(res, e);
  }
});

// ============================================================================
// 归档
// ============================================================================

// POST /api/ocean-crab/archive — 归档（body: { order_ids: [...] }）
router.post('/archive', menuGate('ocean_crab'), (req, res) => {
  try {
    const orderIds = req.body?.order_ids;
    if (!Array.isArray(orderIds) || orderIds.length === 0) {
      return res.status(400).json({ error: '请选择要归档的订单' });
    }
    // ★ 仅归档「已分配完卡号」的订单；未分配的跳过，继续留在待分配界面
    const allSelected = db.prepare(
      `SELECT id, so_no, expected_qty, assigned_qty, archived FROM crab_card_orders
       WHERE id IN (${orderIds.map(() => '?').join(',')})`
    ).all(...orderIds);
    const readyOrders = allSelected.filter(o => !o.archived && o.assigned_qty > 0 && o.assigned_qty >= o.expected_qty);
    if (readyOrders.length === 0) {
      return res.status(400).json({ error: '所选订单均未分配完卡号，无需归档' });
    }
    const archiveIds = readyOrders.map(o => o.id);
    const skippedCount = orderIds.length - archiveIds.length; // 未分配/已归档而跳过的订单数，仍留在待分配界面

    const now = new Date().toLocaleString('zh-CN', { hour12: false }).replace(/\//g, '-');
    const orderCount = archiveIds.length;
    const cardCount = db.prepare(
      `SELECT COUNT(*) AS c FROM crab_card_order_cards
       WHERE order_id IN (${archiveIds.map(() => '?').join(',')})`
    ).get(...archiveIds).c;
    const archiveName = `蟹卡-WMS-${now} ${orderCount}单`;

    db.exec('BEGIN');
    const arcIns = db.prepare(
      `INSERT INTO crab_card_archives (archive_name, operator, operator_id, order_count, card_count)
       VALUES (?,?,?,?,?)`
    );
    const r = arcIns.run(archiveName, req.user?.username || '', req.user?.user_id || null, orderCount, cardCount);
    const archiveId = r.lastInsertRowid;

    // 归档订单（仅已分配完的 archiveIds；未分配的订单不更新，继续留在待分配界面）
    db.prepare(
      `UPDATE crab_card_orders SET archived=1, archive_id=? WHERE id IN (${archiveIds.map(() => '?').join(',')})`
    ).run(archiveId, ...archiveIds);

    // 归档分配记录 + 库存状态
    db.prepare(
      `UPDATE crab_card_order_cards SET archived=1, archive_id=? WHERE order_id IN (${archiveIds.map(() => '?').join(',')})`
    ).run(archiveId, ...archiveIds);
    db.exec(
      `UPDATE crab_card_inventory SET status='archived'
       WHERE id IN (SELECT inventory_id FROM crab_card_order_cards WHERE archive_id=${archiveId})`
    );
    db.exec('COMMIT');

    opLog(req, '归档', archiveName, `${orderCount}单 / ${cardCount}张卡`);
    res.json({ ok: true, archive_id: archiveId, archive_name: archiveName, orderCount, cardCount, skippedCount });
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch {}
    sendServerError(res, e);
  }
});

// GET /api/ocean-crab/archives?date=YYYY-MM-DD 或 ?startDate=&endDate=
// ★ created_at 已存本地时间字符串，直接 date(created_at)，切勿加 'localtime'（服务器 UTC 多转 8h 跨天）
router.get('/archives', menuGate('ocean_crab'), (req, res) => {
  try {
    const { date, startDate, endDate } = req.query;
    let sql = `SELECT * FROM crab_card_archives WHERE 1=1`;
    const params = [];
    if (date) {
      sql += ` AND date(created_at) = ?`;
      params.push(date);
    } else if (startDate && endDate) {
      sql += ` AND date(created_at) >= ? AND date(created_at) <= ?`;
      params.push(startDate, endDate);
    }
    sql += ` ORDER BY id DESC LIMIT 5000`;
    const rows = db.prepare(sql).all(...params);
    res.json({ rows });
  } catch (e) { sendServerError(res, e); }
});

// ★ 注意：/archives/export-return 必须在 /archives/:id 之前声明，否则 Express 会把 "export-return" 当作 id 参数
// GET /api/ocean-crab/archives/export-return — 下载版回传导出（query: ids=1,2,3）
router.get('/archives/export-return', menuGate('ocean_crab'), async (req, res) => {
  try {
    const idsParam = req.query.ids || '';
    const archiveIds = idsParam.split(',').map(s => Number(s.trim())).filter(n => Number.isFinite(n) && n > 0);
    if (archiveIds.length === 0) return res.status(400).json({ error: '请选择要导出的归档' });
    const now = new Date().toISOString().slice(0, 10);
    const buf = await crabSvc.buildReturnBuffer(db, archiveIds);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(`蟹卡-${now}`)}.xlsx"`);
    res.send(Buffer.from(buf));
  } catch (e) { sendServerError(res, e); }
});

// GET /api/ocean-crab/archives/day-coverage?startDate=YYYY-MM-DD&endDate=YYYY-MM-DD
// 返回 { days: { 'yyyy-MM-dd': { count } } } —— 有归档数据的日期（给 DateRangePicker 标绿）
// ★ created_at 已存本地时间字符串，直接 date(created_at)，切勿加 'localtime'（服务器 UTC 会多转 8h）
router.get('/archives/day-coverage', menuGate('ocean_crab'), (req, res) => {
  const RE = /^\d{4}-\d{2}-\d{2}$/;
  const startDate = String(req.query.startDate || '').trim();
  const endDate = String(req.query.endDate || '').trim();
  if (!RE.test(startDate) || !RE.test(endDate) || startDate > endDate) {
    return res.status(400).json({ error: '日期格式非法或起止倒置' });
  }
  try {
    const rows = db.prepare(
      `SELECT date(created_at) AS d, COUNT(*) AS c FROM crab_card_archives
       WHERE date(created_at) >= ? AND date(created_at) <= ? GROUP BY date(created_at)`
    ).all(startDate, endDate);
    const days = {};
    for (const r of rows) days[r.d] = { count: r.c };
    res.json({ startDate, endDate, days });
  } catch (e) { sendServerError(res, e); }
});

// GET /api/ocean-crab/archives/export-return-data?date=YYYY-MM-DD 或 ?ids=1,2,3
// 回传数据批量导出：按当前筛选条件的归档 → 双 Sheet（抖音/快手），严格 7 列表头
// 不传 date 也不传 ids → 导出全部归档
router.get('/archives/export-return-data', menuGate('ocean_crab'), async (req, res) => {
  try {
    const { date, ids, startDate, endDate } = req.query;
    let archiveIds = [];
    if (ids) {
      archiveIds = String(ids).split(',').map(s => Number(s.trim())).filter(n => Number.isFinite(n) && n > 0);
    } else {
      let sql = 'SELECT id FROM crab_card_archives WHERE 1=1';
      const params = [];
      if (date) { sql += ' AND date(created_at) = ?'; params.push(date); }
      else if (startDate && endDate) { sql += ' AND date(created_at) >= ? AND date(created_at) <= ?'; params.push(startDate, endDate); }
      sql += ' ORDER BY id DESC';
      archiveIds = db.prepare(sql).all(...params).map(r => r.id);
    }
    if (archiveIds.length === 0) return res.status(400).json({ error: '当前筛选条件下没有可导出的归档记录' });
    const buf = await crabSvc.buildReturnDataBuffer(db, archiveIds);
    const now = new Date();
    const p = (n) => String(n).padStart(2, '0');
    const fname = `蟹卡-回传数据-${now.getFullYear()}${p(now.getMonth()+1)}${p(now.getDate())}.xlsx`;
    opLog(req, '导出回传数据', '', `归档 ${archiveIds.length} 条，date=${date || (startDate && endDate ? startDate+'~'+endDate : '全部')}`);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(fname)}"`);
    res.send(Buffer.from(buf));
  } catch (e) { sendServerError(res, e); }
});

// GET /api/ocean-crab/archives/:id — 归档详情（含订单列表）
router.get('/archives/:id', menuGate('ocean_crab'), (req, res) => {
  try {
    const id = Number(req.params.id);
    const arc = db.prepare('SELECT * FROM crab_card_archives WHERE id=?').get(id);
    if (!arc) return res.status(404).json({ error: '归档不存在' });
    const orders = db.prepare(
      `SELECT o.*,
              (SELECT GROUP_CONCAT(oc.card_no, ',') FROM crab_card_order_cards oc WHERE oc.order_id=o.id ORDER BY oc.sort_idx) AS cards
       FROM crab_card_orders o WHERE o.archive_id=? ORDER BY o.id`
    ).all(id);
    res.json({ archive: arc, orders });
  } catch (e) { sendServerError(res, e); }
});

// DELETE /api/ocean-crab/archives/:id
router.delete('/archives/:id', menuGate('ocean_crab'), (req, res) => {
  // 前端用随机 4 位数字做防误触确认（不提交后端），后端做菜单权限校验
  try {
    const id = Number(req.params.id);
    // ★ 回收站留档：在 BEGIN 之前先快照归档 + 其下订单 + 卡号关联，按恢复插入顺序排列。
    //   库存行不重插（它只是被 UPDATE 成 available），用 restoreUpdates 还原 status/assigned_to。
    const arch = db.prepare('SELECT * FROM crab_card_archives WHERE id=?').get(id);
    const ordersRows = db.prepare('SELECT * FROM crab_card_orders WHERE archive_id=?').all(id);
    const orderIds = ordersRows.map((o) => o.id);
    const cardsRows = orderIds.length
      ? db.prepare(`SELECT * FROM crab_card_order_cards WHERE order_id IN (${orderIds.map(() => '?').join(',')})`).all(...orderIds)
      : [];
    const restoreUpdates = cardsRows
      .filter((c) => c.inventory_id)
      .map((c) => ({
        table: 'crab_card_inventory',
        set: "status='assigned', assigned_to=?",
        where: 'id=?',
        params: [c.id, c.inventory_id],
      }));
    require('../services/recycleService').archiveRows({
      req, module: '蟹卡', table: 'crab_card_archives', recordId: id,
      label: (arch && arch.archive_name) || String(id),
      tables: [
        { table: 'crab_card_archives', pk: 'id', rows: arch ? [arch] : [] },
        { table: 'crab_card_orders', pk: 'id', rows: ordersRows },
        { table: 'crab_card_order_cards', pk: 'id', rows: cardsRows },
      ],
      extras: { archiveId: id, orderIds, cardCount: cardsRows.length },
      restoreUpdates,
      note: '删除蟹卡归档（库存状态通过 restoreUpdates 还原）',
    });
    db.exec('BEGIN');
    // 恢复库存 → available
    db.exec(
      `UPDATE crab_card_inventory SET status='available', assigned_to=NULL
       WHERE id IN (SELECT inventory_id FROM crab_card_order_cards WHERE archive_id=${id})`
    );
    db.exec(`DELETE FROM crab_card_order_cards WHERE archive_id=${id}`);
    db.exec(`DELETE FROM crab_card_orders WHERE archive_id=${id}`);
    db.exec(`DELETE FROM crab_card_archives WHERE id=${id}`);
    db.exec('COMMIT');
    opLog(req, '删除归档', String(id));
    res.json({ ok: true });
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch {}
    sendServerError(res, e);
  }
});

// ============================================================================
// 导出
// ============================================================================

// GET /api/ocean-crab/archives/:id/export-wms — 导出 WMS 模板
router.get('/archives/:id/export-wms', menuGate('ocean_crab'), async (req, res) => {
  try {
    const id = Number(req.params.id);
    const arc = db.prepare('SELECT * FROM crab_card_archives WHERE id=?').get(id);
    if (!arc) return res.status(404).json({ error: '归档不存在' });
    const buf = await crabSvc.buildWmsBuffer(db, id);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(arc.archive_name)}.xlsx"`);
    res.send(Buffer.from(buf));
  } catch (e) { sendServerError(res, e); }
});

// POST /api/ocean-crab/export-return — 导出回传模板（body: { archive_ids: [1,2,3] }）
router.post('/export-return', menuGate('ocean_crab'), async (req, res) => {
  try {
    const archiveIds = req.body?.archive_ids;
    if (!Array.isArray(archiveIds) || archiveIds.length === 0) {
      return res.status(400).json({ error: '请选择要导出的归档' });
    }
    const now = new Date().toISOString().slice(0, 10);
    const buf = await crabSvc.buildReturnBuffer(db, archiveIds);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(`蟹卡-${now}`)}.xlsx"`);
    res.send(Buffer.from(buf));
  } catch (e) { sendServerError(res, e); }
});

// ============================================================================
// 订单详情（含分配的卡号）
// ============================================================================

// GET /api/ocean-crab/orders/:id
router.get('/orders/:id', menuGate('ocean_crab'), (req, res) => {
  try {
    const id = Number(req.params.id);
    const order = db.prepare('SELECT * FROM crab_card_orders WHERE id=?').get(id);
    if (!order) return res.status(404).json({ error: '订单不存在' });
    const cards = db.prepare(
      `SELECT oc.*, inv.card_no AS cn, inv.product_code FROM crab_card_order_cards oc
       JOIN crab_card_inventory inv ON inv.id = oc.inventory_id
       WHERE oc.order_id=? ORDER BY oc.sort_idx`
    ).all(id);
    res.json({ order, cards });
  } catch (e) { sendServerError(res, e); }
});

module.exports = router;
