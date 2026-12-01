// 西玛京东单「拣货单表头城市后缀」回归：
//  · 清洗阶段(Excel 导入 + cleanAndCalculate)就生成 city 字段 = 原始收货人地址末 3 字
//  · 打印标题用最强兜底 titleAddressSuffix：现场扫描 rows/cleanedRows/rawRows/province 任意地址 slice(-3)
//  · 地址为空 → 无后缀；纯前端展示，不改导入模板列、不写库
//  · 版本号 >= v=286 强制刷新浏览器缓存（含 app.html 壳版本破缓存）
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const src = fs.readFileSync(path.join(__dirname, '..', 'public/js/sima-jd.js'), 'utf8');
const loader = fs.readFileSync(path.join(__dirname, '..', 'public/js/_page_loader.js'), 'utf8');

test('导入阶段从收货人地址计算 city=末3字，并写入 rawRows', () => {
  assert.match(src, /const city = rawProvince \? rawProvince\.slice\(-3\) : ''/,
    '导入时按 slice(-3) 计算 city，地址为空则空');
  assert.match(src, /rawRows\.push\(\{[\s\S]{0,200}city: city/,
    'city 随 rawRows 一起保存');
});

test('cleanAndCalculate 把 city 带进清洗数据 cleanedRows', () => {
  assert.match(src, /city: r\.city \|\| \(r\.raw_province \? r\.raw_province\.slice\(-3\) : ''\)/,
    'merged 行初始化写入 city');
  assert.match(src, /if \(!merged\[key\]\.city && r\.raw_province\) merged\[key\]\.city = r\.raw_province\.slice\(-3\)/,
    '后续行补写 city');
});

test('打印标题用最强兜底现场抓取任意地址 slice(-3) 并拼到标题', () => {
  assert.match(src, /function titleAddressSuffix\(rows, fallbackLabel\)/, '函数存在(带兜底参数)');
  assert.match(src, /return v\.slice\(-3\)/, '现场 slice(-3) 截取');
  assert.match(src, /r\['收货人地址'\]|r\['收件人地址'\]|r\['收货地址'\]/, '兜底扫描中文地址列');
  assert.match(src, /const addrSuffix = titleAddressSuffix\(rows, provinceLabel\)/, 'buildPrintHtml 计算后缀');
  assert.match(src, /class="title">\$\{esc\(\(provinceLabel && addrSuffix/,
    'title 把后缀拼到标题右侧并括号包裹；城市前缀与后缀重复时去重；addrSuffix 为空则不显示');
});

test('★根因修复：Excel 真实表头「收货人地址」在 province 别名中，且排在宽泛「地址」之前', () => {
  const m = src.match(/key: 'province',\s*label: '收件人地址',\s*aliases: \[([^\]]+)\]/);
  assert.ok(m, '存在 province 列定义');
  const aliases = m[1];
  assert.ok(aliases.indexOf('收货人地址') !== -1, '别名必须包含 Excel 真实表头「收货人地址」');
  assert.ok(aliases.indexOf('收货人地址') < aliases.indexOf("'地址'"),
    '「收货人地址」必须排在宽泛「地址」之前，否则会被 L 列「面单图片地址」抢占');
});

test('旧会话一次性迁移补 city，确保肉眼可见', () => {
  assert.match(src, /if \(!r\.city && r\.raw_province\) \{ r\.city = r\.raw_province\.slice\(-3\); migrated = true; \}/,
    'rawRows 迁移');
  assert.match(src, /if \(migrated\) saveSession\(\)/, '迁移后回写会话');
});

test('纯前端展示：不改导入模板列、不写库', () => {
  assert.ok(!/INSERT INTO[\s\S]{0,80}city/i.test(src), '前端不写库');
  assert.ok(!/COLUMNS[\s\S]{0,600}key: 'city'/.test(src), '导入列定义不新增 city 字段');
});

test('版本号已提升以强制刷新浏览器缓存', () => {
  const m = loader.match(/const BUILD_VERSION = 'v=(\d+)'/);
  assert.ok(m, '存在 BUILD_VERSION');
  assert.ok(Number(m[1]) >= 287, '版本号 >= v=287');
  const html = fs.readFileSync(path.join(__dirname, '..', 'public/app.html'), 'utf8');
  const shellVer = html.match(/_page_loader\.js\?v=(\d+)/);
  assert.ok(shellVer && Number(shellVer[1]) >= 107, 'app.html 壳版本 >= v=107 破缓存');
});
