// ============================================================================
//  高危操作二次确认口令（全局唯一来源）
//  ----------------------------------------------------------------------------
//  用户要求：用户管理的「删除」、角色权限的「保存权限」等操作，任何人
//  （包括超级管理员）必须先输入口令才允许执行。
//  ★ 后端强校验为准：前端弹窗只是体验，可直接构造请求绕过；因此这些端点
//    在写库前必须调用本服务的 checkOpPasscode() 校验请求体里的 opPassword。
//  ★ 口令不记录进审计日志、不返回给前端（前端只收集用户输入并原样提交）。
//
//  ★ 2026-11-28 第三批：生产环境必须显式配置 ERP_OP_PASSCODE，否则拒绝启动。
//    原因：原实现写死 `|| 'BEST'`，而线上实测该环境变量从未设置 →
//          线上「删用户/改权限」的确认口令等于公开在源码里的 BEST，防线形同虚设。
//    非生产（test / 本地开发）仍回退 BEST，保证 npm test 与本地登录不被破坏。
// ============================================================================
const { isProduction, fatalMissingSecret } = require('../utils/env');

const CONFIGURED = String(process.env.ERP_OP_PASSCODE || '').trim() || null;

if (!CONFIGURED && isProduction()) {
  throw fatalMissingSecret('ERP_OP_PASSCODE',
    '该口令用于「删除用户 / 修改角色权限」等高危操作的二次确认，' +
    '未配置时任何人（含超管）都可凭源码中的公开默认值执行危险操作。' +
    '请执行：openssl rand -hex 16 生成强口令，写入 /etc/light-erp.env 的 ERP_OP_PASSCODE=<值> 后重启。');
}
if (CONFIGURED && CONFIGURED.length < 8) {
  // 弱口令只告警不拒绝：避免运维配了短口令直接导致线上起不来
  console.warn('[security][WARN] ERP_OP_PASSCODE 长度不足 8 位，建议使用更长的随机口令（openssl rand -hex 16）。');
}
if (!CONFIGURED) {
  console.warn('[security][WARN] 未配置 ERP_OP_PASSCODE，当前回退默认口令（仅限非生产环境）。');
}

const OP_PASSCODE = CONFIGURED || 'BEST';

function checkOpPasscode(value) {
  return String(value == null ? '' : value) === OP_PASSCODE;
}

module.exports = { OP_PASSCODE, checkOpPasscode, isConfigured: !!CONFIGURED };
