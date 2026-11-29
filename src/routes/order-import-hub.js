// ============================================================================
// routes/order-import-hub.js · 独立「订单导入」模块 API
// ----------------------------------------------------------------------------
// 所有数据只写 oih_batches / oih_rows，与 orders / customers / work_hours
// 等既有业务表完全无关联（用户需求：仅做导入 + 对这批数据的分析）。
// 挂载点：/api/order-import-hub，菜单权限 path = oih_import。
// ============================================================================
const express = require('express');
const multer = require('multer');
const db = require('../db');
const { auth } = require('../middleware/auth');
const { menuGate } = require('../middleware/rbac');
const hub = require('../services/orderImportHub');
const expressRegion = require('../services/expressRegion');
const expressMap = require('../services/expressMap');
const regionNormalize = require('../services/regionNormalize');

const router = express.Router();
const crypto = require('crypto');
const path = require('path');
// ★ 高危清空（删批次/清空全部）：任何人须在请求体带 opPassword 才允许执行（前端弹窗只是体验层）
const { checkOpPasscode } = require('../services/opPasscode');
const { sendServerError } = require('../utils/errorResponse');
const { escLike } = require('../utils/likeEscape');
// ★ 2026-11-28：历史数据清理（仅超管）。核心逻辑在 services/oihPurge.js，CLI 与本路由共用。
const { roleGate } = require('../middleware/rbac');
const purgeSvc = require('../services/oihPurge');
const purgeJob = require('../services/oihPurgeJob');
const audit = require('../services/auditLog');
const { backupWholeDb } = require('../db/safety');
// ★ 2026-11-28：看板预聚合统计（异步重建，明细查询不受影响）
const oihStats = require('../services/oihStats');
const statsJob = require('../services/oihStatsJob');
// ★ 2026-11-28：手动重新归类（按日期范围按最新规则重跑分类，>2万行走子进程）
const reclassJob = require('../services/oihReclassifyJob');
// 分片上传：单片上限 8MB（远低于常见网关 10~20MB 限制）
const CHUNK_LIMIT = 8 * 1024 * 1024;
// ★ 2026-11-28 第二批：整文件上传 200MB → 30MB。
//   前端已改走 /stream/* 分片通道（每批 1000 行 ≈ 1-2MB），此整文件端点无前端调用；
//   但保留兼容外部调用，30MB 足够且避免 200MB×N 并发直接打爆 2GB 机器内存。
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 30 * 1024 * 1024 } });
const chunkUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: CHUNK_LIMIT } });
const gate = menuGate('oih_import');

// 内置申通规则查询（一次性预编译，供导入批量判定复用）
function makeLegacy() {
  let exact = null, prov = null;
  try {
    exact = db.prepare('SELECT region_class FROM shentong_region_class WHERE province=? AND city=?');
    prov = db.prepare('SELECT region_class FROM shentong_region_class WHERE province=? AND city IS NULL');
  } catch (e) { /* 表不存在时忽略 */ }
  return (p, c) => {
    if (!p) return null;
    try {
      if (c && exact) { const r = exact.get(p, c); if (r) return r.region_class; }
      if (prov) { const r = prov.get(p); if (r) return r.region_class; }
    } catch (e) { /* ignore */ }
    return null;
  };
}

// 查询/分析参数解析（日期、平台、快递公司、地区、货主、单号）
// ★ 2026-11-24：已移除「仅申通」选项——集成查询默认返回全部快递公司。
//   地区分析的申通/偏远口径由 dashboard 内部的 carrier_scope 独立控制，与这里无关。
// ★ 2026-11-29：opts 支持 { dateField, start, end } 覆盖日期字段/范围。
//   冷热分离用同一套过滤逻辑查两张表：统计表 dateField='stat_date' + 冷段日期，
//   原表热段 dateField='order_date' + 热段日期。不传 opts 时行为与以前完全一致。
function parseFilters(q, opts = {}) {
  const dateField = opts.dateField || 'order_date';
  const hasStart = Object.prototype.hasOwnProperty.call(opts, 'start');
  const hasEnd = Object.prototype.hasOwnProperty.call(opts, 'end');
  const f = {
    start: String(hasStart ? (opts.start || '') : (q.start || '')),
    end: String(hasEnd ? (opts.end || '') : (q.end || '')),
    platform: String(q.platform || ''), carrier: String(q.carrier || ''),
    region: String(q.region || ''), owner: String(q.owner || ''),
    q: String(q.q || '').trim(),
  };
  const where = [], args = [];
  if (f.start) { where.push(dateField + '>=?'); args.push(f.start); }
  if (f.end) { where.push(dateField + '<=?'); args.push(f.end); }
  if (f.platform && f.platform !== '全部') { where.push('platform=?'); args.push(f.platform); }
  if (f.carrier && f.carrier !== '全部') {
    // ★ 2026-11-24：严格按数据里真实的 carrier 值精确匹配。
    //   不拿物流映射表补全、不把未命中编码归类到标准名——「是什么代码就还是什么代码」。
    where.push('carrier=?');
    args.push(f.carrier);
  }
  if (f.region && f.region !== '全部') { where.push('region_class=?'); args.push(f.region); }
  if (f.owner && f.owner !== '全部') { where.push('owner_name LIKE ? ESCAPE char(92)'); args.push('%' + escLike(f.owner) + '%'); }
  if (f.q) {
    // 单号优先（支持多个：逗号/空格分隔），忽略日期条件。
    // ★ 性能关键：单号是完整数字时走「精确匹配/=ybill」命中 idx_oih_waybill 索引，
    //   绝不用 LIKE '%xxx%'（230万行全表扫描会卡死 FaaS）。仅当含非数字模糊词才降级 LIKE。
    const nos = f.q.split(/[,，、\s;；]+/).filter(Boolean).slice(0, 500);
    if (nos.length > 1) { where.push(`waybill_no IN (${nos.map(() => '?').join(',')})`); args.push(...nos); }
    else if (/^\d{8,}$/.test(f.q)) { where.push('waybill_no=?'); args.push(f.q); }
    else { where.push('waybill_no LIKE ? ESCAPE char(92)'); args.push(escLike(f.q) + '%'); } // 前缀匹配可用索引
  }
  return { f, where, args, sqlWhere: where.length ? 'WHERE ' + where.join(' AND ') : '' };
}

// ----------------------------------------------------------------------------
// GET /api/order-import-hub/meta — 平台/快递公司/货主等筛选项
// ★ 性能：筛选项（platform/carrier/owner）对 230万行做 DISTINCT 很慢，缓存 5 分钟；
//   导入/删除数据时调用 invalidateMeta() 立即失效。批次列表轻量，每次实时查。
// ----------------------------------------------------------------------------
let _metaCache = { at: 0, platforms: [], carriers: [], owners: [] };
const META_TTL = 5 * 60 * 1000;
function invalidateMeta() { _metaCache.at = 0; try { invalidateDashCache(); } catch (e) {} }

// ---------------------------------------------------------------------------
// ★ 2026-11-28：导入完成后触发「异步」统计重建（单飞，绝不阻塞导入响应）
//   用户要求：导入接口不能等 1~2 秒，统计表在后台静默更新。
// ---------------------------------------------------------------------------
function triggerStatsRebuild() {
  try {
    if (statsJob.isRunning()) return false;
    const job = statsJob.begin();
    if (!job) return false;
    // 清掉旧缓存：重建完成前 dashboard 会走旧统计表/实时回退
    try { invalidateDashCache(); } catch (e) { /* ignore */ }
    const dbPath = oihStats.dbPathOf(db);
    oihStats.rebuild(dbPath).then(() => {
      statsJob.finish('done');
      try { invalidateDashCache(); } catch (e) { /* ignore */ }
      console.log('[oih-stats] 后台重建完成');
    }).catch((e) => {
      statsJob.finish('failed', e);
      console.warn('[oih-stats] 后台重建失败：' + e.message);
    });
    return true;
  } catch (e) {
    console.warn('[oih-stats] 触发重建异常：' + e.message);
    return false;
  }
}

router.get('/meta', auth, gate, (req, res) => {
  try {
    if (Date.now() - _metaCache.at > META_TTL) {
      // ★ 2026-11-24：快递公司筛选项 = 数据里实际存在的 carrier 值（导入映射后落库的真实值）。
      //   「是什么代码就还是什么代码」——不拿物流映射表补全，不把未命中的编码归类到标准名，
      //   也不臆造数据里不存在的值（避免列表出现圆通快递4/国内邮政小包等数据里没有的选项）。
      const carrierOptions = db.prepare(
        "SELECT DISTINCT carrier FROM oih_rows WHERE carrier IS NOT NULL AND TRIM(carrier)<>'' ORDER BY carrier"
      ).all().map((r) => r.carrier);
      _metaCache = {
        at: Date.now(),
        platforms: db.prepare('SELECT DISTINCT platform FROM oih_rows WHERE platform IS NOT NULL ORDER BY platform').all().map((r) => r.platform),
        carriers: carrierOptions,
        carrierOptions,
        owners: db.prepare('SELECT DISTINCT owner_name FROM oih_rows WHERE owner_name IS NOT NULL AND owner_name!=\'\' ORDER BY owner_name LIMIT 2000').all().map((r) => r.owner_name),
      };
    }
    const batches = db.prepare(`
      SELECT b.*,
        (SELECT COUNT(*) FROM oih_rejects r WHERE r.batch_id=b.batch_id AND r.reason_type='duplicate') AS reject_duplicate,
        (SELECT COUNT(*) FROM oih_rejects r WHERE r.batch_id=b.batch_id AND r.reason_type!='duplicate') AS reject_failed
      FROM oih_batches b ORDER BY b.batch_id DESC LIMIT 50
    `).all();
    res.json({ platforms: _metaCache.platforms, carriers: _metaCache.carriers, carrierOptions: _metaCache.carrierOptions, owners: _metaCache.owners, batches, allPlatforms: hub.PLATFORM_KEYS });
  } catch (e) {
    sendServerError(res, e);
  }
});

// ----------------------------------------------------------------------------
// 导入核心：把一份 Excel buffer 解析 + 分流 + 批量写入（直传与分片合并共用）
// 返回 { ok, result | error, status }
// ----------------------------------------------------------------------------
function importBuffer(buf, fileName, operator, t0) {
  let sheets;
  try { sheets = hub.readWorkbook(buf); }
  catch (e) { return { ok: false, status: 400, error: e.message }; }
  const withData = sheets.filter((s) => s.headers.length && s.rows.length);
  if (!withData.length) return { ok: false, status: 400, error: '工作簿中没有可导入的数据行（请保留首行表头）' };

  const batchInfo = db.prepare(
    'INSERT INTO oih_batches (file_name, platform_count, total_rows, operator, status) VALUES (?,?,?,?,?)'
  ).run(fileName, withData.length, withData.reduce((s, x) => s + x.rows.length, 0), operator, 'processing');
  const batchId = Number(batchInfo.lastInsertRowid);

  const resolveRule = expressRegion.createResolver(db);
  const legacy = makeLegacy();
  // ★ 2026-11-24：导入时优先用系统设置「物流映射」解析快递公司（实时读取，无缓存）
  const mapResolve = expressMap.createResolver(db);
  let inserted = 0, skipped = 0, failed = 0, filtered = 0;
  const sheetStats = [];
  // seen: dedupKey → 首次出现的 {sheet,row,waybill}，用于生成精确的重复原因
  const seen = new Map();

  const ins = db.prepare(`
    INSERT INTO oih_rows (batch_id,platform,sheet_name,waybill_no,owner_name,shop_name,
      express_company,carrier,is_shentong,order_date,to_province,to_city,to_district,
      region_class,quantity,receiver_name,receiver_address,raw_json)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
  `);
  const insReject = db.prepare(`
    INSERT INTO oih_rejects (batch_id,platform,sheet_name,excel_row,reason_type,reason,waybill_no,owner_name,raw_json)
    VALUES (?,?,?,?,?,?,?,?,?)
  `);
  function reject(platform, sheetName, rowNo, type, reason, waybill, owner, rawJson) {
    try { insReject.run(batchId, platform, sheetName, rowNo, type, reason, waybill || null, owner || null, rawJson); } catch (e) {}
  }

  try {
    db.exec('BEGIN');
    for (const sheet of withData) {
      const platform = hub.detectPlatform(sheet.sheetName, sheet.headers) || sheet.sheetName || '未知';
      const col = hub.buildColumnMap(sheet.headers, platform);
      const rule = hub.PLATFORM_RULES[platform] || {};
      let sIns = 0, sSkip = 0, sFail = 0, sFilter = 0;
      for (let rowIdx = 0; rowIdx < sheet.rows.length; rowIdx++) {
        const arr = sheet.rows[rowIdx];
        const excelRow = rowIdx + 2; // 表头占第 1 行
        const get = (field) => hub.getField(col, arr, field);
        const waybill = get('waybill_no');
        const ownerName = get('owner_name');
        const rawCarrier = get('express_company');
        const carrier = hub.normalizeCarrier(rawCarrier || platform, platform, waybill, mapResolve);
        const region = hub.resolveRegion(get('to_province'), get('to_city'), get('to_district'), get('receiver_address'));
        const cls = hub.classify(region, carrier, resolveRule, legacy);
        const sample = {};
        sheet.headers.forEach((h, i) => {
          if (i < 30 && arr[i] != null && String(arr[i]).trim()) sample[h] = String(arr[i]).slice(0, 120);
        });
        let rawJson = '';
        try { rawJson = JSON.stringify(sample); } catch (e) { rawJson = ''; }

        // ① 平台状态过滤（风速类型/吉客云状态/快麦·聚水潭单号状态）
        if (rule.filter) {
          const f = rule.filter;
          const val = hub.rawByHeader(sheet.headers, arr, f.field);
          if (!f.allow.includes(val)) {
            sFilter++; filtered++;
            reject(platform, sheet.sheetName, excelRow, 'filtered',
              `${f.field}为「${val || '空'}」，仅统计 ${f.allow.join('/')}`, waybill, ownerName, rawJson);
            continue;
          }
        }

        // ★ 快递公司为 N（normalizeCarrier 后为空）→ 跳过，不入库（2026-11-22 用户确认）
        if (!carrier) {
          sFilter++; filtered++;
          reject(platform, sheet.sheetName, excelRow, 'filtered',
            `快递公司原始值为「${rawCarrier || platform}」，无法识别，跳过`, waybill, ownerName, rawJson);
          continue;
        }

        // ★ 2026-11-24：快递单号为空或占位值（NA/#N/A/#NA/合计: 等）→ 跳过，不入库。
        //   放在此处（状态过滤后、去重前），覆盖旺店通「合计:」汇总行等垃圾数据。
        if (hub.isPlaceholderWaybill(waybill)) {
          sFilter++; filtered++;
          reject(platform, sheet.sheetName, excelRow, 'filtered',
            `快递单号为空白/占位值「${waybill || '空'}」，跳过`, waybill, ownerName, rawJson);
          continue;
        }
        if (!waybill && !ownerName) {
          sFail++; failed++;
          reject(platform, sheet.sheetName, excelRow, 'empty',
            '快递单号与货主名称均为空，无法定位订单', waybill, ownerName, rawJson);
          continue;
        }
        // ② 去重 key：百世附加「订单号」(SO单号)——同单号不同订单号视为新订单
        const extra = rule.dedupKeyExtra ? hub.rawByHeader(sheet.headers, arr, rule.dedupKeyExtra) : '';
        const dedupKey = waybill ? 'W:' + waybill + '|' + extra
          : `R:${platform}|${ownerName}|${get('receiver_address')}|${get('order_date')}`;
        if (seen.has(dedupKey)) {
          sSkip++; skipped++;
          const first = seen.get(dedupKey);
          const reason = waybill
            ? `快递单号「${waybill}」${extra ? `（${rule.dedupKeyExtra}=${extra}）` : ''}在本批次重复，首次出现于 ${first.sheet} 第 ${first.row} 行`
            : `同平台/货主/地址/日期组合重复，首次出现于 ${first.sheet} 第 ${first.row} 行`;
          reject(platform, sheet.sheetName, excelRow, 'duplicate', reason, waybill, ownerName, rawJson);
          continue;
        }
        seen.set(dedupKey, { sheet: sheet.sheetName, row: excelRow, waybill });

        try {
          ins.run(
            batchId, platform, sheet.sheetName, waybill || null,
            ownerName || null, get('shop_name') || null,
            rawCarrier || null, carrier || null, hub.isShentong(carrier) ? 1 : 0,
            hub.cellDate(get('order_date')) || null,
            region.province || null, region.city || null, region.district || null,
            cls, hub.cellNumber(get('quantity')),
            get('receiver_name') || null, get('receiver_address') || null, rawJson,
          );
          sIns++; inserted++;
        } catch (e) {
          sFail++; failed++;
          reject(platform, sheet.sheetName, excelRow, 'write_error',
            '写入失败：' + e.message, waybill, ownerName, rawJson);
        }
      }
      sheetStats.push({
        sheet: sheet.sheetName, platform,
        detectedColumns: Object.keys(col).length,
        total: sheet.rows.length, inserted: sIns, skipped: sSkip, failed: sFail, filtered: sFilter,
      });
    }
    db.prepare('UPDATE oih_batches SET inserted_rows=?,skipped_rows=?,failed_rows=?,status=?,finished_at=datetime(\'now\',\'localtime\') WHERE batch_id=?')
      .run(inserted, skipped, failed, 'done', batchId);
    db.exec('COMMIT');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch (e2) { /* ignore */ }
    db.prepare('UPDATE oih_batches SET status=?,message=?,finished_at=datetime(\'now\',\'localtime\') WHERE batch_id=?')
      .run('failed', e.message, batchId);
    return { ok: false, status: 500, error: '导入失败（已回滚）：' + e.message, batchId };
  }

  return {
    ok: true,
    result: {
      batchId, fileName, platformCount: withData.length,
      total: inserted + skipped + failed + filtered, inserted, skipped, failed, filtered,
      elapsedMs: Date.now() - t0, sheets: sheetStats,
    },
  };
}

// ----------------------------------------------------------------------------
// POST /api/order-import-hub/import — 直传（小文件 < 网关限制时走这里）
// ----------------------------------------------------------------------------
router.post('/import', auth, gate, upload.single('file'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: '请上传 Excel 文件' });
  const r = importBuffer(req.file.buffer, req.file.originalname || 'upload.xlsx',
    req.user?.display_name || req.user?.username || '未知', Date.now());
  if (!r.ok) return res.status(r.status).json({ error: r.error, ...(r.batchId ? { batchId: r.batchId } : {}) });
  // ★ 异步重建统计表（不阻塞本响应）
  const statsRebuilding = triggerStatsRebuild();
  res.json({ ...r.result, statsRebuilding });
});

// ----------------------------------------------------------------------------
// 分片上传（大文件，绕过网关单请求体大小限制）
//   POST /upload/init   {fileName,fileSize,totalChunks} → {uploadId}
//   POST /upload/chunk  multipart: uploadId, idx, chunk → {received,total}
//   POST /upload/finish {uploadId} → 合并分片 + 调用 importBuffer
//   POST /upload/abort  {uploadId} → 清理会话
// ----------------------------------------------------------------------------
router.post('/upload/init', auth, gate, (req, res) => {
  try {
    const fileName = String(req.body.fileName || '').slice(0, 255) || 'upload.xlsx';
    const fileSize = Number(req.body.fileSize) || 0;
    const totalChunks = Number(req.body.totalChunks) || 0;
    if (!totalChunks || totalChunks > 1000) return res.status(400).json({ error: '分片数量无效' });
    const uploadId = crypto.randomBytes(16).toString('hex');
    db.prepare('INSERT INTO oih_upload_sessions (upload_id,file_name,file_size,total_chunks) VALUES (?,?,?,?)')
      .run(uploadId, fileName, fileSize, totalChunks);
    res.json({ uploadId, chunkSize: CHUNK_LIMIT });
  } catch (e) { sendServerError(res, e); }
});

router.post('/upload/chunk', auth, gate, chunkUpload.single('chunk'), (req, res) => {
  try {
    const uploadId = String(req.body.uploadId || '');
    const idx = Number(req.body.idx);
    if (!uploadId || !Number.isInteger(idx) || idx < 0) return res.status(400).json({ error: '分片参数无效' });
    const sess = db.prepare('SELECT * FROM oih_upload_sessions WHERE upload_id=?').get(uploadId);
    if (!sess || sess.status !== 'uploading') return res.status(400).json({ error: '上传会话不存在或已结束，请重新上传' });
    if (!req.file) return res.status(400).json({ error: '缺少分片数据' });
    db.prepare('INSERT OR REPLACE INTO oih_upload_chunks (upload_id,idx,data) VALUES (?,?,?)')
      .run(uploadId, idx, req.file.buffer);
    const received = db.prepare('SELECT COUNT(*) c FROM oih_upload_chunks WHERE upload_id=?').get(uploadId).c;
    db.prepare('UPDATE oih_upload_sessions SET received=? WHERE upload_id=?').run(received, uploadId);
    res.json({ received, total: sess.total_chunks });
  } catch (e) { sendServerError(res, e); }
});

function cleanupUpload(uploadId) {
  db.prepare('DELETE FROM oih_upload_chunks WHERE upload_id=?').run(uploadId);
  db.prepare('DELETE FROM oih_upload_sessions WHERE upload_id=?').run(uploadId);
}

router.post('/upload/finish', auth, gate, (req, res) => {
  const uploadId = String(req.body.uploadId || '');
  if (!uploadId) return res.status(400).json({ error: '缺少 uploadId' });
  const sess = db.prepare('SELECT * FROM oih_upload_sessions WHERE upload_id=?').get(uploadId);
  if (!sess) return res.status(400).json({ error: '上传会话不存在，请重新上传' });
  if (sess.status === 'merging' || sess.status === 'done') return res.status(409).json({ error: '该会话正在合并或已完成，请勿重复提交' });
  const chunks = db.prepare('SELECT idx,data FROM oih_upload_chunks WHERE upload_id=? ORDER BY idx').all(uploadId);
  if (chunks.length !== sess.total_chunks) {
    return res.status(400).json({ error: `分片不完整：已收到 ${chunks.length}/${sess.total_chunks}，请重新上传` });
  }
  db.prepare('UPDATE oih_upload_sessions SET status=\'merging\' WHERE upload_id=?').run(uploadId);
  const t0 = Date.now();
  try {
    const buf = Buffer.concat(chunks.map((c) => Buffer.from(c.data)));
    cleanupUpload(uploadId); // 合并后先释放暂存，再执行耗时导入
    const r = importBuffer(buf, sess.file_name, req.user?.display_name || req.user?.username || '未知', t0);
    if (!r.ok) return res.status(r.status).json({ error: r.error, ...(r.batchId ? { batchId: r.batchId } : {}) });
    // ★ 异步重建统计表（不阻塞本响应）
    const statsRebuilding = triggerStatsRebuild();
    res.json({ ...r.result, statsRebuilding });
  } catch (e) {
    try { cleanupUpload(uploadId); } catch (e2) {}
    sendServerError(res, e);
  }
});

router.post('/upload/abort', auth, gate, (req, res) => {
  const uploadId = String(req.body.uploadId || '');
  if (!uploadId) return res.status(400).json({ error: '缺少 uploadId' });
  cleanupUpload(uploadId);
  res.json({ ok: true });
});

// ============================================================================
// 分批流式导入（FaaS 环境根治方案）
//   浏览器端用 SheetJS 解析 xlsx → 按 1000 行/批传 JSON → 服务端每批一个小事务。
//   服务端不再整体解析 33MB 文件，单请求内存/时长可控，避免 FaaS 实例被回收。
//   会话状态全部落 DB（oih_batches / oih_dedup），重启/多实例都能续传。
//   POST /stream/init   {fileName,totalRows} → {batchId}
//   POST /stream/rows   {batchId,sheet,platform,headers,rows,startRow} → 本批计数
//   POST /stream/finish {batchId} → 汇总结果
//   POST /stream/abort  {batchId} → 删除该批次全部数据
// ============================================================================
router.post('/stream/init', auth, gate, (req, res) => {
  try {
    const fileName = String(req.body.fileName || 'upload.xlsx').slice(0, 255);
    const totalRows = Number(req.body.totalRows) || 0;
    const operator = req.user?.display_name || req.user?.username || '未知';
    const info = db.prepare(
      "INSERT INTO oih_batches (file_name,platform_count,total_rows,operator,status) VALUES (?,?,?,?,'streaming')"
    ).run(fileName, 0, totalRows, operator);
    res.json({ batchId: Number(info.lastInsertRowid) });
  } catch (e) { sendServerError(res, e); }
});

router.post('/stream/rows', auth, gate, (req, res) => {
  const t0 = Date.now();
  const batchId = Number(req.body.batchId);
  const sheet = String(req.body.sheet || '');
  const platform = String(req.body.platform || sheet || '未知');
  const headers = Array.isArray(req.body.headers) ? req.body.headers.map((h) => String(h == null ? '' : h)) : [];
  const rows = Array.isArray(req.body.rows) ? req.body.rows : [];
  const startRow = Number(req.body.startRow) || 2;
  if (!batchId || !headers.length || !rows.length) return res.status(400).json({ error: '批次或行数据无效' });
  const sess = db.prepare("SELECT * FROM oih_batches WHERE batch_id=? AND status='streaming'").get(batchId);
  if (!sess) return res.status(400).json({ error: '导入批次不存在或已结束，请重新上传' });

  const resolveRule = expressRegion.createResolver(db);
  const legacy = makeLegacy();
  // ★ 2026-11-24：分片流式导入同样使用系统设置「物流映射」
  const mapResolve = expressMap.createResolver(db);
  const col = hub.buildColumnMap(headers, platform);
  const rule = hub.PLATFORM_RULES[platform] || {};
  let sIns = 0, sSkip = 0, sFail = 0, sFilter = 0;

  const insRow = db.prepare(`
    INSERT INTO oih_rows (batch_id,platform,sheet_name,waybill_no,owner_name,shop_name,
      express_company,carrier,is_shentong,order_date,to_province,to_city,to_district,
      region_class,quantity,receiver_name,receiver_address,raw_json)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
  `);
  const insDedup = db.prepare('INSERT OR IGNORE INTO oih_dedup (batch_id,dedup_key,sheet_name,excel_row) VALUES (?,?,?,?)');
  const insReject = db.prepare(`
    INSERT INTO oih_rejects (batch_id,platform,sheet_name,excel_row,reason_type,reason,waybill_no,owner_name,raw_json)
    VALUES (?,?,?,?,?,?,?,?,?)
  `);
  // 查询重复行首次出现位置
  const findFirst = db.prepare('SELECT sheet_name,excel_row FROM oih_dedup WHERE batch_id=? AND dedup_key=?');

  try {
    db.exec('BEGIN');
    for (let i = 0; i < rows.length; i++) {
      const arr = rows[i];
      const excelRow = startRow + i;
      const get = (field) => hub.getField(col, arr, field);
      const waybill = get('waybill_no');
      const ownerName = get('owner_name');
      const rawCarrier = get('express_company');
      const carrier = hub.normalizeCarrier(rawCarrier || platform, platform, waybill, mapResolve);
      const region = hub.resolveRegion(get('to_province'), get('to_city'), get('to_district'), get('receiver_address'));
      const cls = hub.classify(region, carrier, resolveRule, legacy);
      const sample = {};
      headers.forEach((h, j) => { if (j < 30 && arr[j] != null && String(arr[j]).trim()) sample[h] = String(arr[j]).slice(0, 120); });
      let rawJson = '';
      try { rawJson = JSON.stringify(sample); } catch (e2) { rawJson = ''; }
      const rejectRow = (type, reason) => {
        try { insReject.run(batchId, platform, sheet, excelRow, type, reason, waybill || null, ownerName || null, rawJson); } catch (e2) {}
      };

      // ① 状态过滤
      if (rule.filter) {
        const f = rule.filter;
        const val = hub.rawByHeader(headers, arr, f.field);
        if (!f.allow.includes(val)) {
          sFilter++; rejectRow('filtered', `${f.field}为「${val || '空'}」，仅统计 ${f.allow.join('/')}`); continue;
        }
      }

      // ★ 快递公司为 N（normalizeCarrier 后为空）→ 跳过，不入库
      if (!carrier) { sFilter++; rejectRow('filtered', `快递公司原始值为「${rawCarrier || platform}」，无法识别，跳过`); continue; }

      // ★ 2026-11-24：快递单号为空或占位值（NA/#N/A/#NA/合计: 等）→ 跳过
      if (hub.isPlaceholderWaybill(waybill)) {
        sFilter++; rejectRow('filtered', `快递单号为空白/占位值「${waybill || '空'}」，跳过`); continue;
      }
      if (!waybill && !ownerName) {
        sFail++; rejectRow('empty', '快递单号与货主名称均为空，无法定位订单'); continue;
      }
      // ② 去重（落 DB，跨批共享）
      const extra = rule.dedupKeyExtra ? hub.rawByHeader(headers, arr, rule.dedupKeyExtra) : '';
      const dedupKey = waybill ? 'W:' + waybill + '|' + extra
        : `R:${platform}|${ownerName}|${get('receiver_address')}|${get('order_date')}`;
      const dup = insDedup.run(batchId, dedupKey, sheet, excelRow);
      if (dup.changes === 0) {
        sSkip++;
        const first = findFirst.get(batchId, dedupKey) || {};
        const reason = waybill
          ? `快递单号「${waybill}」${extra ? `（${rule.dedupKeyExtra}=${extra}）` : ''}重复，首次出现于 ${first.sheet_name || '?'} 第 ${first.excel_row || '?'} 行`
          : `同平台/货主/地址/日期组合重复`;
        rejectRow('duplicate', reason);
        continue;
      }
      try {
        insRow.run(
          batchId, platform, sheet, waybill || null, ownerName || null, get('shop_name') || null,
          rawCarrier || null, carrier || null, hub.isShentong(carrier) ? 1 : 0,
          hub.cellDate(get('order_date')) || null, region.province || null, region.city || null,
          region.district || null, cls, hub.cellNumber(get('quantity')),
          get('receiver_name') || null, get('receiver_address') || null, rawJson,
        );
        sIns++;
      } catch (e2) {
        sFail++; rejectRow('write_error', '写入失败：' + e2.message);
      }
    }
    // 累加批次计数
    db.prepare(`UPDATE oih_batches SET inserted_rows=inserted_rows+?,skipped_rows=skipped_rows+?,
      failed_rows=failed_rows+?,platform_count=(SELECT COUNT(DISTINCT platform) FROM oih_rows WHERE batch_id=?)
      WHERE batch_id=?`).run(sIns, sSkip, sFail, batchId, batchId);
    db.exec('COMMIT');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch (e2) {}
    return sendServerError(res, e);
  }
  res.json({ inserted: sIns, skipped: sSkip, failed: sFail, filtered: sFilter, elapsedMs: Date.now() - t0 });
});

router.post('/stream/finish', auth, gate, (req, res) => {
  const batchId = Number(req.body.batchId);
  if (!batchId) return res.status(400).json({ error: '缺少 batchId' });
  const sess = db.prepare("SELECT * FROM oih_batches WHERE batch_id=? AND status='streaming'").get(batchId);
  if (!sess) return res.status(400).json({ error: '导入批次不存在或已完成' });
  const rej = db.prepare("SELECT reason_type,COUNT(*) c FROM oih_rejects WHERE batch_id=? GROUP BY reason_type").all(batchId);
  const filtered = (rej.find((r) => r.reason_type === 'filtered') || {}).c || 0;
  db.prepare("UPDATE oih_batches SET status='done',finished_at=datetime('now','localtime') WHERE batch_id=?").run(batchId);
  invalidateMeta(); // 新数据入库 → 筛选项缓存失效
  // 清理去重表（数据已入库，释放空间）
  db.prepare('DELETE FROM oih_dedup WHERE batch_id=?').run(batchId);
  // ★ 异步重建统计表（不阻塞本响应）；前端提示「统计报表正在后台更新中，稍后刷新即可」
  const statsRebuilding = triggerStatsRebuild();
  res.json({
    batchId,
    fileName: sess.file_name,
    platformCount: sess.platform_count,
    inserted: sess.inserted_rows, skipped: sess.skipped_rows,
    failed: sess.failed_rows, filtered,
    total: sess.inserted_rows + sess.skipped_rows + sess.failed_rows + filtered,
    statsRebuilding,
  });
});

router.post('/stream/abort', auth, gate, (req, res) => {
  const batchId = Number(req.body.batchId);
  if (!batchId) return res.status(400).json({ error: '缺少 batchId' });
  db.exec('BEGIN');
  db.prepare('DELETE FROM oih_rows WHERE batch_id=?').run(batchId);
  db.prepare('DELETE FROM oih_rejects WHERE batch_id=?').run(batchId);
  db.prepare('DELETE FROM oih_dedup WHERE batch_id=?').run(batchId);
  db.prepare('DELETE FROM oih_batches WHERE batch_id=?').run(batchId);
  db.exec('COMMIT');
  invalidateMeta();
  res.json({ ok: true });
});

// ----------------------------------------------------------------------------
// GET /api/order-import-hub/query — 快递单号/货主查询（单号优先忽略日期）
// ----------------------------------------------------------------------------
router.get('/query', auth, gate, (req, res) => {
  try {
    const { f, sqlWhere, args } = parseFilters(req.query);
    const pageSize = Math.min(1000, Math.max(1, parseInt(req.query.pageSize || '50', 10) || 50));  // 2026-11-29 分页标准化：放宽到 ≤1000（前端统一条数下拉 20~1000）
    const total = db.prepare(`SELECT COUNT(*) c FROM oih_rows ${sqlWhere}`).get(...args).c;

    const COLS = `row_id,batch_id,platform,sheet_name,waybill_no,owner_name,shop_name,
        express_company,carrier,is_shentong,order_date,to_province,to_city,to_district,region_class,quantity,receiver_name,receiver_address`;

    let rows, page = 1, hasMore = false, hasPrev = false;
    const MAX_PAGE = 100;

    // -----------------------------------------------------------------------
    // ★ 2026-11-28：keyset 游标翻页（上一页/下一页）
    //   cursor = { d: 该页首/末行的 order_date, id: 该行的 row_id }
    //   dir=next → 取游标之后的 pageSize 条（正序条件 DESC）
    //   dir=prev → 反查游标之前的 pageSize 条（ASC），再反转回来
    //   实测 keyset 分页 0.2ms，而 OFFSET 深翻页要 2200ms。
    // -----------------------------------------------------------------------
    const curD = String(req.query.curDate || '');
    const curId = Number(req.query.curId || 0);
    const dir = String(req.query.dir || '');
    const andCur = curD && curId > 0;

    if (andCur && (dir === 'next' || dir === 'prev')) {
      const cmp = dir === 'next' ? '<' : '>';
      const order = dir === 'next' ? 'DESC' : 'ASC';
      // OR 条件需要用括号包住，避免与 sqlWhere 的 AND 混淆
      const cursorCond = `(order_date ${cmp} ? OR (order_date = ? AND row_id ${cmp} ?))`;
      const where = sqlWhere
        ? sqlWhere + ' AND ' + cursorCond
        : 'WHERE ' + cursorCond;
      const cargs = [...args, curD, curD, curId];
      const got = db.prepare(
        `SELECT ${COLS} FROM oih_rows ${where} ORDER BY order_date ${order}, row_id ${order} LIMIT ?`
      ).all(...cargs, pageSize + 1);   // 多取 1 条判断是否还有下一页
      hasMore = got.length > pageSize;
      rows = got.slice(0, pageSize);
      if (dir === 'prev') rows.reverse();  // 反查是 ASC，翻回来保持 DESC 展示
      hasPrev = true;  // 用游标翻页时，「上一页」总是可用（可能是第一页的前一条）
      page = Number(req.query.page || 1) || 1;
    } else {
      // ---------------------------------------------------------------------
      // 兼容传统页码：最多 100 页（防止 OFFSET 深翻页拖垮数据库）
      // ---------------------------------------------------------------------
      page = Math.max(1, parseInt(req.query.page || '1', 10) || 1);
      if (page > MAX_PAGE) {
        return res.status(400).json({
          error: '页码最多 100 页，请使用导出功能查询更久远的历史',
          pageLimit: MAX_PAGE,
        });
      }
      rows = db.prepare(
        `SELECT ${COLS} FROM oih_rows ${sqlWhere}
         ORDER BY order_date DESC, row_id DESC LIMIT ? OFFSET ?`
      ).all(...args, pageSize, (page - 1) * pageSize);
      hasMore = page * pageSize < total;
      hasPrev = page > 1;
    }

    // 游标：取本页首行和末行
    const cursor = rows.length ? {
      first: { d: rows[0].order_date || '', id: rows[0].row_id },
      last: { d: rows[rows.length - 1].order_date || '', id: rows[rows.length - 1].row_id },
    } : null;

    res.json({
      total, page, pageSize, dateIgnored: !!f.q, rows,
      cursor, hasMore, hasPrev, pageLimit: MAX_PAGE,
    });
  } catch (e) {
    sendServerError(res, e);
  }
});

// ----------------------------------------------------------------------------
// GET /api/order-import-hub/dashboard — 地区分析（保持原【各地区累计分布】数据契约）
// ★ 性能（2026-11-21）：230万行实时聚合在 FaaS 慢盘要 29s/504 超时。
//   地区数据在两次导入之间不变 → 结果缓存进 oih_dash_cache（DB 共享，多实例命中），
//   导入/删除时 invalidateDashCache() 清空。缓存未命中才查库并回填。
// ----------------------------------------------------------------------------
function invalidateDashCache() {
  try { db.prepare('DELETE FROM oih_dash_cache').run(); } catch (e) {}
}
// ----------------------------------------------------------------------------
// ★ 2026-11-29 冷热分离：从 oih_rows 实时聚合（仅供「完全热」最近 3 天使用）
//   与旧实时路径口径完全一致；日期范围由调用方通过 query 传入（最近 3 天走索引）。
// ----------------------------------------------------------------------------
function dashboardFromRawRows(db, query) {
    // ★ 2026-11-22 修复：地区分析只统计「有省市区」的行。
    // ★ 2026-11-24（需求4d）：只统计「已配置偏远规则」的快递公司；无配置回退申通口径。
    const { where, args } = parseFilters(query);
    let configuredCarriers = [];
    try {
      configuredCarriers = db.prepare('SELECT DISTINCT carrier FROM express_region_rules ORDER BY carrier')
        .all().map((r) => r.carrier);
    } catch (e) { /* 规则表不存在时忽略 */ }
    const carrierScope = { filtered: configuredCarriers.length > 0, carriers: configuredCarriers };
    const scopeClause = configuredCarriers.length
      ? `carrier IN (${configuredCarriers.map(() => '?').join(',')})`
      : 'is_shentong=1';
    const scopeArgs = configuredCarriers.length ? [...configuredCarriers] : [];
    const dashWhere = where.filter((w) => w !== 'is_shentong=1')
      .concat([scopeClause, "(to_province IS NOT NULL AND TRIM(to_province) <> '')"]);
    const dashSqlWhere = 'WHERE ' + dashWhere.join(' AND ');
    const dashArgs = [...args, ...scopeArgs];
    const total = db.prepare(`SELECT COUNT(*) c FROM oih_rows ${dashSqlWhere}`).get(...dashArgs).c;

    // 省份 → 分类映射（大偏远优先）
    const provinceClass = new Map();
    try {
      const ruleRows = db.prepare(
        "SELECT province, region_class FROM express_region_rules ORDER BY region_class"
      ).all();
      const PRIORITY = { '大偏远': 3, '小偏远': 2, '正常': 1 };
      for (const r of ruleRows) {
        const p = regionNormalize.resolveProvince(r.province);
        if (!p || p === '正常') continue;
        const cls = r.region_class === '大偏远' || r.region_class === '小偏远' ? r.region_class : '正常';
        const prev = provinceClass.get(p);
        if (!prev || (PRIORITY[cls] || 0) > (PRIORITY[prev] || 0)) provinceClass.set(p, cls);
      }
    } catch (e) { /* ignore */ }

    const provAgg = new Map();
    for (const r of db.prepare(`
      SELECT to_province AS province, COUNT(*) c FROM oih_rows ${dashSqlWhere} GROUP BY to_province
    `).all(...dashArgs)) {
      const p = regionNormalize.resolveProvince(r.province);
      if (!p) continue;
      provAgg.set(p, (provAgg.get(p) || 0) + r.c);
    }

    const byClass = { '大偏远': 0, '小偏远': 0, '正常': 0, '其他': 0 };
    const byClassProvince = { '大偏远': [], '小偏远': [], '正常': [] };
    for (const [province, count] of provAgg) {
      const cls = provinceClass.get(province) || '正常';
      byClass[cls] = (byClass[cls] || 0) + count;
      if (byClassProvince[cls]) {
        byClassProvince[cls].push({ province, count, pct: total ? +(count * 100 / total).toFixed(2) : 0 });
      }
    }
    for (const k of Object.keys(byClassProvince)) byClassProvince[k].sort((a, b) => b.count - a.count);

    let periodText = '';
    try {
      const dr = db.prepare(`SELECT MIN(order_date) mn, MAX(order_date) mx FROM oih_rows ${dashSqlWhere}`).get(...dashArgs);
      const fmt = (s) => {
        if (!s) return '';
        const m = String(s).match(/(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
        return m ? `${Number(m[2])}月${Number(m[3])}日` : String(s).slice(0, 10);
      };
      if (dr && dr.mn) periodText = (dr.mn === dr.mx ? fmt(dr.mx) : fmt(dr.mn) + '-' + fmt(dr.mx));
    } catch (e) { /* ignore */ }
    if (!periodText && query.start && query.end) {
      periodText = String(query.start).slice(5).replace('-', '月') + '日-' + String(query.end).slice(5).replace('-', '月') + '日';
    }

    const allPlatforms = db.prepare('SELECT DISTINCT platform FROM oih_rows WHERE platform IS NOT NULL ORDER BY platform')
      .all().map((r) => r.platform);
    const countedSet = new Set(db.prepare(`SELECT DISTINCT platform FROM oih_rows ${dashSqlWhere}`)
      .all(...dashArgs).map((r) => r.platform));
    const platformStats = {
      counted: allPlatforms.filter((p) => countedSet.has(p)),
      excluded: allPlatforms.filter((p) => !countedSet.has(p)).map((p) => {
        const hasRegion = db.prepare(
          "SELECT 1 FROM oih_rows WHERE platform=? AND to_province IS NOT NULL AND TRIM(to_province)<>'' LIMIT 1"
        ).get(p);
        let reason;
        if (!hasRegion) reason = '无收件省市区数据';
        else if (configuredCarriers.length) reason = '快递公司未配置偏远规则';
        else reason = '非申通快递';
        return { platform: p, reason };
      }),
    };

    let configSummary = { regionCarriers: [], expressMapCount: 0 };
    try {
      configSummary.regionCarriers = db.prepare(
        'SELECT carrier, COUNT(*) count FROM express_region_rules GROUP BY carrier ORDER BY carrier'
      ).all();
      configSummary.expressMapCount = expressMap.getItems(db).length;
    } catch (e) { /* ignore */ }

    return {
      total,
      remote_total: (byClass['大偏远'] || 0) + (byClass['小偏远'] || 0),
      by_class: byClass,
      by_class_province: byClassProvince,
      carrier_scope: carrierScope,
      platform_stats: platformStats,
      config_summary: configSummary,
      period_text: periodText,
      _source: 'rows-hot',
    };
}

router.get('/dashboard', auth, gate, (req, res) => {
  try {
    // ★ 2026-11-29 冷热分离：按查询日期范围判定冷/热/混合
    const split = oihStats.splitColdHot(req.query);
    const statsReady = oihStats.isReady(db);
    const statsStamp = statsReady ? oihStats.getMeta(db, 'last_build_at', '') : '';
    const rebuildStatus = statsJob.isRunning() ? 'rebuilding' : (statsReady ? 'ready' : 'pending');
    let statsMeta = null;
    try {
      const sm = oihStats.getStatus(db);
      statsMeta = {
        last_update_time: sm.lastBuildAt || null,
        rebuild_status: rebuildStatus,
      };
    } catch (e) { statsMeta = null; }
    const withStatsMeta = (obj) => (statsMeta ? { ...obj, stats_meta: statsMeta } : obj);

    const cacheKey = JSON.stringify({
      v: 8,                            // v8 = 冷热分离（带 mode/boundary）
      s: statsStamp,
      r: rebuildStatus,
      mode: split.mode,
      boundary: split.boundary.coldCutoff,
      start: req.query.start || '', end: req.query.end || '',
      platform: req.query.platform || '', carrier: req.query.carrier || '',
      region: req.query.region || '', owner: req.query.owner || '',
    });
    const hit = db.prepare('SELECT data FROM oih_dash_cache WHERE cache_key=?').get(cacheKey);
    if (hit) {
      res.json(withStatsMeta(JSON.parse(hit.data)));
      return;
    }

    // ------------------------------------------------------------------------
    // ① 冷数据（end <= 今天-3）：强制只查 oih_stats_province 聚合表，
    //    ★ 绝不查 oih_rows 明细大表（平台清单走 oih_stats_platforms 快照）。
    // ------------------------------------------------------------------------
    if (split.mode === 'cold') {
      if (!statsReady) {
        // 统计表尚未就绪：不能退回实时大表扫描 → 触发后台重建并返回「预热中」空结果
        if (!statsJob.isRunning()) triggerStatsRebuild();
        const warming = withStatsMeta({
          total: 0, remote_total: 0,
          by_class: { '大偏远': 0, '小偏远': 0, '正常': 0, '其他': 0 },
          by_class_province: { '大偏远': [], '小偏远': [], '正常': [] },
          carrier_scope: { filtered: false, carriers: [] },
          platform_stats: { counted: [], excluded: [] },
          config_summary: { regionCarriers: [], expressMapCount: 0 },
          period_text: '',
          _source: 'warming',
          _cold_hot: { mode: 'cold', boundary: split.boundary.coldCutoff },
        });
        res.json(warming);
        return;
      }
      const qctx = {
        rawQuery: req.query,
        parseFilters: (qq) => parseFilters(qq, {
          dateField: 'stat_date',
          start: split.cold ? split.cold.start : '',
          end: split.cold ? split.cold.end : '',
        }),
        coldOnly: true,
        resolveProvince: (x) => regionNormalize.resolveProvince(x),
        expressMapGetItems: (d) => expressMap.getItems(d),
      };
      try {
        const result = withStatsMeta(oihStats.dashboardFromStats(db, qctx));
        result._cold_hot = { mode: 'cold', boundary: split.boundary.coldCutoff };
        try { db.prepare('INSERT OR REPLACE INTO oih_dash_cache (cache_key,data) VALUES (?,?)').run(cacheKey, JSON.stringify(result)); } catch (e) {}
        res.json(result);
        return;
      } catch (e) {
        // ★ 冷数据查询失败绝不回退实时大表：明确报错，保证「不查 oih_rows」硬约束
        console.error('[oih-cold] 统计表查询失败（不回退实时大表）：' + e.message);
        return res.status(500).json({ ok: false, error: '冷数据聚合表查询失败，请稍后重试（未扫描明细原表）' });
      }
    }

    // ------------------------------------------------------------------------
    // ② 混合（跨冷热）：统计表查冷段 + oih_rows 只查最近 3 天热段 → 内存合并
    // ------------------------------------------------------------------------
    if (split.mode === 'mixed' && statsReady) {
      const qctx = {
        rawQuery: req.query,
        parseFilters: (qq) => parseFilters(qq, {
          dateField: 'stat_date',
          start: split.cold ? split.cold.start : '',
          end: split.cold ? split.cold.end : '',
        }),
        coldOnly: false,
        hotParseFilters: (qq) => parseFilters(qq, {
          dateField: 'order_date',
          start: split.hot ? split.hot.start : '',
          end: split.hot ? split.hot.end : '',
        }),
        resolveProvince: (x) => regionNormalize.resolveProvince(x),
        expressMapGetItems: (d) => expressMap.getItems(d),
      };
      try {
        const result = withStatsMeta(oihStats.dashboardFromStats(db, qctx));
        result._cold_hot = { mode: 'mixed', boundary: split.boundary.coldCutoff, cold: split.cold, hot: split.hot };
        try { db.prepare('INSERT OR REPLACE INTO oih_dash_cache (cache_key,data) VALUES (?,?)').run(cacheKey, JSON.stringify(result)); } catch (e) {}
        res.json(result);
        return;
      } catch (e) {
        console.warn('[oih-mixed] 冷热合并查询失败，回退实时聚合：' + e.message);
      }
    }

    // ------------------------------------------------------------------------
    // ③ 完全热（最近 3 天）：直接查 oih_rows 中最近 3 天（走索引，毫秒级）
    //    若统计表未就绪但用户只查最近 3 天，也能正常工作（不受冷数据约束限制）。
    // ------------------------------------------------------------------------
    if (split.mode === 'hot') {
      const hotQuery = { ...req.query, start: split.hot.start, end: split.hot.end };
      const result = withStatsMeta(dashboardFromRawRows(db, hotQuery));
      result._cold_hot = { mode: 'hot', boundary: split.boundary.coldCutoff, hot: split.hot };
      try { db.prepare('INSERT OR REPLACE INTO oih_dash_cache (cache_key,data) VALUES (?,?)').run(cacheKey, JSON.stringify(result)); } catch (e) {}
      res.json(result);
      return;
    }

    // ------------------------------------------------------------------------
    // ④ 混合但统计表未就绪：触发后台重建，回退实时大表（仅此一次预热窗口）
    // ------------------------------------------------------------------------
    if (split.mode === 'mixed' && !statsReady) {
      if (!statsJob.isRunning()) triggerStatsRebuild();
    }

    // ------------------------------------------------------------------------
    // ④ 兜底：混合但统计表未就绪 / 合并查询异常 → 实时大表聚合（仅此预热窗口）
    //    导入完成后 triggerStatsRebuild() 会把统计表补上，后续查询即走冷热分离。
    // ------------------------------------------------------------------------
    const result = withStatsMeta(dashboardFromRawRows(db, req.query));
    result._cold_hot = { mode: split.mode, boundary: split.boundary.coldCutoff, fallback: true };
    try { db.prepare('INSERT OR REPLACE INTO oih_dash_cache (cache_key,data) VALUES (?,?)').run(cacheKey, JSON.stringify(result)); } catch (e) {}
    res.json(result);
  } catch (e) {
    sendServerError(res, e);
  }
});

// ----------------------------------------------------------------------------
// GET /api/order-import-hub/export — 导出查询结果（服务端 xlsx，上限 10 万行）
// ----------------------------------------------------------------------------
router.get('/export', auth, gate, (req, res) => {
  try {
    const { sqlWhere, args } = parseFilters(req.query);
    const rows = db.prepare(`
      SELECT waybill_no,platform,sheet_name,owner_name,shop_name,carrier,order_date,
        to_province,to_city,to_district,region_class,receiver_address
      FROM oih_rows ${sqlWhere} ORDER BY order_date DESC, row_id DESC LIMIT 500000
    `).all(...args);
    const xlsx = require('xlsx');
    const aoa = [['快递单号', '平台', '来源Sheet', '货主', '店铺', '快递公司', '日期', '省', '市', '区县', '地区分类', '收件地址']];
    rows.forEach((r) => aoa.push([
      r.waybill_no, r.platform, r.sheet_name, r.owner_name, r.shop_name, r.carrier,
      r.order_date, r.to_province, r.to_city, r.to_district, r.region_class, r.receiver_address,
    ]));
    const ws = xlsx.utils.aoa_to_sheet(aoa);
    ws['!cols'] = aoa[0].map(() => ({ wch: 16 }));
    const wb = xlsx.utils.book_new();
    xlsx.utils.book_append_sheet(wb, ws, '订单明细');
    const buf = xlsx.write(wb, { type: 'buffer', bookType: 'xlsx' });
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment;filename*=UTF-8\'\'' + encodeURIComponent('订单导入查询.xlsx'));
    res.send(buf);
  } catch (e) {
    sendServerError(res, e);
  }
});

// ----------------------------------------------------------------------------
// GET /api/order-import-hub/rejects — 查看导入异常明细（跳过/失败行）
//   参数：batchId（可选）、type（可选：duplicate/empty/write_error）、page/pageSize
// ----------------------------------------------------------------------------
router.get('/rejects', auth, gate, (req, res) => {
  try {
    const where = [], args = [];
    const batchId = Number(req.query.batchId);
    if (batchId) { where.push('batch_id=?'); args.push(batchId); }
    const type = String(req.query.type || '');
    if (type && type !== '全部') { where.push('reason_type=?'); args.push(type); }
    const sqlWhere = where.length ? 'WHERE ' + where.join(' AND ') : '';
    const page = Math.max(1, parseInt(req.query.page || '1', 10) || 1);
    const pageSize = Math.min(1000, Math.max(1, parseInt(req.query.pageSize || '50', 10) || 50));  // 2026-11-29 分页标准化：放宽到 ≤1000
    const total = db.prepare(`SELECT COUNT(*) c FROM oih_rejects ${sqlWhere}`).get(...args).c;
    const rows = db.prepare(`
      SELECT reject_id,batch_id,platform,sheet_name,excel_row,reason_type,reason,waybill_no,owner_name,raw_json,created_at
      FROM oih_rejects ${sqlWhere} ORDER BY reject_id DESC LIMIT ? OFFSET ?
    `).all(...args, pageSize, (page - 1) * pageSize);
    // 按原因类型汇总
    const summary = db.prepare(`SELECT reason_type, COUNT(*) c FROM oih_rejects ${sqlWhere} GROUP BY reason_type`).all(...args);
    res.json({ total, page, pageSize, summary, rows });
  } catch (e) { sendServerError(res, e); }
});

// GET /api/order-import-hub/rejects/export — 导出异常明细为 Excel
router.get('/rejects/export', auth, gate, (req, res) => {
  try {
    const where = [], args = [];
    const batchId = Number(req.query.batchId);
    if (batchId) { where.push('batch_id=?'); args.push(batchId); }
    const type = String(req.query.type || '');
    if (type && type !== '全部') { where.push('reason_type=?'); args.push(type); }
    const sqlWhere = where.length ? 'WHERE ' + where.join(' AND ') : '';
    const rows = db.prepare(`
      SELECT batch_id,platform,sheet_name,excel_row,reason_type,reason,waybill_no,owner_name,raw_json
      FROM oih_rejects ${sqlWhere} ORDER BY batch_id DESC, reject_id ASC LIMIT 500000
    `).all(...args);
    const xlsx = require('xlsx');
    const TYPE_LABEL = { duplicate: '重复跳过', filtered: '条件过滤', empty: '空数据失败', write_error: '写入失败' };
    const aoa = [['批次ID', '平台', '来源Sheet', 'Excel行号', '异常类型', '原因', '快递单号', '货主', '原始行数据']];
    rows.forEach((r) => aoa.push([
      r.batch_id, r.platform, r.sheet_name, r.excel_row, TYPE_LABEL[r.reason_type] || r.reason_type,
      r.reason, r.waybill_no, r.owner_name, r.raw_json,
    ]));
    const ws = xlsx.utils.aoa_to_sheet(aoa);
    ws['!cols'] = [{ wch: 10 }, { wch: 12 }, { wch: 14 }, { wch: 10 }, { wch: 12 }, { wch: 50 }, { wch: 20 }, { wch: 18 }, { wch: 80 }];
    const wb = xlsx.utils.book_new();
    xlsx.utils.book_append_sheet(wb, ws, '异常明细');
    const buf = xlsx.write(wb, { type: 'buffer', bookType: 'xlsx' });
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment;filename*=UTF-8\'\'' + encodeURIComponent('导入异常明细.xlsx'));
    res.send(buf);
  } catch (e) { sendServerError(res, e); }
});

// ----------------------------------------------------------------------------
// DELETE /api/order-import-hub/batch/:id — 清空某个批次（数据可全部推翻重做）
// ----------------------------------------------------------------------------
router.delete('/batch/:id', auth, gate, (req, res) => {
  // ★ 高危清空：口令校验（删批次），前端弹窗只是体验层
  if (!checkOpPasscode((req.body || {}).opPassword)) {
    return res.status(403).json({ error: '删除导入批次需要输入正确的确认口令' });
  }
  try {
    const id = Number(req.params.id);
    if (!id) return res.status(400).json({ error: '批次 ID 无效' });
    // ★ 回收站留档：在 BEGIN 之前先快照批次 + 明细（SQL 层直接 LIMIT 50000，避免 230 万行拉进内存）。
    //   恢复插入顺序：父批次 → 明细行 → 拒收 → 去重键；超大数据被服务标记 incomplete，只能靠备份恢复。
    const batchRows = db.prepare('SELECT * FROM oih_batches WHERE batch_id=?').all(id);
    const rowRows = db.prepare('SELECT * FROM oih_rows WHERE batch_id=? LIMIT 50000').all(id);
    const rejectRows = db.prepare('SELECT * FROM oih_rejects WHERE batch_id=? LIMIT 50000').all(id);
    const dedupRows = db.prepare('SELECT * FROM oih_dedup WHERE batch_id=? LIMIT 50000').all(id);
    const batch = batchRows[0] || null;
    require('../services/recycleService').archiveRows({
      req, module: '订单导入', table: 'oih_batches', recordId: id,
      label: (batch && batch.file_name) || String(id),
      tables: [
        { table: 'oih_batches', pk: 'batch_id', rows: batchRows },
        { table: 'oih_rows', pk: 'row_id', rows: rowRows },
        { table: 'oih_rejects', pk: 'reject_id', rows: rejectRows },
        { table: 'oih_dedup', pk: 'dedup_key', rows: dedupRows },
      ],
      extras: {
        batchId: id,
        snapshotLimits: { oih_rows: rowRows.length, oih_rejects: rejectRows.length, oih_dedup: dedupRows.length },
      },
      note: '删除导入批次（超大数据量仅保留前50000行摘要）',
    });
    db.exec('BEGIN');
    const r1 = db.prepare('DELETE FROM oih_rows WHERE batch_id=?').run(id);
    const r3 = db.prepare('DELETE FROM oih_rejects WHERE batch_id=?').run(id);
    const r2 = db.prepare('DELETE FROM oih_batches WHERE batch_id=?').run(id);
    db.exec('COMMIT');
    invalidateMeta();
    res.json({ ok: true, deletedRows: r1.changes, deletedRejects: r3.changes, deletedBatches: r2.changes });
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch (e2) { /* ignore */ }
    sendServerError(res, e);
  }
});

// 危险操作：清空全部导入数据（用户要求「数据可全部推翻重做」）
router.delete('/all', auth, gate, (req, res) => {
  // ★ 高危清空：口令校验（清空全部导入数据），前端弹窗只是体验层
  if (!checkOpPasscode((req.body || {}).opPassword)) {
    return res.status(403).json({ error: '清空全部导入数据需要输入正确的确认口令' });
  }
  try {
    // ★ 回收站留档（仅摘要）：全库可能有数百万行，不做逐行快照，只记录各表清空前行数；
    //   tables 为空 → 恢复会提示「快照中没有可恢复的数据」，需用清空前的整库备份恢复。
    const counts = {
      oih_batches: db.prepare('SELECT COUNT(*) c FROM oih_batches').get().c,
      oih_rows: db.prepare('SELECT COUNT(*) c FROM oih_rows').get().c,
      oih_rejects: db.prepare('SELECT COUNT(*) c FROM oih_rejects').get().c,
      oih_dedup: db.prepare('SELECT COUNT(*) c FROM oih_dedup').get().c,
    };
    require('../services/recycleService').archiveRows({
      req, module: '订单导入', table: 'oih_batches', recordId: 'all',
      label: '清空全部导入数据',
      tables: [],
      extras: { counts, summaryOnly: true },
      note: '清空全部导入数据（数据量过大，仅保留摘要，需通过备份恢复）',
    });
    db.exec('BEGIN');
    const r1 = db.prepare('DELETE FROM oih_rows').run();
    const r3 = db.prepare('DELETE FROM oih_rejects').run();
    const r2 = db.prepare('DELETE FROM oih_batches').run();
    // ★ 修复 B13：原漏清 oih_dedup，重复全量清空后残留脏数据（空间泄漏）
    const rd = db.prepare('DELETE FROM oih_dedup').run();
    db.exec('COMMIT');
    invalidateMeta();
    res.json({ ok: true, deletedRows: r1.changes, deletedRejects: r3.changes, deletedBatches: r2.changes, deletedDedup: rd.changes });
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch (e2) { /* ignore */ }
    sendServerError(res, e);
  }
});

// ============================================================================
//  历史数据清理 + VACUUM（2026-11-28）
// ----------------------------------------------------------------------------
//  需求：按时间批量删除旧的 oih_rows，但**保留 oih_batches 的批次统计信息**；
//        清理后可 VACUUM 把空间真正还给操作系统。
//
//  权限：仅 super_admin（前端隐藏只是体验层，这里 roleGate 才是真闸门）。
//  口令：改数据的操作必须带 opPassword（与「删除批次/清空全部」一致）。
//
//  为什么是异步任务而不是同步返回：
//    实测清理 179 万行需 10 秒、VACUUM 再 2~7 秒。同步 HTTP 会让网关/浏览器超时，
//    且用户完全看不到进度。→ 立即返回 jobId，前端轮询 /purge/status。
//
//  为什么 VACUUM 必须子进程：
//    实测 VACUUM 期间 Node 事件循环被完全阻塞（2 秒内定时器 0 次触发），
//    在主进程跑会让整站冻结。子进程崩溃是安全的（实测 integrity_check=ok）。
// ============================================================================

// 表结构由 server.js 启动时的 db.runMigrations() 统一负责（migrateOihPurge 已注册），
// 路由层不再做兜底补列——恢复标准自动迁移流程。

// 只有超管能访问本组接口
const superOnly = roleGate('super_admin');

// ============================================================================
//  看板预聚合统计（2026-11-28）
// ----------------------------------------------------------------------------
//  GET  /stats/status  —— 查询统计表是否就绪（任意登录用户可读）
//  POST /stats/rebuild —— 手动触发后台重建（仅超管）
// ============================================================================
router.get('/stats/status', auth, gate, (req, res) => {
  try {
    res.json({ ok: true, stats: oihStats.getStatus(db), job: statsJob.get() });
  } catch (e) { sendServerError(res, e, { ok: false }); }
});

router.post('/stats/rebuild', auth, gate, superOnly, (req, res) => {
  try {
    if (statsJob.isRunning()) {
      return res.status(409).json({ ok: false, error: '统计重建正在后台进行中，请稍候' });
    }
    const job = statsJob.begin();
    const dbPath = oihStats.dbPathOf(db);
    oihStats.rebuild(dbPath).then(() => {
      statsJob.finish('done');
      try { invalidateDashCache(); } catch (e) { /* ignore */ }
    }).catch((e) => {
      statsJob.finish('failed', e);
      console.warn('[oih-stats] 手动重建失败：' + e.message);
    });
    res.json({ ok: true, rebuilding: true });
  } catch (e) { sendServerError(res, e, { ok: false }); }
});

// --------------------------------- 预览（dry-run）---------------------------------
// POST /api/order-import-hub/purge/preview
// body: { months|years|before|keepBatches|beforeImport, includeInvalidDate? }
router.post('/purge/preview', auth, gate, superOnly, (req, res) => {
  try {
    const b = req.body || {};
    const p = purgeSvc.preview(db, {
      months: b.months, years: b.years, before: b.before,
      keepBatches: b.keepBatches, beforeImport: b.beforeImport,
      includeInvalidDate: !!b.includeInvalidDate,
    });
    const disk = purgeSvc.checkDiskSpace(purgeSvc.dbPathOf(db));
    res.json({ ok: true, preview: p, disk });
  } catch (e) {
    if (e && /必须指定清理口径|参数无效|需为/.test(e.message)) {
      return res.status(400).json({ ok: false, error: e.message });
    }
    sendServerError(res, e, { ok: false });
  }
});

// --------------------------------- 执行清理 ---------------------------------
// POST /api/order-import-hub/purge
// body: { months|years|before|keepBatches|beforeImport, includeInvalidDate?, opPassword }
// → { ok:true, jobId }
router.post('/purge', auth, gate, superOnly, (req, res) => {
  try {
    const b = req.body || {};

    if (!checkOpPasscode(b.opPassword)) {
      return res.status(403).json({ ok: false, error: '清理历史数据需要输入正确的确认口令' });
    }

    // ★ 并发保护：同一时刻只允许一个清理任务
    const running = purgeJob.currentOf(purgeJob.PURGE);
    if (running) {
      return res.status(409).json({
        ok: false,
        error: '已有清理任务正在进行（' + running.id + '），请等待完成',
        jobId: running.id,
      });
    }

    // 先做一次预览，确认真的有数据可删（空跑就立即返回，不建任务）
    const preview = purgeSvc.preview(db, {
      months: b.months, years: b.years, before: b.before,
      keepBatches: b.keepBatches, beforeImport: b.beforeImport,
      includeInvalidDate: !!b.includeInvalidDate,
    });
    if (preview.willDeleteRows === 0) {
      return res.json({ ok: true, noop: true, message: '没有符合条件的数据需要清理', preview });
    }

    const dbPath = purgeSvc.dbPathOf(db);
    const job = purgeJob.create(purgeJob.PURGE, {
      label: preview.label,
      willDelete: preview.willDeleteRows,
    });
    purgeJob.writeState(dbPath, { type: purgeJob.PURGE, id: job.id, at: Date.now() });

    // 异步执行（不阻塞响应）
    (async () => {
      try {
        const r = await purgeSvc.purge(db, {
          months: b.months, years: b.years, before: b.before,
          keepBatches: b.keepBatches, beforeImport: b.beforeImport,
          includeInvalidDate: !!b.includeInvalidDate,
          batchSize: b.batchSize,
          skipBackup: false,
          backupFn: (p) => backupWholeDb(p),
          onProgress: purgeJob.progressHandler(job.id, dbPath),
        });

        // 清理完成后让 /meta 与看板缓存立即失效（内存缓存）
        try { invalidateMeta(); } catch (e) { /* ignore */ }

        // 审计留痕
        try {
          audit.writeLog(req, {
            table: 'oih_rows,oih_rejects', module: '其他业务', action: 'delete',
            content: {
              kind: 'oih-history-purge',
              label: r.label,
              cutoff: r.cutoff,
              deletedRows: r.deletedRows,
              changedBatches: r.changedBatches,
              purgedRejects: r.purgedRejects,
              backupPath: r.backupPath,
            },
          });
        } catch (e) { /* 审计失败不阻断 */ }

        purgeJob.finish(job.id, 'done', { result: r });
        purgeJob.pruneDone();
      } catch (e) {
        console.error('[oih-purge] 失败：', e && e.message);
        purgeJob.finish(job.id, e && e.code === 'ABORTED' ? 'aborted' : 'failed', { error: e });
      } finally {
        // ★ 无论成败都必须清掉状态文件与通道锁，否则界面会永远卡在「进行中」
        purgeJob.clearState(dbPath);
      }
    })();

    res.json({ ok: true, jobId: job.id, preview });
  } catch (e) {
    if (e && /必须指定清理口径|参数无效|需为/.test(e.message)) {
      return res.status(400).json({ ok: false, error: e.message });
    }
    sendServerError(res, e, { ok: false });
  }
});

// --------------------------------- 任务状态 ---------------------------------
// GET /api/order-import-hub/purge/status?jobId=xxx
// 不传 jobId 时返回「当前是否有任务在跑 + 各自最新状态」，便于页面打开时恢复界面
router.get('/purge/status', auth, gate, superOnly, (req, res) => {
  try {
    const id = String(req.query.jobId || '');
    if (id) {
      const j = purgeJob.get(id);
      if (!j) return res.status(404).json({ ok: false, error: '任务不存在或已过期' });
      return res.json({ ok: true, job: j });
    }
    const p = purgeJob.currentOf(purgeJob.PURGE);
    const v = purgeJob.currentOf(purgeJob.VACUUM);
    res.json({
      ok: true,
      purgeRunning: !!p,
      vacuumRunning: !!v,
      purgeJob: p || null,
      vacuumJob: v || null,
    });
  } catch (e) {
    sendServerError(res, e, { ok: false });
  }
});

// --------------------------------- VACUUM ---------------------------------
// POST /api/order-import-hub/vacuum
// body: { opPassword }
// → { ok:true, jobId }
//
// ★ 单独一个接口（不与清理绑死）：用户要求「分开手动执行」，
//   前端点击时会明确提示「清理期间系统将会卡顿 1-2 秒，建议低峰期执行」。
router.post('/vacuum', auth, gate, superOnly, (req, res) => {
  try {
    const b = req.body || {};

    if (!checkOpPasscode(b.opPassword)) {
      return res.status(403).json({ ok: false, error: 'VACUUM 需要输入正确的确认口令' });
    }

    const running = purgeJob.currentOf(purgeJob.VACUUM);
    if (running) {
      return res.status(409).json({ ok: false, error: '已有 VACUUM 任务正在进行', jobId: running.id });
    }
    // VACUUM 与清理不能并发（都会抢写锁）
    const purging = purgeJob.currentOf(purgeJob.PURGE);
    if (purging) {
      return res.status(409).json({ ok: false, error: '清理任务正在进行中，请等待完成后再 VACUUM', jobId: purging.id });
    }

    const dbPath = purgeSvc.dbPathOf(db);
    const disk = purgeSvc.checkDiskSpace(dbPath);
    if (!disk.ok) {
      return res.status(400).json({
        ok: false,
        error: `磁盘可用空间不足（可用 ${disk.freeMB}MB，VACUUM 需要约 ${disk.requiredMB}MB）。请先清理磁盘。`,
        disk,
      });
    }

    const job = purgeJob.create(purgeJob.VACUUM, {});
    purgeJob.writeState(dbPath, { type: purgeJob.VACUUM, id: job.id, at: Date.now() });
    purgeJob.update(job.id, { phase: 'vacuum', message: 'VACUUM 进行中（独立进程，期间系统会短暂卡顿）' });

    (async () => {
      try {
        const r = await purgeSvc.runVacuum(dbPath, {
          onStatus: (s) => purgeJob.update(job.id, { phase: s.phase, message: s.message }),
        });
        try {
          audit.writeLog(req, {
            table: 'oih_rows', module: '其他业务', action: 'update',
            content: {
              kind: 'oih-vacuum',
              sizeBeforeMB: r.sizeBeforeMB,
              sizeAfterMB: r.sizeAfterMB,
              reclaimedMB: r.reclaimedMB,
              ms: r.ms,
            },
          });
        } catch (e) { /* ignore */ }
        purgeJob.finish(job.id, 'done', { result: r });
        purgeJob.pruneDone();
      } catch (e) {
        console.error('[oih-vacuum] 失败：', e && e.message);
        purgeJob.finish(job.id, 'failed', { error: e });
      } finally {
        purgeJob.clearState(dbPath);
      }
    })();

    res.json({ ok: true, jobId: job.id, disk });
  } catch (e) {
    sendServerError(res, e, { ok: false });
  }
});

// ============================================================================
//  手动重新归类（2026-11-28）
// ----------------------------------------------------------------------------
//  业务场景：偏远地区规则 / 物流映射更新后，历史导入订单的分类不自动更新
//  （saveRules 只按快递公司全量重算 region_class，且物流映射改动完全不触发重算）。
//  本接口按日期范围把 oih_rows 的 carrier / is_shentong / region_class
//  按最新规则整体重跑一遍（判定链路与导入时完全一致）。
//
//  性能：
//    · ≤ 2 万行 → 同步单事务直接跑（HTTP 内完成，<10s）
//    · > 2 万行 → 子进程 scripts/reclassify-worker.js 异步分批（1 万行/事务），
//      前端轮询 /refresh-classification/status 看进度
//
//  权限：仅 super_admin + 操作口令（与删除批次/清空全部一致）。
//  联动：完成后 invalidateMeta()（清看板缓存）+ triggerStatsRebuild()（重建统计表）。
// ============================================================================

const RECLASS_SYNC_LIMIT = 20000;      // 超过则走子进程（用户确认：主线程不阻塞）
const RECLASS_MAX_SPAN_DAYS = 366;     // 防误操作全表

// 同步路径核心：与 recalcOrdersByRange 同构，但作用于 oih_rows 且三字段一起重算
function reclassifyRangeSync(start, end) {
  const mapResolve = expressMap.createResolver(db);
  const resolveRule = expressRegion.createResolver(db);
  const legacy = expressRegion.makeLegacy(db);
  const rows = db.prepare(`
    SELECT row_id, platform, sheet_name, waybill_no, express_company,
           carrier, is_shentong, to_province, to_city, to_district, region_class
    FROM oih_rows WHERE order_date >= ? AND order_date <= ?
  `).all(start, end);
  const upd = db.prepare('UPDATE oih_rows SET carrier=?, is_shentong=?, region_class=? WHERE row_id=?');
  let updated = 0;
  db.exec('BEGIN');
  try {
    for (const r of rows) {
      const carrier2 = hub.normalizeCarrier(r.express_company, r.platform, r.waybill_no, mapResolve);
      const st2 = hub.isShentong(carrier2) ? 1 : 0;
      const cls2 = hub.classify(
        { province: r.to_province, city: r.to_city, district: r.to_district },
        carrier2 || r.carrier,
        resolveRule, legacy
      );
      if (carrier2 !== r.carrier || st2 !== r.is_shentong || cls2 !== r.region_class) {
        upd.run(carrier2, st2, cls2, r.row_id);
        updated++;
      }
    }
    db.exec('COMMIT');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch (e2) { /* ignore */ }
    throw e;
  }
  return { total: rows.length, updated };
}

// 异步路径：拉起子进程，解析 stdout 进度行 → 任务状态；完成后触发联动更新
function spawnReclassifyWorker(dbPath, start, end, onDone) {
  const { spawn } = require('child_process');
  const worker = path.join(__dirname, '..', '..', 'scripts', 'reclassify-worker.js');
  const child = spawn(process.execPath, [worker, dbPath, start, end], {
    cwd: path.dirname(worker),
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let stderrTail = '';
  if (child.stderr) {
    child.stderr.on('data', (d) => {
      stderrTail = (stderrTail + d.toString()).slice(-4000);
    });
  }
  if (child.stdout) {
    let buf = '';
    child.stdout.on('data', (d) => {
      buf += d.toString();
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        if (line === 'RECLASSIFY_OK') continue;
        try {
          const p = JSON.parse(line);
          reclassJob.setProgress(p.processed, p.total, p.updated,
            '已处理 ' + Number(p.processed).toLocaleString('en-US') + ' / ' + Number(p.total).toLocaleString('en-US') + ' 单');
        } catch (e) { /* 非进度行忽略 */ }
      }
    });
  }
  child.on('close', (code) => {
    if (code === 0) onDone(null);
    else onDone(new Error('重算子进程异常退出（code=' + code + '）：' + (stderrTail.split('\n').filter(Boolean).pop() || '无错误详情')));
  });
  return child;
}

function afterReclassifyDone(invalidate) {
  // 清看板缓存 + 筛选项缓存，并后台重建统计表（与导入完成后的联动一致）
  if (invalidate) { try { invalidateMeta(); } catch (e) { /* ignore */ } }
  triggerStatsRebuild();
}

// 行数预估（弹窗内提示「范围共 N 单」；轻量 COUNT，登录即可查）
router.get('/refresh-classification/count', auth, gate, (req, res) => {
  try {
    const start = String(req.query.start || '').trim();
    const end = String(req.query.end || '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(start) || !/^\d{4}-\d{2}-\d{2}$/.test(end) || start > end) {
      return res.json({ ok: true, total: 0 });
    }
    let total = 0;
    try {
      total = db.prepare('SELECT COUNT(*) c FROM oih_rows WHERE order_date >= ? AND order_date <= ?')
        .get(start, end).c;
    } catch (e) { total = 0; }
    res.json({ ok: true, total, asyncThreshold: RECLASS_SYNC_LIMIT });
  } catch (e) { sendServerError(res, e, { ok: false }); }
});

router.post('/refresh-classification', auth, gate, superOnly, (req, res) => {
  try {
    const b = req.body || {};
    if (!checkOpPasscode(b.opPassword)) {
      return res.status(403).json({ ok: false, error: '刷新订单分类需要输入正确的确认口令' });
    }
    const start = String(b.startDate || '').trim();
    const end = String(b.endDate || '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(start) || !/^\d{4}-\d{2}-\d{2}$/.test(end)) {
      return res.status(400).json({ ok: false, error: '请选择有效的开始/结束日期' });
    }
    if (start > end) {
      return res.status(400).json({ ok: false, error: '开始日期不能晚于结束日期' });
    }
    const spanDays = Math.round((new Date(end) - new Date(start)) / 86400000) + 1;
    if (spanDays > RECLASS_MAX_SPAN_DAYS) {
      return res.status(400).json({ ok: false, error: '日期范围不能超过 366 天，请缩小范围分批刷新' });
    }

    // ★ 任务锁：任何范围、任何模式，同一时刻只允许一个刷新任务
    if (reclassJob.isRunning()) {
      return res.status(409).json({ ok: false, error: '系统正在刷新中，请稍后' });
    }

    let tableExists = true;
    try { db.prepare('SELECT 1 FROM oih_rows LIMIT 1').get(); } catch (e) { tableExists = false; }
    if (!tableExists) {
      return res.json({ ok: true, noop: true, message: '暂无导入数据，无需刷新' });
    }

    const total = db.prepare(
      'SELECT COUNT(*) c FROM oih_rows WHERE order_date >= ? AND order_date <= ?'
    ).get(start, end).c;
    if (!total) {
      return res.json({ ok: true, noop: true, message: '所选日期范围内没有订单数据' });
    }

    const dbPath = oihStats.dbPathOf(db);
    const job = reclassJob.begin({ start, end, total });

    if (total <= RECLASS_SYNC_LIMIT) {
      // ---- 同步路径：单事务，HTTP 直接返回结果 ----
      try {
        reclassJob.update({ phase: 'reclassify', message: '正在重算（共 ' + total + ' 单，同步执行）…' });
        const r = reclassifyRangeSync(start, end);
        reclassJob.finish('done', { result: { mode: 'sync', total: r.total, updated: r.updated } });
        afterReclassifyDone(true);
        try {
          audit.writeLog(req, {
            table: 'oih_rows', module: '其他业务', action: 'update',
            content: { kind: 'oih-reclassify', mode: 'sync', start, end, total: r.total, updated: r.updated },
          });
        } catch (e) { /* 审计失败不阻断 */ }
        return res.json({ ok: true, mode: 'sync', total: r.total, updated: r.updated });
      } catch (e) {
        reclassJob.finish('failed', { error: e });
        return sendServerError(res, e, { ok: false });
      }
    }

    // ---- 异步路径：子进程分批，前端轮询进度 ----
    reclassJob.update({ phase: 'reclassify', message: '正在重算（共 ' + total + ' 单，后台执行）…' });
    spawnReclassifyWorker(dbPath, start, end, (err) => {
      if (err) {
        reclassJob.finish('failed', { error: err });
        console.error('[oih-reclassify] 失败：', err.message);
        return;
      }
      reclassJob.finish('done', { result: { mode: 'async', start, end } });
      afterReclassifyDone(true);
      try {
        audit.writeLog(req, {
          table: 'oih_rows', module: '其他业务', action: 'update',
          content: { kind: 'oih-reclassify', mode: 'async', start, end, total },
        });
      } catch (e) { /* ignore */
      }
      console.log('[oih-reclassify] 后台重算完成 ' + start + ' ~ ' + end);
    });
    return res.json({ ok: true, mode: 'async', jobId: job.id, total });
  } catch (e) { sendServerError(res, e, { ok: false }); }
});

// 任务状态轮询：running 时带进度，结束后带结果/错误（保留最后一次状态供前端收尾展示）
router.get('/refresh-classification/status', auth, gate, superOnly, (req, res) => {
  try {
    const j = reclassJob.get();
    if (!j) return res.json({ ok: true, running: false });
    return res.json({ ok: true, running: j.status === 'running', job: j });
  } catch (e) { sendServerError(res, e, { ok: false }); }
});

module.exports = router;
