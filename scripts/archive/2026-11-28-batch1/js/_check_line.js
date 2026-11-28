const fs = require('fs');
const s = fs.readFileSync('public/js/sima-jd.js', 'utf8');
const idx = s.indexOf('simaEditSave');
console.log(JSON.stringify(s.substring(idx - 80, idx + 80)));
