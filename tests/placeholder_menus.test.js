'use strict';
// 顶级直达主菜单「盘点单 / 西玛京东单」占位页：
//   1) menu_seed.sql 含两个顶级主菜单（parent_id=NULL，带 path，is_built=1）；
//   2) PAGE_META / _page_loader MAP / ERP_PAGES 注册齐全；
//   3) 占位页文案含未来功能（导入→清洗→A4打印，页码/打印时间/自定义表头）；
//   4) 菜单版本 v16、auth menu_version 16。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');

test('menu_seed.sql：盘点/西玛京东/蟹卡已迁移为单据子菜单', () => {
  const seed = fs.readFileSync(path.join(root, 'src/db/menu_seed.sql'), 'utf8');
  // 2026-11-26：三个旧顶级菜单迁移到 单据(menu_id=7) 下作为二级子菜单
  // 2026-11-26 同日：盘点单菜单名改为「盘点单（百世WMS）」
  assert.match(seed, /\(710,'stocktake',\s*7,\s*'盘点单[^']*'/, '盘点单应为单据(7)子菜单');
  assert.match(seed, /\(711,'sima_jd',\s*7,\s*'西玛京东单'/, '西玛京东单应为单据(7)子菜单');
  assert.match(seed, /\(712,'ocean_crab',\s*7,\s*'海洋演义蟹卡'/, '海洋演义蟹卡应为单据(7)子菜单');
  // 旧顶级 parent_id=NULL 条目已从种子移除
  assert.ok(!/\(10,'stocktake',NULL/.test(seed), '种子已无顶级 stocktake');
  assert.ok(!/\(11,'sima_jd',\s*NULL/.test(seed), '种子已无顶级 sima_jd');
  assert.ok(!/\(12,'ocean_crab',\s*NULL/.test(seed), '种子已无顶级 ocean_crab');
});

test('前端 PAGE_META / 懒加载 MAP / ERP_PAGES 注册齐全', () => {
  const tabs = fs.readFileSync(path.join(root, 'public/js/tabs.js'), 'utf8');
  // 盘点单标题允许变化（曾改为「盘点单（百世WMS）」）
  assert.match(tabs, /stocktake:\s*\{ title: '盘点单[^']*'/, 'PAGE_META 缺 stocktake');
  assert.match(tabs, /sima_jd:\s*\{ title: '西玛京东单'/, 'PAGE_META 缺 sima_jd');
  const loader = fs.readFileSync(path.join(root, 'public/js/_page_loader.js'), 'utf8');
  assert.match(loader, /stocktake:\s*'js\/stocktake\.js'/, 'MAP 缺 stocktake（已上线真实页面）');
  // 西玛京东单已由占位页升级为真实功能：导入 Excel → 清洗 → A4 打印 → 归档
  assert.match(loader, /sima_jd:\s*'js\/sima-jd\.js'/, 'MAP 缺 sima_jd（应指向真实页面）');
  const page = fs.readFileSync(path.join(root, 'public/js/sima-jd.js'), 'utf8');
  assert.ok(page.includes('ERP_PAGES[PAGE]'), '真实页面应注册 ERP_PAGES');
  // 西玛京东单真实功能：Excel 导入+行内清洗+A4 打印+归档
  assert.ok(page.includes('Excel 导入清洗') || page.includes('行内清洗'), '页面应含清洗功能');
  assert.ok((page.includes('A4 打印') || page.includes('A4 portrait') || /@page\{size:A4/.test(page)), '页面应含 A4 打印功能');
  // 2026-11-29：sima-jd 数据分页改用公共 ERP.renderPagination（原「页码按钮」注释已删），
  // 打印需求点改为断言打印页脚的真实文案（ftr-page「第 x / y 页」+ 拣货人）
  assert.ok(/第 \$\{p \+ 1\} \/ \$\{pages\.length\} 页/.test(page) && page.includes('拣货人'), '页面应含打印页码/拣货人需求点');
});

test('菜单版本 v16+ 前后端一致（顶级菜单→单据子菜单，后续可 bump 到更高版本）', () => {
  const menu = fs.readFileSync(path.join(root, 'public/js/menu.js'), 'utf8');
  assert.ok(/ERP\.MENU_SCHEMA_VERSION = (1[6-9]|[2-9][0-9])/.test(menu), 'menu.js 应为 v16+（允许 bump 到更高版本）');
  const auth = fs.readFileSync(path.join(root, 'src/routes/auth.js'), 'utf8');
  assert.ok(/menu_version: (1[6-9]|[2-9][0-9])/.test(auth), 'auth.js 应返回 menu_version 16+');
  const html = fs.readFileSync(path.join(root, 'public/app.html'), 'utf8');
  // menu.js 独立版本号迁移后允许 bump（2026-11-26 desc 列/菜单名改为 v16）
  assert.ok(/js\/menu\.js\?v=(1[5-9]|[2-9][0-9])/.test(html), 'app.html menu.js 应为 v15+');
  assert.ok(/js\/tabs\.js\?v=(1[6-9]|[2-9][0-9])/.test(html), 'app.html tabs.js 应为 v16+');
});

test('退货仓（第5仓）菜单与四仓 Tabs 口径', () => {
  const seed = fs.readFileSync(path.join(root, 'src/db/menu_seed.sql'), 'utf8');
  assert.ok(!/\(506,'wh_return'/.test(seed), '旧独立菜单 506/wh_return 已移除');
  assert.ok(/\(507,'wh_return_wh'/.test(seed), '退货仓菜单 507 已加入');
  const tabs = fs.readFileSync(path.join(root, 'public/js/tabs.js'), 'utf8');
  assert.ok(/wh_return_wh: \{ title: '退货仓-工时'/.test(tabs), 'tabs PAGE_META 含退货仓');
  const loader = fs.readFileSync(path.join(root, 'public/js/_page_loader.js'), 'utf8');
  assert.ok(/wh_return_wh:\s+'js\/workhours\.js'/.test(loader), 'loader 含退货仓映射');
  const wh = fs.readFileSync(path.join(root, 'public/js/workhours.js'), 'utf8');
  assert.ok(/RETURN_WH_PAGE/.test(wh), 'workhours.js 定义退货仓页面');
  assert.ok(/const WORK_TYPES = onlyTypes \|\| \['发货', '收货', '库内', '后勤'\]/.test(wh), '四仓页 Tabs 仍无退货');
});
