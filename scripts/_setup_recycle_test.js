// 创建回收站测试用隔离库（仅用于 test_recycle_bin.js）
const { DatabaseSync } = require('node:sqlite');
const fs = require('fs');
const path = require('path');

const testDb = process.env.ERP_DB_PATH;
if (!testDb || !/test/i.test(testDb)) {
  console.error('ERP_DB_PATH 必须指向含 test 的隔离库');
  process.exit(1);
}
if (fs.existsSync(testDb)) fs.unlinkSync(testDb);

const db = new DatabaseSync(testDb);
db.exec(fs.readFileSync(path.join(__dirname, '..', 'src', 'db', 'schema.sql'), 'utf8'));

const bcrypt = require('bcryptjs');
db.exec("INSERT OR IGNORE INTO roles (role_code,role_name,is_readonly,data_scope) VALUES ('super_admin','超级管理员',0,'all')");
const role = db.prepare("SELECT role_id FROM roles WHERE role_code='super_admin'").get();
db.prepare('INSERT INTO users (username,password_hash,display_name,role_id) VALUES (?,?,?,?)')
  .run('admin', bcrypt.hashSync('admin123', 10), 'admin', role.role_id);
// 播一条业务数据，避免启动时 db-selfheal 判定为空库、用真实备份覆盖测试库
db.prepare("INSERT INTO customers (company_name,warehouse,owner_user_id) VALUES ('自愈占位客户','龙湖仓',1)").run();
db.close();
console.log('isolated test DB ready:', testDb);
