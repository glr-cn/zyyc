// 在服务器上用 node 直接跑 sima-jd.js 看看有没有语法错误
const cp = require('child_process');
const script = `
const fs = require('fs');
const src = fs.readFileSync('/opt/light-erp-blue/public/js/sima-jd.js', 'utf8');
try {
  // 用 Function 包装检查语法（带 IIFE）
  new Function('window', 'document', src);
  console.log('✅ sima-jd.js syntax OK');
} catch (e) {
  console.error('❌ sima-jd.js SYNTAX ERROR:', e.message);
}
// 再检查 style.css 有 st-mdl 吗
const css = fs.readFileSync('/opt/light-erp-blue/public/css/style.css', 'utf8');
console.log('style.css has st-mdl-overlay:', css.includes('.st-mdl-overlay'));
console.log('style.css has st-mdl-body:', css.includes('.st-mdl-body'));
console.log('style.css has st-mdl-foot:', css.includes('.st-mdl-foot'));
console.log('CSS size:', css.length);
`;
cp.execFileSync('ssh', ['root@120.53.25.43', `mkdir -p /tmp/inspect && cat > /tmp/inspect/check.js << 'ENDSCRIPT'\n${script}\nENDSCRIPT\necho DONE`], { stdio: 'inherit' });
