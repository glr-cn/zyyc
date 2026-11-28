// ============================================================================
//  运行环境判定（2026-11-28 第三批）
//  ----------------------------------------------------------------------------
//  背景：原代码只认 `NODE_ENV === 'production'` 判断生产环境。
//        2026-11-28 排障发现线上 /etc/light-erp.env 首行带 UTF-8 BOM，
//        systemd 把变量名解析成 "\xEF\xBB\xBFNODE_ENV"，无法识别 → 被静默丢弃，
//        导致线上 NODE_ENV 从未生效、所有「生产环境强制校验」形同虚设。
//
//  因此生产判定必须双判据，任一成立即视为生产：
//    1) NODE_ENV === 'production'      （修好 BOM 后生效）
//    2) ERP_LOCAL_DEV === '0'          （线上一直显式设置，可靠兜底）
//
//  豁免（任一成立即视为非生产，优先级最高）：
//    · NODE_ENV === 'test'             （npm test 永远非生产，绝不因缺少密钥报错）
//    · ERP_LOCAL_DEV === '1'           （本地开发显式声明）
//    · ERP_ALLOW_WEAK_SECRETS === '1'  （受控环境应急放行，会在日志醒目告警）
// ============================================================================

function isProduction() {
  if (process.env.NODE_ENV === 'test') return false;
  if (process.env.ERP_LOCAL_DEV === '1') return false;
  if (process.env.ERP_ALLOW_WEAK_SECRETS === '1') return false;
  return process.env.NODE_ENV === 'production' || process.env.ERP_LOCAL_DEV === '0';
}

// 生产环境缺少必需密钥时的统一失败出口：抛出明确、可运维处置的 FATAL。
// 刻意不打印密钥值，只说明「缺哪个变量、怎么补」。
function fatalMissingSecret(name, hint) {
  const msg = `[security][FATAL] 生产环境缺少必需的环境变量 ${name}。` +
    (hint ? ` ${hint}` : '') +
    ' 如确需在受控环境临时放行，设置 ERP_ALLOW_WEAK_SECRETS=1（不推荐）。';
  // 同时写 stderr，确保 systemd journal 能抓到（console.error 会被 logger 接管）
  console.error(msg);
  const err = new Error(msg);
  err.code = 'ERP_FATAL_MISSING_SECRET';
  return err;
}

module.exports = { isProduction, fatalMissingSecret };
