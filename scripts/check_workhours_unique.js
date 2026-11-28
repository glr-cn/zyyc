// ============================================================================
// 只读查重脚本：work_hours 是否满足「已归档唯一性」约束（建唯一索引前的安全前置）
// ----------------------------------------------------------------------------
// 背景：路由层 checkUnique() 是「先查后写」，并发下存在双写窗口（第二批高危 9）。
//       根治靠数据库唯一索引，但建索引前必须先确认历史数据无冲突，否则 CREATE 直接失败。
//
// 候选索引（推荐方案，已用内存库验证行为）：
//   CREATE UNIQUE INDEX IF NOT EXISTS ux_wh_archived_key
//     ON work_hours(warehouse, work_type, COALESCE(customer_id,-1), COALESCE(project,''), date)
//     WHERE status='archived' AND work_type<>'收货';
//   · 表达式索引：同一索引同时覆盖「发货/退货按 customer_id」与「库内/后勤按 project」两种业务键
//   · COALESCE 把 NULL 归一，避免 SQLite 唯一索引对 NULL 互不相等的漏洞
//   · WHERE 排除收货（业务允许同日同客户多行，实测线上有 13 组 40 行）
//   · WHERE 限定 archived（pending 草稿允许多条）
//
// ★ 本脚本严格只读：openDatabase(..., {readonly:true})，不写入、不建索引、不改数据。
// 用法：node scripts/check_workhours_unique.js [dbPath]
//   默认检查 data/erp.db；线上请传 /var/lib/light-erp/erp.db
// ============================================================================
'use strict';
const path = require('path');
const { openDatabase } = require('../src/db/driver');

const dbPath = process.argv[2] || path.join(__dirname, '..', 'data', 'erp.db');
const db = openDatabase(dbPath, { readonly: true });

const q = (sql, ...a) => { try { return db.prepare(sql).all(...a); } catch (e) { return { error: e.message }; } };
const one = (sql, ...a) => { try { return db.prepare(sql).get(...a); } catch (e) { return { error: e.message }; } };

console.log('=== 目标数据库 ===');
console.log(dbPath);

const total = one('SELECT COUNT(*) AS c FROM work_hours');
const archived = one("SELECT COUNT(*) AS c FROM work_hours WHERE status='archived'");
console.log('\n=== 规模 ===');
console.log('total          :', total.c);
console.log("archived       :", archived.c);

// 候选索引的完整分组表达式必须与 CREATE UNIQUE INDEX 完全一致，结果才有判定意义
const KEY = "warehouse, work_type, COALESCE(customer_id,-1), COALESCE(project,''), date";
const SCOPE = "status='archived' AND work_type<>'收货'";

console.log('\n=== 检查 1：候选索引范围内是否已有重复（决定能否建索引）===');
const dup = q(`SELECT ${KEY}, COUNT(*) AS cnt, GROUP_CONCAT(work_id) AS ids
  FROM work_hours WHERE ${SCOPE} GROUP BY ${KEY} HAVING COUNT(*) > 1 ORDER BY cnt DESC LIMIT 100`);
if (dup.error) console.log(' 查询失败:', dup.error);
else if (!dup.length) console.log(' ✅ 无重复，可安全创建唯一索引');
else {
  console.log(` ❌ 发现 ${dup.length} 组重复，禁止建索引，需先人工处理：`);
  for (const r of dup) {
    console.log(`   ${r.warehouse} | ${r.work_type} | cid=${r['COALESCE(customer_id,-1)']} | proj=${JSON.stringify(r["COALESCE(project,'')"])} | ${r.date} | ${r.cnt} 行 | work_id: ${r.ids}`);
  }
}

console.log("\n=== 检查 2：收货（业务允许重复，索引需排除）===");
const recv = one(`SELECT COUNT(*) AS groups FROM (
  SELECT 1 FROM work_hours WHERE status='archived' AND work_type='收货'
  GROUP BY ${KEY} HAVING COUNT(*) > 1)`);
console.log(' 同日同客户重复组数:', recv.groups, '（属正常业务，不进索引范围）');

console.log('\n=== 检查 3：是否真有「完全相同」的重复行（真脏数据）===');
const dirty = q(`SELECT warehouse, work_type, date, COUNT(*) AS cnt, GROUP_CONCAT(work_id) AS ids
  FROM work_hours WHERE status='archived'
  GROUP BY warehouse, work_type, date, COALESCE(customer_id,-1), COALESCE(project,''),
           ship_orders, cartons, tons, cubic, pallets, main_hours, other_hours, shared_hours, COALESCE(remark,'')
  HAVING COUNT(*) > 1 LIMIT 50`);
if (dirty.error) console.log(' 查询失败:', dirty.error);
else if (!dirty.length) console.log(' ✅ 无完全相同的重复行');
else {
  console.log(` ⚠️ 发现 ${dirty.length} 组完全相同的行（疑似重复录入）：`);
  for (const r of dirty) console.log(`   ${r.warehouse} | ${r.work_type} | ${r.date} | ${r.cnt} 行 | work_id: ${r.ids}`);
}

console.log('\n=== 检查 4：业务键覆盖度（NULL 会导致索引失效）===');
const cover = q(`SELECT work_type, COUNT(*) AS n,
  SUM(CASE WHEN customer_id IS NOT NULL THEN 1 ELSE 0 END) AS has_cid,
  SUM(CASE WHEN project IS NOT NULL AND TRIM(project)<>'' THEN 1 ELSE 0 END) AS has_proj
  FROM work_hours WHERE status='archived' GROUP BY work_type ORDER BY work_type`);
if (cover.error) console.log(' 查询失败:', cover.error);
else {
  console.log(' work_type | 行数 | customer_id 非空 | project 非空');
  for (const r of cover) console.log(` ${r.work_type} | ${r.n} | ${r.has_cid} | ${r.has_proj}`);
}

console.log('\n=== 检查 5：现有索引（避免重复创建/冲突）===');
const idx = q("SELECT name, sql FROM sqlite_master WHERE type='index' AND tbl_name='work_hours'");
if (idx.error) console.log(' 查询失败:', idx.error);
else for (const r of idx) console.log(' ' + r.name + (r.sql ? '  ← ' + String(r.sql).replace(/\s+/g, ' ').slice(0, 90) : ''));

console.log('\n=== 结论 ===');
if (dup.error) console.log('❌ 查询异常，无法判定');
else if (!dup.length) console.log('✅ 可安全创建唯一索引 ux_wh_archived_key');
else console.log('❌ 存在重复数据，禁止建索引。请先处理上面「检查1」列出的 work_id。');

db.close();
