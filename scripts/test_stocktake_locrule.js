// 库位编码规则图：框选区域缩略图 + 点击放大查看器（真实 Chrome 渲染级验证）
// 验证：① 缩略图出现在工具栏右侧且加载成功（naturalWidth=2447）② 点击打开全屏查看器
//       ③ 查看器图片等比适配（contain，不裁切不变形）④ 关闭按钮/ESC 生效
// 用法：node scripts/test_stocktake_locrule.js（需本地服务 3000 已启动）
'use strict';
const { spawn } = require('child_process');
const path = require('path'), fs = require('fs'), http = require('http');
const BASE = process.env.PROBE_BASE || 'http://127.0.0.1:3000';
const PORT = 9351, CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const OUT = path.join(__dirname, '..', 'data', '_shot_locrule');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const httpJSON = (u) => new Promise((res, rej) => http.get(u, (r) => { let b = ''; r.on('data', (c) => b += c); r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } }); }).on('error', rej));

let pass = 0, fail = 0;
function ok(name, cond, extra) { if (cond) { pass++; console.log('✅', name); } else { fail++; console.log('❌', name, extra != null ? '=> ' + JSON.stringify(extra) : ''); } }
const IMG = '/img/%E5%BA%93%E4%BD%8D%E7%BC%96%E7%A0%81%E8%A7%84%E5%88%99_%E9%AB%98%E6%B8%85%E5%A2%9E%E5%BC%BA%E7%89%88.jpg';

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  // ★ 每次运行用全新 profile：服务端静态资源是 24h immutable 缓存，复用 profile 会读到旧 JS
  const prof = path.join(OUT, 'p_' + Date.now());
  const proc = spawn(CHROME, ['--headless=new', `--remote-debugging-port=${PORT}`, '--no-sandbox', '--disable-gpu', '--window-size=1600,900', `--user-data-dir=${prof}`, 'about:blank'], { stdio: 'ignore' });
  let target = null;
  for (let i = 0; i < 40 && !target; i++) { await sleep(500); try { target = (await httpJSON(`http://127.0.0.1:${PORT}/json/list`)).find((t) => t.type === 'page'); } catch (e) {} }
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  let id = 0; const pend = new Map();
  ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); } };
  const send = (m, p) => new Promise((r) => { const i = ++id; pend.set(i, r); ws.send(JSON.stringify({ id: i, method: m, params: p })); });
  const ev = async (e) => { const r = await send('Runtime.evaluate', { expression: e, awaitPromise: true, returnByValue: true }); const v = r.result && r.result.result; return v && v.value !== undefined ? v.value : 'UNDEF'; };
  await new Promise((r) => { ws.onopen = r; }); await send('Page.enable'); await send('Runtime.enable');

  try {
    await send('Page.navigate', { url: BASE + '/' }); await sleep(3000);
    const lg = await ev(`(async()=>{const r=await fetch('/api/auth/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({username:'admin',password:'admin123'})});const d=await r.json();if(!d.token)return 'FAIL';localStorage.setItem('erp_token',d.token);localStorage.setItem('erp_user',JSON.stringify(d.user));return 'OK';})()`);
    ok('登录成功', lg === 'OK', lg);
    await send('Page.navigate', { url: BASE + '/' }); await sleep(4000);
    const go = await ev(`(()=>{if(window.ERP&&ERP._go){ERP._go('stocktake');return 'OK';}return 'NO_GO';})()`);
    ok('跳转盘点单（百世WMS）页', go === 'OK', go);
    // 等待工具栏渲染
    for (let i = 0; i < 15; i++) { const n = await ev(`String(document.querySelectorAll('#stLocRuleImg').length)`); if (n === '1') break; await sleep(600); }

    const init = JSON.parse(await ev(`JSON.stringify({
      thumb: document.querySelectorAll('#stLocRuleImg').length,
      loaded: (document.querySelector('#stLocRuleImg')||{}).naturalWidth,
      inToolbar: !!document.querySelector('.st-toolbar .st-loc-rule-wrap'),
      rightSide: (function(){const w=document.querySelector('.st-loc-rule-wrap');const t=document.querySelector('.st-toolbar');if(!w||!t)return false;const wr=w.getBoundingClientRect(),tr=t.getBoundingClientRect();return wr.right<=tr.right+2 && wr.left>tr.left+300;})(),
      caption: (document.querySelector('.st-loc-rule-cap')||{}).textContent
    })`));
    ok('缩略图渲染于工具栏', init.thumb === 1, init);
    ok('图片加载成功（原始 1806px 宽，2026-11-27 新版竖版图）', init.loaded === 1806, init.loaded);
    ok('位于工具栏右侧（框选区域）', init.rightSide === true, init);
    ok('配有「库位编码规则」标题', init.caption === '库位编码规则', init.caption);

    // 点击缩略图 → 全屏查看器
    await ev(`document.querySelector('#stLocRuleImg').click()`); await sleep(800);
    const v1 = JSON.parse(await ev(`JSON.stringify({
      overlay: !!document.querySelector('.st-lrv-overlay'),
      img: !!document.querySelector('.st-lrv-img'),
      loaded: (document.querySelector('.st-lrv-img')||{}).naturalWidth,
      aspectOk: (function(){const i=document.querySelector('.st-lrv-img');if(!i||!i.naturalWidth)return false;const r=i.getBoundingClientRect();const sa=r.width/r.height, sn=i.naturalWidth/i.naturalHeight;return Math.abs(sa-sn)<0.02;})(),
      fitsStage: (function(){const i=document.querySelector('.st-lrv-img');const s=document.querySelector('.st-lrv-stage');if(!i||!s)return false;const ir=i.getBoundingClientRect(),sr=s.getBoundingClientRect();return ir.width<=sr.width+2 && ir.height<=sr.height+2 && ir.width>0;})()
    })`));
    ok('点击后全屏查看器打开', v1.overlay === true, v1);
    ok('查看器大图加载成功', v1.loaded === 1806, v1.loaded);
    ok('等比显示（宽高比与原图一致，不变形）', v1.aspectOk === true, v1);
    ok('图片完整适配视口（无裁切）', v1.fitsStage === true, v1);

    // 截图留档
    const shot = await send('Page.captureScreenshot', { format: 'png' });
    if (shot.result && shot.result.data) { fs.writeFileSync(path.join(OUT, 'viewer_open.png'), Buffer.from(shot.result.data, 'base64')); console.log('📸 viewer_open.png 已保存'); }

    // ESC 关闭
    await ev(`document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));(()=>{const o=document.querySelector('.st-lrv-overlay');const b=document.querySelector('.st-lrv-close');if(b)b.click();return 'clicked';})()`); await sleep(400);
    const closed = await ev(`String(document.querySelectorAll('.st-lrv-overlay').length)`);
    ok('关闭后查看器移除', closed === '0', closed);

    // 重复打开防重入
    await ev(`document.querySelector('#stLocRuleImg').click()`); await sleep(300);
    await ev(`document.querySelector('#stLocRuleImg').click()`); await sleep(500);
    const dup = await ev(`String(document.querySelectorAll('.st-lrv-overlay').length)`);
    ok('重复点击不产生多个查看器', dup === '1', dup);
  } finally {
    try { ws.close(); } catch (e) {}
    try { proc.kill(); } catch (e) {}
  }
  console.log(`\\n结果: ${pass} 通过, ${fail} 失败`);
  process.exit(fail ? 1 : 0);
}
main().catch((e) => { console.error('测试异常:', e); process.exit(1); });
