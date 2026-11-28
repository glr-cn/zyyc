const https = require('https');
const http = require('http');

function request(method, url, body, headers) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const mod = u.protocol === 'https:' ? https : http;
    const opts = { hostname: u.hostname, port: u.port || 80, path: u.pathname + u.search, method, headers: headers || {} };
    const req = mod.request(opts, (res) => {
      let data = '';
      res.on('data', (c) => data += c);
      res.on('end', () => resolve({ status: res.statusCode, body: data }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

(async () => {
  const js = await request('GET', 'http://120.53.25.43/js/sima-jd.js');
  const body = js.body;

  // Look for loadGoods + its content
  const idx = body.indexOf('async function loadGoods()');
  if (idx === -1) { console.log('loadGoods not found'); return; }
  const snippet = body.substring(idx, idx + 500);
  console.log('=== loadGoods snippet ===');
  console.log(snippet);

  // Look for API_BASE or similar
  const baseIdx = body.indexOf("API_BASE");
  if (baseIdx !== -1) {
    console.log('\n=== API_BASE around line ===');
    console.log(body.substring(Math.max(0, baseIdx - 100), baseIdx + 300));
  }

  // Count occurrences of st-mdl-
  const stMdl = (body.match(/st-mdl/g) || []).length;
  console.log('\nst-mdl occurrences:', stMdl);

  // Check if there are any unclosed strings or broken syntax we can spot
  const open = (body.match(/`/g) || []).length;
  console.log('backtick count:', open, '(should be even):', open % 2 === 0 ? 'OK' : 'ODD!');
})().catch(e => { console.error(e); process.exit(1); });
