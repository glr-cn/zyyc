// 扫描项目内所有文本文件，检测「UTF-8 被当作 GBK 解码」造成的乱码（mojibake）。
//
// ★ 判定依据用「双字组合」而非单字：中文 UTF-8 三字节序列被 GBK 双字节解码后，会产生
//   成对的高信号组合（鐗堟湰 / 缁熶竴 / 閰嶅悎 / 娴忚 / 鏂囦欢 / 鑴氭湰 ...）。这类组合
//   在正常中文里几乎不可能出现；而单字（寮/璇/鏂/版）在真实文本里偶有出现，用它判会误报。
//
// 判定：命中 >= 2 个不同组合 → 判为乱码文件。
// 用法：node scripts/check_mojibake.js   （退出码 0=干净，1=发现乱码）
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const SKIP_DIRS = new Set(['node_modules', '.git', 'data', 'backups', 'vault', 'dist', 'build', '.workbuddy', 'scripts_out']);
const EXTS = new Set(['.js', '.html', '.css', '.json', '.sql', '.md', '.txt', '.ps1', '.sh', '.yml', '.yaml', '.template']);

// 高信号双字组合（取自真实 mojibake 样本，正常中文中几乎不出现）
const SIGNATURES = [
  '鐗堟湰', '缁熶竴', '閰嶅悎', '娴忚', '鏂囦欢', '鑴氭湰', '鏁版嵁', '涓績', '浣愰泹', '浜戜粨',
  '鐩樼偣', '娓呮礂', '閫€鍑', '鍒嗘瀽', '鍖呰', '鏉＄爜', '瀵煎嚭', '鏃堕棿', '鎵撳嵃', '鍒嗙被',
  '绛涢€', '璁よ瘉', '鑿滃崟', '娓叉煋', '甯冨眬', '鏍峰紡', '鏌ヨ', '鍔犺浇', '鍒锋柊', '缂撳瓨',
  '鏂囦', '鐢ㄦ埛', '瀵嗙爜', '鏉冮檺', '瑙掕壊', '閫夐', '瀵煎叆', '瀵煎嚭', '鍟嗗搧', '搴撳瓨',
  '搴撲綅', '璁㈠崟', '鍙戣揣', '鏀惰揣', '宸ユ椂', '缁撶畻', '瀹㈡埛', '璁剧疆', '鏃ュ織', '鐧诲綍',
  '閿欒', '鎴愬姛', '澶辫触', '璇峰厛', '鏄剧ず', '榛樿', '鍕鹃€', '鏂板', '淇℃伅', '鎻愮ず',
  // 从 app.html / 页面注释真实损坏样本补充
  '闈欐', '鍗囩骇', '鍣ㄨ嚜', '鍗曡', '鐐瑰嚮', '淇敼', '鏍稿績', '閲嶉〉', '瀹氫箟', '瀹炰緥',
  '鍔ㄦ€', '绗笁', '鎳掑', '鐢ㄦ埛鐐', '鍔犺浇', '鍒涘缓', '鍒犻櫎', '淇濆瓨', '鍙傛暟', '缁撴灉',
  '鏂规硶', '鍑芥暟', '瀵硅薄', '鏁扮粍', '瀛楃', '鏁板', '鏃ユ湡', '鏂囨湰', '棰滆壊', '甯冨眬',
];

const THRESHOLD = 2;

function scoreText(text) {
  let matched = 0;
  for (const sig of SIGNATURES) {
    if (text.indexOf(sig) >= 0) matched++;
  }
  const fffd = (text.match(/\uFFFD/g) || []).length;
  return { matched, fffd, score: matched + (fffd > 0 ? 3 : 0) };
}

const results = [];
function walk(dir) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
  for (const ent of entries) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) { if (!SKIP_DIRS.has(ent.name)) walk(full); continue; }
    if (!ent.isFile()) continue;
    const ext = path.extname(ent.name).toLowerCase();
    if (!EXTS.has(ext) && ent.name.indexOf('.env') < 0) continue;
    let buf;
    try { buf = fs.readFileSync(full); } catch (e) { continue; }
    if (buf.length > 4 * 1024 * 1024) continue;
    const text = buf.toString('utf8');
    const rel = path.relative(ROOT, full);
    // 本脚本含特征字表；app_html_integrity.test.js 故意持有乱码黑名单作为断言依据
    if (rel === path.join('scripts', 'check_mojibake.js')) continue;
    if (rel === path.join('tests', 'app_html_integrity.test.js')) continue;
    const s = scoreText(text);
    if (s.score >= THRESHOLD) results.push({ file: rel, score: s.score, matched: s.matched, fffd: s.fffd, bytes: buf.length });
  }
}
walk(ROOT);

results.sort((a, b) => b.score - a.score);
if (!results.length) {
  console.log('✅ 未发现乱码文件');
  process.exit(0);
}
console.log('❌ 发现疑似乱码文件 ' + results.length + ' 个：');
for (const r of results) console.log(`  ${r.file}  (命中组合=${r.matched}, fffd=${r.fffd}, ${r.bytes}B)`);
process.exit(1);
