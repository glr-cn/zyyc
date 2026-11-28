#!/usr/bin/env node
/**
 * 从主系统 erp.db 迁移 oih_* 数据到独立站点远程服务
 *
 * 用法：
 *   node migrate-push.js                          # 从默认路径读取 DB，推送到默认 URL
 *   node migrate-push.js --db PATH --url URL       # 指定 DB 路径和远程 URL
 *
 * 远程 API 需要口令（默认 BEST），通过 ERP_OP_PASSCODE 环境变量覆盖
 */
const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');
const http = require('http');
const https = require('https');

// ========= 配置 =========
const SRC_DB = path.resolve(__dirname, '..', 'data', 'erp.db');
const DEFAULT_URL = 'https://37m9601bl0q1w51mik2.traesite.cn';
const API_BASE = '/api/order-import-hub';
const PASSWORD = process.env.ERP_OP_PASSCODE || 'BEST';

const args = process.argv.slice(2);
let url = DEFAULT_URL;
let dbPath = SRC_DB;
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--url') url = args[++i];
  else if (args[i] === '--db') dbPath = args[++i];
}

if (!fs.existsSync(dbPath)) {
  console.error('❌ 找不到 DB:', dbPath);
  process.exit(1);
}

const apiUrl = url.replace(/\/$/, '') + API_BASE;
console.log('📦 源 DB:', dbPath);
console.log('🌐 目标:', apiUrl);

const src = new Database(dbPath, { readonly: true });
src.pragma('journal_mode = WAL');

// ========= 要迁移的表 =========
// 大表 5 万行 / 批，小表全量一次
const TABLES = [
  { name: 'oih_batches',         batch: 500,    clearFirst: true  },
  { name: 'oih_rejects',         batch: 2000,   clearFirst: true  },
  { name: 'oih_dedup',           batch: 2000,   clearFirst: true  },
  { name: 'oih_rows',            batch: 2000,   clearFirst: true  },
  { name: 'oih_dash_cache',      batch: 500,    clearFirst: true  },
  { name: 'oih_upload_chunks',   batch: 500,    clearFirst: true  },
  { name: 'oih_upload_sessions', batch: 500,    clearFirst: true  },
  { name: 'express_region_rules',   batch: 500, clearFirst: false },
  { name: 'shentong_region_class',  batch: 500, clearFirst: false },
  { name: 'app_settings',           batch: 500, clearFirst: false },
];

// ========= HTTP 工具 =========
function httpGet(targetUrl) {
  return new Promise((resolve, reject) => {
    const u = new URL(targetUrl);
    const options = {
      hostname: u.hostname,
      port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + u.search,
      method: 'GET',
      timeout: 30000,
    };
    const mod = u.protocol === 'https:' ? https : http;
    const req = mod.request(options, (res) => {
      let buf = '';
      res.on('data', chunk => buf += chunk);
      res.on('end', () => {
        try { resolve(JSON.parse(buf)); } catch { reject(new Error('invalid json')); }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
    req.end();
  });
}

function httpPostJson(targetUrl, body) {
  return new Promise((resolve, reject) => {
    const u = new URL(targetUrl);
    const data = JSON.stringify(body);
    const options = {
      hostname: u.hostname,
      port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + u.search,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(data),
      },
      timeout: 60000,
    };
    const mod = u.protocol === 'https:' ? https : http;
    const req = mod.request(options, (res) => {
      let buf = '';
      res.on('data', (c) => buf += c);
      res.on('end', () => {
        try {
          const json = buf ? JSON.parse(buf) : null;
          if (res.statusCode >= 200 && res.statusCode < 300) resolve(json);
          else reject(new Error(`${res.statusCode} ${(json && json.error) || buf}`));
        } catch (e) {
          reject(new Error(`${res.statusCode} ${buf}`));
        }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('请求超时')); });
    req.write(data);
    req.end();
  });
}

// ========= SQL 生成 =========
function quoteIdent(name) { return `"${name}"`; }
function quoteVal(v) {
  if (v == null) return 'NULL';
  if (typeof v === 'number') return String(v);
  if (typeof v === 'boolean') return v ? '1' : '0';
  const s = String(v);
  return `'${s.replace(/'/g, "''")}'`;
}

function genBatchSQL(db, tableName, limit, offset) {
  const cols = db.prepare(`PRAGMA table_info(${tableName})`).all().map(c => c.name);
  const colList = cols.map(quoteIdent).join(', ');
  const rows = db.prepare(`SELECT ${cols.map(quoteIdent).join(', ')} FROM ${tableName} LIMIT ${limit} OFFSET ${offset}`).all();
  if (!rows.length) return null;
  const insertHeader = `INSERT INTO ${quoteIdent(tableName)} (${colList}) VALUES\n`;
  const values = rows.map(r => '(' + cols.map(c => quoteVal(r[c])).join(', ') + ')').join(',\n');
  return `BEGIN;\n${insertHeader}${values};\nCOMMIT;\n`;
}

// ========= 迁移流程 =========
async function main() {
  // 检查远程 oih_rows 数量，如果有数据说明是续跑，跳过 clear
  let skipBegin = false;
  try {
    const hc = await httpGet(apiUrl + '/health');
    if (hc && hc.rowCount > 10000) {
      skipBegin = true;
      console.log(`\n🔁 检测到远程已有 ${hc.rowCount.toLocaleString()} 行，跳过清空（用 INSERT OR REPLACE 续传）`);
    }
  } catch {}

  if (!skipBegin) {
    console.log('\n🔄 第一步：清空目标表 + VACUUM...');
    const beginRes = await httpPostJson(apiUrl + '/migrate/begin', { password: PASSWORD });
    console.log('✅ 已清空:', beginRes.cleared.join(', '));
  } else {
    console.log('\n⏭️ 跳过清空（续传模式）');
  }

  // 2. 逐表推
  let totalRows = 0;
  const batchStart = Date.now();
  for (const t of TABLES) {
    const count = src.prepare(`SELECT COUNT(*) AS c FROM ${quoteIdent(t.name)}`).get().c;
    if (count === 0) {
      console.log(`\n  ${t.name}: 主系统空，跳过`);
      continue;
    }

    console.log(`\n📋 ${t.name}: ${count} 行（每批 ${t.batch}）`);
    const colNames = src.prepare(`PRAGMA table_info(${t.name})`).all().map(c => c.name);

    let offset = 0;
    let batchIdx = 0;
    let migrated = 0;
    let failedRows = 0;
    const tStart = Date.now();

    while (offset < count) {
      const rows = src.prepare(
        `SELECT ${colNames.map(quoteIdent).join(', ')} FROM ${quoteIdent(t.name)} LIMIT ${t.batch} OFFSET ${offset}`
      ).all();

      const colList = colNames.map(quoteIdent).join(', ');
      const values = rows.map(r => '(' + colNames.map(c => quoteVal(r[c])).join(', ') + ')').join(',\n');
      const sql = `INSERT OR REPLACE INTO ${quoteIdent(t.name)} (${colList}) VALUES\n${values};\n`;

      // 重试循环：最多 30 次，指数退避 200ms → 最大 5s
      let success = false;
      let lastErr = null;
      for (let attempt = 1; attempt <= 30; attempt++) {
        try {
          await httpPostJson(apiUrl + '/migrate/batch-sql', {
            password: PASSWORD, sql, batchIndex: batchIdx,
          });
          success = true;
          break;
        } catch (e) {
          lastErr = e;
          const delay = Math.min(200 * Math.pow(1.5, attempt - 1), 5000);
          process.stdout.write(`\n  ⏳ ${t.name} batch ${batchIdx} 第${attempt}次失败，${Math.round(delay/1000)}s 后重试: ${e.message}\n`);
          await new Promise(r => setTimeout(r, delay));
        }
      }

      if (!success) {
        console.error(`  ❌ ${t.name} batch ${batchIdx} 最终失败: ${lastErr.message}`);
        failedRows += rows.length;
      } else {
        migrated += rows.length;
      }
      totalRows += rows.length;
      offset += rows.length;
      batchIdx++;

      const pct = ((migrated / count) * 100).toFixed(1);
      const elapsed = ((Date.now() - tStart) / 1000).toFixed(1);
      process.stdout.write(`\r  ${t.name}: ${migrated}/${count} (${pct}%) · ${elapsed}s · ${batchIdx}批次`);
    }
    console.log(`\n  ✅ ${t.name}: ${migrated} 行${failedRows > 0 ? `（失败 ${failedRows}）` : ''}`);
  }

  // 3. finish（序列 + 清缓存）
  console.log('\n🏁 最后一步：收尾...');
  const finRes = await httpPostJson(apiUrl + '/migrate/finish', { password: PASSWORD });
  const totalTime = ((Date.now() - batchStart) / 1000).toFixed(1);
  console.log(`\n🎉 迁移完成！共 ${totalRows} 行 · 耗时 ${totalTime}s`);
  console.log('📊 远程数据量:');
  for (const [k, v] of Object.entries(finRes.counts)) {
    console.log(`  ${k}: ${v.toLocaleString()} 行`);
  }

  src.close();
}

main().catch((e) => {
  console.error('\n❌ 迁移失败:', e.message);
  process.exit(1);
});
