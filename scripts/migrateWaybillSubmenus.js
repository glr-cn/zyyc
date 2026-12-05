// 面单异常：把原顶级菜单降为纯分组，新增 3 个预设筛选子菜单。
// 幂等：以 menu_code 为键 upsert；已存在则只更新字段，不重复插入。
// 参数：run(conn) 必须传已打开的数据库连接（src/db/index.js 在初始化时传入 c）；
// 直接执行本文件（node scripts/migrateWaybillSubmenus.js）才自连默认库。
let db = require('../src/db');

const PARENT = {
  menu_code: 'waybill_exception',
  menu_name: '面单异常',
  path: 'waybill_exception',
  icon: '📋',
  sort: 14,
};

const CHILDREN = [
  { menu_code: 'we_view_cs', menu_name: '客服视图', path: 'we_view_cs', group_name: '客服' },
  { menu_code: 'we_view_wh', menu_name: '仓库视图', path: 'we_view_wh', group_name: '仓库' },
  { menu_code: 'we_view_return', menu_name: '退货视图', path: 'we_view_return', group_name: '退货' },
];

function run(conn, log = () => {}) {
  if (conn && typeof conn.prepare === 'function') db = conn;
  const parent = db.prepare('SELECT menu_id FROM menus WHERE menu_code=?').get(PARENT.menu_code);
  if (!parent) throw new Error('父菜单 waybill_exception 不存在，请先运行基础迁移');
  const pid = parent.menu_id;

  db.prepare(`UPDATE menus SET menu_name=?, path=?, icon=?, sort=?, is_built=0, is_enabled=1
              WHERE menu_id=?`).run(PARENT.menu_name, PARENT.path, PARENT.icon, PARENT.sort, pid);
  log(`[waybill-submenus] parent id=${pid} 降为纯分组 (is_built=0)`);

  const up = db.prepare(`INSERT INTO menus
      (menu_code, parent_id, menu_name, path, icon, group_name, sort, is_built, is_enabled, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 1, 1, datetime('now'))
    ON CONFLICT(menu_code) DO UPDATE SET
      parent_id=excluded.parent_id, menu_name=excluded.menu_name, path=excluded.path,
      icon=excluded.icon, group_name=excluded.group_name, sort=excluded.sort,
      is_built=1, is_enabled=1`);

  CHILDREN.forEach((c, i) => {
    up.run(c.menu_code, pid, c.menu_name, c.path, PARENT.icon, c.group_name, 10 + i);
    log(`[waybill-submenus] child ${c.menu_code} ok`);
  });

  // 父级全选标记清掉，避免老授权把 virtual 设成 false 导致父级仍可点；
  // 三个子菜单按角色授权：超管/admin 全给，其余角色看原父菜单是否授权。
  const hadParentGrant = db.prepare('SELECT role_id FROM role_menus WHERE menu_id=?').all(pid).map(r => r.role_id);
  const roles = db.prepare('SELECT role_id, role_code FROM roles').all();
  const rm = db.prepare('INSERT OR IGNORE INTO role_menus (role_id, menu_id) VALUES (?, ?)');
  roles.forEach(({ role_id: roleId, role_code: roleCode }) => {
    const superAdmin = roleCode === 'super_admin';
    const wasGranted = hadParentGrant.includes(roleId);
    if (!superAdmin && !wasGranted) return;
    CHILDREN.forEach((c) => {
      const id = db.prepare('SELECT menu_id FROM menus WHERE menu_code=?').get(c.menu_code).menu_id;
      rm.run(roleId, id);
    });
  });
  db.prepare('DELETE FROM role_menus WHERE menu_id=?').run(pid);
  log('[waybill-submenus] parent grant removed, child grants seeded');
}

if (require.main === module) {
  run(null, (m) => console.log(m));
}
module.exports = { run };
