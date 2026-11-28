// 西玛京东单：货品资料 CRUD + Excel 导入 + 拣货数据归档（整箱/拆零分开归档）
// 权限：auth + menuGate('sima_jd')；只读角色只能看，不能写。
const express = require('express');
const router = express.Router();
const db = require('../db');
const xlsx = require('xlsx');
const multer = require('multer');
const { auth } = require('../middleware/auth');
const { menuGate, readonlyGate } = require('../middleware/rbac');
const { writeLog } = require('../services/auditLog');
const { sendServerError } = require('../utils/errorResponse');

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });

router.use(auth);
router.use(menuGate('sima_jd'));
router.use((req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS') return readonlyGate(req, res, next);
  next();
});

const GOODS_TABLE = 'sima_jd_goods';
const ARCHIVE_TABLE = 'sima_jd_archives';
const MODULE = '其他业务'; // 沿用现有审计模块枚举
const MAX_ROWS = 20000;

function clean(v) { return v == null ? '' : String(v).trim(); }
function operatorName(req) { return clean(req.user.display_name || req.user.username) || '未知用户'; }

function canDelete(req, row) {
  if (!row) return false;
  if (req && req.user && req.user.role_code === 'super_admin') return true;
  const uid = req ? (req.user && req.user.user_id) : null;
  return uid != null && Number(row.created_by_id) === Number(uid);
}

function parseBoxQty(v) {
  const n = parseInt(String(v == null ? '' : v).replace(/,/g, '').trim(), 10);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

// 确保表存在（每个路由开头调用，幂等）
function ensureTables() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ${GOODS_TABLE} (
      goods_code TEXT PRIMARY KEY,
      goods_name TEXT NOT NULL,
      box_qty INTEGER NOT NULL DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now','localtime')),
      updated_at TEXT DEFAULT (datetime('now','localtime'))
    );
    CREATE TABLE IF NOT EXISTS ${ARCHIVE_TABLE} (
      archive_id INTEGER PRIMARY KEY AUTOINCREMENT,
      archive_name TEXT,
      sheet_no TEXT,
      province TEXT,
      pick_type TEXT NOT NULL,
      rows_json TEXT NOT NULL,
      total_count INTEGER DEFAULT 0,
      created_by TEXT,
      created_by_id INTEGER,
      created_at TEXT DEFAULT (datetime('now','localtime'))
    );
  `);
}

// ============================================================
// 货品资料 CRUD
// ============================================================

// 列表
router.get('/goods', (req, res) => {
  try {
    ensureTables();
    const list = db.prepare(`SELECT goods_code, goods_name, box_qty, created_at, updated_at
      FROM ${GOODS_TABLE} ORDER BY goods_code ASC`).all();
    res.json({ data: list, total: list.length });
  } catch (e) { sendServerError(res, e); }
});

// 新增或更新（upsert）
router.post('/goods', (req, res) => {
  try {
    ensureTables();
    const b = req.body || {};
    const goodsCode = clean(b.goods_code);
    const goodsName = clean(b.goods_name);
    if (!goodsCode) return res.status(400).json({ error: '货物代码不能为空' });
    if (!goodsName) return res.status(400).json({ error: '中文名称不能为空' });
    const boxQty = parseBoxQty(b.box_qty);

    const exist = db.prepare(`SELECT goods_code FROM ${GOODS_TABLE} WHERE goods_code=?`).get(goodsCode);
    if (exist) {
      db.prepare(`UPDATE ${GOODS_TABLE} SET goods_name=?, box_qty=?, updated_at=datetime('now','localtime')
        WHERE goods_code=?`).run(goodsName, boxQty, goodsCode);
      writeLog(req, { module: MODULE, action: 'update', table: GOODS_TABLE, targetId: goodsCode,
        content: { goodsCode, goodsName, boxQty } });
    } else {
      db.prepare(`INSERT INTO ${GOODS_TABLE} (goods_code, goods_name, box_qty) VALUES (?,?,?)`)
        .run(goodsCode, goodsName, boxQty);
      writeLog(req, { module: MODULE, action: 'create', table: GOODS_TABLE, targetId: goodsCode,
        content: { goodsCode, goodsName, boxQty } });
    }
    res.json({ ok: true });
  } catch (e) { sendServerError(res, e); }
});

// 删除
router.delete('/goods/:code', (req, res) => {
  try {
    ensureTables();
    const code = clean(req.params.code);
    const exist = db.prepare(`SELECT * FROM ${GOODS_TABLE} WHERE goods_code=?`).get(code);
    if (!exist) return res.status(404).json({ error: '货物代码不存在' });
    // ★ 回收站留档：先快照再删除（恢复时按 tables 顺序重插）
    require('../services/recycleService').archiveRows({
      req, module: MODULE, table: GOODS_TABLE, recordId: code,
      label: exist.goods_name || code,
      tables: [{ table: GOODS_TABLE, pk: 'goods_code', rows: [exist] }],
      note: '删除货品资料',
    });
    db.prepare(`DELETE FROM ${GOODS_TABLE} WHERE goods_code=?`).run(code);
    writeLog(req, { module: MODULE, action: 'delete', table: GOODS_TABLE, targetId: code,
      content: { goodsCode: code, goodsName: exist.goods_name } });
    res.json({ ok: true });
  } catch (e) { sendServerError(res, e); }
});

// ============================================================
// 货品资料 Excel 导入
// ============================================================

// 表头别名映射：兼容不同 Excel 模板的列名
const HEADER_ALIASES = {
  goods_code: ['货物代码', '货号', '代码', 'goods_code', 'code'],
  goods_name: ['中文名称', '货物名称', '品名', '名称', 'goods_name', 'name'],
  box_qty: ['箱规', '每箱数量', '装箱量', '箱数', 'box_qty', 'box', 'box_count'],
};

function resolveCol(headerRow, aliases) {
  for (const h of headerRow) {
    const key = clean(h).toLowerCase();
    for (const a of aliases) {
      if (key === a.toLowerCase() || clean(h) === a) return clean(h);
    }
  }
  return null;
}

router.post('/goods/import', upload.single('file'), (req, res) => {
  try {
    ensureTables();
    if (!req.file) return res.status(400).json({ error: '请上传 Excel 文件' });

    // 校验扩展名
    const ext = (req.file.originalname || '').split('.').pop().toLowerCase();
    if (!['xlsx', 'xls'].includes(ext)) {
      return res.status(400).json({ error: '仅支持 .xlsx / .xls 文件' });
    }

    const wb = xlsx.read(req.file.buffer, { type: 'buffer' });
    const sheetName = wb.SheetNames[0];
    const ws = wb.Sheets[sheetName];
    const rows = xlsx.utils.sheet_to_json(ws, { defval: '', raw: false });

    if (!rows.length) return res.status(400).json({ error: 'Excel 中没有数据' });

    // 读取表头
    const headerRow = Object.keys(rows[0]);
    const colCode = resolveCol(headerRow, HEADER_ALIASES.goods_code);
    const colName = resolveCol(headerRow, HEADER_ALIASES.goods_name);
    const colBox = resolveCol(headerRow, HEADER_ALIASES.box_qty);

    if (!colCode) return res.status(400).json({ error: '未找到「货物代码」列（别名：货物代码/货号/代码/code）' });
    if (!colName) return res.status(400).json({ error: '未找到「中文名称」列（别名：中文名称/货物名称/品名/名称/name）' });

    let imported = 0;
    let updated = 0;
    const errors = [];

    const stmtInsert = db.prepare(`INSERT INTO ${GOODS_TABLE} (goods_code, goods_name, box_qty) VALUES (?,?,?)`);
    const stmtUpdate = db.prepare(`UPDATE ${GOODS_TABLE} SET goods_name=?, box_qty=?, updated_at=datetime('now','localtime') WHERE goods_code=?`);
    const stmtExist = db.prepare(`SELECT goods_code FROM ${GOODS_TABLE} WHERE goods_code=?`);

    db.exec('BEGIN');
    try {
      rows.forEach((row, idx) => {
        const line = idx + 2; // Excel 行数（表头在第 1 行）
        const goodsCode = clean(row[colCode]);
        const goodsName = clean(row[colName]);
        const boxQty = colBox ? parseBoxQty(row[colBox]) : 0;

        if (!goodsCode && !goodsName) return; // 空行跳过
        if (!goodsCode) { errors.push(`第 ${line} 行：货物代码为空`); return; }
        if (!goodsName) { errors.push(`第 ${line} 行：中文名称为空`); return; }

        const exist = stmtExist.get(goodsCode);
        if (exist) {
          stmtUpdate.run(goodsName, boxQty, goodsCode);
          updated++;
        } else {
          stmtInsert.run(goodsCode, goodsName, boxQty);
          imported++;
        }
      });
      db.exec('COMMIT');
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch (_) { /* ignore */ }
      throw e;
    }

    writeLog(req, { module: MODULE, action: 'import', table: GOODS_TABLE, targetId: 'bulk',
      content: { imported, updated, errors: errors.length } });

    res.json({ imported, updated, errors });
  } catch (e) { sendServerError(res, e); }
});

// ============================================================
// 归档（整箱 / 拆零）
// ============================================================

// 列表
router.get('/archives', (req, res) => {
  try {
    ensureTables();
    const list = db.prepare(`SELECT archive_id, archive_name, sheet_no, province, pick_type,
      total_count, created_by, created_by_id, created_at
      FROM ${ARCHIVE_TABLE} ORDER BY archive_id DESC LIMIT 500`).all();
    const data = list.map((r) => ({ ...r, can_delete: canDelete(req, r) }));
    res.json({ data, total: data.length });
  } catch (e) { sendServerError(res, e); }
});

// 详情（含 rows）
router.get('/archives/:id', (req, res) => {
  try {
    ensureTables();
    const r = db.prepare(`SELECT * FROM ${ARCHIVE_TABLE} WHERE archive_id=?`).get(req.params.id);
    if (!r) return res.status(404).json({ error: '归档不存在' });
    let rows = [];
    try { rows = JSON.parse(r.rows_json || '[]'); } catch (e) { rows = []; }
    res.json({ data: {
      archive_id: r.archive_id, archive_name: r.archive_name, sheet_no: r.sheet_no,
      province: r.province, pick_type: r.pick_type, rows,
      total_count: r.total_count, created_by: r.created_by, created_by_id: r.created_by_id,
      created_at: r.created_at, can_delete: canDelete(req, r),
    } });
  } catch (e) { sendServerError(res, e); }
});

// 新增归档
router.post('/archives', (req, res) => {
  try {
    ensureTables();
    const b = req.body || {};
    const rows = Array.isArray(b.rows) ? b.rows : (Array.isArray(b.rows_json) ? b.rows_json : []);
    const pickType = clean(b.pick_type);
    if (!['whole', 'partial'].includes(pickType)) {
      return res.status(400).json({ error: 'pick_type 必须为 whole（整箱）或 partial（拆零）' });
    }
    if (!rows.length) return res.status(400).json({ error: '没有可归档的数据' });
    if (rows.length > MAX_ROWS) return res.status(400).json({ error: '归档数据行数超出上限（' + MAX_ROWS + ' 行）' });

    const archiveName = clean(b.archive_name) || `${pickType === 'whole' ? '整箱' : '拆零'}-${new Date().toISOString().slice(0, 10)}`;
    const sheetNo = clean(b.sheet_no);
    const province = clean(b.province);
    const totalCount = parseInt(b.total_count, 10) || rows.length;

    const info = db.prepare(`INSERT INTO ${ARCHIVE_TABLE}
      (archive_name, sheet_no, province, pick_type, rows_json, total_count, created_by, created_by_id)
      VALUES (?,?,?,?,?,?,?,?)`).run(
      archiveName, sheetNo, province, pickType, JSON.stringify(rows), totalCount,
      operatorName(req), req.user.user_id
    );

    writeLog(req, { module: MODULE, action: 'create', table: ARCHIVE_TABLE, targetId: info.lastInsertRowid,
      content: { archiveName, sheetNo, province, pickType, count: rows.length } });

    res.status(201).json({ ok: true, id: info.lastInsertRowid });
  } catch (e) { sendServerError(res, e); }
});

// 删除归档：仅本人或 super_admin
router.delete('/archives/:id', (req, res) => {
  try {
    ensureTables();
    const r = db.prepare(`SELECT * FROM ${ARCHIVE_TABLE} WHERE archive_id=?`).get(req.params.id);
    if (!r) return res.status(404).json({ error: '归档不存在' });
    if (!canDelete(req, r)) return res.status(403).json({ error: '仅归档人本人或超级管理员可删除' });

    // ★ 回收站留档：先快照再删除（r 已含 rows_json，整行入档即可）
    require('../services/recycleService').archiveRows({
      req, module: MODULE, table: ARCHIVE_TABLE, recordId: req.params.id,
      label: r.archive_name || String(req.params.id),
      tables: [{ table: ARCHIVE_TABLE, pk: 'archive_id', rows: [r] }],
      note: '删除拣货归档',
    });
    db.prepare(`DELETE FROM ${ARCHIVE_TABLE} WHERE archive_id=?`).run(req.params.id);
    writeLog(req, { module: MODULE, action: 'delete', table: ARCHIVE_TABLE, targetId: req.params.id,
      content: { archiveName: r.archive_name, pickType: r.pick_type, count: r.total_count } });

    res.json({ ok: true });
  } catch (e) { sendServerError(res, e); }
});

module.exports = router;
module.exports.canDelete = canDelete;
module.exports.ensureTables = ensureTables;
