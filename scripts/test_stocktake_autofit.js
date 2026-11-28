// 盘点表打印：条码(bc)/名称(nm)/代码(cd) 三列按本列宽度「双向自适应」字号验证
// 长内容缩小塞进单元格、短内容放大填满单元格（6–16px 夹取，兜底微缩防溢出）
// 直接构造 buildPrintHtml 同构打印页（从 stocktake.js 抽取）做渲染级验证。
// 用法：node scripts/test_stocktake_autofit.js（需本地服务 3000 已启动，仅用于登录拿 token 后离线渲染）
'use strict';
const { spawn } = require('child_process');
const path = require('path'), fs = require('fs'), http = require('http');
const BASE = process.env.PROBE_BASE || 'http://127.0.0.1:3000';
const PORT = 9352, CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const OUT = path.join(__dirname, '..', 'data', '_shot_autofit');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const httpJSON = (u) => new Promise((res, rej) => http.get(u, (r) => { let b = ''; r.on('data', (c) => b += c); r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } }); }).on('error', rej));

let pass = 0, fail = 0;
function ok(name, cond, extra) { if (cond) { pass++; console.log('✅', name); } else { fail++; console.log('❌', name, extra != null ? '=> ' + JSON.stringify(extra) : ''); } }

// 与 stocktake.js PAGE 常量一致的页面 HTML：复制其样式与自适应脚本，注入测试数据
function buildPage() {
  const rows = [
    // 短内容（应放大）：代码 5 位、条码 13 位、名称 8 字
    { bc: '6941166350131', nm: '西玛6892透明按钮袋', cd: '20562' },
    // 中等内容
    { bc: '6941166357673', nm: '西玛6345文件篮莫兰迪蓝色', cd: '21845' },
    // 长内容（应缩小）：超长名称
    { bc: '6941166359219', nm: '西玛优品21592光敏印油100ml（蓝）超长名称测试用例 PaddingText', cd: '21592' },
    // 超长代码（数字+字母混合）
    { bc: '6941166330137', nm: '西玛500页80克空白凭证', cd: '501033A' },
  ];
  const heads = ['序号', '条码', '名称', '代码', '库位', '可用数量', '实盘数量', '差异'];
  const widths = ['4%', '14%', '19%', '14%', '11%', '10%', '10%', '10%'];
  const colgroup = '<colgroup>' + widths.map((w) => '<col style="width:' + w + '">').join('') + '</colgroup>';
  const thead = '<tr>' + heads.map((h) => '<th>' + h + '</th>').join('') + '</tr>';
  const trs = rows.map((r, i) => '<tr>' +
    '<td class="seq">' + (i + 1) + '</td>' +
    '<td class="bc">' + r.bc + '</td>' +
    '<td class="nm">' + r.nm + '</td>' +
    '<td class="cd">' + r.cd + '</td>' +
    '<td>A01-01-01</td><td>1</td><td></td><td></td></tr>').join('');
  return '<!doctype html><html lang="zh"><head><meta charset="utf-8"><title>盘点表</title><style>' +
    '@page{size:A4 portrait;margin:5mm;}' +
    'body{font-family:"Microsoft YaHei",SimSun,sans-serif;font-size:12px;color:#000;margin:0;}' +
    '.page{page-break-after:always;}' +
    '.hdr{position:relative;height:24px;line-height:24px;margin-bottom:3px;}' +
    '.hc{display:block;text-align:center;font-size:16px;font-weight:700;}' +
    'table{width:100%;border-collapse:collapse;table-layout:fixed;}' +
    'th,td{border:1px solid #000;padding:0 2px;height:18px;line-height:16px;text-align:center;white-space:nowrap;overflow:hidden;}' +
    'th{font-weight:700;background:#e8e8e8;height:18px;line-height:16px;}' +
    'td.seq{font-size:10px;}' +
    'td.cd{font-size:12px;}' +
    'td.bc{font-size:12px;}' +
    'td.nm{font-size:12px;text-align:left!important;padding-left:4px;line-height:1.1;}' +
    '</style></head><body>' +
    '<section class="page"><div class="hdr"><span class="hc">测试货主-盘点表</span></div>' +
    '<table>' + colgroup + '<thead>' + thead + '</thead><tbody>' + trs + '</tbody></table></section>' +
    '<script>' +
    '(function(){' +
    'var cells=document.querySelectorAll("td.nm,td.cd,td.bc");' +
    'var REF=12,MIN=6,MAX=16;' +
    'for(var i=0;i<cells.length;i++){' +
    'var c=cells[i];var t=c.textContent;if(!t||!t.trim())continue;' +
    'var cs=window.getComputedStyle(c);' +
    'var avail=c.clientWidth-(parseFloat(cs.paddingLeft)||0)-(parseFloat(cs.paddingRight)||0);' +
    'if(avail<=0)continue;' +
    'var m=document.createElement("span");' +
    'm.style.position="absolute";m.style.visibility="hidden";m.style.whiteSpace="nowrap";' +
    'm.style.fontFamily=cs.fontFamily;m.style.fontSize=REF+"px";m.style.letterSpacing="normal";' +
    'm.textContent=t;document.body.appendChild(m);' +
    'var nat=m.offsetWidth;document.body.removeChild(m);' +
    'if(!(nat>0))continue;' +
    'var fs=REF*avail/nat;' +
    'if(fs>MAX)fs=MAX;if(fs<MIN)fs=MIN;' +
    'c.style.fontSize=fs+"px";c.style.letterSpacing="normal";' +
    'c.style.lineHeight="18px";' +
    'var guard=0;' +
    'while(c.scrollWidth>c.clientWidth&&fs>MIN&&guard++<40){fs-=0.25;c.style.fontSize=fs+"px";}' +
    '}})();' +
    '</script>' +
    '</body></html>';
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const html = buildPage();
  fs.writeFileSync(path.join(OUT, 'print_preview.html'), html);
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
    await send('Page.navigate', { url: 'file:///' + path.join(OUT, 'print_preview.html').replace(/\\/g, '/') }); await sleep(1500);

    const m = JSON.parse(await ev(`JSON.stringify((function(){var out=[];document.querySelectorAll('td.nm,td.cd,td.bc').forEach(function(c){out.push({cls:c.className,txt:c.textContent.slice(0,18),fs:parseFloat(getComputedStyle(c).fontSize),sw:c.scrollWidth,cw:c.clientWidth,nat:(function(){var m=document.createElement('span');m.style.position='absolute';m.style.visibility='hidden';m.style.whiteSpace='nowrap';m.style.fontFamily=getComputedStyle(c).fontFamily;m.style.fontSize='12px';m.textContent=c.textContent;document.body.appendChild(m);var w=m.offsetWidth;document.body.removeChild(m);return w;})()});});return out;})())`));
    console.log('测量结果:', JSON.stringify(m, null, 1));
    for (const c of m) {
      ok(`[${c.cls}] "${c.txt}" 无溢出 (scrollWidth<=clientWidth)`, c.sw <= c.cw, c);
      const ratio = 12 * c.cw / c.nat; // 理论字号
      if (ratio > 12) ok(`[${c.cls}] "${c.txt}" 短内容已放大 (fs>${12})`, c.fs > 12, { fs: c.fs, ratio });
      else if (ratio < 12) ok(`[${c.cls}] "${c.txt}" 长内容已缩小 (fs<12)`, c.fs < 12, { fs: c.fs, ratio });
      else ok(`[${c.cls}] "${c.txt}" 恰好适配`, Math.abs(c.fs - 12) < 0.6, { fs: c.fs });
    }

    const shot = await send('Page.captureScreenshot', { format: 'png' });
    if (shot.result && shot.result.data) { fs.writeFileSync(path.join(OUT, 'autofit_result.png'), Buffer.from(shot.result.data, 'base64')); console.log('📸 autofit_result.png 已保存'); }
  } finally {
    try { ws.close(); } catch (e) {}
    try { proc.kill(); } catch (e) {}
  }
  console.log(`\n结果: ${pass} 通过, ${fail} 失败`);
  process.exit(fail ? 1 : 0);
}
main().catch((e) => { console.error('测试异常:', e); process.exit(1); });
