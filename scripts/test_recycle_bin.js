// 回收站 E2E（需 3001 隔离服务：ERP_DB_PATH=<含test的隔离库> PORT=3001 node src/server.js）
// 覆盖：删除入站 / 列表 / 统计 / 软删除恢复 / 物理删除恢复 / 彻底删除 / 30天过期自动清理
// 可重复运行：仅在显式指定「含 test 的隔离库」时操作，绝不触碰默认主库。
const assert = require('assert');
const { DatabaseSync } = require('node:sqlite');

const BASE = 'http://127.0.0.1:3001';
const DB_PATH = process.env.ERP_DB_PATH || '';
if (!/test/i.test(DB_PATH)) {
  console.error('必须设置 ERP_DB_PATH 指向隔离测试库（路径含 test），拒绝在默认主库上运行');
  process.exit(1);
}

let TOKEN = '';
let pass = 0;
const fails = [];
async function t(name, fn) {
  try { await fn(); pass++; console.log('PASS ' + name); }
  catch (e) { fails.push({ name, msg: e.message, stack: e.stack }); console.log('FAIL ' + name + ' -> ' + e.message); }
}
async function api(method, url, body, token) {
  const opt = { method, headers: {} };
  const tk = token || TOKEN;
  if (tk) { opt.headers.Authorization = 'Bearer ' + tk; opt.headers['X-ERP-Token'] = tk; }
  if (body !== undefined) { opt.headers['Content-Type'] = 'application/json'; opt.body = JSON.stringify(body); }
  const res = await fetch(BASE + url, opt);
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}
function db() { return new DatabaseSync(DB_PATH); }

(async function run() {
  // 种子：清掉隔离库业务数据，确保 admin 存在
  {
    const d = db();
    d.exec(`DELETE FROM recycle_bin; DELETE FROM work_hours; DELETE FROM customers;
            DELETE FROM audit_logs WHERE table_name IN ('customers','work_hours','recycle_bin');`);
    if (!d.prepare("SELECT 1 x FROM users WHERE username='admin'").get()) {
      const bcrypt = require('bcryptjs');
      d.prepare('INSERT INTO users (username,password_hash,display_name,role_id) VALUES (?,?,?,?)')
        .run('admin', bcrypt.hashSync('admin123', 10), 'admin', d.prepare("SELECT role_id FROM roles WHERE role_code='super_admin'").get().role_id);
    }
    d.close();
  }

  await t('登录管理员', async () => {
    const r = await api('POST', '/api/auth/login', { username: 'admin', password: 'admin123' });
    assert.strictEqual(r.status, 200, JSON.stringify(r.data));
    TOKEN = r.data.token;
  });

  let custId = 0;
  await t('创建客户 → 删除 → 回收站出现 soft 记录', async () => {
    const c = await api('POST', '/api/customers', {
      customer_type: '仓储客户', company_name: '回收站测试客户', warehouse: ['龙湖仓'],
      short_name: '回收测试', product_count: 0, prepaid_price: 0, coop_status: '合作中',
    });
    assert.strictEqual(c.status, 201, JSON.stringify(c.data));
    custId = c.data.data.customer_id;
    const del = await api('DELETE', '/api/customers/' + custId);
    assert.strictEqual(del.status, 200);
    const list = await api('GET', '/api/recycle-bin/list');
    assert.strictEqual(list.status, 200, JSON.stringify(list.data));
    const hit = (list.data.list || []).find((x) => x.tableName === 'customers' && String(x.recordId) === String(custId));
    assert.ok(hit, '删除记录已进入回收站');
    assert.strictEqual(hit.deleteMode, 'soft');
    assert.strictEqual(hit.label, '回收站测试客户');
    assert.ok(hit.expiresAt, '有 30 天过期时间');
  });

  await t('从回收站恢复客户 → is_deleted 回到 0', async () => {
    const list = await api('GET', '/api/recycle-bin/list');
    const hit = (list.data.list || []).find((x) => x.tableName === 'customers' && String(x.recordId) === String(custId));
    const r = await api('POST', '/api/recycle-bin/' + hit.id + '/restore', {});
    assert.strictEqual(r.status, 200, JSON.stringify(r.data));
    assert.strictEqual(r.data.soft, true);
    const d = db();
    const row = d.prepare('SELECT is_deleted FROM customers WHERE customer_id=?').get(custId);
    d.close();
    assert.strictEqual(row.is_deleted, 0, '恢复后客户重新可用');
  });

  // 统计接口
  await t('统计接口返回总数/模块分布', async () => {
    const s = await api('GET', '/api/recycle-bin/stats');
    assert.strictEqual(s.status, 200);
    assert.ok(typeof s.data.total === 'number');
    assert.ok(Array.isArray(s.data.byModule));
    assert.strictEqual(s.data.retentionDays, 30);
  });

  let whId = 0;
  await t('删除工时 → 回收站物理快照 → 恢复后行回来了', async () => {
    const d = db();
    const info = d.prepare(`INSERT INTO work_hours (warehouse,work_type,customer_id,customer_name,date,main_hours,other_hours,shared_hours,total_hours)
      VALUES ('龙湖仓','发货',?,'回收测试','2026-11-26',1,0,0,1)`).run(custId);
    whId = Number(info.lastInsertRowid);
    d.close();
    const del = await api('DELETE', '/api/workhours/' + whId);
    assert.strictEqual(del.status, 200, JSON.stringify(del.data));
    const d2 = db();
    assert.strictEqual(d2.prepare('SELECT COUNT(*) c FROM work_hours WHERE work_id=?').get(whId).c, 0, '删除后原表已无该行');
    d2.close();
    const list = await api('GET', '/api/recycle-bin/list');
    const hit = (list.data.list || []).find((x) => x.tableName === 'work_hours' && String(x.recordId) === String(whId));
    assert.ok(hit, '工时删除已入回收站');
    const r = await api('POST', '/api/recycle-bin/' + hit.id + '/restore', {});
    assert.strictEqual(r.status, 200, JSON.stringify(r.data));
    const d3 = db();
    const row = d3.prepare('SELECT * FROM work_hours WHERE work_id=?').get(whId);
    d3.close();
    assert.ok(row, '恢复后原行回来了');
    assert.strictEqual(row.customer_name, '回收测试');
    assert.strictEqual(row.main_hours, 1);
  });

  await t('彻底删除快照 → 回收站不再显示', async () => {
    // 已恢复的条目默认不显示在列表（restored_at 有值），需 includeRestored=1 查到它
    const list = await api('GET', '/api/recycle-bin/list?includeRestored=1');
    const hit = (list.data.list || []).find((x) => x.tableName === 'work_hours' && String(x.recordId) === String(whId));
    assert.ok(hit, '已恢复条目可通过 includeRestored 查到');
    const r = await api('DELETE', '/api/recycle-bin/' + hit.id);
    assert.strictEqual(r.status, 200);
    const after = await api('GET', '/api/recycle-bin/list');
    assert.ok(!(after.data.list || []).some((x) => x.id === hit.id));
  });

  await t('30 天过期自动清理（模拟过期后调用清理）', async () => {
    // 造一条已过期的记录，然后直接调用服务清理（服务内 SQL 与定时任务一致）
    const d = db();
    d.prepare(`INSERT INTO recycle_bin (module,table_name,record_id,label,payload,delete_mode,deleted_by_name,deleted_at,expires_at)
      VALUES ('测试','test_table','1','过期记录','{}','insert','tester',datetime('now','localtime','-31 days'),datetime('now','localtime','-1 days'))`).run();
    d.close();
    const svc = require('../src/services/recycleService');
    const n = svc.purgeExpired();
    assert.ok(n >= 1, '过期记录被清理');
    const d2 = db();
    assert.strictEqual(d2.prepare("SELECT COUNT(*) c FROM recycle_bin WHERE table_name='test_table'").get().c, 0);
    d2.close();
  });

  console.log('================================================');
  console.log(`通过 ${pass} 项，失败 ${fails.length} 项`);
  if (fails.length) { fails.forEach((f) => console.log('  FAIL: ' + f.name + ' -> ' + f.msg)); process.exit(1); }
})().catch((e) => { console.error('FATAL', e); process.exit(1); });
