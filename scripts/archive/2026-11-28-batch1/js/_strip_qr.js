// 用 node fs 工具批量处理
const fs = require('fs');
let code = fs.readFileSync('public/js/sima-jd.js', 'utf8');

// 1. 找到 QR 块的精确行号
const lines = code.split('\n');
let qrStart = -1, qrEnd = -1;
for (let i = 0; i < lines.length; i++) {
  if (lines[i].includes('QRCode Generator') && qrStart === -1) qrStart = i;
  if (qrStart !== -1 && qrEnd === -1 && lines[i].trim().startsWith('function esc(s)')) {
    qrEnd = i;
    break;
  }
}
console.log('QR code 范围:', qrStart, '行 -', qrEnd, '行');
console.log('QR 行数:', qrEnd - qrStart);

// 2. 删除 qrStart 到 qrEnd-1（保留 function esc 这行）
const newLines = lines.slice(0, qrStart).concat(lines.slice(qrEnd));
code = newLines.join('\n');
console.log('✓ 已删除 QR 块, 当前:', newLines.length, '行');

// 3. renderBarcodeText(sheetNo) → 纯文字
code = code.replace("${sheetNo ? renderBarcodeText(sheetNo) : ''}", "${sheetNo ? '<div class=\"bc-text\">工单号：' + esc(sheetNo) + '</div>' : ''}");
console.log('✓ 替换 renderBarcodeText → 纯文字');

// 4. 删除 QR 相关 CSS
code = code.replace(/\s*\.bc-wrap img \{ display: block; \}\n/g, '');
code = code.replace(/\s*\.bc-text \{ text-align: center; \}\n/g, '');
code = code.replace(/\s*\.bc-wrap, \.bc-wrap table[^{]*\{[^}]*\}\n/g, '');
code = code.replace(/\s*\.bc-wrap table td \{ border: none !important; padding: 0; margin: 0; \}\n/g, '');
console.log('✓ 删除 QR CSS');

// 5. 写回
fs.writeFileSync('public/js/sima-jd.js', code);
console.log('✓ 已写入, 文件大小:', code.length);

// 6. 验证
console.log('\n--- 验证 ---');
console.log('还有 renderBarcodeText:', code.includes('renderBarcodeText') ? '✗ 残留' : '✓ 干净');
console.log('还有 qrcode 库:', code.includes('var qrcode=') ? '✗ 残留' : '✓ 干净');
console.log('还有 QRCode Generator 注释:', code.includes('QRCode Generator') ? '✗ 残留' : '✓ 干净');
console.log('还有 renderQRCode:', code.includes('renderQRCode') ? '✗ 残留' : '✓ 干净');
console.log('还有 .bc-wrap:', code.includes('.bc-wrap') ? '✗ 残留' : '✓ 干净');
console.log('还有 .bc-text:', code.includes('.bc-text') ? '✗ 残留' : '✓ 干净');
