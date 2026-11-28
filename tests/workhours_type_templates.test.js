// 四类工时独立模板 + 发货式导入（2026-11-23）
// 验证：① /workhours/template 按 work_type 生成结构/表头不同的 4 个独立模板
//       ② 收货/库内/后勤各自导入 preview + import 正确归档（不再走三表接口）
//       ③ 重复判定按维度（客户/项目）与已归档行去重
const { test, before, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const express = require('express');
const jwt = require('jsonwebtoken');
const XLSX = require('xlsx');
const { openDatabase } = require('../src/db/driver');

const root = path.join(__dirname, '..');
const db = openDatabase(':memory:');
const dbEntry = require.resolve('../src/db');
assert.ok(!require.cache[dbEntry], '测试必须在独立测试进程中启动');
require.cache[dbEntry] = { id: dbEntry, filename: dbEntry, loaded: true, exports: db };
const secret = crypto.randomBytes(48).toString('hex');
const TOKEN = jwt.sign({ user_id: 1, username: '超管', role_id: 1 }, secret, { expiresIn: '10m' });
let server, base;

before(async () => {
  db.exec(fs.readFileSync(path.join(root, 'src/db/schema.sql'), 'utf8'));
  db.exec(`INSERT INTO menus(menu_code,menu_name,path) VALUES ('wh_lh','龙湖仓','wh_lh');
    INSERT INTO roles(role_id,role_code,role_name,data_scope,is_readonly) VALUES (1,'super_admin','超管','all',0);
    INSERT INTO users(user_id,username,password_hash,display_name,role_id) VALUES (1,'admin','x','测试超管',1);
    INSERT INTO role_menus VALUES (1,1);
    INSERT INTO customers(company_name,short_name,warehouse,coop_status,default_unit)
      VALUES ('测试货主','测试货主','龙湖仓','合作中','箱')`);
  const saved = process.env.ERP_JWT_SECRET;
  process.env.ERP_JWT_SECRET = secret;
  const app = express();
  try { app.use('/api/workhours', require('../src/routes/workhours')); }
  finally {
    if (saved === undefined) delete process.env.ERP_JWT_SECRET;
    else process.env.ERP_JWT_SECRET = saved;
  }
  server = await new Promise((resolve, reject) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
    s.once('error', reject);
  });
  base = `http://127.0.0.1:${server.address().port}/api/workhours`;
});
after(async () => {
  if (server) await new Promise(resolve => server.close(resolve));
  db.close();
  delete require.cache[dbEntry];
});
beforeEach(() => { db.exec("DELETE FROM audit_logs; DELETE FROM work_hours;"); });

async function template(type) {
  const res = await fetch(`${base}/template?${new URLSearchParams({ warehouse: '龙湖仓', work_type: type })}`, {
    headers: { 'X-ERP-Token': TOKEN },
  });
  assert.equal(res.status, 200);
  return Buffer.from(await res.arrayBuffer());
}
function sheetOf(buf) {
  const wb = XLSX.read(buf, { type: 'buffer' });
  return { wb, name: wb.SheetNames[0], rows: XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1, defval: '' }) };
}
async function importFile(type, buf) {
  const form = new FormData();
  form.append('file', new Blob([buf]), `${type}.xlsx`);
  const p = await fetch(`${base}/import/preview?${new URLSearchParams({ warehouse: '龙湖仓', work_type: type })}`, {
    method: 'POST', headers: { 'X-ERP-Token': TOKEN }, body: form,
  });
  const pv = await p.json();
  assert.equal(p.status, 200, JSON.stringify(pv));
  const form2 = new FormData();
  form2.append('file', new Blob([buf]), `${type}.xlsx`);
  const r = await fetch(`${base}/import?${new URLSearchParams({ warehouse: '龙湖仓', work_type: type })}`, {
    method: 'POST', headers: { 'X-ERP-Token': TOKEN }, body: form2,
  });
  return { preview: pv, result: await r.json(), status: r.status };
}

test('四类工时模板结构独立：工作表名/表头/预填列各不相同', async () => {
  const specs = [
    ['发货', '发货工时', ['日期', '客户名称', '单位', '发货单量', '主工时', '其他工时', '备注']],
    ['收货', '收货工时', ['日期', '客户名称', '单位', '箱数', '吨数', '方数', '托盘数', '主工时', '其他工时', '备注']],
    ['库内', '库内工时', ['日期', '项目', '单位', '作业量', '主工时', '其他工时', '备注']],
    ['后勤', '后勤工时', ['日期', '项目', '主工时', '其他工时', '备注']],
  ];
  for (const [type, sheetName, header] of specs) {
    const s = sheetOf(await template(type));
    assert.equal(s.name, sheetName, `${type} 工作表名`);
    assert.deepEqual(s.rows[0], header, `${type} 表头`);
    assert.ok(s.rows.length > 1, `${type} 应有预填行`);
    assert.ok(s.wb.SheetNames.includes('填写说明'), `${type} 应有填写说明`);
  }
});

test('四类工时模板互不相同（对比序列化表头）', async () => {
  const bufs = {};
  for (const t of ['发货', '收货', '库内', '后勤']) bufs[t] = await template(t);
  const sig = (t) => { const s = sheetOf(bufs[t]); return JSON.stringify(s.rows[0]); };
  assert.notEqual(sig('发货'), sig('收货'));
  assert.notEqual(sig('收货'), sig('库内'));
  assert.notEqual(sig('库内'), sig('后勤'));
});

test('收货模板填入真实数据后独立导入并归档（客户维度去重）', async () => {
  const buf = await template('收货');
  const wb = XLSX.read(buf, { type: 'buffer' });
  XLSX.utils.sheet_add_aoa(wb.Sheets[wb.SheetNames[0]], [['2026-11-20', '测试货主', '箱', 10, 1.5, 2, 3, 4, 0.5, '收货备注']], { origin: 'A2' });
  const filled = XLSX.write(wb, { bookType: 'xlsx', type: 'buffer' });
  const { preview, result, status } = await importFile('收货', filled);
  assert.equal(status, 200, JSON.stringify(result));
  assert.equal(result.created >= 1, true, JSON.stringify(result));
  const rows = db.prepare("SELECT * FROM work_hours WHERE work_type='收货'").all();
  assert.ok(rows.length >= 1);
  assert.equal(rows[0].customer_name, '测试货主');
  assert.equal(rows[0].cartons, 10);
  assert.equal(rows[0].status, 'archived');
  // 幂等：重复导入相同文件 → 全部 skip_exact
  const again = await importFile('收货', filled);
  assert.equal(again.status, 200);
  assert.equal(again.result.created, 0);
});

test('库内/后勤模板填入真实数据后独立导入并归档（项目维度去重）', async () => {
  for (const [type, row, field, value] of [
    ['库内', ['2026-11-20', '上架补货', '行', 17, 2, 0.75, '库内备注'], 'project', '上架补货'],
    ['后勤', ['2026-11-20', '管理人员', 3, 0.25, '后勤备注'], 'project', '管理人员'],
  ]) {
    const buf = await template(type);
    const wb = XLSX.read(buf, { type: 'buffer' });
    XLSX.utils.sheet_add_aoa(wb.Sheets[wb.SheetNames[0]], [row], { origin: 'A2' });
    const filled = XLSX.write(wb, { bookType: 'xlsx', type: 'buffer' });
    const { result, status } = await importFile(type, filled);
    assert.equal(status, 200, JSON.stringify(result));
    assert.ok(result.created >= 1, JSON.stringify(result));
    const rows = db.prepare('SELECT * FROM work_hours WHERE work_type=?').all(type);
    assert.ok(rows.length >= 1);
    assert.equal(rows[0][field], value);
    assert.equal(rows[0].status, 'archived');
  }
});

test('缺省 work_type 仍回落发货模板（兼容旧调用）', async () => {
  const res = await fetch(`${base}/template?warehouse=龙湖仓`, { headers: { 'X-ERP-Token': TOKEN } });
  assert.equal(res.status, 200);
  assert.equal(sheetOf(Buffer.from(await res.arrayBuffer())).name, '发货工时');
});
