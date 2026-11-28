const fs = require('fs');
const src = fs.readFileSync('public/js/sima-jd.js', 'utf8');

// Set up a fake browser environment
global.window = {};
global.document = { 
  getElementById: () => null,
  querySelector: () => null,
  createElement: () => ({ style: {}, contentDocument: null, contentWindow: null }),
  body: { appendChild: () => {}, insertAdjacentHTML: () => {} },
  head: { appendChild: () => {} },
};
global.sessionStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
global.XLSX = null;
global.API = { get: () => Promise.resolve([]), post: () => Promise.resolve({}), del: () => Promise.resolve(), upload: () => Promise.resolve({}) };
global.ERP = { ensureXlsx: () => Promise.reject(new Error('no xlsx')) };
global.fetch = () => Promise.resolve({ ok: true });
global.alert = console.log;
global.confirm = () => false;

try {
  eval(src);
  console.log('✓ sima-jd.js parsed OK');
  console.log('window.qrcode:', typeof window.qrcode);
  console.log('window.ERP_PAGES:', JSON.stringify(Object.keys(window.ERP_PAGES || {})));
  if (window.ERP_PAGES && window.ERP_PAGES.sima_jd) {
    const sj = window.ERP_PAGES.sima_jd;
    console.log('sima_jd type:', typeof sj);
    console.log('sima_jd keys:', typeof sj === 'function' ? 'FUNCTION' : JSON.stringify(Object.keys(sj)));
    if (typeof sj === 'object') {
      console.log('mount:', typeof sj.mount);
    }
  }
} catch (e) {
  console.error('✗ ERROR:', e.message);
  console.error(e.stack);
}
