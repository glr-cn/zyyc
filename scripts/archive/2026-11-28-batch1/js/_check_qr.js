const fs=require('fs');
const s=fs.readFileSync('public/js/sima-jd.js','utf8');
// 1. Check if qrcode lib has define.amd
const m1=s.indexOf('"function"==typeof define&&define.amd');
console.log('AMD pattern present:', m1 > -1);
// 2. Check bracket balance
let depth=0;
for (const c of s) {
  if (c==='(') depth++;
  if (c===')') depth--;
  if (c==='{') depth++;
  if (c==='}') depth--;
  if (c==='[') depth++;
  if (c===']') depth--;
}
console.log('final bracket depth:', depth);

// 3. Check if qrcode lib's IIFE conflicts with outer IIFE
// qrcode lib is: function(t){"function"==typeof define&&define.amd?define([],t):"object"==typeof exports&&(module.exports=t())}((function(){return qrcode}));
// That should be a self-executing function that exposes qrcode globally
// Let's check if it creates window.qrcode
const globalCheck = s.indexOf('window.qrcode');
console.log('window.qrcode reference:', globalCheck);

// 4. Check the function signature of qrcode constructor
const newQr = s.indexOf('new qrcode(');
console.log('new qrcode usage:', newQr);

// 5. Test in Node
try {
  // Since qrcode uses define.amd check... but it uses "function"==typeof define
  // In browser there's no "define", it tries exports
  // Let's simulate window
  const mod = {};
  const fakeExports = mod;
  // eval in context where exports is module, define is undefined
  eval(s.substring(s.indexOf('var qrcode=function'), s.indexOf('function esc(')));
  // Check what happened
} catch (e) {
  console.log('eval error:', e.message.substring(0, 200));
}
