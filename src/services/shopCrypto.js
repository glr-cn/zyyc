// ============================================================================
//  店铺密码加密（AES-256-GCM）
//  ----------------------------------------------------------------------------
//  · 密钥从 ERP_JWT_SECRET 派生（生产已有稳定 96 位 hex，跨重启一致，无需新增配置）；
//    未设置时回退到固定开发串（仅测试/本地用，生产默认有 JWT secret）。
//  · 密文格式："v1:<iv_hex>:<tag_hex>:<cipher_hex>"，自描述版本便于日后换算法。
//  · decrypt 失败返回空串，绝不把密文/异常抛给前端。
// ============================================================================
const crypto = require('crypto');
const { isProduction } = require('../utils/env');

const MAGIC = 'v1';
const FALLBACK_SECRET = 'light-erp-dev-shop-crypto-fallback-key-2026';

// ★ 2026-11-28 第三批：生产环境禁止使用源码里的公开 fallback 密钥。
//   原实现 `ERP_JWT_SECRET || 'light-erp-dev-...'`，一旦生产漏配 JWT 密钥，
//   店铺凭证会用公开字符串加密（等于明文）。这里改为生产直接抛错。
//   密钥仍然从 ERP_JWT_SECRET 派生，因此【更换 JWT 密钥会导致已有密文无法解密】
//   ——本校验只在缺失时报错，不改变派生算法，避免破坏存量数据。
function keySecret() {
  const s = process.env.ERP_JWT_SECRET;
  if (s && String(s).length) return s;
  if (isProduction()) {
    const err = new Error('[security][FATAL] 生产环境缺少 ERP_JWT_SECRET，无法为店铺凭证派生加密密钥。' +
      '请写入 /etc/light-erp.env 后重启。如确需放行，设置 ERP_ALLOW_WEAK_SECRETS=1。');
    err.code = 'ERP_FATAL_MISSING_SECRET';
    throw err;
  }
  return FALLBACK_SECRET;
}

function getKey() {
  return crypto.createHash('sha256').update(keySecret(), 'utf8').digest();
}

function encrypt(plain) {
  const s = plain == null ? '' : String(plain);
  if (!s) return '';
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', getKey(), iv);
  const enc = Buffer.concat([cipher.update(s, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [MAGIC, iv.toString('hex'), tag.toString('hex'), enc.toString('hex')].join(':');
}

function decrypt(stored) {
  if (!stored) return '';
  try {
    const parts = String(stored).split(':');
    if (parts.length !== 4 || parts[0] !== MAGIC) return '';
    const iv = Buffer.from(parts[1], 'hex');
    const tag = Buffer.from(parts[2], 'hex');
    const enc = Buffer.from(parts[3], 'hex');
    const decipher = crypto.createDecipheriv('aes-256-gcm', getKey(), iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(enc), decipher.final()]).toString('utf8');
  } catch (e) {
    return '';
  }
}

/** 列表展示用：脱敏（永不返回明文） */
function mask(stored) {
  if (!stored) return '';
  return '••••••';
}

module.exports = { encrypt, decrypt, mask };
