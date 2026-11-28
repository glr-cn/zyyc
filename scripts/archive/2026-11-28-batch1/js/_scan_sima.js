// 纯 Node 语法检查 sima-jd.js + 字符串特征扫描（不需要 jsdom）
const fs = require('fs');
const src = fs.readFileSync('public/js/sima-jd.js', 'utf8');

// --- 1. 语法检查（用 Function 构造器）---
try {
  new Function('window', 'document', src);
  console.log('✅ sima-jd.js 语法正确');
} catch (e) {
  console.log('❌ 语法错误:', e.message);
  process.exit(1);
}

// --- 2. 特征扫描 ---
console.log('\n=== 特征扫描 ===');
console.log('openGoodsDialog 出现次数:', (src.match(/openGoodsDialog/g) || []).length);
console.log('simaGoodsBtn 出现次数:', (src.match(/simaGoodsBtn/g) || []).length);
console.log('simaGoodsDlg 出现次数:', (src.match(/simaGoodsDlg/g) || []).length);
console.log('st-mdl-overlay 出现次数:', (src.match(/st-mdl-overlay/g) || []).length);

// --- 3. 找所有 document.getElementById 调用 ---
console.log('\n=== document.getElementById 调用 ===');
const lines = src.split('\n');
lines.forEach((line, i) => {
  const m = line.match(/document\.getElementById\(['"](\w+)['"]\)/);
  if (m) console.log(`  Line ${i+1}: getElementById('${m[1]}')`);
});

// --- 4. 看 openGoodsDialog 的完整体 ---
console.log('\n=== openGoodsDialog 完整体 ===');
const startIdx = src.indexOf('async function openGoodsDialog()');
const endIdx = src.indexOf('\n  }', startIdx);
if (startIdx !== -1 && endIdx !== -1) {
  console.log(src.substring(startIdx, endIdx + 4));
}

// --- 5. 看 goodsDialogHtml 的完整体 ---
console.log('\n=== goodsDialogHtml 完整体 ===');
const ghStart = src.indexOf('function goodsDialogHtml()');
const ghEnd = src.indexOf('\n  }\n  function bindGoodsDialog', ghStart);
if (ghStart !== -1 && ghEnd !== -1) {
  console.log(src.substring(ghStart, ghEnd + 4));
}

// --- 6. 看 bindGoodsDialog 完整体 ---
console.log('\n=== bindGoodsDialog 完整体 ===');
const bdStart = src.indexOf('function bindGoodsDialog');
const bdEnd = src.indexOf('\n  }\n  function refreshBtn', bdStart);
if (bdStart !== -1 && bdEnd !== -1) {
  console.log(src.substring(bdStart, bdEnd + 4));
}
