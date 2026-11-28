const fs = require('fs');
const code = fs.readFileSync('public/js/sima-jd.js', 'utf8');

// 找 "// ---------- QRCode Generator" 开始，到下一个 "// ----------" 块之前结束
const startMarker = '  // ---------- QRCode Generator';
const nextMarker = '  function esc(s) {';

const startIdx = code.indexOf(startMarker);
const endIdx = code.indexOf(nextMarker);

console.log('QR 块起始:', startIdx, '行');
console.log('QR 块结束:', endIdx, '行');
console.log('QR 块长度:', endIdx - startIdx, '字符');
console.log('--- QR 块头 ---');
console.log(code.substring(startIdx, startIdx + 200));
console.log('--- QR 块尾 ---');
console.log(code.substring(endIdx - 100, endIdx + 100));

// 也看一下 buildPrintHtml 里 renderBarcodeText 的调用位置
const renderCall = code.indexOf('renderBarcodeText(sheetNo)');
console.log('\nrenderBarcodeText 调用位置:', renderCall);
console.log('上下文:', code.substring(renderCall - 100, renderCall + 100));
