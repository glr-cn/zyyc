const https = require('https');
const fs = require('fs');
const os = require('os');
const path = require('path');

const urls = [
  'https://cdn.jsdelivr.net/npm/qrcode-generator@1.4.4/qrcode.min.js',
  'https://cdn.jsdelivr.net/npm/qrcode-generator@1.4.4/qrcode.js',
  'https://cdnjs.cloudflare.com/ajax/libs/qrcode-generator/1.4.4/qrcode.min.js',
];

(async () => {
  for (const url of urls) {
    try {
      console.log('TRY', url);
      const buf = await new Promise((resolve, reject) => {
        const req = https.get(url, (res) => {
          if (res.statusCode !== 200) { reject(new Error('HTTP ' + res.statusCode)); return; }
          const chunks = [];
          res.on('data', c => chunks.push(c));
          res.on('end', () => resolve(Buffer.concat(chunks)));
        });
        req.on('error', reject);
        req.setTimeout(10000, () => { req.destroy(); reject(new Error('timeout')); });
      });
      const tmpPath = path.join(os.tmpdir(), 'qrcode.min.js');
      fs.writeFileSync(tmpPath, buf);
      console.log('OK! saved to', tmpPath, buf.length, 'bytes');
      console.log('FIRST100:', buf.toString('utf8', 0, 100));
      return;
    } catch (e) { console.log('FAIL', e.message); }
  }
  console.log('ALL FAILED');
})();
