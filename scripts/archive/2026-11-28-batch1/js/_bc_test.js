const fs = require('fs');
const src = fs.readFileSync('public/js/sima-jd.js', 'utf8');

const arrMatch = src.match(/const C128_PATTERNS = \[([\s\S]*?)\];/);
if (!arrMatch) { console.log('NO PATTERNS'); process.exit(1); }
const arrStr = '[' + arrMatch[1] + ']';
const pats = eval(arrStr);

console.log('Pattern count:', pats.length, '(need 107: 0-106)');
console.log('Pattern 0 (space)', pats[0], 'bits:', String(pats[0]).length);
console.log('Pattern 49 (0)', pats[49], 'bits:', String(pats[49]).length);
console.log('Pattern 65 (A)', pats[65], 'bits:', String(pats[65]).length);
console.log('Pattern 104 (START B)', pats[104], 'bits:', String(pats[104]).length);
console.log('Pattern 106 (STOP)', pats[106], 'bits:', String(pats[106]).length);

function encode(text) {
  const codes = [104];
  let cs = 104;
  for (let i = 0; i < text.length; i++) {
    const v = text.charCodeAt(i) - 32;
    codes.push(v);
    cs += (i + 1) * v;
  }
  codes.push(cs % 103);
  codes.push(106);
  return codes;
}

const t = 'B-261125-0067_1';
const codes = encode(t);
console.log('Code128B codes for', t, ':', codes);
console.log('Codes count:', codes.length);

let bits = '';
for (const c of codes) bits += pats[c];
console.log('Total bits:', bits.length);
console.log('Expected:', (codes.length - 1) * 11 + 13);
console.log('');
console.log('Bitstring:', bits);
console.log('');

// Calculate physical width at different xw
const quietZonePx = 2; // use mm in print, approximate
for (const xw of [0.35, 0.4, 0.45, 0.5]) {
  const barMm = bits.length * xw;
  const qzMm = 10 * xw * 2; // left + right quiet zone
  const totalMm = barMm + qzMm;
  console.log('xw=' + xw + 'mm → bar=' + barMm.toFixed(1) + 'mm + qz=' + qzMm.toFixed(1) + 'mm = TOTAL ' + totalMm.toFixed(1) + 'mm');
}
