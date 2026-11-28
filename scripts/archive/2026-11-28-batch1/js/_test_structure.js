const fs = require('fs');
const src = fs.readFileSync('public/js/sima-jd.js', 'utf8');

const errors = [];
function check(cond, msg) { if (!cond) errors.push(msg); }

// Check stocktake-style export: createPage returned
check(src.indexOf('function createPage()') !== -1, 'missing createPage()');
check(src.indexOf('window.ERP_PAGES[' + "'PAGE'" + '] = createPage()') !== -1 || src.indexOf('window.ERP_PAGES[' + "'" + PAGE + "'") !== -1, 'missing createPage() assignment');

// Check current export
check(src.indexOf('window.ERP_PAGES.sima_jd = { mount, unmount }') !== -1, 'has mount/unmount object');

// Check pageHtml references
check(src.indexOf('document.getElementById(' + "'simaHost'") !== -1, 'references simaHost by ID');

// Check render calls
check(src.indexOf("function render()") !== -1, 'has render()');
check(src.indexOf("render();") !== -1, 'has render() call');

// Check qrcode
check(src.indexOf('new qrcode(') !== -1, 'has new qrcode()');

console.log('Errors:', errors);

// Show last 10 lines of file
console.log('\n--- last 20 lines ---');
console.log(src.split('\n').slice(-20).join('\n'));
