// 西玛京东单 sima_jd 全面审计脚本
// 后端 API 端到端测试 + 前端代码静态检查 + 数据完整性测试

const http = require('http');
const fs = require('fs');

const HOST = '120.53.25.43';
const PORT = 80;

function request(method, path, body, token) {
  return new Promise((resolve) => {
    const opts = { hostname: HOST, port: PORT, path, method, headers: {} };
    if (token) opts.headers['Authorization'] = 'Bearer ' + token;
    if (body) {
      const b = JSON.stringify(body);
      opts.headers['Content-Type'] = 'application/json';
      opts.headers['Content-Length'] = b.length;
      http.request(opts, (res) => {
        let d = '';
        res.on('data', c => d += c);
        res.on('end', () => {
          try { resolve({ status: res.statusCode, json: JSON.parse(d) }); }
          catch { resolve({ status: res.statusCode, json: d }); }
        });
      }).on('error', e => resolve({ status: -1, json: { error: e.message } })).write(b);
    } else {
      http.request(opts, (res) => {
        let d = '';
        res.on('data', c => d += c);
        res.on('end', () => {
          try { resolve({ status: res.statusCode, json: JSON.parse(d) }); }
          catch { resolve({ status: res.statusCode, json: d }); }
        });
      }).on('error', e => resolve({ status: -1, json: { error: e.message } })).end();
    }
  });
}

async function main() {
  const findings = [];
  let pass = 0, fail = 0, warn = 0;

  function check(severity, category, item, detail) {
    findings.push({ severity, category, item, detail });
    if (severity === 'HIGH') fail++;
    else if (severity === 'MEDIUM') warn++;
    else pass++;
  }

  // ========== 1. 登录 ==========
  console.log('=== 1. 登录 ===');
  const login = await request('POST', '/api/auth/login', { username: 'admin', password: 'admin123' });
  if (login.json && login.json.token) {
    console.log('✓ 登录成功');
  } else {
    console.error('✗ 登录失败', login.status, login.json);
    return;
  }
  const TOKEN = login.json.token;

  // ========== 2. 后端 API 测试 ==========
  console.log('\n=== 2. 后端 API ===');

  // 2a. GET /goods
  const goodsRes = await request('GET', '/api/sima-jd/goods', null, TOKEN);
  check('HIGH', 'backend', 'GET /goods 响应格式',
    goodsRes.status !== 200 ? `HTTP ${goodsRes.status}` :
    !(goodsRes.json && goodsRes.json.data) ? '缺少 .data 字段' :
    !Array.isArray(goodsRes.json.data) ? '.data 不是数组' :
    `✓ OK，共 ${goodsRes.json.data.length} 条`);

  if (goodsRes.json && goodsRes.json.data) {
    const goods = goodsRes.json.data;
    const dups = goods.reduce((m, g) => { m[g.goods_code] = (m[g.goods_code] || 0) + 1; return m; }, {});
    const dupList = Object.entries(dups).filter(([, v]) => v > 1);
    check('HIGH', 'data', 'goods_code 唯一性',
      dupList.length ? `有 ${dupList.length} 个重复代码: ${dupList.slice(0,3).map(([k,v])=>`${k}×${v}`).join(',')}` : '✓ 无重复');

    const noName = goods.filter(g => !g.goods_name || !String(g.goods_name).trim());
    check('MEDIUM', 'data', 'goods_name 空值',
      noName.length ? `${noName.length} 条无名称` : '✓ 全部有名称');

    const noBox = goods.filter(g => !g.box_qty || Number(g.box_qty) === 0);
    check('LOW', 'data', 'box_qty=0',
      `${noBox.length} / ${goods.length} 条箱规为0（会被当成纯拆零）`);
  }

  // 2b. POST /goods upsert
  const testCode = '__AUDIT_TEST_' + Date.now();
  const upsertRes = await request('POST', '/api/sima-jd/goods', { goods_code: testCode, goods_name: '测试商品', box_qty: 12 }, TOKEN);
  check('HIGH', 'backend', 'POST /goods 新增', upsertRes.status === 200 && upsertRes.json.ok ? '✓ 成功' : `失败: ${upsertRes.status} ${JSON.stringify(upsertRes.json).substring(0,100)}`);

  const upsert2 = await request('POST', '/api/sima-jd/goods', { goods_code: testCode, goods_name: '测试商品更新', box_qty: 24 }, TOKEN);
  check('HIGH', 'backend', 'POST /goods 更新', upsert2.status === 200 && upsert2.json.ok ? '✓ 成功' : `失败: ${upsert2.status}`);

  // 2c. DELETE /goods
  const delRes = await request('DELETE', '/api/sima-jd/goods/' + testCode, null, TOKEN);
  check('HIGH', 'backend', 'DELETE /goods', delRes.status === 200 && delRes.json.ok ? '✓ 成功' : `失败: ${delRes.status}`);

  // 2d. GET /archives
  const arcList = await request('GET', '/api/sima-jd/archives', null, TOKEN);
  check('HIGH', 'backend', 'GET /archives',
    arcList.status !== 200 ? `HTTP ${arcList.status}` :
    !Array.isArray(arcList.json.data) ? '.data 不是数组' :
    `✓ OK，共 ${arcList.json.data.length} 条`);

  // 2e. POST /archives 无效 pick_type
  const badPick = await request('POST', '/api/sima-jd/archives', { pick_type: 'bad', rows: [{ a: 1 }], total_count: 1 }, TOKEN);
  check('MEDIUM', 'backend', 'pick_type 校验', badPick.status === 400 ? '✓ 拒绝非法 pick_type' : `未拦截: ${badPick.status}`);

  // 2f. POST /archives 空 rows
  const noRows = await request('POST', '/api/sima-jd/archives', { pick_type: 'whole', rows: [], total_count: 0 }, TOKEN);
  check('MEDIUM', 'backend', '空 rows 校验', noRows.status === 400 ? '✓ 拒绝空 rows' : `未拦截: ${noRows.status}`);

  // 2g. POST /archives 有效整箱
  const testArchive = await request('POST', '/api/sima-jd/archives', {
    archive_name: '审计测试归档_' + Date.now(),
    sheet_no: 'AUDIT-TEST',
    province: '西安市',
    pick_type: 'whole',
    rows_json: [{ location: 'A-01', goods_code: '10001', goods_name: '测试', allocated: 10, box_qty: 10, whole_boxes: 1, partial_qty: 0 }],
    total_count: 1
  }, TOKEN);
  check('HIGH', 'backend', 'POST /archives', testArchive.status === 201 ? `✓ 成功 id=${testArchive.json.id}` : `失败: ${testArchive.status} ${JSON.stringify(testArchive.json).substring(0,200)}`);

  let archiveId = testArchive.json && testArchive.json.id;
  if (archiveId) {
    // 2h. GET /archives/:id
    const arcDetail = await request('GET', '/api/sima-jd/archives/' + archiveId, null, TOKEN);
    check('HIGH', 'backend', 'GET /archives/:id',
      arcDetail.status !== 200 ? `HTTP ${arcDetail.status}` :
      !arcDetail.json.data ? '.data 缺失' :
      !arcDetail.json.data.rows ? '.data.rows 缺失' :
      '✓ OK 详情完整');

    // 2i. DELETE /archives/:id (非本人→应该403)
    const delArchive = await request('DELETE', '/api/sima-jd/archives/' + archiveId, null, TOKEN);
    check('MEDIUM', 'backend', 'DELETE /archives/:id',
      delArchive.status === 200 ? '✓ 成功（本人删除）' :
      delArchive.status === 403 ? '✗ 403（但本人应可删？）' :
      `失败: ${delArchive.status} ${JSON.stringify(delArchive.json).substring(0,100)}`);
  }

  // ========== 3. 前端代码静态检查 ==========
  console.log('\n=== 3. 前端静态检查 ===');
  const feCode = fs.readFileSync('public/js/sima-jd.js', 'utf8');

  // 3a. 重复函数名
  const functionNames = [];
  const funcRegex = /function\s+(\w+)/g;
  let m;
  while ((m = funcRegex.exec(feCode)) !== null) functionNames.push(m[1]);
  const duplicates = functionNames.filter((n, i) => functionNames.indexOf(n) !== i);
  check('HIGH', 'frontend', '重复函数名', duplicates.length ? duplicates.join(', ') : '✓ 无重复');

  // 3b. 未使用的函数
  const exportedFns = feCode.match(/window\.ERP_PAGES/);
  check('MEDIUM', 'frontend', 'mount 函数导出', exportedFns ? '✓ 有 window.ERP_PAGES' : '✗ 缺少导出');

  // 3c. API_BASE 检查（不能是 /api/sima-jd，因为 api.js 会自动拼 /api 前缀）
  const apiBaseMatch = feCode.match(/['"]\/api\/sima-jd['"]/g);
  check('HIGH', 'frontend', 'API_BASE 双斜杠风险', apiBaseMatch ? `✗ 发现 /api/sima-jd 字面量: ${apiBaseMatch.join(' ')}` : '✓ 未发现 /api/sima-jd（正确写法是 /sima-jd）');

  // 3d. 函数引用完整性（所有被调用的函数都有定义）
  const calls = feCode.match(/\b([a-zA-Z_]\w*)\s*\(/g) || [];
  const defs = new Set(functionNames);
  // 简化检查：mount, render 必须存在
  ['mount', 'render', 'buildPrintHtml', 'doPrint', 'cleanAndCalculate', 'loadGoods', 'showArchives', 'openGoodsDialog', 'importExcel', 'extractCityFromAddress'].forEach(fn => {
    check('MEDIUM', 'frontend', `函数 ${fn} 定义`, defs.has(fn) ? '✓' : '✗ 未定义');
  });

  // 3e. sessionStorage / localStorage
  const storageCalls = feCode.match(/sessionStorage\.(setItem|getItem|removeItem)|localStorage\.(setItem|getItem|removeItem)/g) || [];
  check('LOW', 'frontend', 'Storage 封装', storageCalls.length ? `直接调用 ${storageCalls.length} 次（没封装）` : '无 storage 调用');

  // 3f. print-time 参数 unused (Line 417 传了 printTime，但 buildPrintHtml 没用)
  const printTimeUsed = feCode.includes('printTime');
  check('LOW', 'frontend', 'printTime 参数未用', printTimeUsed ? '✓ 已使用' : '未使用（buildPrintHtml 里的参数）');

  // 3g. doArchive payload 里 rows_json vs rows (后端 POST /archives 要 rows, 前端发 rows_json)
  const doArchiveMatch = feCode.match(/rows_json:\s*rows/);
  check('HIGH', 'data', '归档 payload 字段名',
    doArchiveMatch ? '前端发 rows_json → 后端期望 rows — 字段名不匹配！' : '检查通过');

  // 3h. render() 重复定义
  const renderDefs = (feCode.match(/function render\(\)/g) || []).length;
  check('MEDIUM', 'frontend', 'render() 定义次数', renderDefs > 1 ? `有 ${renderDefs} 个 render() 定义` : '✓');

  // 3i. host 变量作用域
  const hostRefs = feCode.match(/\bhost\b/g) || [];
  check('LOW', 'frontend', 'host 引用数', `${hostRefs.length} 处`);

  // ========== 4. 汇总 ==========
  console.log('\n=== 审计结果 ===');
  console.log(`HIGH: ${fail} 个 | MEDIUM: ${warn} 个 | LOW: ${pass} 个`);
  console.log('\n--- HIGH ---');
  findings.filter(f => f.severity === 'HIGH').forEach(f => console.log(`  [${f.category}] ${f.item}: ${f.detail}`));
  console.log('\n--- MEDIUM ---');
  findings.filter(f => f.severity === 'MEDIUM').forEach(f => console.log(`  [${f.category}] ${f.item}: ${f.detail}`));
  console.log('\n--- LOW ---');
  findings.filter(f => f.severity === 'LOW').forEach(f => console.log(`  [${f.category}] ${f.item}: ${f.detail}`));
}

main().catch(e => console.error(e));
