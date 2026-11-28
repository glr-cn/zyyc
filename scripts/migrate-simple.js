// Super simple migration test — no tricks, no saves, just push and verify
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const PASSWORD = 'BEST';
const API = 'https://37m9601bl0q1w51mik2.traesite.cn/api/order-import-hub';

const initSqlJs = require('sql.js');

function httpPost(targetUrl, body) {
  return new Promise((resolve, reject) => {
    const u = new URL(targetUrl);
    const data = JSON.stringify(body);
    const mod = u.protocol === 'https:' ? https : http;
    const options = {
      hostname: u.hostname, port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + u.search, method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) },
      timeout: 60000,
    };
    const req = mod.request(options, (res) => {
      let buf = '';
      res.on('data', c => buf += c);
      res.on('end', () => {
        try { resolve(JSON.parse(buf)); } catch { reject(new Error(buf)); }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
    req.write(data); req.end();
  });
}

async function main() {
  const SQL = await initSqlJs();
  const dbFile = 'D:/数据中心网站/light-erp/data/erp.db';
  const srcDb = new SQL.Database(fs.readFileSync(dbFile));
  console.log('Source DB loaded');

  // 1. CLEAR
  console.log('\n[1] Clearing remote...');
  await httpPost(API + '/migrate/begin', { password: PASSWORD });
  console.log('Cleared + VACUUM');

  // 2. PUSH oih_rows in batches of 2000
  const total = srcDb.exec('SELECT COUNT(*) AS c FROM oih_rows')[0].values[0][0];
  console.log(`\n[2] Pushing ${total} oih_rows...`);
  
  const colNames = srcDb.exec('PRAGMA table_info(oih_rows)')[0].values.map(r => r[1]);
  console.log('Columns:', colNames.length);

  let offset = 0;
  const batchSize = 2000;
  let batchNum = 0;
  let totalInserted = 0;
  const t0 = Date.now();

  while (offset < total) {
    const rows = srcDb.exec(
      `SELECT ${colNames.map(c => `"${c}"`).join(', ')} FROM oih_rows LIMIT ${batchSize} OFFSET ${offset}`
    )[0].values;

    const cols = colNames.map(c => `"${c}"`).join(', ');
    const vals = rows.map(row => '(' + row.map(v => v === null ? 'NULL' : (typeof v === 'number' ? v : `"${String(v).replace(/"/g, '""')}"`)).join(', ') + ')').join(',\n');
    const sql = `INSERT OR REPLACE INTO oih_rows (${cols}) VALUES\n${vals};`;

    let success = false;
    for (let attempt = 1; attempt <= 10; attempt++) {
      try {
        const res = await httpPost(API + '/migrate/batch-sql', { password: PASSWORD, sql, batchIndex: batchNum });
        if (res.ok) { success = true; break; }
      } catch (e) {
        await new Promise(r => setTimeout(r, 200 * attempt));
      }
    }

    if (success) {
      totalInserted += rows.length;
      batchNum++;
      offset += rows.length;
      if (batchNum % 50 === 0) {
        const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
        console.log(`  batch ${batchNum} (${totalInserted.toLocaleString()}/${total.toLocaleString()}) · ${elapsed}s`);
      }
    } else {
      console.error(`  BATCH ${batchNum} FAILED! offset=${offset}`);
      process.exit(1);
    }
  }

  const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
  console.log(`\n[3] All ${batchNum} batches pushed in ${elapsed}s`);
  console.log(`    Reported inserted: ${totalInserted.toLocaleString()}`);

  // 3. FINISH — but NO save
  console.log('\n[4] Calling /migrate/finish...');
  const finish = await httpPost(API + '/migrate/finish', { password: PASSWORD });
  console.log('  Remote report:', JSON.stringify(finish));

  // 4. VERIFY via health
  await new Promise(r => setTimeout(r, 2000));
  try {
    const health = await new Promise((resolve, reject) => {
      https.get(API.replace('/order-import-hub', '') + '/health', { timeout: 10000 }, res => {
        let buf = ''; res.on('data', c => buf += c); res.on('end', () => resolve(JSON.parse(buf)));
      }).on('error', reject);
    });
    console.log(`\n[5] Verification: rowCount=${health.rowCount.toLocaleString()} uptime=${health.uptime}s`);
    if (health.rowCount === total) {
      console.log('✅ PERFECT! ALL rows migrated!');
    } else {
      console.log(`❌ MISMATCH! Expected ${total.toLocaleString()}, got ${health.rowCount.toLocaleString()}`);
    }
  } catch (e) {
    console.log('Health check failed:', e.message);
  }

  srcDb.close();
}

main().catch(e => { console.error('FATAL:', e); process.exit(1); });
