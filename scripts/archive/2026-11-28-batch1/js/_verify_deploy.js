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
      res.on('end', () => resolve({ status: res.statusCode, body: data, headers: res.headers }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

(async () => {
  // 1. check CSS has st-mdl
  const css = await request('GET', 'http://120.53.25.43/css/style.css');
  console.log('CSS has st-mdl-overlay:', css.body.includes('.st-mdl-overlay'));
  console.log('CSS has st-mdl-dialog:', css.body.includes('.st-mdl-dialog'));
  console.log('CSS has st-mdl-body:', css.body.includes('.st-mdl-body'));
  console.log('CSS has st-mdl-foot:', css.body.includes('.st-mdl-foot'));
  console.log('Content-Length header:', css.headers['content-length']);

  // 2. check sima-jd.js
  const js = await request('GET', 'http://120.53.25.43/js/sima-jd.js');
  console.log('\nsima-jd.js has openGoodsDialog:', js.body.includes('openGoodsDialog'));
  console.log('sima-jd.js has st-mdl-overlay:', js.body.includes('st-mdl-overlay'));
  console.log('sima-jd.js size:', js.body.length);

  // 3. check goods API via menuGate
  const lg = await request('POST', 'http://120.53.25.43/api/auth/login', JSON.stringify({ username: 'admin', password: 'admin123' }), { 'Content-Type': 'application/json' });
  const token = JSON.parse(lg.body).token;
  const g = await request('GET', 'http://120.53.25.43/api/sima-jd/goods', null, { Authorization: `Bearer ${token}` });
  console.log('\ngoods API status:', g.status);
  if (g.status !== 200) console.log('goods err:', g.body);
})().catch(e => { console.error(e); process.exit(1); });
