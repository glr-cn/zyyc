// 统一 5xx 响应出口：内部错误细节（SQL/路径/堆栈）只进服务端日志，响应体不回显 e.message。
// 与 src/server.js 全局错误中间件（修复 S-M8）的对外文案保持一致，防止路由层 catch 绕过脱敏。
const logger = require('./logger');

const GENERIC_500 = '服务器内部错误，请稍后重试或联系管理员';

/**
 * @param {object} res Express response
 * @param {Error|string} err 原始错误
 * @param {object} [opts] 除 expose/message 外的字段会原样附加到响应体，
 *                        如 { ok:false, preDropBackup }（兼容 codemod 调用格式）
 *   @param {string} [opts.message]   对外文案（默认通用脱敏文案）
 *   @param {boolean} [opts.expose]   仅用于用户必须看到的业务校验错误（如"第N行客户名为空"）
 */
function sendServerError(res, err, opts = {}) {
  const detail = err && err.message ? String(err.message) : String(err || '');
  logger.error('[route-5xx]', { message: detail, stack: err && err.stack });
  const msg = opts.expose
    ? (opts.message ? opts.message + detail : detail)
    : (opts.message || GENERIC_500);
  const { expose, message, ...extra } = opts;
  return res.status(500).json({ error: msg, ...extra });
}

module.exports = { sendServerError, GENERIC_500 };
