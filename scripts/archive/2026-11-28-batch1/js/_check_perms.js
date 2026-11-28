const https = require('https');
const http = require('http');
const fs = require('fs');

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
  const lg = await request('POST', 'http://120.53.25.43/api/auth/login', JSON.stringify({ username: 'admin', password: 'admin123' }), { 'Content-Type': 'application/json' });
  const token = JSON.parse(lg.body).token;

  // Check sima_jd menu permissions (permissionsOf returns path list)
  const loginData = JSON.parse(lg.body);
  const perms = loginData.permissions;
  console.log('permissions includes sima_jd:', perms.includes('sima_jd'));

  // The gate uses menuGate, so what's the current check for sima_jd?
  // Check the menu tree for sima_jd
  const tree = loginData.menus;
  const docs = tree.find(p => p.menu_code === 'docs');
  const simaChild = docs?.children?.find(c => c.menu_code === 'sima_jd');
  console.log('sima_jd child in docs:', simaChild ? `parent_id=${simaChild.parent_id}` : 'NOT FOUND');

  // Direct API call to goods now that sima_jd is a child (same menu_code, so menuGate should still pass)
  const g = await request('GET', 'http://120.53.25.43/api/sima-jd/goods', null, { Authorization: `Bearer ${token}` });
  console.log('goods status:', g.status, '(expect 200)');
})().catch(e => { console.error(e); process.exit(1); });
