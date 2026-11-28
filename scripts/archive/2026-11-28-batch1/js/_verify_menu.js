const https = require('https');
const http = require('http');
const fs = require('fs');

function request(method, url, body, headers) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const mod = u.protocol === 'https:' ? https : http;
    const opts = {
      hostname: u.hostname,
      port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + u.search,
      method,
      headers: headers || {},
    };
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
  // 1. login
  const loginBody = JSON.stringify({ username: 'admin', password: 'admin123' });
  const loginRes = await request('POST', 'http://120.53.25.43/api/auth/login', loginBody, { 'Content-Type': 'application/json' });
  const loginData = JSON.parse(loginRes.body);
  console.log('menu_version:', loginData.menu_version);

  // 2. 查 menus/tree（权限菜单树）
  const token = loginData.token;
  const treeRes = await request('GET', 'http://120.53.25.43/api/menus/tree', null, { Authorization: `Bearer ${token}` });
  const treeData = JSON.parse(treeRes.body);
  // 找 docs 及其 children
  for (const p of treeData.data || treeData.menus || treeData.data?.menus || []) {
    if (p.menu_code === 'docs' || p.menu_name === '单据') {
      console.log('\n📋 单据菜单 children:');
      for (const c of p.children || []) {
        console.log('  ', c.menu_code, 'path=' + c.path, 'group=' + (c.group_name || '-'));
      }
    }
  }
  // 确认三个旧顶级菜单不再出现
  const top = (treeData.data || []).map(p => p.menu_code);
  console.log('\n顶级菜单 codes:', top.join(', '));
  if (top.includes('stocktake') || top.includes('sima_jd') || top.includes('ocean_crab')) {
    console.error('❌ 三个顶级菜单还在顶层！迁移没跑');
    process.exit(1);
  } else {
    console.log('✅ 三个顶级菜单已从顶层消失');
  }
})().catch(e => { console.error(e); process.exit(1); });
