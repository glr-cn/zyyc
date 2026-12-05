// ============================================================
//  充值记录（顶级直达主菜单）：快递充值 + 客户充值
//  ------------------------------------------------------------
//  本文件只负责：鉴权 → 取 req 参数 → 调 services/recharge.js → 响应 + 审计。
//  全部业务计算/校验/聚合已抽离到 src/services/recharge.js。
//
//  快照原则：充值/领用记录一经录入，金额、单价、单号数为快照；
//  单价变更实时生效，只影响「变更后新录入」的记录；历史记录不重算。
//  口径：操作员录「充值单号数」，总金额 = 单号 × 单价 后端反算（round2）。
//  编辑：单号数可改但按原快照单价反算金额（会改变库存，前端二次确认）。
//  软删除：充值/领用 DELETE 只打 is_deleted=1，并进回收站（可恢复）。
//  超额领用：qty > 实时 remaining 时 400 拦截，不允许扣成负数。
//  图片：multer memoryStorage → 魔数与大小校验 → BLOB 存 DB → /image/:id 鉴权读取。
//  权限：auth + menuGate('recharge_records')；写操作叠加 readonlyGate。
// ============================================================
const express = require('express');
const router = express.Router();
const db = require('../db');
const xlsx = require('xlsx');
const multer = require('multer');
const { auth } = require('../middleware/auth');
const { menuGate, readonlyGate } = require('../middleware/rbac');
const { writeLog } = require('../services/auditLog');
const { sendServerError } = require('../utils/errorResponse');
const svc = require('../services/recharge');

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } });

router.use(auth);
router.use(menuGate('recharge_records'));
router.use((req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS') return readonlyGate(req, res, next);
  next();
});

const MODULE = '其他业务'; // 沿用审计模块受控枚举，不新增

// 统一把服务层抛出的业务错误映射为 400 / 404（带 code 的优先）
function bizError(res, e) {
  if (e && (e.code === 404 || e.code === 400)) return res.status(e.code).json({ error: e.message });
  if (e && /必须大于|必填|已存在|已配置|不存在|已停用|不支持|格式|超过|请选择|不能|无需重复|未绑定/.test(e.message)) {
    return res.status(400).json({ error: e.message });
  }
  return sendServerError(res, e);
}

// ========== 充值账号（全局维护卡片） ==========
router.get('/accounts', (req, res) => {
  try { res.json(svc.listAccounts(db)); }
  catch (e) { return sendServerError(res, e); }
});
router.post('/accounts', (req, res) => {
  try {
    const r = svc.createAccount(db, req.body, req.user);
    writeLog(req, { table: svc.TABLE_ACCOUNT, module: MODULE, action: 'create', targetId: r.account_id, after: r });
    res.status(201).json(r);
  } catch (e) { return bizError(res, e); }
});
router.put('/accounts/:id', (req, res) => {
  try {
    const r = svc.updateAccount(db, Number(req.params.id), req.body);
    writeLog(req, { table: svc.TABLE_ACCOUNT, module: MODULE, action: 'update', targetId: r.account_id, after: r });
    res.json(r);
  } catch (e) { return bizError(res, e); }
});
router.delete('/accounts/:id', (req, res) => {
  try {
    const r = svc.deleteAccount(db, Number(req.params.id));
    writeLog(req, { table: svc.TABLE_ACCOUNT, module: MODULE, action: 'delete', targetId: r.account_id, before: r });
    res.json({ ok: true });
  } catch (e) { return bizError(res, e); }
});

// ========== 快递公司档案 ==========
router.get('/companies', (req, res) => {
  try { res.json(svc.listCompanies(db, req.query)); }
  catch (e) { return sendServerError(res, e); }
});

router.post('/companies', (req, res) => {
  try {
    const id = svc.createCompany(db, req.body, svc.operatorName(req));
    writeLog(req, { table: svc.TABLE_COMPANY, module: MODULE, action: 'create', targetId: id,
      after: { company_name: svc.clean(req.body.company_name), current_price: svc.round4(req.body.current_price),
        shop_ids: svc.sanitizeShopIds(db, req.body.shop_ids) } });
    res.status(201).json({ ok: true, company_id: id });
  } catch (e) { return bizError(res, e); }
});

router.put('/companies/:id', (req, res) => {
  try {
    const id = Number(req.params.id);
    const r = svc.updateCompany(db, id, req.body, svc.operatorName(req));
    writeLog(req, { table: svc.TABLE_COMPANY, module: MODULE, action: 'update', targetId: id,
      before: r.before, after: db.prepare(`SELECT * FROM ${svc.TABLE_COMPANY} WHERE company_id=?`).get(id),
      content: r.shops_changed ? { note: '绑定店铺变更', shop_ids: db.prepare('SELECT shop_id FROM rc_company_shops WHERE company_id=? ORDER BY shop_id').all(id).map((x) => x.shop_id) } : undefined });
    res.json({ ok: true, price_changed: r.price_changed });
  } catch (e) { return bizError(res, e); }
});

router.delete('/companies/:id', (req, res) => {
  try {
    const old = svc.deleteCompany(db, Number(req.params.id));
    writeLog(req, { table: svc.TABLE_COMPANY, module: MODULE, action: 'delete', targetId: req.params.id, before: old });
    res.json({ ok: true });
  } catch (e) { return bizError(res, e); }
});

router.get('/companies/:id/history', (req, res) => {
  try { res.json(svc.companyHistory(db, Number(req.params.id))); }
  catch (e) { return sendServerError(res, e); }
});

// ★ 某快递公司绑定的店铺明细（录入卡按公司动态拉取渲染）
router.get('/companies/:id/shops', (req, res) => {
  try { res.json(svc.listCompanyShops(db, Number(req.params.id))); }
  catch (e) { return bizError(res, e); }
});

// ========== 平台与店铺（独立账本，与系统客户资料彻底解耦） ==========
router.get('/platforms', (req, res) => {
  try { res.json(svc.listPlatforms(db, req.query)); }
  catch (e) { return sendServerError(res, e); }
});

router.post('/platforms', (req, res) => {
  try {
    const id = svc.createPlatform(db, req.body);
    writeLog(req, { table: svc.TABLE_PLATFORMS, module: MODULE, action: 'create', targetId: id,
      after: { platform_name: svc.clean(req.body.platform_name) } });
    res.status(201).json({ ok: true, platform_id: id });
  } catch (e) { return bizError(res, e); }
});

router.put('/platforms/:id', (req, res) => {
  try {
    const id = svc.updatePlatform(db, Number(req.params.id), req.body);
    writeLog(req, { table: svc.TABLE_PLATFORMS, module: MODULE, action: 'update', targetId: req.params.id,
      after: { platform_name: svc.clean(req.body.platform_name) } });
    res.json({ ok: true });
  } catch (e) { return bizError(res, e); }
});

router.delete('/platforms/:id', (req, res) => {
  try {
    svc.deletePlatform(db, Number(req.params.id));
    writeLog(req, { table: svc.TABLE_PLATFORMS, module: MODULE, action: 'delete', targetId: req.params.id });
    res.json({ ok: true });
  } catch (e) { return bizError(res, e); }
});

router.get('/shops', (req, res) => {
  try { res.json(svc.listShops(db, req.query)); }
  catch (e) { return sendServerError(res, e); }
});

router.post('/shops', (req, res) => {
  try {
    const id = svc.createShop(db, req.body);
    writeLog(req, { table: svc.TABLE_SHOPS, module: MODULE, action: 'create', targetId: id,
      after: { platform_id: svc.clean(req.body.platform_id), shop_name: svc.clean(req.body.shop_name) } });
    res.status(201).json({ ok: true, shop_id: id });
  } catch (e) { return bizError(res, e); }
});

router.put('/shops/:id', (req, res) => {
  try {
    svc.updateShop(db, Number(req.params.id), req.body);
    writeLog(req, { table: svc.TABLE_SHOPS, module: MODULE, action: 'update', targetId: req.params.id,
      after: { platform_id: svc.clean(req.body.platform_id), shop_name: svc.clean(req.body.shop_name) } });
    res.json({ ok: true });
  } catch (e) { return bizError(res, e); }
});

router.delete('/shops/:id', (req, res) => {
  try {
    svc.deleteShop(db, Number(req.params.id));
    writeLog(req, { table: svc.TABLE_SHOPS, module: MODULE, action: 'delete', targetId: req.params.id });
    res.json({ ok: true });
  } catch (e) { return bizError(res, e); }
});

// ========== 客户-快递关系（复用 customers 表） ==========
router.get('/customers', (req, res) => {
  try { res.json(svc.listCustomers(db, req.query)); }
  catch (e) { return sendServerError(res, e); }
});

router.get('/links', (req, res) => {
  try { res.json(svc.listLinks(db, req.query)); }
  catch (e) { return sendServerError(res, e); }
});

router.post('/links', (req, res) => {
  try {
    const id = svc.createLink(db, req.body, svc.operatorName(req));
    writeLog(req, { table: svc.TABLE_LINK, module: MODULE, action: 'create', targetId: id,
      after: { customer_id: req.body.customer_id, carrier: svc.clean(req.body.carrier), current_price: svc.round4(req.body.current_price) } });
    res.status(201).json({ ok: true, link_id: id });
  } catch (e) { return bizError(res, e); }
});

router.put('/links/:id', (req, res) => {
  try {
    const id = Number(req.params.id);
    const r = svc.updateLink(db, id, req.body, svc.operatorName(req));
    writeLog(req, { table: svc.TABLE_LINK, module: MODULE, action: 'update', targetId: id,
      before: r.before, after: db.prepare(`SELECT * FROM ${svc.TABLE_LINK} WHERE link_id=?`).get(id) });
    res.json({ ok: true, price_changed: r.price_changed });
  } catch (e) { return bizError(res, e); }
});

router.delete('/links/:id', (req, res) => {
  try {
    const old = svc.deleteLink(db, Number(req.params.id));
    writeLog(req, { table: svc.TABLE_LINK, module: MODULE, action: 'delete', targetId: req.params.id, before: old });
    res.json({ ok: true });
  } catch (e) { return bizError(res, e); }
});

router.get('/links/:id/history', (req, res) => {
  try { res.json(svc.linkHistory(db, Number(req.params.id))); }
  catch (e) { return sendServerError(res, e); }
});

// ========== 充值记录 ==========
router.get('/records', (req, res) => {
  try {
    // ★ 默认按批次聚合返回（汇总行 + records[] 明细）；前端旧行式渲染已切换为汇总模式。
    res.json(svc.queryRecordsGrouped(db, req.query));
  }
  catch (e) { return sendServerError(res, e); }
});

// 日历「有数据」标注：按 scope 取有充值记录的日期范围（yyyy-MM-dd[]）。
router.get('/coverage', (req, res) => {
  try { res.json(svc.recordCoverage(db, req.query)); }
  catch (e) { return sendServerError(res, e); }
});

router.get('/image/:id', (req, res) => {
  // ★ 诊断日志（裂图排查）：journalctl -u light-erp@<槽位> | grep '[image][get]'
  console.log('[image][get] 请求 id=' + req.params.id);
  try {
    const row = svc.readImage(db, Number(req.params.id));
    console.log('[image][get] id=' + req.params.id + ' 命中 mime=' + row.image_mime + ' blobLen=' + (row.image_blob && row.image_blob.length));
    // ★ Content-Type 双保险：显式 setHeader（res.set 内部也是 setHeader，这里按用户要求
    //   写明，mime 取自入库时校验过的 image_mime，杜绝 default charset/类型误判）
    res.setHeader('Content-Type', row.image_mime || 'application/octet-stream');
    // ★ 2026-11-29 裂图复发排查结论：后端二进制修复（c22ed47）本身有效，但旧坏图
    //   （JSON 体）已被浏览器按 max-age=3600 缓存——同一 URL 一小时内继续读缓存。
    //   改为 no-store 彻底禁缓存，前端 imgUrl() 同时追加时间戳双保险。
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Pragma', 'no-cache');
    // ★ 必须包成 Buffer 再 send（2026-11-29 裂图事故）：
    //   原生 node:sqlite 驱动返回 BLOB 为 Uint8Array，Express4 res.send 只认 Buffer，
    //   遇到 Uint8Array 会走 res.json() 把二进制序列化成 {"0":137,"1":80,...} 的 JSON
    //   ——前端 <img> 收到 JSON 直接裂图。wasm 驱动返回 Buffer 所以 E2E 一直没暴露。
    res.send(Buffer.from(row.image_blob));
  } catch (e) {
    console.warn('[image][get] id=' + req.params.id + ' 失败: ' + e.message);
    if (e && e.code === 404) return res.status(404).json({ error: e.message });
    return sendServerError(res, e);
  }
});

router.get('/records/export', (req, res) => {
  try {
    // ★ 导出保持「明细展开」模式（一行一店铺，财务要用透视表），另补批次号列（user 拍板）。
    //   批次小计：批内每行都带同值（filter/透视友好），批内单行时小计=金额。
    const { rows } = svc.queryRecords(db, { ...req.query, page: 1, pageSize: 200000, _export: true });
    const batchTotals = new Map();
    for (const r of rows) {
      if (!batchTotals.has(r.batch_id)) batchTotals.set(r.batch_id, { amount: 0, count: 0 });
      const t = batchTotals.get(r.batch_id);
      t.amount += r.amount; t.count += r.waybill_count;
    }
    const header = ['充值时间', '范围', '公司/客户', '店铺', '快递', '总金额', '单价(快照)', '充值单号(快照)', '批次号', '批次小计金额', '批次小计单号', '备注', '录入人', '创建时间'];
    const aoa = [header].concat(rows.map((r) => {
      const t = batchTotals.get(r.batch_id) || { amount: r.amount, count: r.waybill_count };
      return [
        r.recharge_time, r.scope === 'express' ? '快递充值' : '客户充值',
        r.scope === 'express' ? r.company_name : r.customer_name,
        r.scope === 'express' ? (r.customer_name || '未指定') : r.customer_name,
        r.carrier, r.amount, r.unit_price, r.waybill_count,
        r.batch_id || '', svc.round2(t.amount), t.count,
        r.remark, r.created_by, r.created_at,
      ];
    }));
    const ws = xlsx.utils.aoa_to_sheet(aoa);
    ws['!cols'] = header.map((h) => ({ wch: Math.max(10, String(h).length * 2) }));
    const wb = xlsx.utils.book_new();
    xlsx.utils.book_append_sheet(wb, ws, '充值记录');
    const buf = xlsx.write(wb, { type: 'buffer', bookType: 'xlsx', compression: true });
    const fname = '充值记录_' + new Date().toISOString().slice(0, 10).replace(/-/g, '') + '.xlsx';
    res.setHeader('Content-Disposition', "attachment; filename*=UTF-8''" + encodeURIComponent(fname));
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Cache-Control', 'no-store');
    writeLog(req, { table: svc.TABLE_RECORD, module: MODULE, action: 'export', targetId: 'all', content: { rows: rows.length } });
    res.send(buf);
  } catch (e) { return sendServerError(res, e); }
});

router.post('/records', upload.single('image'), (req, res) => {
  try {
    // ★ 单条录入也包进写事务，中途校验失败必须整段回滚。
    let r;
    svc.withImmediateTx(db, () => { r = svc.createRecord(db, req.body, req.file, req.user); });
    writeLog(req, { table: svc.TABLE_RECORD, module: MODULE, action: 'create', targetId: r.record_id,
      after: { scope: r.scope, amount: r.amount, waybill_count: r.waybill_count } });
    res.status(201).json({ ok: true, record_id: r.record_id, waybill_count: r.waybill_count, amount: r.amount });
  } catch (e) { return bizError(res, e); }
});

// ★ 批量录入（2026-11-29 快递充值按店铺拆分）：财务一笔打款拆多店铺，
//   整批回滚 —— 任一行校验失败/店铺失效，全部不落库（user 决议：绝不能出现"入了一半"的烂账）。
//   body.rows = [{ company_id, customer_id?, waybill_count, unit_price?, recharge_time, remark? }, ...]
//   图片：批量行共用一张打款截图（multipart 里 image 字段），随每行落库同一 BLOB 快照。
router.post('/records/batch', upload.single('image'), (req, res) => {
  try {
    let rows;
    try { rows = JSON.parse(req.body.rows || '[]'); } catch (_) { rows = null; }
    if (!Array.isArray(rows) || rows.length === 0) {
      const e = new Error('批量录入至少需要一行数据'); e.code = 400; throw e;
    }
    if (rows.length > 50) { const e = new Error('单次批量最多 50 行'); e.code = 400; throw e; }    // ★ 财务反馈：某店铺今天没充值（单号留空/0）是常态 —— 后端同口径过滤
    //   waybill_count <= 0 的行，全部过滤后为空才 400（与前端"跳过空行+二次确认"对齐）
    rows = rows.filter((r) => r && Number(r.waybill_count) > 0);
    // ★ m05790 诊断日志：后端收到的原始时间参数（journalctl -u light-erp@<slot> 可查）——
    //   若前端已清洗而后端仍报时间格式错，此处打印值即真相（区分前端脏值 vs 后端旧代码）
    console.log('[recharge][batch] 收到时间参数:', req.body.recharge_time, '| 有效行数:', rows.length);
    if (rows.length === 0) {
      const e = new Error('请至少填写一行有效的充值单号'); e.code = 400; throw e;
    }
    // ★ m05871 修复：FormData 根节点的共享时间（客户共享批量卡）必须并入每一行 ——
    //   旧行为只展开 row，recharge_time 留在 req.body 上，createRecord 收到 undefined → 400。
    //   行内自带 recharge_time（快递批量卡）优先，不被覆盖。
    const sharedTime = svc.clean(req.body.recharge_time);
    for (const row of rows) {
      if (sharedTime && !svc.clean(row.recharge_time)) row.recharge_time = sharedTime;
    }
    // ★ 批量录入整批原子：统一用 withImmediateTx（内部 BEGIN IMMEDIATE + __rcTxDepth 守卫），
    //   任一行校验失败/店铺失效全部回滚，绝不留"入了一半"的烂账。
    //   createRecord 自身无事务，withImmediateTx 内调用不会二次 BEGIN；批次号同样在事务内生成。
    const created = [];
    try {
      svc.withImmediateTx(db, () => {
        // 批次号在事务内生成：批内所有行打同一标记 → 流水列表按批 GROUP BY 合并为一行汇总。
        const batchId = 'batch_' + Date.now() + '_' + Math.random().toString(36).slice(2, 10);
        // ★ m05461 scope 支持：express（店铺行，默认，兼容旧调用）/ customer（共享单号批量，行带 link_id）
        const scope = req.body.scope === 'customer' ? 'customer' : 'express';
        for (const row of rows) {
          created.push(svc.createRecord(db, { ...row, scope }, req.file, req.user, batchId));
        }
      });
    } catch (err) {
      // 业务校验类错误（店铺未绑定/不存在/单价非法等）映射为 400，其余保持 500
      if (!(err.code === 404)) { const e400 = new Error(err.message); e400.code = 400; throw e400; }
      throw err;
    }
    writeLog(req, { table: svc.TABLE_RECORD, module: MODULE, action: 'create', targetId: 'batch',
      content: { batch: true, count: created.length,
        total_amount: svc.round2(created.reduce((s, x) => s + x.amount, 0)),
        total_count: created.reduce((s, x) => s + x.waybill_count, 0) } });
    res.status(201).json({ ok: true, records: created,
      total_amount: svc.round2(created.reduce((s, x) => s + x.amount, 0)),
      total_count: created.reduce((s, x) => s + x.waybill_count, 0) });
  } catch (e) { return bizError(res, e); }
});

router.put('/records/:id', upload.single('image'), (req, res) => {
  try {
    const r = svc.updateRecord(db, Number(req.params.id), req.body, req.file);
    writeLog(req, { table: svc.TABLE_RECORD, module: MODULE, action: 'update', targetId: req.params.id,
      before: r.before, after: r.after });
    res.json({ ok: true, waybill_count: r.waybill_count });
  } catch (e) { return bizError(res, e); }
});

// 软删除 + 回收站（同一事务：先归档快照，再打 is_deleted=1）
router.delete('/records/:id', (req, res) => {
  try {
    const id = Number(req.params.id);
    let old;
    svc.withImmediateTx(db, () => {
      old = svc.markRecordDeleted(db, id);
      require('../services/recycleService').archiveRows({
        req, module: '充值记录', table: svc.TABLE_RECORD, recordId: id,
        label: (old.scope === 'express' ? old.company_name : old.customer_name) + ' · ' + svc.round2(old.amount),
        deleteMode: 'soft',
        softUpdate: {
          table: svc.TABLE_RECORD,
          set: "is_deleted=0, deleted_at=NULL, updated_at=datetime('now','localtime')",
          where: 'record_id=?', params: [id],
        },
        tables: [],
        note: '充值记录软删除（回收站可恢复）',
      });
    });
    writeLog(req, { table: svc.TABLE_RECORD, module: MODULE, action: 'delete', targetId: id, before: old });
    res.json({ ok: true });
  } catch (e) { return bizError(res, e); }
});

// ★ 整批软删（2026-11-29 批量合并流水）：汇总行「删除」= 删整批，批内全部行进回收站（逐条归档可恢复）。
router.delete('/records/batch/:batchId', (req, res) => {
  try {
    const batchId = String(req.params.batchId || '');
    let olds;
    svc.withImmediateTx(db, () => {
      olds = svc.markBatchDeleted(db, batchId);
      const recycle = require('../services/recycleService');
      for (const old of olds) {
        recycle.archiveRows({
          req, module: '充值记录', table: svc.TABLE_RECORD, recordId: old.record_id,
          label: (old.scope === 'express' ? old.company_name : old.customer_name) + ' · ' + svc.round2(old.amount),
          deleteMode: 'soft',
          softUpdate: {
            table: svc.TABLE_RECORD,
            set: "is_deleted=0, deleted_at=NULL, updated_at=datetime('now','localtime')",
            where: 'record_id=?', params: [old.record_id],
          },
          tables: [],
          note: '整批删除（批次 ' + batchId + '，回收站可恢复）',
        });
      }
    });
    writeLog(req, { table: svc.TABLE_RECORD, module: MODULE, action: 'delete', targetId: batchId,
      content: { batch: true, count: olds.length,
        total_amount: svc.round2(olds.reduce((s, x) => s + x.amount, 0)) } });
    res.json({ ok: true, count: olds.length });
  } catch (e) { return bizError(res, e); }
});

// ========== 面单领用记录 ==========
router.get('/issues', (req, res) => {
  try { res.json(svc.queryIssues(db, req.query)); }
  catch (e) { return sendServerError(res, e); }
});

router.get('/issues/export', (req, res) => {
  try {
    const { rows } = svc.queryIssues(db, { ...req.query, page: 1, pageSize: 200000, _export: true });
    const header = ['领用时间', '客户', '快递', '领用数量', '领用人', '备注', '录入人', '创建时间'];
    const aoa = [header].concat(rows.map((r) => [
      r.issue_time, r.customer_name, r.carrier, r.quantity, r.issued_by || '', r.remark, r.created_by, r.created_at,
    ]));
    const ws = xlsx.utils.aoa_to_sheet(aoa);
    ws['!cols'] = header.map((h) => ({ wch: Math.max(10, String(h).length * 2) }));
    const wb = xlsx.utils.book_new();
    xlsx.utils.book_append_sheet(wb, ws, '面单领用');
    const buf = xlsx.write(wb, { type: 'buffer', bookType: 'xlsx', compression: true });
    const fname = '面单领用记录_' + new Date().toISOString().slice(0, 10).replace(/-/g, '') + '.xlsx';
    res.setHeader('Content-Disposition', "attachment; filename*=UTF-8''" + encodeURIComponent(fname));
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Cache-Control', 'no-store');
    writeLog(req, { table: svc.TABLE_ISSUE, module: MODULE, action: 'export', targetId: 'all', content: { rows: rows.length } });
    res.send(buf);
  } catch (e) { return sendServerError(res, e); }
});

router.post('/issues', (req, res) => {
  // ★ 诊断日志（2026-11-30 领用保存卡死排查）：journalctl -u light-erp@<槽位> | grep '[issue][create]'
  console.log('[issue][create] 入参:', JSON.stringify({
    link_id: req.body.link_id, quantity: req.body.quantity,
    issued_by: req.body.issued_by, issue_time: req.body.issue_time,
  }));
  try {
    const r = svc.createIssue(db, req.body, req.user);
    console.log('[issue][create] 成功:', r.issue_id, '剩余:', r.remaining_after);
    writeLog(req, { table: svc.TABLE_ISSUE, module: MODULE, action: 'create', targetId: r.issue_id,
      after: { link_id: req.body.link_id, quantity: req.body.quantity, issued_by: req.body.issued_by } });
    res.status(201).json({ ok: true, issue_id: r.issue_id, remaining_after: r.remaining_after });
  } catch (e) {
    console.error('[issue][create] 失败:', e.message);
    return bizError(res, e);
  }
});

// ★ 客户维度批量领用：单事务多条，任一条失败整批回滚
router.post('/issues/batch', (req, res) => {
  try {
    const r = svc.createIssuesBatch(db, req.body, req.user);
    writeLog(req, { table: svc.TABLE_ISSUE, module: MODULE, action: 'create', targetId: 'batch',
      after: { rows: r.rows, total_quantity: r.total_quantity, issued_by: req.body.issued_by } });
    res.status(201).json({ ok: true, rows: r.rows, total_quantity: r.total_quantity });
  } catch (e) { return bizError(res, e); }
});

router.put('/issues/:id', (req, res) => {
  try {
    const r = svc.updateIssue(db, Number(req.params.id), req.body);
    writeLog(req, { table: svc.TABLE_ISSUE, module: MODULE, action: 'update', targetId: req.params.id,
      before: r.before, after: r.after });
    res.json({ ok: true });
  } catch (e) { return bizError(res, e); }
});

// 软删除 + 回收站
router.delete('/issues/:id', (req, res) => {
  try {
    const id = Number(req.params.id);
    let old;
    svc.withImmediateTx(db, () => {
      old = svc.markIssueDeleted(db, id);
      require('../services/recycleService').archiveRows({
        req, module: '充值记录', table: svc.TABLE_ISSUE, recordId: id,
        label: old.customer_name + ' · ' + old.carrier + ' · ' + old.quantity + ' 个',
        deleteMode: 'soft',
        softUpdate: {
          table: svc.TABLE_ISSUE,
          set: "is_deleted=0, deleted_at=NULL, updated_at=datetime('now','localtime')",
          where: 'issue_id=?', params: [id],
        },
        tables: [],
        note: '面单领用记录软删除（回收站可恢复）',
      });
    });
    writeLog(req, { table: svc.TABLE_ISSUE, module: MODULE, action: 'delete', targetId: id, before: old });
    res.json({ ok: true });
  } catch (e) { return bizError(res, e); }
});

// ========== 库存统计 ==========
router.get('/stock', (req, res) => {
  try {
    const rows = svc.stockRows(db, req.query);
    res.json({ data: rows, total: rows.length });
  } catch (e) { return sendServerError(res, e); }
});

// 按月对账报表（纯只读聚合）：客户+快递维度 + 快递公司维度流水
router.get('/stock/monthly', (req, res) => {
  try {
    const customers = svc.monthlyStockRows(db, req.query);
    const express = svc.monthlyExpressRows(db, req.query);
    const shops = svc.monthlyShopRows(db, req.query);
    res.json({ ok: true, label: customers.label, start: customers.start, next: customers.next,
      customers: customers.rows, express: express.rows, shops: shops.rows });
  } catch (e) { return bizError(res, e); }
});

router.get('/stock/monthly/export', (req, res) => {
  try {
    const customers = svc.monthlyStockRows(db, req.query);
    const express = svc.monthlyExpressRows(db, req.query);
    const shops = svc.monthlyShopRows(db, req.query);
    const wb = xlsx.utils.book_new();
    // Sheet1：客户+快递对账（财务四列 + 本月充值金额）
    const h1 = ['客户', '快递', '期初结余单号', '本月充值单号', '本月领用单号', '期末结余单号', '本月充值金额'];
    const a1 = [h1].concat(customers.rows.map((r) => [
      r.customer_name, r.carrier, r.opening, r.month_recharge, r.month_issue, r.closing, r.month_amount,
    ]));
    const ws1 = xlsx.utils.aoa_to_sheet(a1);
    ws1['!cols'] = h1.map((h) => ({ wch: Math.max(12, String(h).length * 2) }));
    xlsx.utils.book_append_sheet(wb, ws1, '客户快递对账');
    // Sheet2：快递公司充值流水（无领用，只看金额）
    const h2 = ['快递公司', '期初单号', '本月充值单号', '本月充值金额', '期末单号'];
    const a2 = [h2].concat(express.rows.map((r) => [
      r.company_name, r.opening, r.month_recharge, r.month_amount, r.closing,
    ]));
    const ws2 = xlsx.utils.aoa_to_sheet(a2);
    ws2['!cols'] = h2.map((h) => ({ wch: Math.max(12, String(h).length * 2) }));
    xlsx.utils.book_append_sheet(wb, ws2, '快递公司流水');
    // Sheet3：公司×店铺成本拆分（2026-11-29 财务按店铺核算成本）
    const h3 = ['快递公司', '店铺', '本月充值单号', '本月充值金额'];
    const a3 = [h3].concat(shops.rows.map((r) => [
      r.company_name, r.shop_name, r.month_recharge, r.month_amount,
    ]));
    const ws3 = xlsx.utils.aoa_to_sheet(a3);
    ws3['!cols'] = h3.map((h) => ({ wch: Math.max(12, String(h).length * 2) }));
    xlsx.utils.book_append_sheet(wb, ws3, '公司店铺成本拆分');
    const buf = xlsx.write(wb, { type: 'buffer', bookType: 'xlsx', compression: true });
    const fname = '按月对账_' + customers.label.replace(/[^0-9A-Za-z~\-]/g, '') + '.xlsx';
    res.setHeader('Content-Disposition', "attachment; filename*=UTF-8''" + encodeURIComponent(fname));
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Cache-Control', 'no-store');
    writeLog(req, { table: svc.TABLE_RECORD, module: MODULE, action: 'export', targetId: 'monthly',
      content: { label: customers.label, customers: customers.rows.length, express: express.rows.length, shops: shops.rows.length } });
    res.send(buf);
  } catch (e) { return bizError(res, e); }
});

router.get('/stock/export', (req, res) => {
  try {
    const rows = svc.stockRows(db, req.query);
    const header = ['客户', '快递', '当前单价', '累计充值单号数', '累计领用单号数', '剩余库存'];
    const aoa = [header].concat(rows.map((r) => [
      r.customer_name, r.carrier, r.current_price, r.total_recharge, r.total_issued, r.remaining,
    ]));
    const ws = xlsx.utils.aoa_to_sheet(aoa);
    ws['!cols'] = header.map((h) => ({ wch: Math.max(12, String(h).length * 2) }));
    const wb = xlsx.utils.book_new();
    xlsx.utils.book_append_sheet(wb, ws, '库存统计');
    const buf = xlsx.write(wb, { type: 'buffer', bookType: 'xlsx', compression: true });
    const fname = '充值库存统计_' + new Date().toISOString().slice(0, 10).replace(/-/g, '') + '.xlsx';
    res.setHeader('Content-Disposition', "attachment; filename*=UTF-8''" + encodeURIComponent(fname));
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Cache-Control', 'no-store');
    writeLog(req, { table: svc.TABLE_LINK, module: MODULE, action: 'export', targetId: 'stock', content: { rows: rows.length } });
    res.send(buf);
  } catch (e) { return sendServerError(res, e); }
});

module.exports = router;
