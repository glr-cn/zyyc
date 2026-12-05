// 面单异常：撤销 3 个子视图（客服/仓库/退货），恢复父级菜单直达。
// 幂等：按 menu_code 定位；已删则跳过。每次启动都跑，无需指纹。
// run(conn) 必须传已打开的数据库连接（src/db/index.js 初始化时传入 c）；
// 直接执行本文件（node scripts/migrateWaybillDirectMenu.js）才自连默认库。
let db = null;

const PARENT_CODE = 'waybill_exception';
const CHILD_CODES = ['we_view_cs', 'we_view_wh', 'we_view_return'];

function run(conn, log = () => {}) {
  if (conn && typeof conn.prepare === 'function') db = conn;
  if (!db) db = require('../src/db');
  const exists = (name) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
  if (!exists('menus') || !exists('role_menus') || !exists('roles')) return;

  const parent = db.prepare('SELECT menu_id FROM menus WHERE menu_code=?').get(PARENT_CODE);
  if (!parent) throw new Error('父菜单 waybill_exception 不存在，请先运行基础迁移');
  const pid = parent.menu_id;

  // 子菜单授权转移到父级（role_menus 有 ON DELETE CASCADE，必须先转再删）
  const childRoles = db.prepare(`SELECT DISTINCT rm.role_id FROM role_menus rm
    JOIN menus m ON m.menu_id = rm.menu_id WHERE m.menu_code IN (${CHILD_CODES.map(() => '?').join(',')})`)
    .all(...CHILD_CODES).map((r) => r.role_id);
  const superRole = db.prepare("SELECT role_id FROM roles WHERE role_code='super_admin' LIMIT 1").get();
  const adminRole = db.prepare("SELECT role_id FROM roles WHERE role_code='admin' LIMIT 1").get();
  const roleIds = new Set(childRoles);
  [superRole, adminRole].forEach((r) => { if (r) roleIds.add(r.role_id); });
  const grant = db.prepare('INSERT OR IGNORE INTO role_menus (role_id, menu_id) VALUES (?, ?)');
  roleIds.forEach((roleId) => grant.run(roleId, pid));

  // 父级恢复直达
  db.prepare('UPDATE menus SET is_built=1, is_enabled=1 WHERE menu_id=?').run(pid);
  // 删除子菜单（授权随级联清除）
  const del = db.prepare('DELETE FROM menus WHERE menu_code=? AND parent_id=?');
  CHILD_CODES.forEach((code) => {
    const r = del.run(code, pid);
    if (r.changes) log(`[waybill-menu] removed child ${code}`);
  });
  log(`[waybill-menu] parent id=${pid} 恢复为顶级直达菜单，授权角色数=${roleIds.size}`);
}

if (require.main === module) {
  run(null, (m) => console.log(m));
}
module.exports = { run };
