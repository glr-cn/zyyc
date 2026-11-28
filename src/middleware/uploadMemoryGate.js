// ============================================================================
//  上传内存闸门（2026-11-28 第二批）
//  ----------------------------------------------------------------------------
//  背景：所有上传都走 multer.memoryStorage()，文件整个进堆内存。
//        线上机器仅 1963MB 内存（light-erp 进程基线约 127MB），
//        多个大文件并发上传有 OOM 风险，OOM 会导致进程被内核杀掉（表现为整站 502）。
//
//  策略（方案 A：纯增量、零结构改动）：
//    1) 系统内存使用率 > 80% 时，直接拒绝「携带 body 的上传类请求」→ 503；
//    2) 用 os.freemem()/os.totalmem() 判断（比 process.memoryUsage 更贴近 OOM 风险）；
//    3) 结果缓存 5 秒，避免每个请求都读一次系统内存；
//    4) GET/HEAD/OPTIONS 一律放行（不影响页面浏览、列表查询、健康检查）。
//
//  安全性：这是"额外增加一道拒绝"，不改变任何现有成功路径的行为。
//          即使内存判断有误差，最坏结果也只是高负载时返回 503（可重试），
//          不会造成数据错误。回滚只需在 server.js 删掉一行 app.use。
// ============================================================================
const os = require('os');

const MEM_THRESHOLD = 0.80;   // 系统内存使用率上限
const CACHE_MS = 5000;        // 采样缓存时长
const UPLOAD_METHODS = new Set(['POST', 'PUT', 'PATCH']);

let _cache = { at: 0, ratio: 0 };

// 计算当前系统内存使用率（含缓存，5s 内复用）
function memUsedRatio() {
  const now = Date.now();
  if (now - _cache.at < CACHE_MS) return _cache.ratio;
  const total = os.totalmem();
  // freemem 不含 buff/cache 可回收部分，因此用 1 - free/total 是"保守偏悲观"的估计，
  // 对"拒绝上传"这种保护性判断而言，偏保守是安全的一侧。
  const free = os.freemem();
  const ratio = total > 0 ? 1 - free / total : 0;
  _cache = { at: now, ratio };
  return ratio;
}

/**
 * Express 中间件：内存超阈值时拒绝上传类请求。
 * 必须在 express.json / multer 之前挂载，才能"提前"拒绝而不必等 body 读进内存。
 */
function uploadMemoryGate(req, res, next) {
  if (!UPLOAD_METHODS.has(req.method)) return next();
  // 仅拦截「看起来是上传」的请求：
  //   multipart/form-data 一定有 body；JSON 大 body（订单分片 /stream/rows）也算。
  const ct = String(req.headers['content-type'] || '');
  const len = Number(req.headers['content-length'] || 0);
  const isMultipart = ct.startsWith('multipart/form-data');
  const isBigJson = ct.includes('application/json') && len > 1024 * 1024; // >1MB 的 JSON
  if (!isMultipart && !isBigJson) return next();

  const ratio = memUsedRatio();
  if (ratio >= MEM_THRESHOLD) {
    const pct = Math.round(ratio * 100);
    // 只打进服务端日志，不让客户端看到内部指标细节（返回可理解的提示即可）
    console.warn(`[mem-gate] 拒绝上传：系统内存使用率 ${pct}% ≥ ${MEM_THRESHOLD * 100}%（${req.method} ${req.originalUrl}）`);
    res.setHeader('Retry-After', '10');
    return res.status(503).json({
      error: '服务器当前内存繁忙，请稍后重试（建议分割文件或避开高峰时段）',
      code: 'SERVER_BUSY',
    });
  }
  next();
}

module.exports = { uploadMemoryGate, memUsedRatio, MEM_THRESHOLD };
