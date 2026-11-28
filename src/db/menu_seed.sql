-- ============================================================
--  初始化菜单数据（RBAC：唯一维护点）
--  以后新增菜单 / 子菜单：在本文件追加一行（新页面上线把 is_built 改 1），
--  重跑 scripts/migrate_rbac.js（幂等）即可；超级管理员自动获得新菜单权限。
--  约定：parent_id IS NULL = 主菜单（容器，path 为 NULL 除「看板」直达）；
--        group_name 对应前端飞出面板分组标题，不参与授权。
-- ============================================================

-- 主菜单（sort 决定左侧顺序）
-- 出库/入库/库存 已在 2026-11-19 移除：菜单 2(outbound)、3(inbound)、4(inventory)
-- 及其全部子菜单均由 migrateRemoveStockMenus.js 在启动时清理线上存量。
INSERT OR IGNORE INTO menus (menu_id,menu_code,parent_id,menu_name,path,icon,group_name,sort,is_built) VALUES
 (1,'dashboard',NULL,'看板','dashboard','📉',NULL,10,1),
-- 2026-11-19 已移除: (2,'outbound', NULL,'出库',NULL,'📦',NULL,20,1),
-- 2026-11-19 已移除: (3,'inbound',  NULL,'入库',NULL,'📥',NULL,30,1),
-- 2026-11-19 已移除: (4,'inventory',NULL,'库存',NULL,'📊',NULL,40,1),
 (5,'master',   NULL,'基础资料',NULL,'📁',NULL,50,1),
 (6,'work',     NULL,'工时',NULL,'⏱️',NULL,60,1),
 (7,'docs',     NULL,'单据',NULL,'🧾',NULL,70,1),
 -- 2026-11-26 回收站（顶级直达）：所有用户主动删除的数据留档 30 天，可恢复/彻底删除
 (13,'recycle_bin',NULL,'回收站','recycle_bin','🗑️',NULL,100,1),
 -- 2026-11-28 充值记录（顶级直达）：快递充值 + 客户充值（页面内双 Tab）
 --   权限：仅 超级管理员 + 管理员（由 seed.js 全量授权覆盖；业务员默认不授权）
 (14,'recharge',NULL,'充值记录','recharge_records','💰',NULL,95,1);

-- 看板子菜单（2026-11-19：从直达改容器）
INSERT OR IGNORE INTO menus (menu_id,menu_code,parent_id,menu_name,path,icon,group_name,sort,is_built) VALUES
 (101,'dash_wh_summary',1,'工时汇总','dash_wh_summary','📈','看板',10,1),
 (102,'dash_express',   1,'快递分析','dash_express',   '📦','看板',20,0);

-- 2026-11-19 已移除：出库子菜单（menu_id 101-111）
-- 2026-11-19 已移除：入库子菜单（menu_id 201-207）
-- 2026-11-19 已移除：库存子菜单（menu_id 301-303）

-- 基础资料（客户 + 权限）
INSERT OR IGNORE INTO menus (menu_id,menu_code,parent_id,menu_name,path,icon,group_name,sort,is_built) VALUES
 (401,'cust_wh',5,'仓储客户','cust_wh',NULL,'客户',10,1),
 (402,'cust_shared',5,'共享单号','cust_shared',NULL,'客户',20,1),
 (403,'cust_express',5,'快运物流','cust_express',NULL,'客户',30,1),
 (404,'users',5,'用户管理','users',NULL,'权限',40,1),
 (405,'roles',5,'角色权限','roles',NULL,'权限',50,1),
 (406,'logi_quotes',5,'物流报价','logi_quotes',NULL,'物流',10,1),
 -- 407 data_migration 已于 2026-11-24 移除（一次性排序迁移工具，由 migrateRemoveDataMigrationMenu.js 清理线上存量）
 (408,'menu_sort',5,'菜单排序','menu_sort',NULL,'权限',70,1),
  (409,'shops',5,'店铺管理','shops','🏪','店铺',80,1);

-- 工时
INSERT OR IGNORE INTO menus (menu_id,menu_code,parent_id,menu_name,path,icon,group_name,sort,is_built) VALUES
 (501,'wh_lh',6,'龙湖仓工时管理','wh_lh',NULL,'录入',10,1),
 (502,'wh_jx',6,'佳新仓工时管理','wh_jx',NULL,'录入',20,1),
 (503,'wh_sy',6,'速远仓工时管理','wh_sy',NULL,'录入',30,1),
 (504,'wh_ky',6,'开元仓工时管理','wh_ky',NULL,'录入',40,1),
 (505,'analytics',6,'工时汇总','analytics',NULL,'汇总',50,1),
 (507,'wh_return_wh',6,'退货仓工时管理','wh_return_wh',NULL,'录入',60,1);
 -- ★ 2026-11-25：退货仓作为第 5 个仓库加入（507/wh_return_wh，仅退货工时：项目退货整理/单位包裹）。
 --   旧独立菜单 wh_return(506) 已由 migrateRemoveReturnMenu.js 从线上清理，本种子不再包含。

-- 单据
-- ★ 2026-11-22：旧「订单导入」(702) 与「订单查询/数据看板」(703) 已无用，从种子移除；
--   线上存量库由 migrateRemoveOldOrderMenus.js 清理（幂等）。保留「订单导入(新)」oih_import。
INSERT OR IGNORE INTO menus (menu_id,menu_code,parent_id,menu_name,path,icon,group_name,sort,is_built) VALUES
 (701,'smart_quote',   7,'智能测算', 'smart_quote',   '🧮','测算',10,1),
 (705,'transfer_note', 7,'调拨单',   'transfer_note', '🔀','登记',20,1),
 (704,'oih_import',     7,'订单导入(新)','oih_import','📥','导入分析',40,1),
 -- 2026-11-26：顶级直达菜单迁移到单据下作为二级子菜单
 (710,'stocktake',     7,'盘点单（百世WMS）','stocktake','📋','盘点单管理',60,1),
 (715,'stocktake_archive',7,'盘点结果录入','stocktake_archive','📋','盘点单管理',65,1),
 (716,'stocktake_wdt',7,'盘点单（旺店通WMS）','stocktake','📋','盘点单管理',62,1),
 (711,'sima_jd',       7,'西玛京东单', 'sima_jd',       '📦','仓内',70,1),
 (712,'ocean_crab',    7,'海洋演义蟹卡','ocean_crab',    '🦀','仓内',80,1);

-- 日志中心（父级为纯容器，path=NULL 不放行路由；权限只看子菜单 path）
-- 前 5 个子菜单与业务模块一一对应，各页只查 module=对应值；
-- log_all 为跨模块汇总页，保证「其他业务」「历史未知操作」等日志同样可见、不丢数据。
-- menu_code / path 必须与 public/js/tabs.js 的 ERP.PAGE_META、
-- public/js/log-center.js 的 window.ERP_PAGES 键完全一致，否则前端 403。
INSERT OR IGNORE INTO menus (menu_id,menu_code,parent_id,menu_name,path,icon,group_name,sort,is_built) VALUES
 (8,'logs',NULL,'日志中心',NULL,'📜',NULL,80,1);

INSERT OR IGNORE INTO menus (menu_id,menu_code,parent_id,menu_name,path,icon,group_name,sort,is_built) VALUES
 (801,'log_customer', 8,'客户资料日志','log_customer', NULL,'业务日志',10,1),
 (802,'log_workhours',8,'工时管理日志','log_workhours',NULL,'业务日志',20,1),
 (803,'log_logistics',8,'物流报价日志','log_logistics',NULL,'业务日志',30,1),
 (804,'log_smartquote',8,'智能测单日志','log_smartquote',NULL,'业务日志',40,1),
 (805,'log_system',   8,'系统/权限日志','log_system',   NULL,'系统日志',50,1),
 (806,'log_all',      8,'全部日志',    'log_all',      NULL,'汇总',    60,1);

-- 快捷工具（父级为纯容器；子菜单上线前 is_built=0 → 面板置灰提示「功能建设中」）
INSERT OR IGNORE INTO menus (menu_id,menu_code,parent_id,menu_name,path,icon,group_name,sort,is_built) VALUES
 (9,'tools',NULL,'快捷工具',NULL,'🧰',NULL,90,1);

INSERT OR IGNORE INTO menus (menu_id,menu_code,parent_id,menu_name,path,icon,group_name,sort,is_built) VALUES
 (901,'tool_split_no',9,'分列单号',  'tool_split_no',NULL,'工具',10,1),
 (902,'tool_barcode', 9,'条码设计',  'tool_barcode', NULL,'工具',20,1),
 (903,'tool_img2file',9,'图片转文件','tool_img2file',NULL,'工具',30,0);
