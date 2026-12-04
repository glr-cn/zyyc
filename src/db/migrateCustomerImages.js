// 客户资质图片表（营业执照等）：一个客户多张，BLOB 存 DB。
// 幂等建表，参照充值凭证图链路；被 src/db/index.js 在启动时调用。
const FINGERPRINT = 'customer-images-v1';
const FINGERPRINT_TABLE = '_erp_migrations';

function run(db, opts = {}) {
  db.exec(`CREATE TABLE IF NOT EXISTS ${FINGERPRINT_TABLE} (
    name TEXT PRIMARY KEY,
    applied_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
  )`);
  const existed = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='customer_images'").get();
  const before = db.prepare('SELECT COUNT(*) c FROM customers').get().c;
  db.exec(`CREATE TABLE IF NOT EXISTS customer_images (
    image_id    INTEGER PRIMARY KEY AUTOINCREMENT,
    customer_id INTEGER NOT NULL REFERENCES customers(customer_id) ON DELETE CASCADE,
    image_blob  BLOB NOT NULL,
    image_mime  TEXT NOT NULL,
    image_name  TEXT,
    uploaded_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
  )`);
  db.exec('CREATE INDEX IF NOT EXISTS idx_cust_img_customer ON customer_images(customer_id)');
  const after = db.prepare('SELECT COUNT(*) c FROM customers').get().c;
  if (after !== before) {
    throw new Error(`建表前后 customers 行数不一致：before=${before} after=${after}`);
  }
  if (!db.prepare(`SELECT 1 FROM ${FINGERPRINT_TABLE} WHERE name=?`).get(FINGERPRINT)) {
    db.prepare(`INSERT INTO ${FINGERPRINT_TABLE} (name, applied_at) VALUES (?, datetime('now','localtime'))`)
      .run(FINGERPRINT);
  }
  if (opts.verbose && existed) console.log('[customer_images] 表已存在，跳过');
  return { created: !existed };
}

module.exports = { run, FINGERPRINT };
