// 简化测试 — 用硬编码 JSON
const http = require('http');
function post(path, bodyStr, token) {
  return new Promise((resolve) => {
    const opts = { hostname: '120.53.25.43', port: 80, path, method: 'POST', headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(bodyStr) } };
    http.request(opts, (res) => {
      let d = '';
      res.on('data', c => d += c);
      res.on('end', () => { try { resolve({ status: res.statusCode, json: JSON.parse(d) }); } catch { resolve({ status: res.statusCode, json: d.substring(0, 300) }); } });
    }).on('error', e => resolve({ status: -1, json: { error: e.message } })).write(bodyStr);
  });
}
function get(path, token) {
  return new Promise((resolve) => {
    const opts = { hostname: '120.53.25.43', port: 80, path, method: 'GET', headers: { 'Authorization': 'Bearer ' + token } };
    http.request(opts, (res) => {
      let d = '';
      res.on('data', c => d += c);
      res.on('end', () => { try { resolve({ status: res.statusCode, json: JSON.parse(d) }); } catch { resolve({ status: res.statusCode, json: d.substring(0, 300) }); } });
    }).on('error', e => resolve({ status: -1, json: { error: e.message } })).end();
  });
}
function del(path, token) {
  return new Promise((resolve) => {
    const opts = { hostname: '120.53.25.43', port: 80, path, method: 'DELETE', headers: { 'Authorization': 'Bearer ' + token } };
    http.request(opts, (res) => {
      let d = '';
      res.on('data', c => d += c);
      res.on('end', () => { try { resolve({ status: res.statusCode, json: JSON.parse(d) }); } catch { resolve({ status: res.statusCode, json: d.substring(0, 300) }); } });
    }).on('error', e => resolve({ status: -1, json: { error: e.message } })).end();
  });
}
(async () => {
  const login = await post('/api/auth/login', '{"username":"admin","password":"admin123"}', null);
  const TOKEN = login.json.token;
  console.log('✓ 登录');

  // 测试1: rows 字段
  const body1 = JSON.stringify({
    archive_name: 'E2E_测试归档',
    sheet_no: 'E2E-001',
    province: '西安市',
    pick_type: 'whole',
    rows: [{ location: 'A-01', goods_code: '10001', goods_name: '测试', allocated: 10, box_qty: 10, whole_boxes: 1, partial_qty: 0 }],
    total_count: 1
  });
  const r1 = await post('/api/sima-jd/archives', body1, TOKEN);
  console.log('1. rows 字段:', r1.status, r1.json.ok ? '✓ id=' + r1.json.id : '✗ ' + (r1.json.error || ''));

  // 测试2: rows_json 兼容
  const body2 = JSON.stringify({
    archive_name: 'E2E_兼容旧字段',
    sheet_no: 'E2E-002',
    province: '德州市',
    pick_type: 'partial',
    rows_json: [{ location: 'B-01', goods_code: '20001', allocated: 3, box_qty: 10, whole_boxes: 0, partial_qty: 3 }],
    total_count: 1
  });
  const r2 = await post('/api/sima-jd/archives', body2, TOKEN);
  console.log('2. rows_json 兼容:', r2.status, r2.json.ok ? '✓ id=' + r2.json.id : '✗ ' + (r2.json.error || ''));

  // 详情
  const all = await get('/api/sima-jd/archives', TOKEN);
  console.log('3. 列表:', all.json.data?.length || 0, '条');

  if (r1.json.id) {
    const d = await get('/api/sima-jd/archives/' + r1.json.id, TOKEN);
    console.log('4. 详情 rows[0]:', d.json.data?.rows?.[0]?.location, d.json.data?.rows?.[0]?.goods_code);
    const delRes = await del('/api/sima-jd/archives/' + r1.json.id, TOKEN);
    console.log('5. 删除 #' + r1.json.id + ':', delRes.json.ok ? '✓' : '✗');
  }
  if (r2.json.id) {
    const delRes = await del('/api/sima-jd/archives/' + r2.json.id, TOKEN);
    console.log('   删除 #' + r2.json.id + ':', delRes.json.ok ? '✓' : '✗');
  }

  console.log('\n=== DONE ===');
})();
