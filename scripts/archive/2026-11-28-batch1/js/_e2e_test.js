// 端到端测试 — 验证归档字段名修复后能正常工作
const http = require('http');
function request(method, path, body, token) {
  return new Promise((resolve) => {
    const opts = { hostname: '120.53.25.43', port: 80, path, method, headers: {} };
    if (token) opts.headers['Authorization'] = 'Bearer ' + token;
    if (body) {
      const b = JSON.stringify(body);
      opts.headers['Content-Type'] = 'application/json';
      opts.headers['Content-Length'] = b.length;
      http.request(opts, (res) => {
        let d = '';
        res.on('data', c => d += c);
        res.on('end', () => { try { resolve({ status: res.statusCode, json: JSON.parse(d) }); } catch { resolve({ status: res.statusCode, json: d.substring(0, 300) }); } });
      }).on('error', e => resolve({ status: -1, json: { error: e.message } })).write(b);
    } else {
      http.request(opts, (res) => {
        let d = '';
        res.on('data', c => d += c);
        res.on('end', () => { try { resolve({ status: res.statusCode, json: JSON.parse(d) }); } catch { resolve({ status: res.statusCode, json: d.substring(0, 300) }); } });
      }).on('error', e => resolve({ status: -1, json: { error: e.message } })).end();
    }
  });
}
(async () => {
  const login = await request('POST', '/api/auth/login', { username: 'admin', password: 'admin123' });
  const TOKEN = login.json.token;
  console.log('✓ 登录成功');

  console.log('\n1. 测试 rows 字段（前端现在的写法）');
  const r1 = await request('POST', '/api/sima-jd/archives', {
    archive_name: 'E2E_测试归档',
    sheet_no: 'E2E-001',
    province: '西安市',
    pick_type: 'whole',
    rows: [
      { location: 'A-01', goods_code: '10001', goods_name: '测试商品', allocated: 10, box_qty: 10, whole_boxes: 1, partial_qty: 0 },
      { location: 'A-02', goods_code: '10002', goods_name: '测试商品2', allocated: 25, box_qty: 10, whole_boxes: 2, partial_qty: 5 },
    ],
    total_count: 2
  }, TOKEN);
  console.log('  状态:', r1.status, r1.json.ok ? '✓ 成功 id=' + r1.json.id : '✗ ' + (r1.json.error || JSON.stringify(r1.json).substring(0,200)));

  const archiveId = r1.json.id;

  console.log('\n2. 测试 rows_json 字段（兼容旧前端）');
  const r2 = await request('POST', '/api/sima-jd/archives', {
    archive_name: 'E2E_兼容旧字段',
    sheet_no: 'E2E-002',
    province: '德州市',
    pick_type: 'partial',
    rows_json: [
      { location: 'B-01', goods_code: '20001', goods_name: '拆零商品', allocated: 3, box_qty: 10, whole_boxes: 0, partial_qty: 3 },
    ],
    total_count: 1
  }, TOKEN);
  console.log('  状态:', r2.status, r2.json.ok ? '✓ 成功 id=' + r2.json.id : '✗ ' + (r2.json.error || JSON.stringify(r2.json).substring(0,200)));

  console.log('\n3. GET /archives/:id 详情完整');
  if (archiveId) {
    const detail = await request('GET', '/api/sima-jd/archives/' + archiveId, null, TOKEN);
    console.log('  状态:', detail.status);
    console.log('  archive_name:', detail.json.data?.archive_name);
    console.log('  pick_type:', detail.json.data?.pick_type);
    console.log('  rows 数量:', detail.json.data?.rows?.length);
    console.log('  rows[0] keys:', detail.json.data?.rows?.[0] ? Object.keys(detail.json.data.rows[0]).join(',') : '无');
  }

  console.log('\n4. GET /archives 列表');
  const list = await request('GET', '/api/sima-jd/archives', null, TOKEN);
  console.log('  状态:', list.status, '数量:', list.json.data?.length);

  console.log('\n5. 清理测试数据');
  for (const item of (list.json.data || []).filter(a => a.archive_name && a.archive_name.startsWith('E2E_'))) {
    const d = await request('DELETE', '/api/sima-jd/archives/' + item.archive_id, null, TOKEN);
    console.log('  删除 #' + item.archive_id, d.json.ok ? '✓' : d.json.error || '✗');
  }

  console.log('\n=== 全部测试完成 ===');
})();
