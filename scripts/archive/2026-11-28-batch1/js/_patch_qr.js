const fs = require('fs');

// Read the qrcode lib (20KB, minified)
const qrCodeLib = fs.readFileSync(process.env.TEMP + '\\qrcode.min.js', 'utf8');

// Read sima-jd.js
const simaPath = 'D:/数据中心网站/light-erp/public/js/sima-jd.js';
let src = fs.readFileSync(simaPath, 'utf8');

const code128Start = src.indexOf('  // ---------- Code 128 纯 JS 编码器');
const escStart = src.indexOf('  function esc(');

if (code128Start === -1 || escStart === -1) {
  console.error('Could not find boundaries');
  process.exit(1);
}
console.log('Removing from', code128Start, 'to', escStart, 'bytes:', escStart - code128Start);

const replacement = `
  // ---------- QRCode Generator (embedded v1.4.4) ----------
${qrCodeLib}

  function renderQRCode(text, totalMm) {
    if (!text) return '';
    try {
      var q = new qrcode('0', 'M');
      q.addData(text);
      q.make();
      var size = q.getModuleCount();
      var cellPx = (totalMm / (size + 8) * 96 / 25.4).toFixed(2);
      return q.createTableTag(cellPx, (4 * cellPx).toFixed(2));
    } catch (e) {
      console.warn('QR fail:', e.message);
      return '';
    }
  }

  function renderBarcodeText(text) {
    if (!text) return '';
    var qrHtml = renderQRCode(text, 25);
    return '<div class="bc-wrap" style="text-align:right;">' +
      '<div style="line-height:0;">' + qrHtml + '</div>' +
      '<div class="bc-text" style="font-size:11px;font-weight:600;margin-top:1px;">' + esc(text) + '</div>' +
    '</div>';
  }

`;

src = src.substring(0, code128Start) + replacement + src.substring(escStart);

const outPath = process.env.TEMP + '\\sima-jd-patched.js';
fs.writeFileSync(outPath, src);
console.log('✓ Patched saved:', outPath, 'size:', Buffer.byteLength(src, 'utf8'));
console.log('  has qrcode?', src.indexOf('qrcode.stringToBytes') !== -1);
console.log('  no Code128?', src.indexOf('C128_PATTERNS') === -1 ? 'YES ✓' : 'NO ✗');
