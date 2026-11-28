#!/usr/bin/env node
// ============================================================================
//  reclassify-worker.js · 手动重新归类子进程（2026-11-28）
// ----------------------------------------------------------------------------
//  由 POST /refresh-classification 拉起（范围 > 2 万行时走本进程），独立执行：
//    按日期范围逐批（1 万行/事务）重跑 oih_rows 的分类三字段：
//      carrier / is_shentong  ← normalizeCarrier（物流映射实时读取，可能已变）
//      region_class           ← classify（expressRegion 规则 → 内置 legacy 兜底）
//
//  ★ 安全性：
//    · 只 UPDATE 三个分类字段，绝不 DELETE
//    · 每批一个独立事务：中途崩溃 = 已完成批次保留、未处理批次不动（重算幂等，可重跑）
//    · busy_timeout 10s：与主进程导入/统计重建短暂抢写锁时排队而非立即失败
//    · 崩溃/超时由父进程 finally 释放任务锁（同 stats-rebuild-worker 模式）
//
//  进度协议：stdout 逐行打印 JSON {"processed":n,"total":n,"updated":n}
//  成功标记：stdout 最后打印 RECLASSIFY_OK
//
//  用法：node reclassify-worker.js <dbPath> <startDate> <endDate>
// ============================================================================
'use strict';

const path = require('path');

const dbPath = process.argv[2];
const startDate = process.argv[3] || '';
const endDate = process.argv[4] || '';
if (!dbPath || !startDate || !endDate) {
  console.error('用法：node reclassify-worker.js <dbPath> <startDate> <endDate>');
  process.exit(2);
}
if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate) || !/^\d{4}-\d{2}-\d{2}$/.test(endDate) || startDate > endDate) {
  console.error('日期参数无效：' + startDate + ' ~ ' + endDate);
  process.exit(2);
}

const ROOT = path.join(__dirname, '..');
const { openDatabase } = require(path.join(ROOT, 'src', 'db', 'driver'));
const hub = require(path.join(ROOT, 'src', 'services', 'orderImportHub'));
const expressRegion = require(path.join(ROOT, 'src', 'services', 'expressRegion'));
const expressMap = require(path.join(ROOT, 'src', 'services', 'expressMap'));

const SELF_TIMEOUT_MS = 30 * 60 * 1000;
const watchdog = setTimeout(() => {
  console.error('reclassify 自身超时，主动退出');
  process.exit(3);
}, SELF_TIMEOUT_MS);
if (typeof watchdog.unref === 'function') watchdog.unref();

const BATCH = 10000;

function progress(processed, total, updated) {
  process.stdout.write(JSON.stringify({ processed, total, updated }) + '\n');
}

async function main() {
  const db = openDatabase(dbPath);
  try { db.exec('PRAGMA busy_timeout = 10000'); } catch (e) { /* 旧驱动无此接口则跳过 */ }

  // 规则解析器在任务开始时一次性构建（刷新期间规则变更由前端文案提示避免）
  const mapResolve = expressMap.createResolver(db);
  const resolveRule = expressRegion.createResolver(db);
  const legacy = expressRegion.makeLegacy(db);
  const normalizeCarrier = hub.normalizeCarrier;
  const isShentong = hub.isShentong;
  const classify = hub.classify;

  const total = db.prepare(
    'SELECT COUNT(*) c FROM oih_rows WHERE order_date >= ? AND order_date <= ?'
  ).get(startDate, endDate).c;
  if (!total) { progress(0, 0, 0); console.log('RECLASSIFY_OK'); return; }

  const sel = db.prepare(`
    SELECT row_id, platform, sheet_name, waybill_no, express_company,
           carrier, is_shentong, to_province, to_city, to_district, region_class
    FROM oih_rows
    WHERE order_date >= ? AND order_date <= ?
    ORDER BY row_id
    LIMIT ? OFFSET ?
  `);
  const upd = db.prepare(`
    UPDATE oih_rows SET carrier=?, is_shentong=?, region_class=? WHERE row_id=?
  `);

  let processed = 0;
  let updated = 0;
  for (let offset = 0; offset < total; offset += BATCH) {
    const rows = sel.all(startDate, endDate, BATCH, offset);
    if (!rows.length) break;
    db.exec('BEGIN');
    try {
      for (const r of rows) {
        // ★ 与导入链路完全一致的判定（orderImportHub.js classify / normalizeCarrier）
        const carrier2 = normalizeCarrier(r.express_company, r.platform, r.waybill_no, mapResolve);
        const st2 = isShentong(carrier2) ? 1 : 0;
        const cls2 = classify(
          { province: r.to_province, city: r.to_city, district: r.to_district },
          carrier2 || r.carrier,     // 物流映射没命中时按原 carrier 走规则（与导入时 normalizeCarrier 返回原值一致）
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
    processed += rows.length;
    progress(processed, total, updated);
  }

  db.close();
  console.log('RECLASSIFY_OK');
}

main().catch((e) => {
  console.error('reclassify 失败：' + (e && e.message));
  process.exit(1);
});
