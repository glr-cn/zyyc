const https = require('https');
const fs = require('fs');
const src = process.env.TEMP + '\\qrcode.min.js';
const dest = 'D:/数据中心网站/light-erp/public/js/qrcode.min.js';
fs.copyFileSync(src, dest);
console.log('Copied! size=' + fs.statSync(dest).size);
