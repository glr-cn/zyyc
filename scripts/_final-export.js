// 临时工具（最终版）：平台对单次响应 ~230s/~836MB 截断，db-export 每次调用都是新 VACUUM 快照，
// 线上库在活跃写入 → 分段拼接必须做一致性校验。流程：
//   1) 确定性测试：同一 Range 连拉两次对比（判定 VACUUM INTO 是否字节级确定）
//   2) 两段各 509MB 下载（每段 ~110-215s，避开截断）；用每段响应的 Content-Range 总长做代际校验
//   3) 拼接后用一次 multi-range 请求取 头/缝/尾 三个样本（同一代）比对
//   4) integrity_check + 行数统计 + prepublish-export.js 原版安全阀 → 全过才 .bak+覆盖
// 用后即删。
const fs = require('fs');
const path = require('path');
const os = require('os');
const { Readable } = require('stream');
const { openDatabase } = require('../src/db/driver');

const BASE = 'http://120.53.25.43'; // 旧站 zuoyong.traesite.cn 已弃用(2026-11-25)，改指向当前生产
const root = path.join(__dirname, '..');
const bundle = path.join(root, 'data', 'erp.restore-from-local.db');
const BIZ_TABLES = ['customers', 'warehouse_sort_config', 'work_hours', 'orders',
  'inventory_transactions', 'logistics_quotes', 'smart_quote_batches', 'smart_quote_records'];
const K64 = 65536;

function countBiz(file) {
  const out = {};
  let total = 0;
  const db = openDatabase(file, { readOnly: true });
  const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name));
  for (const t of BIZ_TABLES) {
    if (!tables.has(t)) continue;
    try {
      const c = db.prepare(`SELECT COUNT(*) c FROM "${t}"`).get().c;
      out[t] = c;
      total += c;
    } catch (e) { /* ignore */ }
  }
  db.close();
  return { rows: out, total };
}

async function login() {
  const r = await fetch(`${BASE}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'admin123' }),
  });
  if (!r.ok) throw new Error(`登录失败 HTTP ${r.status}`);
  const j = await r.json();
  if (!j.token) throw new Error('登录响应中没有 token');
  return j.token;
}

function throwIf429(res) {
  if (res.status === 429) {
    const ra = res.headers.get('retry-after');
    throw Object.assign(new Error(`EXPORT_RATE_LIMITED: Retry-After=${ra}s`), { rateLimited: true, retryAfter: Number(ra) || 3600 });
  }
}

// 从 206 响应头解析 content-range 里的总长；multipart 时返回 null
function totalFromHeader(res) {
  const cr = res.headers.get('content-range');
  if (!cr) return null;
  const m = cr.match(/\/(\d+)$/);
  return m ? Number(m[1]) : null;
}

async function fetchRangeBuf(token, start, end) {
  const res = await fetch(`${BASE}/api/admin/db-export`, {
    headers: { Authorization: `Bearer ${token}`, Range: `bytes=${start}-${end}` },
  });
  throwIf429(res);
  if (res.status !== 206) throw new Error(`Range 请求返回 HTTP ${res.status}`);
  const total = totalFromHeader(res);
  return { buf: Buffer.from(await res.arrayBuffer()), total };
}

// 解析 multipart/byteranges → [{range:[a,b], buf}]
function parseMultipart(body, contentType) {
  const m = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType || '');
  if (!m) return null;
  const boundary = '--' + (m[1] || m[2]).trim();
  const parts = [];
  for (const seg of body.toString('latin1').split(boundary)) {
    const idx = seg.indexOf('\r\n\r\n');
    if (idx < 0 || seg.startsWith('--')) continue;
    const head = seg.slice(0, idx);
    const crm = /content-range:\s*bytes\s+(\d+)-(\d+)\/(\d+)/i.exec(head);
    if (!crm) continue;
    let payload = seg.slice(idx + 4);
    if (payload.endsWith('\r\n')) payload = payload.slice(0, -2);
    parts.push({ a: Number(crm[1]), b: Number(crm[2]), total: Number(crm[3]), buf: Buffer.from(payload, 'latin1') });
  }
  return parts.length ? parts : null;
}

// 一次请求取多个区段（同一快照代际）
async function fetchMultiRange(token, ranges) {
  const spec = ranges.map(([a, b]) => `bytes=${a}-${b}`).join(', ');
  const res = await fetch(`${BASE}/api/admin/db-export`, {
    headers: { Authorization: `Bearer ${token}`, Range: spec },
  });
  throwIf429(res);
  const raw = Buffer.from(await res.arrayBuffer());
  if (res.status === 206) {
    const parts = parseMultipart(raw, res.headers.get('content-type'));
    if (parts) return parts;
    // 单段 206
    const crm = /bytes\s+(\d+)-(\d+)\/(\d+)/i.exec(res.headers.get('content-range') || '');
    if (crm) return [{ a: Number(crm[1]), b: Number(crm[2]), total: Number(crm[3]), buf: raw }];
  }
  throw new Error(`multi-range 请求返回 HTTP ${res.status}`);
}

async function fetchRangeToFile(token, start, end, file) {
  const res = await fetch(`${BASE}/api/admin/db-export`, {
    headers: { Authorization: `Bearer ${token}`, Range: `bytes=${start}-${end}` },
  });
  throwIf429(res);
  if (res.status !== 206 && res.status !== 200) throw new Error(`HTTP ${res.status}`);
  const total = totalFromHeader(res);
  const expected = end - start + 1;
  const ws = fs.createWriteStream(file, { flags: 'r+', start });
  await new Promise((resolve, reject) => {
    Readable.fromWeb(res.body).pipe(ws).on('finish', resolve).on('error', reject);
  });
  return { total, expected };
}

function readLocal(file, start, len) {
  const fd = fs.openSync(file, 'r');
  const b = Buffer.alloc(len);
  const n = fs.readSync(fd, b, 0, len, start);
  fs.closeSync(fd);
  return b.subarray(0, n);
}

function tmpPath() {
  const tdir = os.tmpdir();
  for (const f of fs.readdirSync(tdir).filter(f => f.startsWith('erp-online-rx-'))) {
    try { fs.unlinkSync(path.join(tdir, f)); } catch (_) {}
  }
  return path.join(tdir, `erp-online-rx-${Date.now()}.db`);
}

(async () => {
  const token = await login();
  console.log('[fx] 登录成功');

  // ---------- Phase 1: 确定性测试 ----------
  const DA = 533000000, DEND = DA + 16383;
  const s1 = await fetchRangeBuf(token, DA, DEND);
  const s2 = await fetchRangeBuf(token, DA, DEND);
  const deterministic = s1.buf.equals(s2.buf) && s1.total === s2.total;
  console.log(`[fx] 确定性测试：两次同区间拉取 ${deterministic ? '字节一致 ✅' : '不一致 ❌（快照生成非确定，分段拼接不可行）'}, 快照总长=${s1.total}`);
  if (!deterministic) {
    console.log('[fx] 中止：快照非确定。保持现有恢复包不变。');
    process.exit(20);
  }
  const TOTAL = s1.total;

  // ---------- Phase 2: 两段下载 ----------
  const tmp = tmpPath();
  fs.writeFileSync(tmp, Buffer.alloc(0));
  const HALF = Math.ceil(TOTAL / 2);
  let t0 = Date.now();
  const c1 = await fetchRangeToFile(token, 0, HALF - 1, tmp);
  console.log(`[fx] 段1: 0-${HALF - 1}（${((Date.now() - t0) / 1000).toFixed(0)}s），该代总长=${c1.total}`);
  t0 = Date.now();
  const c2 = await fetchRangeToFile(token, HALF, TOTAL - 1, tmp);
  console.log(`[fx] 段2: ${HALF}-${TOTAL - 1}（${((Date.now() - t0) / 1000).toFixed(0)}s），该代总长=${c2.total}`);

  const genOk = c1.total === TOTAL && c2.total === TOTAL;
  const sizeOk = fs.statSync(tmp).size === TOTAL;
  console.log(`[fx] 代际校验: 段1=${c1.total === TOTAL ? '一致' : '不一致!'} 段2=${c2.total === TOTAL ? '一致' : '不一致!'} 文件大小=${sizeOk ? '完整' : '不完整!'}`);
  if (!genOk || !sizeOk) {
    fs.unlinkSync(tmp);
    console.log('[fx] 段来自不同代快照或下载不完整 → 本次放弃（保持恢复包不变）');
    process.exit(21);
  }

  // ---------- Phase 3: 头/缝/尾 同代样本校验 ----------
  const seam = HALF;
  const samples = await fetchMultiRange(token, [
    [0, K64 - 1],
    [seam - K64, seam + K64 - 1],
    [TOTAL - K64, TOTAL - 1],
  ]);
  const total3 = samples[0].total;
  let allMatch = total3 === TOTAL;
  const names = ['头部', '接缝', '尾部'];
  samples.forEach((p, i) => {
    const local = readLocal(tmp, p.a, p.b - p.a + 1);
    const ok = p.buf.length === local.length && p.buf.equals(local);
    if (!ok) allMatch = false;
    console.log(`[fx] 样本${names[i] || i}: bytes ${p.a}-${p.b} → ${ok ? '一致' : '不一致!'}`);
  });
  if (!allMatch) {
    fs.unlinkSync(tmp);
    console.log('[fx] 下载期间线上数据有变化（样本来自不同代）→ 本次放弃，保持恢复包不变');
    process.exit(22);
  }

  // ---------- Phase 4: 完整性 + 行数 + 安全阀 ----------
  const chk = openDatabase(tmp, { readOnly: true });
  const integrity = chk.prepare('PRAGMA integrity_check').get();
  chk.close();
  console.log('[fx] integrity_check:', JSON.stringify(integrity));
  if (integrity.integrity_check !== 'ok') {
    fs.unlinkSync(tmp);
    throw new Error('快照完整性校验失败：' + JSON.stringify(integrity));
  }

  const online = countBiz(tmp);
  const local = fs.existsSync(bundle) ? countBiz(bundle) : { rows: {}, total: 0 };
  console.log('[fx] 线上业务行数：', JSON.stringify(online.rows), '总计', online.total);
  console.log('[fx] 现有恢复包：', JSON.stringify(local.rows), '总计', local.total);

  if (online.total === 0) {
    fs.unlinkSync(tmp);
    if (local.total > 0) {
      console.error('[fx] ❌ 线上业务数据为 0，但现有恢复包有数据 —— 拒绝覆盖（线上数据异常为空，请检查）');
      process.exit(10);
    }
    console.log('[fx] ⚠️ 线上与恢复包都是空库，仍写入（保持空状态一致）');
  }
  const zeroed = BIZ_TABLES.filter((t) => (local.rows[t] || 0) > 0 && (online.rows[t] || 0) === 0);
  if (zeroed.length) {
    fs.unlinkSync(tmp);
    console.error(`[fx] ❌ 以下业务表在恢复包中有数据、线上却为 0 行：${zeroed.join('、')} —— 已拒绝覆盖`);
    process.exit(11);
  }
  if (online.total < local.total) {
    console.warn(`[fx] ⚠️ 线上业务行数(${online.total}) 少于现有恢复包(${local.total})，请人工确认`);
  }

  // ---------- Phase 5: 覆盖 ----------
  const bak = bundle + '.bak';
  fs.copyFileSync(bundle, bak);
  fs.copyFileSync(tmp, bundle);
  fs.unlinkSync(tmp);
  console.log('[fx] ✅ 已更新恢复包：', bundle, '（旧包备份：', bak + '）');
})().catch((e) => {
  console.error('[fx] 失败：', e.message);
  process.exit(e.rateLimited ? 30 : 1);
});
