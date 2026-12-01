// 西玛京东单「拣货单表头地址后缀」回归：
//  · 清洗时把原始收货人地址(raw_province)保留到 cleanedRows.receiver_address
//  · 打印标题按 String.slice(-3) 动态取当前批次第一条数据的地址末 3 字（如 四川省 成都市 -> 成都市）
//  · 纯前端展示：不入库、不改导入模板列；兼容旧 session 回退到 rawRows
//  · 升版本号触发浏览器强制下载
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const src = fs.readFileSync(path.join(__dirname, '..', 'public/js/sima-jd.js'), 'utf8');
const loader = fs.readFileSync(path.join(__dirname, '..', 'public/js/_page_loader.js'), 'utf8');

test('清洗时保留原始收货人地址到 receiver_address', () => {
  assert.match(src, /receiver_address: r\.raw_province \|\| ''/,
    'merged 行初始化时写入 receiver_address');
  assert.match(src, /if \(!merged\[key\]\.receiver_address && r\.raw_province\) merged\[key\]\.receiver_address = r\.raw_province/,
    '后续行补写 receiver_address');
});

test('titleAddressSuffix 用 slice(-3) 截取末 3 字并兼容旧 session 回退', () => {
  assert.match(src, /function titleAddressSuffix\(rows\)/, '函数存在');
  assert.match(src, /return s \? s\.slice\(-3\) : ''/, '固定取最后 3 个字');
  assert.match(src, /pick\(r\.receiver_address\)/, '优先取当前打印批次行的 receiver_address');
  assert.match(src, /回退到 rawRows/, '旧 session 回退说明');
  assert.match(src, /pick\(r\.raw_province\)/, '回退读 rawRows 的 raw_province');
});

test('打印标题拼接地址后缀（整箱/拆零共用同一 title 模板）', () => {
  assert.match(src, /const addrSuffix = titleAddressSuffix\(rows\);/, 'buildPrintHtml 计算地址后缀');
  assert.match(src, /class="title">\$\{esc\(provinceLabel \|\| ''\)\} \$\{label\}\$\{addrSuffix \? '（' \+ esc\(addrSuffix\) \+ '）' : ''\}/,
    'title 中把地址后缀拼到 label 右侧并用括号包裹');
});

test('纯前端展示：不新增导入模板列、不写库', () => {
  assert.ok(!/INSERT INTO[\s\S]{0,80}receiver_address/i.test(src), '前端不写库');
  assert.ok(!/COLUMNS[\s\S]{0,600}key: 'receiver_address'/.test(src), '导入列定义不新增 receiver_address 字段');
});

test('版本号已提升以强制刷新浏览器缓存', () => {
  const m = loader.match(/const BUILD_VERSION = 'v=(\d+)'/);
  assert.ok(m, '存在 BUILD_VERSION');
  assert.ok(Number(m[1]) >= 284, '版本号 >= v=284（大于改动前的 v=283）');
});
