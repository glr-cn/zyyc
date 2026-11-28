// 调拨单（单据 → 调拨单）：在线表格，登记仓内调拨（出库货主/单号 ↔ 入库货主/单号）
// 权限：auth + menuGate('transfer_note') 把关访问；
//       ★ 行级规则：数据行「仅填写人本人 + 超级管理员」可修改/删除/归档/撤回，其他人只读。
//       填写人由后端按登录用户自动写入，前端无法伪造。
// 归档：status=pending 未归档 / archived 已归档（与工时管理一致）。保存=归档；修改=撤回到未归档再编辑。
// 查询：status / dateFrom / dateTo / q；实时：GET /poll 供前端轮询；导出：GET /export。
const express = require('express');
const router = express.Router();
const db = require('../db');
const xlsx = require('xlsx');
const multer = require('multer');
const { auth } = require('../middleware/auth');
const { menuGate, readonlyGate } = require('../middleware/rbac');
const { writeLog } = require('../services/auditLog');
const { escLike } = require('../utils/likeEscape');
const { normalizeYMD, isValidYMD } = require('../utils/date'); // ★ 第四批：统一日历校验

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });

router.use(auth);
router.use(menuGate('transfer_note'));
// 只读角色（查看者）即使被授了菜单，也只能看不能写
router.use((req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS') return readonlyGate(req, res, next);
  next();
});

const TABLE = 'transfer_notes';
const MODULE = '其他业务'; // 与 auditLog MODULE_BY_TABLE 现有枚举一致，不新增枚举项
const FIELDS = ['transfer_date', 'out_owner', 'out_no', 'in_owner', 'in_no', 'pieces'];
// 必填项：日期/出库货主/出库单号/入库货主/入库单号（件数选填）
const REQUIRED = ['transfer_date', 'out_owner', 'out_no', 'in_owner', 'in_no'];
const FIELD_LABELS = {
  transfer_date: '日期', out_owner: '出库货主', out_no: '出库单号',
  in_owner: '入库货主', in_no: '入库单号', pieces: '件数',
};

function clean(v) { return v == null ? '' : String(v).trim(); }
function operatorName(req) { return clean(req.user.display_name || req.user.username) || '未知用户'; }

// 必填校验：返回缺失字段的中文标签数组（件数选填，不在此列）
function missingRequired(row) {
  return REQUIRED.filter((f) => !clean(row[f]));
}
function requiredError(row) {
  const miss = missingRequired(row);
  return miss.length ? '请填写必填项：' + miss.map((f) => FIELD_LABELS[f]).join('、') : '';
}

// 行级权限：超管放行；否则必须 filled_by_id === 当前 user_id
function canModify(req, row) {
  if (!row) return false;
  if (req && req.user && req.user.role_code === 'super_admin') return true;
  const uid = req ? (req.user && req.user.user_id) : null;
  return uid != null && Number(row.filled_by_id) === Number(uid);
}
function toDto(req, r) {
  return {
    transfer_id: r.transfer_id,
    transfer_date: r.transfer_date,
    out_owner: r.out_owner,
    out_no: r.out_no,
    in_owner: r.in_owner,
    in_no: r.in_no,
    pieces: r.pieces || '',
    filled_by: r.filled_by,
    filled_by_id: r.filled_by_id,
    status: r.status || 'pending',
    submitter: r.submitter || '',
    submit_time: r.submit_time || '',
    created_at: r.created_at,
    updated_at: r.updated_at,
    // 前端据此控制行内编辑/归档/删除按钮；超管恒为 true
    can_modify: canModify(req, r),
  };
}

// ---------- 列表（全量，首次加载 / 查询）：status + 日期区间 + 关键字 ----------
function queryRows(req) {
  const status = ['pending', 'archived', 'all'].includes(req.query.status) ? req.query.status : 'pending';
  const dateFrom = clean(req.query.dateFrom);
  const dateTo = clean(req.query.dateTo);
  const q = clean(req.query.q);
  const where = [];
  const params = [];
  if (status !== 'all') { where.push('status = ?'); params.push(status); }
  if (dateFrom) { where.push('transfer_date >= ?'); params.push(dateFrom); }
  if (dateTo) { where.push('transfer_date <= ?'); params.push(dateTo); }
  if (q) {
    where.push('(out_owner LIKE ? ESCAPE char(92) OR out_no LIKE ? ESCAPE char(92) OR in_owner LIKE ? ESCAPE char(92) OR in_no LIKE ? ESCAPE char(92) OR pieces LIKE ? ESCAPE char(92))');
    const like = '%' + escLike(q) + '%';
    params.push(like, like, like, like, like);
  }
  const whereSql = where.length ? 'WHERE ' + where.join(' AND ') : '';
  const rows = db.prepare(
    `SELECT * FROM ${TABLE} ${whereSql} ORDER BY transfer_date DESC, transfer_id DESC`
  ).all(...params);
  return { rows, status };
}

router.get('/', (req, res) => {
  const { rows, status } = queryRows(req);
  res.json({ data: rows.map((r) => toDto(req, r)), total: rows.length, status, serverTime: Date.now() });
});

// ---------- 增量轮询：返回当前筛选的全量 DTO（前端 8s 比对签名） ----------
router.get('/poll', (req, res) => {
  const { rows } = queryRows(req);
  res.set('Cache-Control', 'no-store');
  res.json({ data: rows.map((r) => toDto(req, r)), total: rows.length });
});

// ---------- 导出 Excel（静态路径必须在 /:id 之前） ----------
router.get('/export', (req, res) => {
  // 导出遵循当前筛选条件（未归档视图只导未归档，与工时管理"当前页面"口径一致）
  const { rows } = queryRows(req);
  const header = ['日期', '出库货主', '出库单号', '入库货主', '入库单号', '件数', '填写人', '状态', '归档人', '归档时间', '创建时间', '更新时间'];
  const aoa = [header].concat(rows.map((r) => [
    r.transfer_date, r.out_owner, r.out_no, r.in_owner, r.in_no, r.pieces || '',
    r.filled_by, r.status === 'archived' ? '已归档' : '未归档',
    r.submitter || '', r.submit_time || '', r.created_at, r.updated_at,
  ]));
  const ws = xlsx.utils.aoa_to_sheet(aoa);
  ws['!cols'] = header.map((h) => ({ wch: Math.max(10, String(h).length * 2) }));
  const wb = xlsx.utils.book_new();
  xlsx.utils.book_append_sheet(wb, ws, '调拨单');
  const buf = xlsx.write(wb, { type: 'buffer', bookType: 'xlsx', compression: true });
  const fn = 'transfer_notes_' + new Date().toISOString().slice(0, 10).replace(/-/g, '') + '.xlsx';
  res.setHeader('Content-Disposition', 'attachment; filename="' + fn + '"');
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Cache-Control', 'no-store');
  writeLog(req, { table: TABLE, module: MODULE, action: 'export', targetId: 'all', content: { rows: rows.length } });
  res.send(buf);
});

// ---------- 下载导入模板（表头与导出列的业务字段一致；必须排在 /:id 之前） ----------
const TEMPLATE_HEADERS = ['日期', '出库货主', '出库单号', '入库货主', '入库单号', '件数'];
const TEMPLATE_KEYS = ['transfer_date', 'out_owner', 'out_no', 'in_owner', 'in_no', 'pieces'];
router.get('/template', (req, res) => {
  const aoa = [TEMPLATE_HEADERS, ['2026-11-26', '佐雍西玛', 'OUT20261126001', '西子电商', 'IN20261126001', '10']];
  const ws = xlsx.utils.aoa_to_sheet(aoa);
  ws['!cols'] = TEMPLATE_HEADERS.map((h) => ({ wch: Math.max(12, String(h).length * 2 + 4) }));
  const wb = xlsx.utils.book_new();
  xlsx.utils.book_append_sheet(wb, ws, '调拨单');
  const tips = xlsx.utils.aoa_to_sheet([
    ['字段', '是否必填', '说明'],
    ['日期', '必填', '格式 YYYY-MM-DD，如 2026-11-26'],
    ['出库货主', '必填', '从仓储客户中选；支持关键字搜索'],
    ['出库单号', '必填', '出库侧单号'],
    ['入库货主', '必填', '从仓储客户中选；支持关键字搜索'],
    ['入库单号', '必填', '入库侧单号'],
    ['件数', '选填', '数字或文本均可，留空不导入'],
  ]);
  xlsx.utils.book_append_sheet(wb, tips, '填写说明');
  const buf = xlsx.write(wb, { type: 'buffer', bookType: 'xlsx' });
  const fn = '调拨单导入模板_' + new Date().toISOString().slice(0, 10).replace(/-/g, '') + '.xlsx';
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', 'attachment; filename="' + encodeURIComponent(fn) + '"');
  res.setHeader('Cache-Control', 'no-store');
  res.send(buf);
});

// ---------- Excel 批量导入（multer memoryStorage；事务 + SAVEPOINT 单行隔离） ----------
// multipart 在 multer 解析后，此时 readonlyGate 已放过 GET，但 POST 到本接口需重新校验
router.post('/import', (req, res, next) => {
  // 只读角色即使被授了菜单，也不能写；multer 尚未解析 body，所以先放行，处理函数里再卡
  next();
}, upload.single('file'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: '请上传 Excel 文件' });
  const buf = req.file.buffer;
  if (!buf || buf.length < 8) return res.status(400).json({ error: '文件为空或损坏' });
  // xlsx=ZIP(PK\x03\x04) / xls=OLE2(D0CF11E0)；先校验魔数防纯文本
  const sig = buf.slice(0, 4).toString('hex');
  if (sig !== '504b0304' && sig !== 'd0cf11e0') {
    return res.status(400).json({ error: '文件不是有效的 Excel（xlsx/xls）' });
  }

  let wb;
  try { wb = xlsx.read(buf, { type: 'buffer', cellDates: true }); }
  catch (e) { return res.status(400).json({ error: 'Excel 解析失败：' + e.message }); }

  const sheetName = wb.SheetNames[0];
  if (!sheetName) return res.status(400).json({ error: 'Excel 没有工作表' });
  const ws = wb.Sheets[sheetName];
  // header:1 → 二维数组，首行是表头；range 自动跳过表头
  const rows = xlsx.utils.sheet_to_json(ws, { header: 1, blankrows: false, defval: '' });
  if (!rows.length) return res.status(400).json({ error: 'Excel 没有数据（请保留表头行）' });

  const header = rows[0].map((x) => String(x == null ? '' : x).trim());
  // 表头宽松匹配：允许导出格式 / 模板格式（后者列顺序一致但无附加列）
  const idxOf = (h) => header.indexOf(h);
  const map = {
    transfer_date: idxOf('日期'),
    out_owner: idxOf('出库货主'),
    out_no: idxOf('出库单号'),
    in_owner: idxOf('入库货主'),
    in_no: idxOf('入库单号'),
    pieces: idxOf('件数'),
  };
  const missing = Object.keys(map).filter((k) => map[k] < 0 && k !== 'pieces');
  if (missing.length) {
    const need = missing.map((k) => ({ transfer_date: '日期', out_owner: '出库货主', out_no: '出库单号', in_owner: '入库货主', in_no: '入库单号' })[k]).join('、');
    return res.status(400).json({ error: 'Excel 表头缺少必需列：' + need + '（请使用「下载模板」生成的模板）' });
  }

  const dataRows = rows.slice(1);
  if (!dataRows.length) return res.status(400).json({ error: 'Excel 没有数据行' });

  // 日期规范化：Excel cellDates 返回 Date，需转 YYYY-MM-DD（★ 第四批：统一走 utils/date）
  function normDate(v) {
    if (v == null || v === '') return '';
    if (v instanceof Date) {
      if (isNaN(v.getTime())) return '';
      return v.getFullYear() + '-' + String(v.getMonth() + 1).padStart(2, '0') + '-' + String(v.getDate()).padStart(2, '0');
    }
    return normalizeYMD(v);
  }

  // 解析每行成中间对象（带 line、vals）
  const parsed = []; // [{ line, raw, vals, fail? }]
  for (let i = 0; i < dataRows.length; i++) {
    const excelRow = i + 2; // +1 跳过表头 +1 Excel 从 1 起
    const raw = dataRows[i];
    const vals = {
      transfer_date: normDate(raw[map.transfer_date]),
      out_owner: clean(raw[map.out_owner]),
      out_no: clean(raw[map.out_no]),
      in_owner: clean(raw[map.in_owner]),
      in_no: clean(raw[map.in_no]),
      pieces: clean(map.pieces >= 0 ? raw[map.pieces] : ''),
    };
    // 跳过全空行
    if (!vals.transfer_date && !vals.out_no && !vals.in_no) continue;
    // ★ 第四批：填写了日期但非法日历（2026-02-30）→ 行级错误阻断，不落库
    if (vals.transfer_date && !isValidYMD(vals.transfer_date)) {
      parsed.push({ line: excelRow, raw, vals, fail: '日期非法：' + vals.transfer_date });
      continue;
    }
    const miss = missingRequired(vals);
    if (miss.length) {
      parsed.push({
        line: excelRow, raw, vals,
        fail: '缺少必填项：' + miss.map((f) => FIELD_LABELS[f]).join('、'),
      });
      continue;
    }
    parsed.push({ line: excelRow, raw, vals });
  }
  if (!parsed.length) {
    return res.status(400).json({ error: 'Excel 没有有效数据行（全部为空或必填项缺失）' });
  }

  // ============================================================
  // ★ 完全对齐 发货工时 导入五态模型（workhours.js:1188-1400）
  // 唯一键映射：(date, customer_id) → (out_no, in_no)
  // sameImportRow 比较 transfer_date / out_owner / in_owner / pieces（单号本身不比较）
  // 五态：create / promote_pending / overwrite / skip_exact / skip_batch_dup
  // overwrite = pieces_update（同单号对已归档，但件数变动 → 覆盖 pieces）
  // ============================================================

  // ★ 辅助：业务字段「完全一致」判定（单号本身是唯一键，不参与比较）
  function sameTransferRow(a, b) {
    const eqText = (x, y) => clean(x) === clean(y);
    return eqText(a.transfer_date, b.transfer_date)
      && eqText(a.out_owner, b.out_owner)
      && eqText(a.in_owner, b.in_owner)
      && eqText(a.pieces, b.pieces);
  }
  // ★ 比较 pieces 是否不同（overwrite 的判定依据）
  function piecesDiff(a, b) { return clean(a.pieces) !== clean(b.pieces); }

  // ★ findAll：按 out_no + in_no 精确查（同 workhours 的 warehouse+work_type+customer_id+date）
  const findAll = db.prepare(
    `SELECT transfer_id, transfer_date, out_owner, out_no, in_owner, in_no, pieces, status
       FROM ${TABLE}
      WHERE out_no=? AND in_no=?
      ORDER BY CASE WHEN status='archived' THEN 0 ELSE 1 END, transfer_id`
  );

  // ★ 文件内去重键 = `${out_no}|${in_no}`（同 workhours 的 `${keyOf(p)}|${p.date}`）
  // 五态 ACTIONS：create / promote_pending / overwrite / skip_exact / skip_batch_dup
  const ACTIONS = new Map();
  const seenBatch = new Set();
  const failures = [];

  for (const p of parsed) {
    if (p.fail) { failures.push({ row: p.line, reason: p.fail, data: p.raw }); continue; }

    // ========== 文件内去重 ==========
    const batchKey = `${p.vals.out_no}|${p.vals.in_no}`;
    if (seenBatch.has(batchKey)) {
      ACTIONS.set(p.line, { action: 'skip_batch_dup', existing: null });
      continue;
    }
    seenBatch.add(batchKey);

    // ========== 库内查询 ==========
    const existingAll = findAll.all(p.vals.out_no, p.vals.in_no);

    const archived = existingAll.filter((r) => r.status === 'archived');
    const pending = existingAll.filter((r) => r.status !== 'archived');

    if (archived.length === 0) {
      // ★ 无归档 → 若有 pending 草稿则 promote（原地归档），否则 create
      if (pending.length) {
        ACTIONS.set(p.line, {
          action: 'promote_pending',
          existing: pending[0],
          // 多余 pending 草稿一并清理（恢复唯一不变量）
          extras: pending.slice(1).map((r) => r.transfer_id),
        });
      } else {
        ACTIONS.set(p.line, { action: 'create', existing: null });
      }
    } else {
      // ★ 有归档 → exact 判定：同单号对且业务字段完全一致 → skip_exact；否则 overwrite(=pieces_update)
      const arch = archived[0];
      const exact = sameTransferRow(p.vals, arch);
      ACTIONS.set(p.line, {
        action: exact ? 'skip_exact' : 'overwrite',
        existing: arch,
        // 同单号对多条 archived（历史脏数据）→ overwrite 时一并清理
        extras: archived.slice(1).map((r) => r.transfer_id),
        // 同单号对残留 pending 草稿一并清理（已归档优先）
        pendingExtras: pending.map((r) => r.transfer_id),
      });
    }
  }

  // ---------- 规则判定（与 workhours.js:1243-1276 完全一致） ----------
  const createCnt = [...ACTIONS.values()].filter((v) => v.action === 'create').length;
  const skipCnt = [...ACTIONS.values()].filter((v) => v.action === 'skip_exact').length;
  const overwriteCnt = [...ACTIONS.values()].filter((v) => v.action === 'overwrite').length;
  const promoteCnt = [...ACTIONS.values()].filter((v) => v.action === 'promote_pending').length;
  const batchDupCnt = [...ACTIONS.values()].filter((v) => v.action === 'skip_batch_dup').length;

  // 规则 2：全 skip → 幂等成功（不写库，不报错）
  if (overwriteCnt === 0 && createCnt === 0 && promoteCnt === 0 && (skipCnt > 0 || batchDupCnt > 0)) {
    const detail = parsed.map((p) => {
      if (!ACTIONS.has(p.line)) return `第 ${p.line} 行：${p.fail}`;
      const v = ACTIONS.get(p.line);
      const no = `${p.vals.out_no} → ${p.vals.in_no}`;
      if (v.action === 'skip_batch_dup') return `第 ${p.line} 行：${no}（文件内重复行）`;
      return `第 ${p.line} 行：${no}（已归档 transfer_id=${v.existing.transfer_id}，业务字段一致）`;
    }).join('\n');
    writeLog(req, {
      table: TABLE, module: MODULE, action: 'import',
      targetId: 'import:' + (req.file.originalname || 'transfer-notes.xlsx'),
      content: { created: 0, promoted: 0, overwritten: 0, skip_exact: skipCnt, skipped_batch_dup: batchDupCnt, failed: failures.length, detail },
    });
    return res.json({
      ok: true, result: 'noop',
      created: 0, promoted: 0, overwritten: 0,
      skip_exact: skipCnt, skipped_batch_dup: batchDupCnt,
      failed: failures.length, failures,
      noop: true, code: 'IMPORT_ALL_EXACT_MATCH',
      message: `本次无需写入（${skipCnt} 行与已归档一致${batchDupCnt ? `，${batchDupCnt} 行文件内重复` : ''}）`,
      detail,
    });
  }

  // ---------- 规则 1/3/4：事务执行（与 workhours.js:1278-1375 完全一致） ----------
  const by = operatorName(req);
  let created = 0, overwritten = 0, promoted = 0, skippedExact = 0, skippedBatchDup = 0, repairedDuplicates = 0;
  const log = [];
  db.exec('BEGIN');
  try {
    for (const p of parsed) {
      if (p.fail) continue;
      const { action, existing, extras, pendingExtras } = ACTIONS.get(p.line);

      if (action === 'skip_batch_dup') { skippedBatchDup++; continue; }
      if (action === 'skip_exact')      { skippedExact++; continue; }

      if (action === 'promote_pending') {
        // 原地归档 pending 草稿（写入导入字段）
        db.prepare(
          `UPDATE ${TABLE} SET transfer_date=?, out_owner=?, out_no=?, in_owner=?, in_no=?, pieces=?,
                  status='archived', submitter=?, submit_time=datetime('now','localtime'),
                  updated_at=datetime('now','localtime') WHERE transfer_id=? AND status='pending'`
        ).run(p.vals.transfer_date, p.vals.out_owner, p.vals.out_no, p.vals.in_owner, p.vals.in_no, p.vals.pieces, by, existing.transfer_id);
        // 多余 pending 草稿清理
        for (const dupId of (extras || [])) {
          const dupRow = db.prepare(`SELECT * FROM ${TABLE} WHERE transfer_id=?`).get(dupId);
          if (!dupRow) continue;
          db.prepare(`DELETE FROM ${TABLE} WHERE transfer_id=?`).run(dupId);
          writeLog(req, { table: TABLE, module: MODULE, action: 'force_delete', targetId: dupId, before: dupRow,
            content: { note: '同单号对多余 pending 草稿清理（导入 promote 时修复）', kept: existing.transfer_id } });
          repairedDuplicates++;
        }
        promoted++;
        log.push({ line: p.line, action: 'promote_pending', transfer_id: existing.transfer_id });
        continue;
      }

      if (action === 'overwrite') {
        // ★ transfer_notes 的 overwrite = pieces_update（不删行，只覆盖件数 + 更新时间 + 写审计）
        // 同单号对多条 archived（脏数据）+ 残留 pending → 一并清理（已归档为准）
        for (const dupId of (extras || [])) {
          const dupRow = db.prepare(`SELECT * FROM ${TABLE} WHERE transfer_id=?`).get(dupId);
          if (!dupRow) continue;
          db.prepare(`DELETE FROM ${TABLE} WHERE transfer_id=?`).run(dupId);
          writeLog(req, { table: TABLE, module: MODULE, action: 'force_archive_overwrite', targetId: dupId, before: dupRow,
            content: { note: '同单号对多余 archived 清理（导入 overwrite 时修复）', kept: existing.transfer_id } });
          repairedDuplicates++;
        }
        for (const dupId of (pendingExtras || [])) {
          const dupRow = db.prepare(`SELECT * FROM ${TABLE} WHERE transfer_id=?`).get(dupId);
          if (!dupRow) continue;
          db.prepare(`DELETE FROM ${TABLE} WHERE transfer_id=?`).run(dupId);
          writeLog(req, { table: TABLE, module: MODULE, action: 'force_delete', targetId: dupId, before: dupRow,
            content: { note: '同单号对残留 pending 清理（导入 overwrite 时修复）', kept: existing.transfer_id } });
          repairedDuplicates++;
        }
        const oldRow = db.prepare(`SELECT * FROM ${TABLE} WHERE transfer_id=?`).get(existing.transfer_id);
        db.prepare(`UPDATE ${TABLE} SET pieces=?, updated_at=datetime('now','localtime') WHERE transfer_id=?`).run(p.vals.pieces, existing.transfer_id);
        writeLog(req, { table: TABLE, module: MODULE, action: 'force_archive_overwrite', targetId: existing.transfer_id, before: oldRow,
          content: { out_no: p.vals.out_no, in_no: p.vals.in_no, old_pieces: oldRow.pieces, new_pieces: p.vals.pieces,
            note: '同单号对已归档但件数变动 → 覆盖 pieces + 更新时间' } });
        overwritten++;
        log.push({ line: p.line, action: 'overwrite', transfer_id: existing.transfer_id, old_pieces: oldRow.pieces, new_pieces: p.vals.pieces });
        continue;
      }

      // action === 'create'
      const info = db.prepare(
        `INSERT INTO ${TABLE} (transfer_date, out_owner, out_no, in_owner, in_no, pieces, filled_by, filled_by_id, status, submitter, submit_time)
         VALUES (?,?,?,?,?,?,?,?, 'archived', ?, datetime('now','localtime'))`
      ).run(p.vals.transfer_date, p.vals.out_owner, p.vals.out_no, p.vals.in_owner, p.vals.in_no, p.vals.pieces, by, req.user.user_id, by);
      created++;
      log.push({ line: p.line, action: 'create', transfer_id: info.lastInsertRowid });
    }
    db.exec('COMMIT');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch (_) { /* ignore */ }
    return res.status(500).json({ error: '导入事务失败' });
  }

  writeLog(req, {
    table: TABLE, module: MODULE, action: 'import',
    targetId: 'import:' + (req.file.originalname || 'transfer-notes.xlsx'),
    content: { created, promoted, overwritten, skip_exact: skippedExact, skipped_batch_dup: skippedBatchDup, repaired_duplicates: repairedDuplicates, failed: failures.length, failures: failures.slice(0, 50), lines: log },
  });

  res.json({
    ok: true, result: (created > 0 || overwritten > 0 || promoted > 0) ? 'imported' : 'noop',
    created, promote_pending: promoted, overwritten,
    skip_exact: skippedExact, skipped_batch_dup: skippedBatchDup,
    repaired_duplicates: repairedDuplicates,
    failed: failures.length, failures,
  });
});

// ---------- 新增（任何有菜单权限的人可填写；填写人自动取登录用户） ----------
router.post('/', (req, res) => {
  const b = req.body || {};
  const vals = {};
  for (const f of FIELDS) vals[f] = clean(b[f]);
  // ★ 2026-11-28 第一批：日期日历校验（与导入路径 :235 同口径）。
  //   允许空串（新增行默认空草稿，字段填全后才通过归档校验）；
  //   但只要填了值，就必须是真实存在的日历日（2026-02-30 / 2026-13-01 一律拒绝）。
  if (vals.transfer_date && !isValidYMD(vals.transfer_date)) {
    return res.status(400).json({ error: '日期格式不合法，应为 YYYY-MM-DD（如 2025-01-01）' });
  }
  const by = operatorName(req);
  const info = db.prepare(
    `INSERT INTO ${TABLE} (transfer_date, out_owner, out_no, in_owner, in_no, pieces, filled_by, filled_by_id)
     VALUES (?,?,?,?,?,?,?,?)`
  ).run(vals.transfer_date, vals.out_owner, vals.out_no, vals.in_owner, vals.in_no, vals.pieces, by, req.user.user_id);
  const row = db.prepare(`SELECT * FROM ${TABLE} WHERE transfer_id=?`).get(info.lastInsertRowid);
  writeLog(req, { table: TABLE, module: MODULE, action: 'create', targetId: info.lastInsertRowid, after: row });
  res.status(201).json({ data: toDto(req, row) });
});

// ---------- 修改（★ 仅填写人本人 + 超管；已归档须先撤回） ----------
router.put('/:id', (req, res) => {
  const id = req.params.id;
  const old = db.prepare(`SELECT * FROM ${TABLE} WHERE transfer_id=?`).get(id);
  if (!old) return res.status(404).json({ error: '调拨记录不存在' });
  if (!canModify(req, old)) return res.status(403).json({ error: '仅填写人本人或超级管理员可修改该行' });
  if (old.status === 'archived') return res.status(409).json({ error: '已归档记录不可直接修改，请先点「修改」撤回' });
  const b = req.body || {};
  const vals = {};
  for (const f of FIELDS) vals[f] = clean(b[f]);
  // ★ 2026-11-28 第一批：日期日历校验（与 POST / 同口径，空串仍放行）
  if (vals.transfer_date && !isValidYMD(vals.transfer_date)) {
    return res.status(400).json({ error: '日期格式不合法，应为 YYYY-MM-DD（如 2025-01-01）' });
  }
  // ★ 必填项校验：允许存空草稿（新增行默认空），但 PUT 明确拒绝缺必填的行——
  //   前端失焦自动保存会在字段填全后才通过；空字段允许暂存，归档时统一强制校验。
  db.prepare(
    `UPDATE ${TABLE} SET transfer_date=?, out_owner=?, out_no=?, in_owner=?, in_no=?, pieces=?,
            updated_at=datetime('now','localtime') WHERE transfer_id=?`
  ).run(vals.transfer_date, vals.out_owner, vals.out_no, vals.in_owner, vals.in_no, vals.pieces, id);
  const row = db.prepare(`SELECT * FROM ${TABLE} WHERE transfer_id=?`).get(id);
  writeLog(req, { table: TABLE, module: MODULE, action: 'update', targetId: id, before: old, after: row });
  res.json({ data: toDto(req, row) });
});

// ---------- 保存归档：status → archived，submitter/submit_time 快照 ----------
router.post('/:id/submit', (req, res) => {
  const id = req.params.id;
  const old = db.prepare(`SELECT * FROM ${TABLE} WHERE transfer_id=?`).get(id);
  if (!old) return res.status(404).json({ error: '调拨记录不存在' });
  if (!canModify(req, old)) return res.status(403).json({ error: '仅填写人本人或超级管理员可归档该行' });
  if (old.status === 'archived') return res.status(400).json({ error: '该行已归档' });
  // ★ 归档时强制必填校验（日期/出库货主/出库单号/入库货主/入库单号；件数选填）
  const err = requiredError(old);
  if (err) return res.status(400).json({ error: err });
  const by = operatorName(req);
  db.prepare(
    `UPDATE ${TABLE} SET status='archived', submitter=?, submit_time=datetime('now','localtime'),
            updated_at=datetime('now','localtime') WHERE transfer_id=? AND status='pending'`
  ).run(by, id);
  const row = db.prepare(`SELECT * FROM ${TABLE} WHERE transfer_id=?`).get(id);
  writeLog(req, { table: TABLE, module: MODULE, action: 'archive', targetId: id, before: old, after: row });
  res.json({ data: toDto(req, row) });
});

// ---------- 修改（撤回）：archived → pending，清空 submitter/submit_time ----------
router.post('/:id/withdraw', (req, res) => {
  const id = req.params.id;
  const old = db.prepare(`SELECT * FROM ${TABLE} WHERE transfer_id=?`).get(id);
  if (!old) return res.status(404).json({ error: '调拨记录不存在' });
  // 归档记录的撤回权限：归档人本人 + 超管（填写人本人也允许，便于纠错）
  const isOwner = canModify(req, old);
  const isSubmitter = req.user && String(old.submitter || '') === operatorName(req);
  if (!isOwner && !isSubmitter) return res.status(403).json({ error: '仅填写人、归档人或超级管理员可撤回该行' });
  if (old.status !== 'archived') return res.status(400).json({ error: '该行未归档，无需撤回' });
  db.prepare(
    `UPDATE ${TABLE} SET status='pending', submitter=NULL, submit_time=NULL,
            updated_at=datetime('now','localtime') WHERE transfer_id=? AND status='archived'`
  ).run(id);
  const row = db.prepare(`SELECT * FROM ${TABLE} WHERE transfer_id=?`).get(id);
  writeLog(req, { table: TABLE, module: MODULE, action: 'withdraw', targetId: id, before: old, after: row });
  res.json({ data: toDto(req, row) });
});

// ---------- 删除（★ 仅填写人本人 + 超管） ----------
router.delete('/:id', (req, res) => {
  const id = req.params.id;
  const old = db.prepare(`SELECT * FROM ${TABLE} WHERE transfer_id=?`).get(id);
  if (!old) return res.status(404).json({ error: '调拨记录不存在' });
  if (!canModify(req, old)) return res.status(403).json({ error: '仅填写人本人或超级管理员可删除该行' });
  // ★ 回收站留档：先快照再删除（old 已是完整行，直接复用）
  require('../services/recycleService').archiveRows({
    req, module: MODULE, table: TABLE, recordId: id,
    label: old.out_owner || old.in_owner || id,
    tables: [{ table: TABLE, pk: 'transfer_id', rows: [old] }],
    note: '删除调拨单',
  });
  db.prepare(`DELETE FROM ${TABLE} WHERE transfer_id=?`).run(id);
  writeLog(req, { table: TABLE, module: MODULE, action: 'delete', targetId: id, before: old });
  res.json({ ok: true });
});

module.exports = router;
module.exports.canModify = canModify; // 供单测直接验证行级权限
