const fs = require('fs');
const content = fs.readFileSync(process.env.TEMP + '\\qrcode.min.js', 'utf8');
fs.writeFileSync(process.env.TEMP + '\\qr_embedded.js', content);
console.log('saved to TEMP');
