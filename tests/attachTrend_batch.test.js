// 回归：attachTrend 批量预取必须与逐行查询语义完全一致
// 2026-11-23 优化：把逐行 SUM 子查询（N+1）改为一次性 GROUP BY 预取。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { openDatabase } = require('../src/db/driver');
const svc = require('../src/services/workhours');
const round3 = require('../src/utils/round');

function makeDb() {
  const db = openDatabase(':memory:');
  db.exec(`CREATE TABLE work_hours (
    work_id INTEGER PRIMARY KEY, warehouse TEXT, work_type TEXT,
    customer_id INTEGER, customer_name TEXT, date TEXT,
    ship_orders REAL, main_hours REAL);`);
  return db;
}
const ins = (db, w, type, cid, cname, date, s, m) =>
  db.prepare('INSERT INTO work_hours(warehouse,work_type,customer_id,customer_name,date,ship_orders,main_hours) VALUES(?,?,?,?,?,?,?)')
    .run(w, type, cid, cname, date, s, m);

// 旧逐行实现（作为 oracle 对照）
function oldAttachTrend(rows, mode, db) {
  const prevRange = (dateStr) => {
    const d = new Date(dateStr + 'T00:00:00');
    if (mode === 'month') {
      const m = new Date(d.getFullYear(), d.getMonth() - 1, 1);
      const last = new Date(d.getFullYear(), d.getMonth(), 0);
      const ymd = (x) => `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`;
      return { start: ymd(m), end: ymd(last) };
    }
    if (mode === 'week') {
      const ymd = (x) => `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`;
      const mon = new Date(dateStr + 'T00:00:00');
      const dow = (mon.getDay() + 6) % 7;
      mon.setDate(mon.getDate() - dow);
      const pm = new Date(mon); pm.setDate(mon.getDate() - 7);
      const ps = new Date(mon); ps.setDate(mon.getDate() - 1);
      return { start: ymd(pm), end: ymd(ps) };
    }
    const ymd = (x) => `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`;
    const p = new Date(d); p.setDate(d.getDate() - 1);
    return { start: ymd(p), end: ymd(p) };
  };
  const trendObj = (cur, prev) => {
    if (prev == null || prev === 0) return { cur: round3(cur), prev: 0, deltaPct: null, dir: 'flat' };
    const dp = round3(((cur - prev) / prev) * 100);
    return { cur: round3(cur), prev: round3(prev), deltaPct: dp, dir: dp > 0 ? 'up' : dp < 0 ? 'down' : 'flat' };
  };
  rows.forEach((r) => {
    const range = prevRange(r.date);
    const byId = r.customer_id != null;
    const prev = db.prepare(
      `SELECT COALESCE(SUM(ship_orders),0) s, COALESCE(SUM(main_hours),0) m
       FROM work_hours WHERE warehouse=? AND work_type='发货' AND ${byId ? 'customer_id=?' : 'customer_name=?'} AND date>=? AND date<=?`
    ).get(r.warehouse, byId ? r.customer_id : r.customer_name, range.start, range.end);
    const prevEff = prev.m > 0 ? prev.s / prev.m : 0;
    r._oracle = {
      ship_orders: trendObj(r.ship_orders, prev.s),
      main_hours: trendObj(r.main_hours, prev.m),
      efficiency: trendObj(r.efficiency, prevEff),
    };
  });
}

test('attachTrend 批量版 == 逐行版（day 模式，id 命中 + name 回退 + 多仓混合）', () => {
  const db = makeDb();
  const WH = '龙湖仓';
  // 上期数据（10/05 与 10/06）
  ins(db, WH, '发货', 1, '客户甲', '2026-10-05', 10, 2);
  ins(db, WH, '发货', 1, '客户甲', '2026-10-06', 20, 3);
  ins(db, WH, '发货', null, '历史客户乙', '2026-10-05', 5, 1);
  ins(db, '佳新仓', '发货', 1, '客户甲', '2026-10-05', 99, 9); // 不同仓，不应串
  ins(db, WH, '收货', 1, '客户甲', '2026-10-05', 77, 7);       // 非发货，不应算
  // 本期行（10/07）
  const rows = [
    { warehouse: WH, customer_id: 1, customer_name: '客户甲', date: '2026-10-07', ship_orders: 30, main_hours: 4, efficiency: 7.5 },
    { warehouse: WH, customer_id: null, customer_name: '历史客户乙', date: '2026-10-07', ship_orders: 6, main_hours: 1, efficiency: 6 },
    { warehouse: WH, customer_id: 2, customer_name: '客户丙', date: '2026-10-07', ship_orders: 3, main_hours: 1, efficiency: 3 },
  ];
  const oracleRows = rows.map((r) => ({ ...r }));
  oldAttachTrend(oracleRows, 'day', db);
  svc.attachTrend(rows, 'day', db);
  rows.forEach((r, i) => {
    assert.deepEqual(r.trend, oracleRows[i]._oracle, `第 ${i} 行 trend 应与逐行版一致`);
  });
});

test('attachTrend 批量版 == 逐行版（week 模式，跨多天累加）', () => {
  const db = makeDb();
  const WH = '龙湖仓';
  // 2026-10-07 是周三，上期周一~周日 = 09/28 ~ 10/04
  ins(db, WH, '发货', 1, '客户甲', '2026-09-28', 2, 1);
  ins(db, WH, '发货', 1, '客户甲', '2026-10-02', 3, 2);
  ins(db, WH, '发货', 1, '客户甲', '2026-10-06', 100, 50); // 不在上期，不应算
  const rows = [
    { warehouse: WH, customer_id: 1, customer_name: '客户甲', date: '2026-10-07', ship_orders: 10, main_hours: 2, efficiency: 5 },
  ];
  const oracleRows = rows.map((r) => ({ ...r }));
  oldAttachTrend(oracleRows, 'week', db);
  svc.attachTrend(rows, 'week', db);
  assert.deepEqual(rows[0].trend, oracleRows[0]._oracle);
  assert.equal(rows[0].trend.ship_orders.prev, 5); // 2 + 3
});
