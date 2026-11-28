// 退货仓作为第 5 个仓库（2026-11-25，v124）回归测试：
//   - service：WAREHOUSES 含退货仓、WORK_TYPES 含退货、退货类型配置/校验/计算、仓库⇄类型约束
//   - routes：WH_PATH 含退货仓→wh_return_wh、IMPORT_SPECS/INSERT_COLS 退货、模板默认包裹
//   - 菜单：menu_seed 507/wh_return_wh、tabs/loader/app.html、版本 v15、BUILD v124
//   - 前端：workhours.js 注册退货仓页(onlyTypes=退货)、dashboard.js 退货仓 Tab + 仅退货组
//   - 看板后端：returnList 按仓统计、buildReturnList 存在
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const svc = require('../src/services/workhours');

test('service：退货仓 + 退货类型配置', () => {
  assert.ok(svc.WAREHOUSES.includes('退货仓'), 'WAREHOUSES 含退货仓');
  assert.ok(svc.WORK_TYPES.includes('退货'), 'WORK_TYPES 含退货');
  assert.deepEqual(svc.PROJECT_OPTIONS['退货'], ['退货整理'], '退货项目仅退货整理');
  assert.equal(svc.workTypeKey('退货'), 'returns', '内部 key=returns');
  assert.equal(svc.KEY_LABEL['returns'], '退货工时');
  assert.ok(svc.TYPE_CONFIG['returns'], 'TYPE_CONFIG 含 returns');
});

test('service：退货校验（仓库⇄类型约束 + 项目仅退货整理/单位包裹）+ calc 同库内', () => {
  const base = { date: '2026-11-25', main_hours: 2, project: '退货整理', unit: '包裹', workload: 5 };
  assert.equal(svc.validateByType('退货', { ...base, warehouse: '退货仓' }, null), null, '退货仓录退货合法');
  assert.ok(svc.validateByType('退货', { ...base, warehouse: '开元仓' }, null), '普通仓不能录退货');
  assert.ok(svc.validateByType('发货', { ...base, warehouse: '退货仓', customer_name: 'x' }, null), '退货仓不能录发货');
  assert.ok(svc.validateByType('退货', { ...base, warehouse: '退货仓', project: '调拨' }, null), '退货项目非法被拒');
  assert.ok(svc.validateByType('退货', { ...base, warehouse: '退货仓', unit: '行' }, null), '退货单位非法被拒');
  const r = svc.calcRow('退货', { main_hours: 2, other_hours: 1, shared_hours: 0, workload: 5, project: '退货整理', unit: '包裹' });
  assert.equal(r.total_hours, 3, '总工时=主+其他+公摊，同库内');
});

test('routes：退货仓权限映射 + 退货导入规格/INSERT_COLS/模板包裹', () => {
  const c = read('src/routes/workhours.js');
  assert.ok(/const WH_PATH = \{[^}]*退货仓: 'wh_return_wh'/.test(c), 'WH_PATH 含退货仓→wh_return_wh');
  assert.ok(/退货:\s*\{[\s\S]{0,400}headers:\s*\['日期', '项目', '单位'/.test(c), '退货导入规格（项目+单位列）');
  assert.ok(/退货: \['project', 'unit', 'workload'/.test(c), 'INSERT_COLS 含退货');
  assert.ok(c.includes("type === '退货') row.push('包裹'"), '模板默认单位包裹');
  assert.ok(c.includes("type === '退货' ? '包裹' : '单'"), '导入默认单位包裹');
});

test('前端 workhours.js：退货仓独立页（仅退货 tab）', () => {
  const c = read('public/js/workhours.js');
  assert.ok(/RETURN_WH_PAGE = \{[^}]*pageId: 'wh_return_wh'[^}]*warehouse: '退货仓'[^}]*workType: '退货'/.test(c), '退货仓页面配置');
  assert.ok(/ERP_PAGES\[RETURN_WH_PAGE\.pageId\] = createWorkhoursPage\(RETURN_WH_PAGE\.warehouse/.test(c), '退货仓页面已注册');
  assert.ok(/onlyTypes: \[RETURN_WH_PAGE\.workType\]/.test(c), '只显示退货 tab');
  assert.ok(/退货: \['退货整理'\]/.test(c), '前端项目仅退货整理');
  assert.ok(/WORK_TYPES\[0\] === '退货' \? \['包裹'\]/.test(c), '退货单位仅包裹');
  assert.ok(/const WORK_TYPES = onlyTypes \|\| \['发货', '收货', '库内', '后勤'\]/.test(c), '四仓页仍无退货');
});

test('前端 dashboard.js：退货仓 Tab + 仅退货组', () => {
  const c = read('public/js/dashboard.js');
  assert.ok(/DASH_WAREHOUSES = \[[^\]]*'退货仓'\]/.test(c), 'DASH_WAREHOUSES 含退货仓');
  assert.ok(/RETURN_WAREHOUSE = '退货仓'/.test(c), 'RETURN_WAREHOUSE 常量');
  assert.ok(/function sectionsHTMLFor\(warehouse\)/.test(c), '按仓动态分组');
  assert.ok(/warehouse === RETURN_WAREHOUSE/.test(c) && /sectionHTML\('return', '退货组'\)/.test(c), '退货仓仅退货组');
  assert.ok(/function renderReturn\(list\)/.test(c), 'renderReturn 实现');
});

test('菜单与版本：507/wh_return_wh、v16、BUILD >= v171', () => {
  const seed = read('src/db/menu_seed.sql');
  assert.ok(/\(507,'wh_return_wh',6,'退货仓工时管理'/.test(seed), 'menu_seed 含 507 退货仓');
  const menu = read('public/js/menu.js');
  assert.ok(menu.includes("label: '退货仓工时管理', page: 'wh_return_wh'"), 'menu.js 含退货仓菜单');
  const mv = Number((menu.match(/ERP\.MENU_SCHEMA_VERSION = (\d+)/) || [])[1] || 0);
  assert.ok(mv >= 16, `menu schema v16+（当前 v${mv}，顶级菜单→单据子菜单）`);
  const auth = read('src/routes/auth.js');
  const av = Number((auth.match(/menu_version:\s*(\d+)/) || [])[1] || 0);
  assert.ok(av >= 16, `auth menu_version >= 16（当前 v${av}）`);
  const tabs = read('public/js/tabs.js');
  assert.ok(/wh_return_wh: \{ title: '退货仓-工时'/.test(tabs), 'tabs PAGE_META 含退货仓');
  const loader = read('public/js/_page_loader.js');
  assert.ok(/wh_return_wh:\s+'js\/workhours\.js'/.test(loader), 'loader 含退货仓映射');
  const bv = Number((loader.match(/BUILD_VERSION = 'v=(\d+)'/) || [])[1] || 0);
  assert.ok(bv >= 171, `BUILD >= v171（含盘点/西玛京东/蟹卡顶级→单据子菜单，当前 v${bv}）`);
  assert.ok(loader.includes("'v=45'"), 'workhours.js 版本 v45');
});

test('看板后端：buildReturnList 按仓统计退货', () => {
  const be = read('src/routes/dashboard.js');
  assert.ok(be.includes('function buildReturnList'), 'buildReturnList 存在');
  assert.ok(be.includes("workType: '退货'"), '按退货类型统计');
  assert.ok(be.includes('returnList: returns'), 'summary 返回 returnList');
});
