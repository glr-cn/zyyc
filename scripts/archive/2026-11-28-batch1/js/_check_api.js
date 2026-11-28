const fs = require('fs');
const s = fs.readFileSync('public/js/api.js', 'utf8');
// Find API.get implementation
const m = s.match(/get\s*[:=]\s*(?:async\s*)?function\s*\([^)]*\)\s*\{[\s\S]*?return[^}]+data[^}]+;/);
console.log('get impl:', m ? m[0].substring(0, 400) : 'not found');
// Find all functions
const fns = s.match(/(?:async\s*)?function\s+\w+|get\s*[:=]|post\s*[:=]|del\s*[:=]|upload\s*[:=]|download\s*[:=]/g);
console.log('functions:', fns);
