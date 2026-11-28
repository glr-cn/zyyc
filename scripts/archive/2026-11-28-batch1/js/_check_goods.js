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
  // login
  const lg = await request('POST', 'http://120.53.25.43/api/auth/login', JSON.stringify({ username: 'admin', password: 'admin123' }), { 'Content-Type': 'application/json' });
  const token = JSON.parse(lg.body).token;

  // test goods API
  const g = await request('GET', 'http://120.53.25.43/api/sima-jd/goods', null, { Authorization: `Bearer ${token}` });
  console.log('goods status:', g.status);
  const gd = JSON.parse(g.body);
  console.log('goods res type:', typeof gd, gd.data ? ('data.length=' + gd.data.length) : 'no data key');
})().catch(e => { console.error(e); process.exit(1); });
