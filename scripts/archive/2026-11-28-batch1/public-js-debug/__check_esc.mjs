// Standalone node check: does data-raw=esc(v) -> getAttribute -> match v?
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c]));

const testVals = ['ZHLD50', '商品 E&F', '带"双引号"的', '有\'单引号的', '普通123'];

testVals.forEach(v => {
  const attr = 'data-raw="' + esc(v) + '"';
  // simulate browser: HTML parser decodes named character refs back
  const decoded = attr.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#39;/g, "'");
  // extract what getAttribute would return (the value inside quotes)
  const m = decoded.match(/data-raw="([^"]*)"/);
  const got = m ? m[1] : null;
  const match = got === v;
  console.log(`v=${JSON.stringify(v)}  rawAttr=${attr.substring(10)}  got=${JSON.stringify(got)}  match=${match}`);
});
