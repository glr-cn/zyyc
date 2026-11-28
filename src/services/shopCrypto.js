// ============================================================================
//  店铺密码加密（AES-256-GCM）
//  ----------------------------------------------------------------------------
//  · 密钥从 ERP_JWT_SECRET 派生（生产已有稳定 96 位 hex，跨重启一致，无需新增配置）；
//    未设置时回退到固定开发串（仅测试/本地用，生产默认有 JWT secret）。
//  · 密文格式："v1:<iv_hex>:<tag_hex>:<cipher_hex>"，自描述版本便于日后换算法。
//  · decrypt 失败返回空串，绝不把密文/异常抛给前端。
// ============================================================================
const crypto = require('crypto');

const MAGIC = 'v1';
function getKey() {
  const secret = process.env.ERP_JWT_SECRET || 'light-erp-dev-shop-crypto-fallback-key-2026';
  return crypto.createHash('sha256').update(secret, 'utf8').digest();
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
