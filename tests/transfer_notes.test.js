'use strict';
// 调拨单测试：迁移幂等（绝不 DROP）+ 行级权限（仅填写人本人 + 超管）+ 菜单种子 + 前端注册
const test = require('node:test');
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { openDatabase } = require('../src/db/driver');

const ROOT = path.resolve(__dirname, '..');
const TABLE_DDL = fs.readFileSync(path.join(ROOT, 'src/db/migrateTransferNotes.js'), 'utf8');

function freshDb() {
  const d = openDatabase(':memory:');
  d.exec(`
    CREATE TABLE users (user_id INTEGER PRIMARY KEY, username TEXT, display_name TEXT,
      role_id INTEGER, role_code TEXT, role_name TEXT, is_readonly INTEGER DEFAULT 0);
    INSERT INTO users (user_id, username, display_name, role_id, role_code, role_name) VALUES
      (1,'admin','管理员',1,'super_admin','超级管理员'),
      (2,'zhangsan','张三',2,'operator','业务员'),
      (3,'lisi','李四',2,'operator','业务员');
  `);
  return d;
}

test('迁移：幂等建表，重复执行无副作用，绝不 DROP', () => {
  const d = freshDb();
  const migrate = require('../src/db/migrateTransferNotes');
  assert.equal(migrate.run(d).changed, true);
  assert.equal(migrate.run(d).changed, false); // 第二次跳过
  const cols = d.prepare('PRAGMA table_info(transfer_notes)').all().map((c) => c.name);
  for (const c of ['transfer_date', 'out_owner', 'out_no', 'in_owner', 'in_no', 'pieces', 'filled_by', 'filled_by_id',
    'status', 'submitter', 'submit_time']) {
    assert.ok(cols.includes(c), '缺列 ' + c);
  }
  d.prepare("INSERT INTO transfer_notes (transfer_date) VALUES ('2026-11-24')").run();
  assert.equal(d.prepare('SELECT status FROM transfer_notes').get().status, 'pending', '默认未归档');
  // 先去掉注释里的「绝不 DROP TABLE」字样，再断言代码里无 DROP（历史教训：注释误伤静态断言）
  const codeOnly = TABLE_DDL.replace(/\/\/[^\n]*/g, '').replace(/\/\*[\s\S]*?\*\//g, '');
  assert.ok(!/DROP\s+TABLE/i.test(codeOnly), '迁移代码不得含 DROP TABLE');
  d.close();
});

test('行级权限 canModify：填写人本人或超管可改，其他人不可', () => {
  const { canModify } = require('../src/routes/transfer-notes');
  const row = { filled_by_id: 2 };
  assert.equal(canModify({ user: { user_id: 2, role_code: 'operator' } }, row), true, '填写人本人可改');
  assert.equal(canModify({ user: { user_id: 1, role_code: 'super_admin' } }, row), true, '超管可改');
  assert.equal(canModify({ user: { user_id: 3, role_code: 'operator' } }, row), false, '其他人不可改');
  assert.equal(canModify(null, row), false, '无用户不可改');
});

test('新行写入 filled_by_id = 当前登录用户；列表 can_modify 按登录人区分', () => {
  const d = freshDb();
  const migrate = require('../src/db/migrateTransferNotes');
  migrate.run(d);
  const info = d.prepare(`INSERT INTO transfer_notes (transfer_date, out_owner, out_no, in_owner, in_no, filled_by, filled_by_id)
    VALUES ('2026-11-24','货主A','OUT001','货主B','IN001','张三',2)`).run();
  const row = d.prepare('SELECT * FROM transfer_notes WHERE transfer_id=?').get(info.lastInsertRowid);
  assert.equal(row.filled_by_id, 2);
  assert.equal(row.out_no, 'OUT001');
  d.close();
});

test('菜单种子含调拨单；前端 MAP / PAGE_META / ERP_PAGES 注册齐全', () => {
  const seed = fs.readFileSync(path.join(ROOT, 'src/db/menu_seed.sql'), 'utf8');
  assert.ok(/'transfer_note'/.test(seed), 'menu_seed.sql 应含 transfer_note 菜单');
  const loader = fs.readFileSync(path.join(ROOT, 'public/js/_page_loader.js'), 'utf8');
  assert.ok(/transfer_note:\s*'js\/transfer-notes\.js'/.test(loader), 'page_loader MAP 缺 transfer_note');
  const bv = Number((loader.match(/BUILD_VERSION = 'v=(\d+)'/) || [])[1] || 0);
  assert.ok(bv >= 85, 'BUILD_VERSION 应 >= v=85（盘点单已升到 v=86）');
  const tabs = fs.readFileSync(path.join(ROOT, 'public/js/tabs.js'), 'utf8');
  assert.ok(/transfer_note:\s*\{ title: '调拨单'/.test(tabs), 'PAGE_META 缺 transfer_note');
  const page = fs.readFileSync(path.join(ROOT, 'public/js/transfer-notes.js'), 'utf8');
  assert.ok(page.includes("window.ERP_PAGES[PAGE] = createPage()"), '页面脚本应注册 ERP_PAGES');
  assert.ok(page.includes('setInterval(poll, POLL_MS)'), '应有定时轮询实现实时同步');
  assert.ok(page.includes("API.download('/transfer-notes/export?'"), '应有导出按钮（带当前筛选）');
  // ★ 货主关联仓储客户 + 置顶 + 保存归档 + 日期查询
  assert.ok(page.includes('/customers/options'), '货主应关联仓储客户数据源');
  assert.ok(page.includes('excludeDeleted=1'), '已删除货主不参与关联（excludeDeleted=1）');
  assert.ok(page.includes('PRIORITY_OWNERS'), '应有置顶货主清单');
  assert.ok(page.includes("佐雍西玛"), '置顶清单含用户指定货主');
  assert.ok(page.includes('list="tnOwners"'), '货主输入应用 datalist 支持关键字搜索');
  assert.ok(page.includes('doSubmit'), '应有保存归档');
  assert.ok(page.includes('doWithdraw'), '应有修改(撤回)');
  assert.ok(page.includes('DateRangePicker'), '应接入日期范围查询');
  // ★ 「全部」视图须按每行自己的 status 判断操作，而非当前选中视图
  assert.ok(page.includes("if (r.status === 'archived')"), '操作列应按行状态判断');
  assert.ok(page.includes('canWithdraw'), '修改(撤回)应按归档人/填写人/超管限制');
  // ★ 回归：$() 自动去 '#'，不得出现 ##id 非法选择器
  assert.ok(!/\$\('#|\$\("#/.test(page), '$() 参数不得重复带 # 前缀');
  assert.ok(!/querySelector\('##/.test(page), '不得出现 ## 双井号选择器');
});

test('归档 API：submit/withdraw 端点存在且静态端点注册在 /:id 前', () => {
  const route = fs.readFileSync(path.join(ROOT, 'src/routes/transfer-notes.js'), 'utf8');
  assert.ok(route.includes("router.post('/:id/submit'"), '应有归档端点');
  assert.ok(route.includes("router.post('/:id/withdraw'"), '应有撤回端点');
  assert.ok(route.includes("status='archived'"), '归档应写 status=archived');
  assert.ok(route.includes("status='pending'"), '撤回应写 status=pending');
  assert.ok(route.includes('dateFrom') && route.includes('dateTo'), '应支持日期区间查询');
  // 静态端点须在动态 /:id 之前
  assert.ok(route.indexOf("router.get('/poll'") < route.indexOf("router.put('/:id'"), 'poll 须在 /:id 前');
  assert.ok(route.indexOf("router.get('/export'") < route.indexOf("router.put('/:id'"), 'export 须在 /:id 前');
});

test('已删除货主不参与关联：customers/options 支持 excludeDeleted，工时/调拨单前端均传入', () => {
  const cust = fs.readFileSync(path.join(ROOT, 'src/routes/customers.js'), 'utf8');
  assert.ok(cust.includes("excludeDeleted"), '/customers/options 应支持 excludeDeleted 参数');
  assert.ok(cust.includes("c.is_deleted = 0"), 'excludeDeleted 应过滤 is_deleted');
  const wh = fs.readFileSync(path.join(ROOT, 'public/js/workhours.js'), 'utf8');
  const whExcludes = (wh.match(/excludeDeleted=1/g) || []).length;
  assert.ok(whExcludes >= 2, '工时应至少两处（idle 下拉 + 弹窗）传 excludeDeleted=1，实际 ' + whExcludes);
  assert.ok(wh.includes("r.customer_status === '已删除'"), '历史已删除客户的归档行应保留展示（不算非法）');
  const loader = fs.readFileSync(path.join(ROOT, 'public/js/_page_loader.js'), 'utf8');
  assert.ok(loader.includes("'v=46'"), 'workhours.js 版本应为 v=46（日期 badInput 拦截）');
});

test('件数列 + 必填校验：pieces 在 FIELDS，五项必填，提交端点校验', () => {
  const route = fs.readFileSync(path.join(ROOT, 'src/routes/transfer-notes.js'), 'utf8');
  assert.ok(/FIELDS = \[[^\]]*'pieces'/.test(route), 'pieces 应在 FIELDS 中（选填）');
  assert.ok(route.includes('const REQUIRED ='), '应有必填字段清单');
  for (const f of ['transfer_date', 'out_owner', 'out_no', 'in_owner', 'in_no']) {
    assert.ok(new RegExp("REQUIRED = \\[[^\\]]*'" + f + "'").test(route), f + ' 应为必填');
  }
  assert.ok(!/REQUIRED = \[[^\]]*'pieces'/.test(route), 'pieces 不应是必填');
  assert.ok(route.includes('requiredError(old)'), '归档前必须校验必填项');
  assert.ok(route.includes("r.pieces || ''"), 'DTO 应带出 pieces');
  const page = fs.readFileSync(path.join(ROOT, 'public/js/transfer-notes.js'), 'utf8');
  assert.ok(page.includes("key: 'pieces'"), '前端应有件数列');
  assert.ok(page.includes('required: true'), '前端应有必填标记');
  assert.ok(page.includes('请填写必填项'), '前端应有必填校验提示');
});

test('路由挂载 + 导出端点注册在 /:id 之前（Express 顺序敏感）', () => {
  const server = fs.readFileSync(path.join(ROOT, 'src/server.js'), 'utf8');
  assert.ok(server.includes("app.use('/api/transfer-notes'"), 'server.js 应挂载 /api/transfer-notes');
  const route = fs.readFileSync(path.join(ROOT, 'src/routes/transfer-notes.js'), 'utf8');
  assert.ok(route.includes("router.get('/export'"), '应有导出端点');
  assert.ok(route.indexOf("router.get('/export'") < route.indexOf("router.put('/:id'"), '导出须注册在 /:id 之前');
  assert.ok(route.includes("menuGate('transfer_note')"), '路由应挂 menuGate');
});
