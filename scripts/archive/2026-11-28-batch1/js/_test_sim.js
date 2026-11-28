// 本地模拟浏览器运行 sima-jd.js 找出 openGoodsDialog 哪一步崩溃
// 用法：node _test_sim.js （不需要 HTTP，直接 FS 读文件）
const fs = require('fs');
const path = require('path');

// --- 1. 造 JSDOM 环境 ---
const { JSDOM } = (() => {
  try { return require('jsdom'); }
  catch { console.log('❌ 需要先: npm i jsdom --save-dev'); process.exit(1); }
})();

const dom = new JSDOM(`<!DOCTYPE html><html><body><div id="pageHost"></div></body></html>`, {
  pretendToBeVisual: true,
  url: 'http://localhost/test'
});
const window = dom.window;
const document = window.document;

// --- 2. 伪造全局对象 ---
window.API = {
  get: async (url) => {
    console.log('[API.get]', url);
    if (url.includes('/goods')) {
      return { data: [
        { goods_code: 'A001', goods_name: '测试货品A', box_qty: 10 },
        { goods_code: 'B002', goods_name: '测试货品B', box_qty: 20 }
      ]};
    }
    if (url.includes('/archives')) { return { data: [] }; }
    return {};
  },
  post: async (url) => { console.log('[API.post]', url); return {}; },
  upload: async () => ({}),
  del: async () => ({})
};
window.API_BASE = '/api';

window.ERP = {
  ensureXlsx: async () => {},
  toast: () => {}
};
window.ERP_PAGES = {};

window.localStorage = { store: {}, getItem(k){return this.store[k]||null;}, setItem(k,v){this.store[k]=v;}, removeItem(k){delete this.store[k];} };
window.confirm = (msg) => { console.log('[confirm]', msg); return true; };

// --- 3. 劫持 console.error 看运行时异常 ---
const origError = console.error;
console.error = function() {
  console.log('\n🔴 CONSOLE.ERROR:', Array.from(arguments).join(' '), '\n');
  origError.apply(console, arguments);
};
window.addEventListener('error', (e) => {
  console.log('\n🔴 WINDOW ERROR:', e.message, '\n  at', e.filename, e.lineno, e.colno);
});

// --- 4. 加载 sima-jd.js ---
const simaCode = fs.readFileSync(path.join(__dirname, 'public/js/sima-jd.js'), 'utf8');
console.log('sima-jd.js size:', simaCode.length);
console.log('has IIFE:', simaCode.trim().startsWith('(function'));

try {
  // 用 Function 构造器跑，让代码里的 window/document 全局引用指向 JSDOM
  const fn = new Function('window', 'document', simaCode);
  fn(window, document);
  console.log('✅ IIFE 执行完毕');
} catch (e) {
  console.log('❌ IIFE SYNTAX ERROR:', e.message);
  process.exit(1);
}

// --- 5. 找 mount 函数并调用 ---
console.log('\nERP_PAGES keys:', Object.keys(window.ERP_PAGES));
const mount = window.ERP_PAGES['sima_jd'];
if (typeof mount !== 'function') {
  console.log('❌ ERP_PAGES.sima_jd 不是函数，是:', typeof mount);
  process.exit(1);
}
const pageHost = document.getElementById('pageHost');
console.log('pageHost exists:', !!pageHost);
mount(pageHost);
console.log('✅ mount() 调用完毕');

// --- 6. 检查 mount 后的 DOM ---
setTimeout(async () => {
  console.log('\n--- mount 后 DOM 检查 ---');
  const btn = document.getElementById('simaGoodsBtn');
  console.log('simaGoodsBtn exists:', !!btn);
  if (btn) {
    console.log('simaGoodsBtn tag:', btn.tagName, 'html snippet:', btn.outerHTML.substring(0, 120));
  }

  // --- 7. 点击货品资料按钮 ---
  if (btn) {
    console.log('\n--- 点击货品资料按钮 ---');
    try {
      btn.click();  // 这会触发 openGoodsDialog（因为 onclick 绑了）
      console.log('✅ click() 返回（可能是 Promise）');
      // 等它完成
      await new Promise(r => setTimeout(r, 500));

      // 检查 DOM
      const dlg = document.getElementById('simaGoodsDlg');
      console.log('\nsimaGoodsDlg 出现了吗？', !!dlg);
      if (dlg) {
        console.log('dlg className:', dlg.className);
        const tbody = document.getElementById('simaGoodsTbody');
        console.log('simaGoodsTbody rows:', tbody ? tbody.rows.length : 'NOT FOUND');
      } else {
        console.log('❌ 弹窗没出现！看 body.innerHTML 里有什么...');
        console.log(document.body.innerHTML.substring(document.body.innerHTML.length - 500));
      }
    } catch (e) {
      console.log('\n🔴 click() 抛出异常:', e.message);
      console.log(e.stack);
    }
  }

}, 100);
