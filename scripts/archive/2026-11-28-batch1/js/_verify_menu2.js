const https = require('https');
const http = require('http');

function request(method, url, body, headers) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const mod = u.protocol === 'https:' ? https : http;
    const opts = {
      hostname: u.hostname,
      port: u.port || 80,
      path: u.pathname + u.search,
      method,
      headers: headers || {},
    };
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
  const loginRes = await request('POST', 'http://120.53.25.43/api/auth/login', JSON.stringify({ username: 'admin', password: 'admin123' }), { 'Content-Type': 'application/json' });
  const loginData = JSON.parse(loginRes.body);
  const token = loginData.token;
  console.log('menu_version:', loginData.menu_version);

  // admin 登录返回的 menus 就是 getMenuTree 的结果
  const menus = loginData.menus;
  console.log('\n--- 顶级菜单 ---');
  for (const p of menus) {
    console.log(`  ${p.menu_code} (id=${p.menu_id}) parent_id=${p.parent_id || 'null'} path=${p.path || '-'}`);
    for (const c of (p.children || [])) {
      console.log(`    └─ ${c.menu_code} path=${c.path} group=${c.group_name || '-'}`);
    }
  }

  // 确认三个旧顶级的位置
  const stocktake = menus.find(p => p.menu_code === 'stocktake');
  if (stocktake) {
    console.log('\n❌ stocktake 仍是顶级！迁移未生效');
  } else {
    // 在 docs.children 里找
    const docs = menus.find(p => p.menu_code === 'docs');
    if (docs && docs.children) {
      const found = docs.children.filter(c => ['stocktake','sima_jd','ocean_crab'].includes(c.menu_code));
      if (found.length === 3) {
        console.log('\n✅ 三个菜单都在单据下：', found.map(c => c.menu_code).join(', '));
      } else {
        console.log('\n⚠️ docs.children 里只找到:', found.map(c => c.menu_code).join(', '));
      }
    }
  }

  // permissionsOf 检查
  const perms = loginData.permissions;
  console.log('\n--- permissions 包含 (stocktake/sima_jd/ocean_crab) ---');
  console.log(perms.filter(p => ['stocktake','sima_jd','ocean_crab'].includes(p)));
})().catch(e => { console.error(e); process.exit(1); });
