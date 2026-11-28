// 快速验证归档字段名问题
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

  // 测试1: 前端当前写法 — 发 rows_json 字段
  console.log('测试1: 前端当前写法 (rows_json 字段)...');
  const r1 = await request('POST', '/api/sima-jd/archives', {
    archive_name: '测试_错误字段名',
    sheet_no: 'T-001',
    province: '西安市',
    pick_type: 'whole',
    rows_json: [{ location: 'A-01', goods_code: '10001', allocated: 10, box_qty: 10, whole_boxes: 1, partial_qty: 0 }],
    total_count: 1
  }, TOKEN);
  console.log('  状态:', r1.status, r1.json.error || r1.json.ok || r1.json);

  // 测试2: 正确字段名 — rows
  console.log('测试2: 正确字段名 (rows 字段)...');
  const r2 = await request('POST', '/api/sima-jd/archives', {
    archive_name: '测试_正确字段名',
    sheet_no: 'T-002',
    province: '西安市',
    pick_type: 'whole',
    rows: [{ location: 'A-01', goods_code: '10001', allocated: 10, box_qty: 10, whole_boxes: 1, partial_qty: 0 }],
    total_count: 1
  }, TOKEN);
  console.log('  状态:', r2.status, r2.json.ok ? '✓ 成功 id=' + r2.json.id : '✗ ' + (r2.json.error || JSON.stringify(r2.json).substring(0,200)));

  // 清理测试数据
  if (r2.json && r2.json.id) {
    await request('DELETE', '/api/sima-jd/archives/' + r2.json.id, null, TOKEN);
    console.log('  测试数据已清理');
  }
})();
