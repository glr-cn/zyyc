#!/usr/bin/env node
/**
 * 从 Light-ERP 主系统 erp.db 迁移 oih_* 表到独立站点数据库
 * 用法：
 *   node migrate-oih.js                     # 本地独立站点 DB（sql.js / better-sqlite3 都可）
 *   node migrate-oih.js --remote URL       # 远程独立站点 API（POST /migrate/batch）
 */
const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');

// ========= 配置 =========
const SRC_DB = path.resolve(__dirname, 'data', 'erp.db');               // 主系统
const DST_DB = path.resolve(__dirname, '..', 'order-import-v2', 'data', 'oih.db'); // 独立站点
const BATCH = 50000;   // 每批迁移行数（分批事务）
const BATCH_SMALL = 500; // 小表用更细粒度

const args = process.argv.slice(2);
const remoteUrl = args.includes('--remote') ? args[args.indexOf('--remote') + 1] : null;

if (!fs.existsSync(SRC_DB)) {
  console.error('找不到主系统数据库:', SRC_DB);
  process.exit(1);
}

console.log('📦 主系统 DB:', SRC_DB);
const src = new Database(SRC_DB, { readonly: true });

// 要迁移的表及其优先级（先删后插）
const TABLES = [
  { name: 'oih_batches',       batch: BATCH_SMALL },
  { name: 'oih_rejects',       batch: BATCH },
  { name: 'oih_dedup',         batch: BATCH },
  { name: 'oih_rows',          batch: BATCH },        // 核心大表
  { name: 'oih_dash_cache',    batch: BATCH_SMALL },
  { name: 'express_region_rules', batch: BATCH_SMALL },
  { name: 'shentong_region_class', batch: BATCH_SMALL },
  { name: 'app_settings',      batch: BATCH_SMALL },
  { name: 'oih_upload_chunks', batch: BATCH_SMALL },
  { name: 'oih_upload_sessions', batch: BATCH_SMALL },
];

// express_region_rules 里的 data 也有，shentong_region_class 也有，一起迁

function migrateLocal() {
  if (!fs.existsSync(path.dirname(DST_DB))) {
    fs.mkdirSync(path.dirname(DST_DB), { recursive: true });
  }
  console.log('🎯 目标 DB:', DST_DB);
  // 独立站点用 sql.js 无法直接用 better-sqlite3 打开同一个文件（WAL 锁），
  // 这里直接写一份 .db 供 sql.js 启动时读取
  const dst = new Database(DST_DB);
  dst.pragma('journal_mode = WAL');

  // 确保表存在（独立站点 schema 已包含这些表）
  console.log('🛠 确保目标表结构...');
  // 从主系统拷贝 schema
  for (const t of TABLES) {
    const sch = src.prepare(
      "SELECT sql FROM sqlite_master WHERE type='table' AND name=?"
    ).get(t.name);
    if (sch && sch.sql) {
      dst.exec(sch.sql);
    }
  }

  // 迁移
  for (const t of TABLES) {
    const count = src.prepare(`SELECT COUNT(*) AS c FROM ${t.name}`).get().c;
    if (count === 0) {
      console.log(`  ${t.name}: 主系统为空，跳过`);
      continue;
    }

    // express_region_rules 等配置表，先保留独立站点自己的（种子），如果主系统有值才覆盖
    if (['shentong_region_class', 'express_region_rules', 'app_settings'].includes(t.name)) {
      // 只迁主系统有、目标没有的行，或者 express_region_rules 完全覆盖
      const dstCount = dst.prepare(`SELECT COUNT(*) AS c FROM ${t.name}`).get().c;
      if (dstCount > 0 && t.name !== 'express_region_rules') {
        console.log(`  ${t.name}: 目标已有 ${dstCount} 行，跳过（保留独立站点配置）`);
        continue;
      }
      // express_region_rules 完全用主系统的覆盖
      if (t.name === 'express_region_rules') {
        dst.exec(`DELETE FROM express_region_rules`);
      }
    } else {
      // 数据类表（oih_rows / oih_batches / oih_rejects 等）清空再迁
      dst.exec(`DELETE FROM ${t.name}`);
    }

    console.log(`\n📋 ${t.name}: ${count} 行，每批 ${t.batch} 行`);
    const cols = src.prepare(`PRAGMA table_info(${t.name})`).all().map(c => c.name);
    const colList = cols.join(', ');
    const placeholders = cols.map(() => '?').join(', ');
    const colNamesBacktick = cols.map(c => `"${c}"`).join(', ');
    const insertStmt = dst.prepare(
      `INSERT INTO ${t.name} (${colNamesBacktick}) VALUES (${placeholders})`
    );

    let offset = 0;
    let migrated = 0;
    const start = Date.now();
    while (offset < count) {
      const rows = src.prepare(
        `SELECT ${colList} FROM ${t.name} LIMIT ${t.batch} OFFSET ${offset}`
      ).all();
      dst.transaction((batch) => {
        for (const r of batch) insertStmt.run(...cols.map(c => r[c]));
      })(rows);
      migrated += rows.length;
      offset += rows.length;
      const pct = ((migrated / count) * 100).toFixed(1);
      process.stdout.write(`\r  ${t.name}: ${migrated}/${count} (${pct}%)`);
    }
    const elapsed = ((Date.now() - start) / 1000).toFixed(1);
    console.log(`\r  ${t.name}: ✅ ${migrated} 行 / ${elapsed}s`);
  }

  // 重置自增序列
  dst.exec("DELETE FROM sqlite_sequence WHERE name IN ('oih_batches','oih_rejects','oih_rows','express_region_rules','shentong_region_class','oih_dedup')");
  // 从实际最大值恢复
  for (const t of ['oih_batches', 'oih_rejects', 'oih_rows', 'express_region_rules', 'shentong_region_class', 'oih_dedup']) {
    const col = t === 'oih_batches' ? 'batch_id' :
                t === 'oih_rejects' ? 'reject_id' :
                t === 'oih_rows' ? 'row_id' :
                t === 'express_region_rules' ? 'id' :
                t === 'shentong_region_class' ? null : 'row_id';
    if (col) {
      const max = dst.prepare(`SELECT MAX(${col}) AS m FROM ${t}`).get().m;
      if (max) dst.exec(`INSERT INTO sqlite_sequence (name, seq) VALUES ('${t}', ${max})`);
    }
  }

  dst.close();
  console.log('\n🎉 迁移完成！目标 DB:', DST_DB);
  console.log('重启独立站点（node server.js）即可加载数据');
}

async function migrateRemote() {
  // 这个方案需要独立站点加迁移 API
  console.log('🌐 远程迁移模式 — 需要独立站点加 POST /migrate/batch API');
  console.log('临时方案：在远程服务器上用 better-sqlite3 直接替换 oih.db');
  console.log('或：本地生成 .sql dump 上传执行');

  // 先导出 SQL dump
  const dumpPath = path.resolve(__dirname, '..', 'order-import-v2', 'data', 'migrate-dump.sql');
  console.log('💾 导出 SQL dump:', dumpPath);
  const out = fs.createWriteStream(dumpPath);
  out.write('BEGIN;\n');

  for (const t of TABLES) {
    const count = src.prepare(`SELECT COUNT(*) AS c FROM ${t.name}`).get().c;
    if (count === 0) continue;
    out.write(`DELETE FROM ${t.name};\n`);
    const cols = src.prepare(`PRAGMA table_info(${t.name})`).all().map(c => c.name);
    const colList = cols.join(', ');
    let offset = 0;
    while (offset < count) {
      const rows = src.prepare(
        `SELECT ${colList} FROM ${t.name} LIMIT 1000 OFFSET ${offset}`
      ).all();
      for (const r of rows) {
        const vals = cols.map(c => {
          const v = r[c];
          if (v == null) return 'NULL';
          if (typeof v === 'number') return v;
          const s = String(v).replace(/'/g, "''");
          return `'${s}'`;
        }).join(', ');
        out.write(`INSERT INTO ${t.name} (${cols.map(c => `"${c}"`).join(', ')}) VALUES (${vals});\n`);
      }
      offset += rows.length;
    }
  }

  out.write('COMMIT;\n');
  out.end();

  const stat = fs.statSync(dumpPath);
  console.log(`✅ dump 完成: ${(stat.size / 1024 / 1024).toFixed(1)} MB`);
  console.log('下一步：上传 migrate-dump.sql 到独立站点，让它执行');
}

// ========= 决定模式 =========
if (remoteUrl) {
  console.log('远程模式:', remoteUrl);
  migrateRemote();
} else {
  migrateLocal();
}

src.close();
