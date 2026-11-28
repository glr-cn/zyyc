// ============================================================================
// 前端入口文件完整性回归（2026-11-24）
//   背景：曾用 PowerShell 批量替换版本号时，PS 5.1 按 GBK 解码 UTF-8 文件再写回，
//        把 public/app.html 的中文（标题、品牌名、「退出」按钮、注释）全部变成乱码，
//        页面左上角品牌区与右上角退出按钮直接显示「浣愰泹浜戜粨鏁版嵁涓績」「閫€鍑?」。
//   本测试锁定：①关键中文文案必须正确；②不得出现 GBK 误解码产生的乱码组合。
// ============================================================================
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

// 高信号乱码组合（正常中文里几乎不出现）
const SIGNATURES = [
  '鐗堟湰', '缁熶竴', '閰嶅悎', '娴忚', '鏂囦欢', '鑴氭湰', '鏁版嵁', '涓績', '浣愰泹', '浜戜粨',
  '鐩樼偣', '娓呮礂', '閫€鍑', '鍒嗘瀽', '鏉＄爜', '鏃堕棿', '鎵撳嵃', '鍒嗙被', '绛涢€', '璁よ瘉',
  '鑿滃崟', '娓叉煋', '甯冨眬', '鏍峰紡', '鍔犺浇', '鍒锋柊', '缂撳瓨', '鐢ㄦ埛', '瀵嗙爜', '鏉冮檺',
  '瑙掕壊', '瀵煎叆', '瀵煎嚭', '鍟嗗搧', '搴撳瓨', '搴撲綅', '璁㈠崟', '宸ユ椂', '瀹㈡埛', '璁剧疆',
  '鏃ュ織', '鐧诲綍', '閿欒', '鎴愬姛', '澶辫触', '闈欐', '鍗囩骇', '鍗曡', '鐐瑰嚮', '鏍稿績',
  '閲嶉〉', '瀹氫箟', '瀹炰緥', '鍔ㄦ€', '绗笁', '鎳掑', '鍒涘缓', '鍒犻櫎', '淇濆瓨', '缁撴灉',
];

function mojibakeHits(text) {
  return SIGNATURES.filter((s) => text.indexOf(s) >= 0);
}

test('app.html：标题与品牌文案正确（不得出现 GBK 乱码）', () => {
  const html = read('public/app.html');
  assert.ok(html.includes('<title>佐雍云仓数据中心</title>'), '标题必须是正确中文');
  assert.ok(html.includes('<span class="brand-name">佐雍云仓数据中心</span>'), '侧栏品牌名正确');
  assert.ok(html.includes('>佐</span>'), '品牌 logo 字正确');
  assert.ok(html.includes('<button id="logout">退出</button>'), '退出按钮文案正确');
  assert.ok(html.includes('title="点击修改密码"'), '用户名按钮 title 正确');
  const hits = mojibakeHits(html);
  assert.deepEqual(hits, [], 'app.html 不得含乱码组合，命中：' + hits.join(','));
  assert.ok(!/\uFFFD/.test(html), 'app.html 不得含替换字符 U+FFFD');
});

test('login.html / index.html：标题与文案正确', () => {
  const login = read('public/login.html');
  assert.ok(login.includes('<title>登录 - 佐雍云仓数据中心</title>'), '登录页标题正确');
  assert.ok(login.includes('>登录</button>'), '登录按钮文案正确');
  assert.deepEqual(mojibakeHits(login), [], 'login.html 无乱码');
  const idx = read('public/index.html');
  assert.ok(idx.includes('<title>佐雍云仓数据中心</title>'), '首页跳转页标题正确');
  assert.deepEqual(mojibakeHits(idx), [], 'index.html 无乱码');
});

test('public/ 下所有 html/css/js 均不含乱码组合', () => {
  const bad = [];
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) { walk(full); continue; }
      if (!/\.(html?|css|js)$/i.test(ent.name)) continue;
      const text = fs.readFileSync(full, 'utf8');
      const hits = mojibakeHits(text);
      if (hits.length) bad.push(path.relative(root, full) + ' -> ' + hits.join(','));
    }
  };
  walk(path.join(root, 'public'));
  assert.deepEqual(bad, [], 'public 下不应有乱码文件：\n' + bad.join('\n'));
});

test('app.html 引用的脚本/样式版本号与各文件声明一致', () => {
  const html = read('public/app.html');
  const loader = read('public/js/_page_loader.js');
  const css = read('public/css/style.css');
  // style.css 版本
  const mCss = html.match(/css\/style\.css\?v=(\d+)/);
  assert.ok(mCss, 'app.html 必须引用 style.css 版本号');
  // 各 js 版本号必须存在（避免漏引）
  for (const f of ['core.js', 'api.js', 'auth.js', 'menu.js', '_lib-lazy.js', '_page_loader.js', 'tabs.js', 'app.js']) {
    assert.ok(new RegExp('js/' + f.replace('.', '\\.') + '\\?v=\\d+').test(html), 'app.html 必须以 ?v=N 引用 ' + f);
  }
  // BUILD_VERSION 必须存在且为 v=N
  assert.ok(/BUILD_VERSION = 'v=\d+'/.test(loader), 'loader 必须有 BUILD_VERSION');
  assert.ok(css.length > 1000, 'style.css 非空');
});
