// 数据库连接与初始化（阶段 0 骨架）
// 开发期：Node 22 内置 node:sqlite；部署期（Node 20）自动退到 node-sqlite3-wasm。
// 差异全部收敛在 src/db/driver.js，本文件与业务 SQL 无需区分运行时。
const path = require('path');
const fs = require('fs');
const { openDatabase } = require('./driver');
const { resolveDbPath, isEmptyBusinessDb, findRestoreCandidate } = require('./dbPath');
const { shouldSnapshot, writeMarker } = require('./preMigrateSnapshot');
const { integrityCheckMode } = require('./startupIntegrity');

const DB_PATH = resolveDbPath(path.join(__dirname, '..', '..'));
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });

// 记录当前 DB 的 fingerprint（mtime + size + _erp_migrations 数），用于判断是否需要做快照
let _lastSnapshotCheck = null;

function snapshotDb(reason, opts = {}) {
  try {
    if (!fs.existsSync(DB_PATH)) return null;
    const st = fs.statSync(DB_PATH);
    if (st.size <= 0) return null;

    // ★ 增量触发：skipIfUnchanged = true 时，如果上次快照和当前一样就跳过
    if (opts.skipIfUnchanged) {
      const curFinger = `${st.size}-${st.mtimeMs}`;
      if (_lastSnapshotCheck === curFinger) {
        console.log(`[db-snapshot] 跳过（DB 自上次快照后未变更）`);
        return null;
      }
      _lastSnapshotCheck = curFinger;
    }

    const ts = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
    const bakDir = path.join(path.dirname(DB_PATH), 'backups');
    fs.mkdirSync(bakDir, { recursive: true });
    const base = path.basename(DB_PATH).replace(/\.(db|sqlite3?)$/i, '');
    const bak = path.join(bakDir, `${base}-${ts}-${reason}.db`);
    fs.copyFileSync(DB_PATH, bak);

    // ★ 2026-11-28 修复：原清理逻辑按前缀一刀切 + 保留数硬编码（pre 3 份 / scheduled 20 份），
    //   导致 ERP_BACKUP_KEEP 完全无效，且除 pre-migrate 外的 reason 定制快照
    //   （如 -pre-batch2）两个过滤器都不匹配 → 永久残留。
    //   现统一委托 dbBackup.pruneBackups()，按 ERP_BACKUP_KEEP 计数，
    //   并保护最新的 ERP_BACKUP_UNCOMPRESSED_KEEP 份未压缩快照（空库自愈只认 .db）。
    try {
      const { pruneBackups } = require('../services/dbBackup');
      const r = pruneBackups(bakDir);
      if (r.removed.length) {
        console.log(`[db-snapshot] 轮转清理 ${r.removed.length} 份：${r.removed.join(', ')}`);
      }
    } catch (e) {
      console.warn('[db-snapshot] 轮转清理失败（不阻断启动）：', e.message);
    }

    console.log(`[db-snapshot] 已保存快照（${reason}）：${bak}`);
    return bak;
  } catch (e) {
    console.warn('[db-snapshot] 快照失败（不阻断启动）：', e.message);
    return null;
  }
}

// ★ 2026-11-23 优化 B：pre-migrate 快照触发条件改为「迁移代码集指纹」。
// 旧逻辑用 DB mtime vs 快照 mtime（+24h tooOld），业务写入每天无数次，
// 导致每次重启都全量复制 1GB 库、阻塞 app.listen() 约 126 秒。
// 新语义：只有 runMigrations() 实际 require 的 migrate*.js 文件内容/集合变化、
// marker 缺失、或 ERP_FORCE_PRE_MIGRATE_SNAPSHOT=1 时才做迁移前快照。
// 快照成功后写入 marker（<db目录>/backups/.pre-migrate-fp）；指纹一致即跳过。
// 24h tooOld 触发已移除：周期备份交给 backupScheduler（6h 检查 / 23h 年龄），
// 时间维度的 pre-migrate 快照是冗余的。
// 判定逻辑抽到 ./preMigrateSnapshot 纯函数里，便于隔离单测。
function snapshotBeforeMigrateIfNeeded(conn) {
  try {
    const bakDir = path.join(path.dirname(DB_PATH), 'backups');
    const decision = shouldSnapshot(__dirname, bakDir, process.env);
    if (!decision.needed) {
      console.log(`[db-snapshot] 跳过 pre-migrate：${decision.reason}（fp=${decision.fingerprint.slice(0, 12)}…）`);
      return;
    }
    console.log(`[db-snapshot] 触发 pre-migrate：${decision.reason}（fp=${decision.fingerprint.slice(0, 12)}…）`);
    const bak = snapshotDb('pre-migrate');
    // 只有快照真成功才写 marker —— 失败时保留旧 marker，下次启动会重试。
    // snapshotDb 内部已有 try/catch（失败仅 warn，不阻断启动），返回 null 即失败。
    if (bak) {
      try { writeMarker(bakDir, decision.fingerprint); }
      catch (e) { console.warn('[db-snapshot] 写入指纹标记失败（不阻断启动）：', e.message); }
    }
  } catch (e) {
    console.warn('[db-snapshot] 检查异常，做快照保平安（不阻断启动）：', e.message);
    snapshotDb('pre-migrate');
  }
}

const _raw = openDatabase(DB_PATH);
// ★ 2026-11-21 修复：并发撞锁导致 roleOf() SQLITE_BUSY → auth 中间件误判"角色不存在"→ 强制 401
// 根因：order-import 批量写入时（并发 INSERT 5000+），auth 中间件的 roleOf() SELECT 被 SQLite 写锁阻塞
//       收到 SQLITE_BUSY 后 catch 吞异常 return null → auth.js L89 判定"角色不存在" → 踢用户下线
// 修复：
//   1) busy_timeout = 10s  → 写锁冲突时等而不是立即抛异常
//   2) journal_mode = WAL  → 允许多个 reader 并发（writer 不阻塞 reader）
//   3) synchronous = NORMAL → WAL 下安全且更快
_raw.exec('PRAGMA foreign_keys = ON;');
_raw.exec('PRAGMA busy_timeout = 10000;');
try {
  _raw.exec('PRAGMA journal_mode = WAL;');
  _raw.exec('PRAGMA synchronous = NORMAL;');
} catch (e) { /* wasm 版可能不支持 WAL，忽略 */ }
console.log('[db] busy_timeout=10s WAL 已启用（并发读不阻塞写）');
// ★ 优化 B2：启动时 PRAGMA integrity_check 在 1GB 生产库上需 ~90s 且同步阻塞事件循环，
//   导致新实例冷启动 124s。备份链路 dbBackup.js 已在每次快照后做 integrity_check，
//   启动即时检查冗余。默认跳过；排障时用 ERP_DB_STARTUP_INTEGRITY_CHECK=1|async 打开。
const _startupCheckMode = integrityCheckMode(process.env);
if (_startupCheckMode !== 'off') {
  const runStartupCheck = () => {
    try {
      const chk = _raw.prepare('PRAGMA integrity_check').get();
      const ok = chk && (chk.integrity_check === 'ok' || chk['integrity_check'] === 'ok');
      if (!ok) console.warn('[db] ⚠️ integrity_check 未通过：', chk);
      else console.log('[db] integrity_check: ok');
    } catch (e) { console.warn('[db] integrity_check 异常：', e.message); }
  };
  if (_startupCheckMode === 'sync') runStartupCheck();
  else setImmediate(runStartupCheck); // async：不阻塞 listen
} else {
  console.log('[db] integrity_check: 启动自检已跳过（默认；备份链路已覆盖，可用 ERP_DB_STARTUP_INTEGRITY_CHECK=1 打开）');
}
console.log('[db] 驱动：' + _raw.driver + '（库：' + DB_PATH + '）');

function openConnection() {
  const conn = openDatabase(DB_PATH);
  conn.exec('PRAGMA foreign_keys = ON;');
  conn.exec('PRAGMA busy_timeout = 10000;');
  try { conn.exec('PRAGMA journal_mode = WAL;'); } catch (e) { /* ignore */ }
  try {
    const chk = conn.prepare('PRAGMA integrity_check').get();
    if (chk && chk.integrity_check !== 'ok' && chk['integrity_check'] !== 'ok') {
      console.warn('[db-selfheal] ⚠️ integrity_check 未通过：', chk);
    }
  } catch (e) { /* ignore */ }
  return conn;
}

function trySelfHeal() {
  let conn = _raw;
  try {
    const state = isEmptyBusinessDb(DB_PATH, conn);
    if (!state.empty) {
      console.log(`[db-selfheal] 库内有业务数据（${state.rows} 行），无需恢复。`);
      return conn;
    }
    const best = findRestoreCandidate(DB_PATH);
    if (!best) {
      console.log('[db-selfheal] 库为空且未找到含业务数据的有效备份，按全新库初始化（不阻断启动）。');
      return conn;
    }
    try { conn.close(); } catch (e) { /* ignore */ }
    const ts = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
    try { fs.copyFileSync(DB_PATH, `${DB_PATH}.empty-${ts}.db`); } catch (e) { /* ignore */ }
    fs.copyFileSync(best.file, DB_PATH);
    console.log(`[db-selfheal] 检测到空库，已从备份自动恢复：${best.file} → ${DB_PATH}（业务行数 ${best.rows}）`);
    conn = openConnection();
    return conn;
  } catch (e) {
    console.warn('[db-selfheal] 自愈检查异常（不阻断启动）：', e.message);
    try { return openConnection(); } catch (e2) { return _raw; }
  }
}

let _conn = trySelfHeal();

// ★ 优化 B：pre-migrate 快照只在「迁移代码集指纹」变化 / marker 缺失 / 强制时做。
// 不再因业务写入（DB mtime 变化）或 24h 定期而复制整个 1GB 库。
try {
  const st = isEmptyBusinessDb(DB_PATH, _conn);
  if (!st.empty) snapshotBeforeMigrateIfNeeded(_conn);
} catch (e) { /* ignore */ }

// ============================================================================
//  schema.sql 必须同步执行（< 1 秒）——业务路由的 SQL 依赖这些基本表结构
// ============================================================================
const schema = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');
_conn.exec(schema);

// ★ 2026-11-28 第二批性能优化索引（幂等、纯增量）：对老库/精简测试夹具库做列存在性守卫，
//   缺列时自动跳过，避免 "no such column: to_province" 让加载该模块的测试整体失败。
function ensureBatch2Indexes(db) {
  try {
    const cols = new Set(db.prepare('PRAGMA table_info(orders)').all().map((r) => r.name));
    if (cols.has('order_no')) db.exec('CREATE INDEX IF NOT EXISTS idx_orders_no ON orders(order_no)');
    if (cols.has('to_province') && cols.has('to_city') && cols.has('to_district')) {
      db.exec('CREATE INDEX IF NOT EXISTS idx_orders_region_facet ON orders(to_province, to_city, to_district)');
    }
  } catch (e) {
    console.warn('[db] 第二批索引创建跳过：', e.message);
  }
}
ensureBatch2Indexes(_conn);

// ============================================================================
//  迁移脚本（15+ 个，WASM 驱动下 10-25 秒）
//  ★ 异步执行：server.listen() 之后再跑，避免超过 TraeSite 30 秒启动超时
// ============================================================================
function runMigrations() {
  const c = _conn;
  // ★ 种子必须在 try-catch 外执行：哪怕中间某个迁移崩了（如 migrateOrdersRemoveFk
  //   对空库列数不匹配时），admin 角色和 users 种子也不能被跳过——那会让登录页全部失效
  try {
    // 角色种子（仅首次）
    const roleCount = c.prepare('SELECT COUNT(*) AS c FROM roles').get().c;
    if (roleCount === 0) {
      const insert = c.prepare('INSERT INTO roles (role_code, role_name, description, data_scope, is_readonly, is_system, sort) VALUES (?,?,?,?,?,?,?)');
      insert.run('admin', '管理员', '系统管理', 'all', 0, 1, 1);
      insert.run('operator', '业务员', '仅本人数据', 'self', 0, 1, 2);
      insert.run('viewer', '查看者', '只读角色', 'all', 1, 1, 3);
      console.log('[db-seed] ✅ 角色种子已写入（首次启动）');
    }
    // 自举种子（admin 用户 + 菜单树等）
    require('./seed').runSeed(c);
  } catch (e) {
    console.error('[db-seed] ❌ 种子写入失败：', e.message);
    // 继续跑——迁移脚本即使在没种子的情况下也会 markApplied，
    // 下次 server 启动时 trySelfHeal / snapshotBeforeMigrateIfNeeded 不依赖种子
  }

  try {
    require('./migrateAuditLogs').run(c);
    require('./migrateCustomerLink').run(c);
    // 原 migrateCustomersSortOrder 已于 2026-11-24 移除（一次性历史工具，sort_order 已在 schema.sql + 生产库固化）
    require('./migrateWorkhoursStatus').run(c);
    require('./migrateWorkhoursSubmitter').run(c);
    require('./migrateWorkhoursWorkload').run(c);
    require('./migrateCustomersDefaultUnit').run(c);
    require('./migrateCustomerImages').run(c, { verbose: true });
    require('./migrateCustomersRemoveUnique').run(c, { verbose: true });
    require('./migrateWscRemoveFk').run(c, { verbose: true });
    require('./migrateRemoveStockMenus').run(c, { verbose: true });
    require('./migrateOrdersRegion').run(c, { verbose: true });
    require('./migrateInvRemoveFk').run(c, { verbose: true });
    // ★ ordersRemoveFk 必须在 ordersRegion 之后：
    //   ordersRegion 给 orders 追加 wms_platform/to_province/to_city/region_class 4 列
    //   ordersRemoveFk 的 ORDERS_SCHEMA 硬编码完整 15 列来重建 orders_new
    require('./migrateOrdersRemoveFk').run(c, { verbose: true });
    c.exec(`CREATE INDEX IF NOT EXISTS idx_wh_lookup ON work_hours(warehouse, work_type, customer_id, date, status)`);
    console.log('[db-migrate] 覆盖索引 idx_wh_lookup 已就绪');

    // ★ 2026-11-28 第二批：工时「已归档唯一性」数据库级兜底。
    //   背景：路由层 checkUnique() 是「先查后写」，两个并发请求可能都查无冲突 → 双写成功。
    //   根治靠数据库唯一索引，把兜底交给 SQLite。
    //
    //   索引设计（经线上 1011 行归档数据 + 内存库 10 项行为测试验证）：
    //     · 表达式索引：一个索引同时覆盖两种业务键——
    //         发货/退货 用 customer_id（其余列全 NULL）
    //         库内/后勤 用 project（customer_id 全 NULL，实测 112 行）
    //     · COALESCE 把 NULL 归一：SQLite 唯一索引里 NULL 互不相等，不归一则唯一约束对
    //       库内/后勤/退货完全失效（等于建了个空索引）。
    //     · WHERE work_type<>'收货'：收货允许同日同客户多行（线上实测 13 组 40 行，
    //       remark 各不相同的独立工作条目），代码 checkUnique 第 229 行也明确放行收货。
    //     · WHERE status='archived'：pending 草稿允许多条同维度记录。
    //
    //   安全性：CREATE UNIQUE INDEX 若遇历史重复数据会抛错，此处必须捕获并降级为警告，
    //   绝不能让「建索引失败」变成「服务启动失败」。失败时索引不存在，行为回到旧逻辑
    //   （仅路由层校验），功能不退化。
    try {
      c.exec(`CREATE UNIQUE INDEX IF NOT EXISTS ux_wh_archived_key
        ON work_hours(warehouse, work_type, COALESCE(customer_id,-1), COALESCE(project,''), date)
        WHERE status='archived' AND work_type<>'收货'`);
      console.log('[db-migrate] 唯一索引 ux_wh_archived_key 已就绪（已归档工时防并发重复）');
    } catch (e) {
      console.warn('[db-warn] ⚠️ 唯一索引 ux_wh_archived_key 创建失败（历史数据可能有重复）：' + e.message);
      console.warn('[db-warn]    工时唯一性仍由路由层 checkUnique() 校验；' +
        '并发双写风险存在，请运行 scripts/check_workhours_unique.js 排查后重建。');
    }

    // 角色种子 + seed.runSeed 已在上面的独立 try 块里执行（空库自愈的必需前置）
    // 这里不再重复插入，避免中间迁移崩了就把 admin 种子也吞了

    // 菜单迁移（依赖上面种子已写入 roles/users/menus 基础表）
    require('./migrateDashboardSubmenus').run(c, { verbose: true });
    require('./migrateAddOrderMenus').run(c, { verbose: true });
    require('./migrateOrderQueryMenu').run(c, { verbose: true });
    // ★ 2026-11-22：删除旧订单导入(702) + 订单查询/数据看板(703) 菜单，保留 oih_import(704)
    require('./migrateRemoveOldOrderMenus').run(c, { verbose: true });
    require('./migrateRemoveDataMigrationMenu').run(c, { verbose: true });
    // ★ 2026-11-25：退货工时回归仓库维度，删除独立菜单 wh_return(506)（权限并入 wh_ky）
    require('./migrateRemoveReturnMenu').run(c, { verbose: true });
    require('./migrateExpressWaybill').run(c, { verbose: true });
    require('./migrateExpressRegion').run(c, { verbose: true });
    // 发货单量整数化（四舍五入 + 派生字段重算；无小数时零改动）
    require('./migrateShipOrdersInt').run(c, { verbose: true });
    // 用户「最后登录时间」字段（旧库幂等加列；新库 schema.sql 已含则跳过）
    require('./migrateUserLastLogin').run(c, { verbose: true });
    // ★ 2026-11-28 第三批：users 增加 must_change_password（默认 0，存量用户零影响）
    require('./migrateUserMustChangePwd').run(c, { verbose: true });
    // 店铺管理：基础资料新增 shops 表（独立新表，不影响任何既有业务数据）
    require('./migrateShops').run(c, { verbose: true });
    // 调拨单：单据新增 transfer_notes 表（独立新表，不影响任何既有业务数据）
    require('./migrateTransferNotes').run(c, { verbose: true });
    // 盘点单：新增 stocktake_archives 归档表（独立新表，不影响任何既有业务数据）
    require('./migrateStocktakes').run(c, { verbose: true });
    // 海洋演义蟹卡：顶级直达主菜单 + 4 张业务表（独立新模块）
    require('./migrateCrabCards').run(c, { verbose: true });
    // 蟹卡盘盈盘亏：独立流水表（SKU 级账面记账，可追溯可撤销）
    require('./migrateCrabAdjustments').run(c, { verbose: true });
    // 2026-11-26：盘点单 / 西玛京东单 / 海洋演义蟹卡 顶级菜单 → 单据子菜单
    require('./migrateMoveToDocs').run(c, { verbose: true });
    // 2026-11-26：盘点单改名「盘点单（百世WMS）」+ 独立分组「盘点单管理」（与导入分析同级）
    require('./migrateRenameStocktake').run(c, { verbose: true });
    require('./migrateStocktakeGroup').run(c, { verbose: true });
    // 2026-11-26：给「盘点单管理」分组加独立子菜单「归档记录」
    require('./migrateStocktakeArchiveMenu').run(c, { verbose: true });
    // 2026-11-26：加「盘点单（旺店通WMS）」菜单——复用 stocktake.js 完整逻辑
    require('./migrateAddStocktakeWdt').run(c, { verbose: true });
    // 2026-11-28：充值记录（顶级直达菜单）——六张独立新表，不影响任何既有业务数据
    require('./migrateRecharge').run(c, { verbose: true });
    // 2026-11-28 阶段一：充值/领用记录软删除字段（幂等 ALTER，老库自动补列）
    require('./migrateRechargeSoftDelete').run(c, { verbose: true });
    // 2026-11-30：面单领用「领用人」字段（幂等 ALTER，老库自动补列，历史默认空串）
    require('./migrateRechargeIssuedBy').run(c, { verbose: true });
    // 2026-12-05：充值账号（全局维护卡片，充值记录页「充值账号」Tab）
    require('./migrateRechargeAccounts').run(c, { verbose: true });
    // 2026-11-28：订单导入历史清理配套——oih_batches 补 purged_rows / purged_at
    //   （纯 ADD COLUMN，保留 inserted_rows 原值，供「已清理」标注用）
    require('./migrateOihPurge').run(c, { verbose: true });
    // 2026-11-28：看板预聚合统计表（只 CREATE TABLE IF NOT EXISTS，秒开不阻塞；
    //   复合索引与首次全量重建由 stats-rebuild-worker 子进程异步执行）
    require('./migrateOihStats').run(c, { verbose: true });

    // customers 异常预警
    try {
      const custCount = c.prepare('SELECT COUNT(*) c FROM customers').get().c;
      const whCount = c.prepare('SELECT COUNT(*) c FROM work_hours').get().c;
      const ordCount = c.prepare('SELECT COUNT(*) c FROM orders').get().c;
      if (custCount === 0 && (whCount > 0 || ordCount > 0)) {
        console.warn(`[db-warn] ⚠️⚠️⚠️  customers 表为空，但 work_hours(${whCount})/orders(${ordCount}) 有数据！`);
      }
    } catch (e) { /* ignore */ }

    // 2026-11-30：面单异常模块（三角色协作实时表格 + 幂等 upsert + 留痕）
    require('./migrateWaybillException').run(c, { verbose: true });
    // 2026-12-02：撤销面单异常 3 个子视图，恢复父级菜单直达（失败不阻断迁移链）
    try {
      require('../../scripts/migrateWaybillDirectMenu').run(c, (m) => console.log(m));
    } catch (e) {
      console.error('[db-migrate] ⚠️ 面单异常菜单恢复失败（不阻断）：', e.message);
    }
    require('./migrateRolesCleanup').run(c);
    console.log('[db-migrate] ✅ 全部迁移完成');
  } catch (e) {
    console.error('[db-migrate] ❌ 迁移失败：', e.message);
    console.error(e.stack);
  }
}

// ★ 2026-11-23 性能：prepare 语句缓存。
//   生产 node:sqlite 下每次 db.prepare(sql) 都会重新编译 SQL；业务代码
//   （尤其 workhours.js 循环里反复查同一条 SELECT）重复 prepare 同一文本。
//   按 SQL 文本缓存包装后的语句对象，参数化 SQL 文本一致即命中。
//   用有界 Map（上限 500）防止动态 SQL（如 IN (?,?,...) 变长）无限增长：
//   超出时删除最早插入的 key 再放入，缓存命中率不受热点影响。
const PREPARE_CACHE_MAX = 500;
const _stmtCache = new Map();
function prepareCached(sql) {
  let w = _stmtCache.get(sql);
  if (w) return w;
  const stmt = _conn.prepare(sql);
  w = { all: (...args) => stmt.all(...args), get: (...args) => stmt.get(...args), run: (...args) => stmt.run(...args) };
  if (_stmtCache.size >= PREPARE_CACHE_MAX) {
    const firstKey = _stmtCache.keys().next().value;
    _stmtCache.delete(firstKey);
  }
  _stmtCache.set(sql, w);
  return w;
}

const db = {
  exec: (sql) => _conn.exec(sql),
  prepare: prepareCached,
  runMigrations,
  _raw: _conn,
  _path: DB_PATH,
  driver: _conn.driver,
  DB_PATH,
};

module.exports = db;
