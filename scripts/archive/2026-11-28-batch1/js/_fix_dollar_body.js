const fs = require('fs');
let s = fs.readFileSync('public/js/sima-jd.js', 'utf8');

// 4 places to fix: $('body').* 都换成 $body()
const fixes = [
  ["$('body').insertAdjacentHTML('beforeend', html);", "$body().insertAdjacentHTML('beforeend', html);"],
  ["$('body').appendChild(dlg);", "$body().appendChild(dlg);"]
];

let count = 0;
fixes.forEach(([from, to]) => {
  while (s.includes(from)) {
    s = s.replace(from, to);
    count++;
  }
});

fs.writeFileSync('public/js/sima-jd.js', s, 'utf8');
console.log('Replaced', count, 'occurrences');

// 验证还剩多少 $('body')
const remaining = (s.match(/\$\('body'\)/g) || []).length;
console.log("Remaining $('body'):", remaining);

// 验证 $body() 出现次数
console.log("$body() count:", (s.match(/\$body\(\)/g) || []).length);

// 语法检查
try {
  new Function('window', 'document', s);
  console.log('✅ 语法正确');
} catch (e) {
  console.log('❌ 语法错误:', e.message);
}
