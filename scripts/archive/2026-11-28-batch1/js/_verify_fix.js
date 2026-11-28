const https = require('https');
const http = require('http');
function req(url) {
  return new Promise((res, rej) => {
    http.get(url, r => {
      let d = ''; r.on('data', c => d += c); r.on('end', () => res({ s: r.statusCode, body: d }));
    }).on('error', rej);
  });
}
(async () => {
  const r = await req('http://120.53.25.43/js/sima-jd.js');
  console.log('status:', r.s, 'size:', r.body.length);
  console.log('has $body()?:', r.body.includes('$body()'));
  console.log('has $("body")?:', r.body.includes("$('body')"));
  console.log('has $("body")?:', r.body.includes('$("body")'));
  console.log('has st-mdl-overlay CSS?:', r.body.includes('st-mdl-overlay'));
  console.log('openGoodsDialog exists?:', r.body.includes('openGoodsDialog'));
  console.log('ERP_PAGES.sima_jd?:', r.body.includes('ERP_PAGES[PAGE] = mount'));
  // 检查 BUILD_VERSION
  const pl = await req('http://120.53.25.43/js/_page_loader.js');
  const mv = pl.body.match(/BUILD_VERSION\s*=\s*['"]([^'"]+)['"]/);
  console.log('_page_loader BUILD_VERSION:', mv ? mv[1] : 'NOT FOUND');
  console.log('  includes sima-jd.js?', pl.body.includes('sima-jd.js'));
})();
