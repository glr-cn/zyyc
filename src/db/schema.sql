-- ============================================================
-- 佐雍云仓数据中心 建表 SQL（SQLite）
-- 约定：
--   * 库存余量不落字段，由 inventory_transactions 实时聚合
--   * 所有金额/工时数值在应用层统一 round(,3) 后存储
--   * owner_user_id 用于行级数据隔离（客户/订单/工时）
--   * status / payment_status / direction / reference_type / action
--     使用受控文本值，应用层做枚举校验
-- ============================================================

PRAGMA foreign_keys = ON;

-- 角色表（RBAC 重构：菜单权限数据库配置化；旧「管理员/业务员/查看者」保留为可配置角色）
--   * role_code 为稳定标识（super_admin/admin/operator/viewer/自定义），权限逻辑以它为准
--   * data_scope: all=全部数据 / self=仅本人（行级隔离，替换旧「业务员」硬编码）
--   * is_readonly: 1=只读角色（替换旧「查看者」硬编码）；is_system: 1=内置角色禁删禁改
CREATE TABLE IF NOT EXISTS roles (
  role_id     INTEGER PRIMARY KEY AUTOINCREMENT,
  role_code   TEXT NOT NULL UNIQUE,
  role_name   TEXT NOT NULL UNIQUE,
  description TEXT,
  data_scope  TEXT NOT NULL DEFAULT 'all',
  is_readonly INTEGER NOT NULL DEFAULT 0,
  is_system   INTEGER NOT NULL DEFAULT 0,
  sort        INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  updated_at  TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);

-- 菜单表（严格两级：parent_id IS NULL = 主菜单；否则 = 子菜单）
--   * menu_code 稳定标识，权限配置不依赖自增 id；path = 前端页面 id（hash 路由段）
--   * group_name 仅作飞出面板分组展示，不参与授权；is_built=0 为功能建设中（可预授权）
CREATE TABLE IF NOT EXISTS menus (
  menu_id    INTEGER PRIMARY KEY AUTOINCREMENT,
  menu_code  TEXT NOT NULL UNIQUE,
  parent_id  INTEGER REFERENCES menus(menu_id) ON DELETE CASCADE,
  menu_name  TEXT NOT NULL,
  path       TEXT UNIQUE,
  icon       TEXT,
  group_name TEXT,
  desc       TEXT,
  sort       INTEGER NOT NULL DEFAULT 0,
  is_built   INTEGER NOT NULL DEFAULT 1,
  is_enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);

-- 角色-菜单关联（role_menus）：保存角色被授权的主菜单与子菜单 id
CREATE TABLE IF NOT EXISTS role_menus (
  role_id INTEGER NOT NULL REFERENCES roles(role_id) ON DELETE CASCADE,
  menu_id INTEGER NOT NULL REFERENCES menus(menu_id) ON DELETE CASCADE,
  PRIMARY KEY (role_id, menu_id)
);

-- 用户表
CREATE TABLE IF NOT EXISTS users (
  user_id       INTEGER PRIMARY KEY AUTOINCREMENT,
  username      TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  display_name  TEXT,
  role_id       INTEGER NOT NULL REFERENCES roles(role_id),
  created_at    TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  last_login_at TEXT,  -- 最后登录时间（datetime('now','localtime')；从未登录为 NULL）
  must_change_password INTEGER NOT NULL DEFAULT 0  -- 1=下次登录必须改密（默认密码用户/管理员重置）
);

-- 客户资料（重构：18 个业务字段 + customer_type 分类 + 4 个系统列）
--   * company_name / customer_code 列级 UNIQUE 已移除（见 migrateCustomersRemoveUnique.js），
--     由后端 validate 的 is_deleted=0 过滤管理软删除客户的唯一性
--   * warehouse 为多仓字符串，英文逗号拼接（如 '龙湖仓,佳新仓'），全系统按精确边界匹配:
--     ',' || warehouse || ',' LIKE '%,仓名,%'（替代原 LIKE '%仓名%'，避免子串误命中/空仓漏出）
--   * 索引不写在本文件：旧库未迁移时 CREATE INDEX 会报 no such column，统一由 scripts/rebuild_customers.js 建
CREATE TABLE IF NOT EXISTS customers (
  customer_id        INTEGER PRIMARY KEY AUTOINCREMENT,   -- 系统列：orders.customer_id 外键依赖
  customer_code      TEXT,                                -- ① 货主代码（选填；已去掉 UNIQUE）
  company_name       TEXT NOT NULL,                        -- ② 公司全称（必填；已去掉 UNIQUE）
  short_name         TEXT,                              -- ③ 客户简称
  warehouse          TEXT NOT NULL DEFAULT '',           -- ④ 所在仓库（必填，多仓逗号拼接）
  contact_person     TEXT,                              -- ⑤ 客户联系人
  phone              TEXT,                              -- ⑥ 联系电话
  address            TEXT,                              -- ⑦ 客户地址
  erp_version        TEXT,                              -- ⑧ ERP版本名称
  product_type       TEXT,                              -- ⑨ 产品类型
  ecommerce_platform TEXT,                             -- ⑩ 电商平台
  product_count      INTEGER NOT NULL DEFAULT 0,        -- ⑪ 商品种类数
  payment_account    TEXT,                              -- ⑫ 打款账户
  prepaid_price      REAL NOT NULL DEFAULT 0,           -- ⑬ 预充单价（应用层 round3）
  cutoff_time        TEXT,                              -- ⑭ 截单时间 'HH:mm'
  logistics_control  TEXT,                              -- ⑮ 物流公司控制
  expiry_mgmt        TEXT NOT NULL DEFAULT '否',        -- ⑯ 效期管理 '是'/'否'
  coop_status        TEXT NOT NULL DEFAULT '合作中',     -- ⑰ 合作状态
  remark             TEXT,                              -- ⑱ 备注
  customer_type      TEXT NOT NULL DEFAULT '仓储客户',  -- 分类：仓储客户/共享单号/快运物流
  sort_order         INTEGER NOT NULL DEFAULT 9999,       -- 排序号：前端列表按 ASC 展示；默认 9999 排最后
  default_unit       TEXT NOT NULL DEFAULT '单',            -- 默认单位：发货工时列表客户自动带出（"单"/"箱"/"件"等）；用户可手动改
  owner_user_id      INTEGER REFERENCES users(user_id),  -- 系统列：rbac ownerScope 依赖
  is_deleted         INTEGER NOT NULL DEFAULT 0,        -- 软删除标记：1=已删除（行保留，关联与历史不丢）
  created_at         TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  updated_at         TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);

-- 分仓独立排序配置（每个仓库对同一份客户列表有独立的 sort_order 映射）
-- 查询时 warehouse_sort_config 优先，缺失行回退 customers.sort_order，再缺失回退 9999
CREATE TABLE IF NOT EXISTS warehouse_sort_config (
  warehouse    TEXT NOT NULL,
  customer_id  INTEGER NOT NULL REFERENCES customers(customer_id) ON DELETE CASCADE,
  sort_order   INTEGER NOT NULL DEFAULT 9999,
  updated_at   TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  PRIMARY KEY (warehouse, customer_id)
);

-- 客户资质图片（营业执照等）：一个客户多张，BLOB 存 DB
CREATE TABLE IF NOT EXISTS customer_images (
  image_id    INTEGER PRIMARY KEY AUTOINCREMENT,
  customer_id INTEGER NOT NULL REFERENCES customers(customer_id) ON DELETE CASCADE,
  image_blob  BLOB NOT NULL,
  image_mime  TEXT NOT NULL,
  image_name  TEXT,
  uploaded_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE INDEX IF NOT EXISTS idx_cust_img_customer ON customer_images(customer_id);

-- 导入订单
CREATE TABLE IF NOT EXISTS orders (
  order_id       INTEGER PRIMARY KEY AUTOINCREMENT,
  order_no       TEXT NOT NULL,           -- 订单号
  customer_id    INTEGER NOT NULL REFERENCES customers(customer_id),
  owner_name     TEXT NOT NULL,           -- 货主名称
  ship_quantity  REAL NOT NULL,           -- 发货量
  unit           TEXT NOT NULL,           -- 单位
  order_date     TEXT NOT NULL,           -- 订单日期
  payment_status TEXT NOT NULL DEFAULT '未收',  -- 未收 / 部分 / 已收
  waybill_type   TEXT,                    -- 电子面单类型（快递公司名称，经 express_map 映射）
  owner_user_id  INTEGER REFERENCES users(user_id),
  created_at     TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);

-- 出入库流水（库存台账的唯一数据源）
CREATE TABLE IF NOT EXISTS inventory_transactions (
  transaction_id  INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id        INTEGER REFERENCES orders(order_id),  -- 可空：期初/调整可独立存在
  owner_name      TEXT NOT NULL,          -- 货主名称
  quantity        REAL NOT NULL,          -- 数量（正数）
  direction       TEXT NOT NULL,          -- 入 / 出
  reference_type  TEXT NOT NULL,          -- purchase / sale / initial / adjustment
  business_date   TEXT NOT NULL,          -- 业务日期
  remark          TEXT,
  created_at      TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);

-- 工时记录（深度重构：四大仓库 × 四类工时）
-- 维度：warehouse(龙湖仓/佳新仓/速远仓/开元仓) × work_type(发货/收货/库内/后勤)
CREATE TABLE IF NOT EXISTS work_hours (
  work_id        INTEGER PRIMARY KEY AUTOINCREMENT,
  warehouse      TEXT NOT NULL,                 -- 仓库（龙湖仓/佳新仓/速远仓/开元仓）
  work_type      TEXT NOT NULL,                 -- 工时类型（发货/收货/库内/后勤）
  customer_id    INTEGER,                       -- 客户关联 id（软关联 customers.customer_id；改名后历史名字随之更新）
  customer_name  TEXT,                          -- 客户名称快照（兼容历史纯文本；展示时优先取关联客户的最新名）
  unit           TEXT,                          -- 单位（件/箱/托/公斤）
  date           TEXT NOT NULL,                 -- 日期 YYYY-MM-DD
  ship_orders    REAL,                          -- 发货单量（发货）
  cartons        REAL,                          -- 箱数（收货）
  tons           REAL,                          -- 吨（收货）
  cubic          REAL,                          -- 方（收货）
  pallets        REAL,                          -- 托盘（收货）
  workload       REAL,                          -- 作业量（库内录入；可空，看板库内数量优先取它）
  project        TEXT,                          -- 项目（库内/后勤下拉）
  main_hours     REAL NOT NULL DEFAULT 0,        -- 主工时（小时）
  other_hours    REAL NOT NULL DEFAULT 0,        -- 其他工时（小时）
  shared_hours   REAL NOT NULL DEFAULT 0,        -- 公摊工时（小时；总工时=主+其他+公摊，后续补充公摊数据）
  total_hours    REAL NOT NULL DEFAULT 0,        -- 总工时（派生，入库存储，3 位）
  efficiency     REAL,                          -- 时效（发货:发货单量/主工时；收货:箱数/主工时）
  unit_cost      REAL,                          -- 单均成本（发货:总工时/发货单量）
  doc_cost       REAL,                          -- 单据成本（收货:总工时/箱数）
  remark         TEXT,                          -- 备注
  status         TEXT NOT NULL DEFAULT 'pending',-- 归档状态：pending 待提交/未归档、archived 已归档；历史行默认 pending
  submitter      TEXT,                          -- 提交人（点击「提交」时的登录用户名字快照；未提交为 NULL）
  submit_time    TEXT,                          -- 提交归档时间（datetime('now','localtime')；撤回后清空）
  owner_user_id  INTEGER REFERENCES users(user_id),  -- 行级隔离（沿用阶段5）
  created_at     TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);

CREATE INDEX IF NOT EXISTS idx_wh_type ON work_hours(warehouse, work_type);
CREATE INDEX IF NOT EXISTS idx_wh_date  ON work_hours(date);
CREATE INDEX IF NOT EXISTS idx_wh_cust  ON work_hours(customer_name);

-- 审计日志（日志中心）
--  * 前 8 列为历史列，结构/取值保持不变，旧代码与旧测试继续可用；
--    新增 8 列为日志中心标准字段，写入时「新旧双写」，读走 v_audit_logs 视图。
--  * 旧库缺列时由 src/db/migrateAuditLogs.js 幂等 ADD COLUMN + 回填；
--    本文件仅定义「全新库」的完整结构，绝不在旧库上重建或改列。
--  * 相关索引不在本文件创建（旧库执行会报 no such column），统一由迁移脚本建。
CREATE TABLE IF NOT EXISTS audit_logs (
  log_id         INTEGER PRIMARY KEY AUTOINCREMENT,
  operator       TEXT NOT NULL,           -- 历史列：操作人（username）
  operated_at    TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  table_name     TEXT NOT NULL,
  record_id      TEXT NOT NULL,
  action         TEXT NOT NULL,           -- 历史列：create / update / delete / import
  before_summary TEXT,                    -- 历史列：修改前摘要（JSON 文本）
  after_summary  TEXT,                    -- 历史列：修改后摘要（JSON 文本）
  id             INTEGER,                 -- 标准列：恒等于 log_id（触发器 + 回填保证）
  user_id        INTEGER,                 -- 标准列：操作人 ID（历史无对应用户时为 NULL）
  user_name      TEXT,                    -- 标准列：操作人名称
  module         TEXT NOT NULL DEFAULT '历史未知操作',  -- 标准列：所属业务模块
  target_id      TEXT,                    -- 标准列：被操作的数据 ID
  content        TEXT,                    -- 标准列：{"before":…,"after":…} JSON 对比
  ip_address     TEXT NOT NULL DEFAULT '',
  created_at     TEXT                     -- 标准列：恒等于 operated_at
);

-- 菜单/关联索引（menus/role_menus 建表后才创建，旧库由 migrate_rbac.js 统一处理）
CREATE INDEX IF NOT EXISTS idx_menu_par ON menus(parent_id, sort);
CREATE INDEX IF NOT EXISTS idx_rm_menu  ON role_menus(menu_id);

-- 物流报价表（基础资料 → 物流报价）：维护各快递网点的计费规则
--   * price_rules 存 JSON 文本（应用层 JSON.stringify/parse），结构：
--     [{"min":0,"max":1,"price":2.5}, {"min":1,"max":3,"price":4.0}]
--   * volume_ratio 抛比：体积转重除数整数（6000/8000/12000…）
--   * express_code 为网点唯一编码（如「中通-杭州网点」），UNIQUE 防重
-- 物流报价（基础资料 → 物流报价）：维护各快递网点计费规则
--   * 同一快递编码可按「省/市/区」拆成多行区域报价
--   * price_rules 存阶梯报价 JSON：[{weight, price}]（1-40kg 离散，空重量段不入库）
CREATE TABLE IF NOT EXISTS logistics_quotes (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  network_name  TEXT NOT NULL,                       -- 网点名称
  express_code  TEXT NOT NULL,                       -- 快递编码（同一编码可有多个区域行）
  province      TEXT NOT NULL DEFAULT '',            -- 省（区域匹配维度）
  city          TEXT NOT NULL DEFAULT '',            -- 市
  district      TEXT NOT NULL DEFAULT '',            -- 区/县
  volume_ratio  INTEGER NOT NULL DEFAULT 6000,       -- 抛比
  price_rules   TEXT NOT NULL DEFAULT '[]',          -- 阶梯报价 JSON：[{weight, price}]
  remark        TEXT,                                -- 备注
  created_at    TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  updated_at    TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  UNIQUE (express_code, province, city, district)     -- 唯一键：编码 + 省市区（空串参与区分）
);

-- 调拨单（单据 → 调拨单）：在线表格登记仓内调拨（出库货主/单号 ↔ 入库货主/单号）
--   * filled_by / filled_by_id 记录填写人，行级权限：仅填写人本人 + 超管可改删
--   * 与 src/db/migrateTransferNotes.js 的 TABLE_SQL 保持一致（新库建表、旧库幂等补建）
CREATE TABLE IF NOT EXISTS transfer_notes (
  transfer_id   INTEGER PRIMARY KEY AUTOINCREMENT,
  transfer_date TEXT NOT NULL DEFAULT '',
  out_owner     TEXT NOT NULL DEFAULT '',
  out_no        TEXT NOT NULL DEFAULT '',
  in_owner      TEXT NOT NULL DEFAULT '',
  in_no         TEXT NOT NULL DEFAULT '',
  pieces        TEXT NOT NULL DEFAULT '',  -- 件数（选填）
  filled_by     TEXT NOT NULL DEFAULT '',
  filled_by_id  INTEGER,
  status        TEXT NOT NULL DEFAULT 'pending',  -- 归档状态：pending 未归档 / archived 已归档
  submitter     TEXT,                             -- 归档人快照
  submit_time   TEXT,                             -- 归档时间
  created_at    TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  updated_at    TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);

-- 盘点单（顶级直达主菜单）：分析后的盘点数据归档快照
--   * rows_json 存清洗分析后的行数据 JSON 数组；货主名称/类型筛选/每页行数为打印参数快照
--   * 与 src/db/migrateStocktakes.js 的 TABLE_SQL 保持一致（新库建表、旧库幂等补建）
CREATE TABLE IF NOT EXISTS stocktake_archives (
  archive_id     INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_name     TEXT NOT NULL DEFAULT '',
  type_filter    TEXT NOT NULL DEFAULT '',
  stocktake_mode TEXT NOT NULL DEFAULT 'location', -- 盘点方式：location=库位盘点 / goods=货品盘点
  source         TEXT NOT NULL DEFAULT 'bests',    -- 数据来源：bests=百世WMS / wdt=旺店通WMS（v200 起）
  rows_per_page  INTEGER NOT NULL DEFAULT 20,
  total_count    INTEGER NOT NULL DEFAULT 0,
  rows_json      TEXT NOT NULL DEFAULT '[]',
  archive_name   TEXT NOT NULL DEFAULT '',
  batch_no       TEXT NOT NULL DEFAULT '',    -- 归档时的打印批次号（PD+日期+序号）
  printed_at     TEXT NOT NULL DEFAULT '',
  remark         TEXT NOT NULL DEFAULT '',      -- 归档记录备注（用户在归档列表点击「备注」填写）
  remark_by      TEXT NOT NULL DEFAULT '',      -- 最后修改备注的人
  remark_time    TEXT NOT NULL DEFAULT '',      -- 最后修改备注时间
  created_by     TEXT NOT NULL DEFAULT '',
  created_by_id  INTEGER,
  created_at     TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);

-- 盘点打印批次：每次点击打印生成一条（PD+日期+序号），不做内容去重；
-- 录入时同一行只归属到最后打印它的批次（见 stocktakeEntry.assignRowsToLastBatch）
CREATE TABLE IF NOT EXISTS stocktake_print_batches (
  batch_id       INTEGER PRIMARY KEY AUTOINCREMENT,
  batch_no       TEXT NOT NULL,
  owner_name     TEXT NOT NULL DEFAULT '',
  content_hash   TEXT NOT NULL DEFAULT '',
  rows_json      TEXT NOT NULL DEFAULT '[]',
  rows_per_page  INTEGER NOT NULL DEFAULT 20,
  archive_id     INTEGER,
  print_time     TEXT NOT NULL DEFAULT '',
  created_by     TEXT NOT NULL DEFAULT '',
  created_by_id  INTEGER,
  created_at     TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE INDEX IF NOT EXISTS idx_stk_batch_hash ON stocktake_print_batches(content_hash);

-- 盘点报告：录入盘点提交后生成（含实盘数/差异），可反复查看/导出
CREATE TABLE IF NOT EXISTS stocktake_reports (
  report_id      INTEGER PRIMARY KEY AUTOINCREMENT,
  archive_id     INTEGER NOT NULL,
  report_name    TEXT NOT NULL DEFAULT '',
  rows_json      TEXT NOT NULL DEFAULT '[]',
  submitted_batches TEXT NOT NULL DEFAULT '[]',  -- 已提交批次 key 列表：'all'/批次id/'unprinted'
  created_by     TEXT NOT NULL DEFAULT '',
  created_by_id  INTEGER,
  created_at     TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);

-- 应用级键值配置（存储智能测单等模块的系统级配置，如测算起步重量 / 面单类型白名单）
--   * key 唯一；value 存 JSON 文本，由业务层 JSON.stringify/parse
CREATE TABLE IF NOT EXISTS app_settings (
  key         TEXT PRIMARY KEY,
  value       TEXT NOT NULL,
  updated_at  TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);

-- 智能测单：历史测算批次（每次 Excel 上传生成一个批次，便于回溯）
CREATE TABLE IF NOT EXISTS smart_quote_batches (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  batch_name   TEXT NOT NULL,                        -- 批次名称（默认 文件名 + 时间，或用户命名）
  source_type  TEXT NOT NULL DEFAULT 'excel',        -- excel / manual
  file_name    TEXT,                                 -- 上传文件名
  total_count  INTEGER NOT NULL DEFAULT 0,           -- 本批次明细行数
  operator     TEXT NOT NULL,                        -- 上传人 username
  created_at   TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);

-- 智能测单：历史测算明细（每个批次下的每行测算结果）
CREATE TABLE IF NOT EXISTS smart_quote_records (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  batch_id          INTEGER NOT NULL REFERENCES smart_quote_batches(id) ON DELETE CASCADE,
  so_no             TEXT,                            -- SO 单号
  owner_name        TEXT,                            -- 货主名称
  waybill_type      TEXT,                            -- 电子面单类型
  province          TEXT,                            -- 省份
  city              TEXT,                            -- 城市
  district          TEXT NOT NULL DEFAULT '',        -- 县区（区/县，区→市→省降级匹配维度）
  estimated_weight  REAL NOT NULL DEFAULT 0,         -- 预估重量(kg)
  total_volume      REAL NOT NULL DEFAULT 0,         -- 总体积(立方米)
  volumetric_weight REAL NOT NULL DEFAULT 0,         -- 抛比重量
  billing_weight    REAL NOT NULL DEFAULT 0,         -- 计费重量
  recommended_code  TEXT,                            -- 推荐快递编码
  recommended_price REAL NOT NULL DEFAULT 0,         -- 推荐总价
  created_at        TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);

CREATE INDEX IF NOT EXISTS idx_sqr_batch ON smart_quote_records(batch_id);
CREATE INDEX IF NOT EXISTS idx_sqr_so    ON smart_quote_records(so_no);

-- 偏远地区设置：以快递公司为维度的大偏远 / 小偏远 / 正常区域
--   * city/district 为空串表示「全省 / 全市」
--   * 同一快递公司下，同一区域只能属于一个分类（服务层校验）
CREATE TABLE IF NOT EXISTS express_region_rules (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  carrier      TEXT NOT NULL,
  region_class TEXT NOT NULL CHECK(region_class IN ('大偏远','小偏远','正常')),
  province     TEXT NOT NULL,
  city         TEXT NOT NULL DEFAULT '',
  district     TEXT NOT NULL DEFAULT '',
  created_at   TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  UNIQUE (carrier, region_class, province, city, district)
);

CREATE INDEX IF NOT EXISTS idx_express_region_carrier ON express_region_rules(carrier, region_class);

-- ============================================================
-- 独立「订单导入」模块（order_import_hub）
-- ------------------------------------------------------------
-- 设计约束（用户需求 2026-11-21）：本模块数据与系统其他业务表**完全无关联**，
-- 仅用于「导入 + 对这批数据的分析」，不写 orders / customers / work_hours。
-- 一个工作簿可含多个平台 Sheet，导入后按 Sheet 分流到同一张统一表。
-- region_class 在导入时按申通偏远规则算好（大偏远/小偏远/正常/其他），
-- 查询看板直接读列，保证大数据量下仍然快。
-- ============================================================
CREATE TABLE IF NOT EXISTS oih_batches (
  batch_id      INTEGER PRIMARY KEY AUTOINCREMENT,
  file_name     TEXT,
  platform_count INTEGER NOT NULL DEFAULT 0,
  total_rows    INTEGER NOT NULL DEFAULT 0,
  inserted_rows INTEGER NOT NULL DEFAULT 0,
  skipped_rows  INTEGER NOT NULL DEFAULT 0,
  failed_rows   INTEGER NOT NULL DEFAULT 0,
  status        TEXT NOT NULL DEFAULT 'processing',  -- processing / done / failed
  message       TEXT,
  operator      TEXT,
  created_at    TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  finished_at   TEXT
);

CREATE TABLE IF NOT EXISTS oih_rows (
  row_id          INTEGER PRIMARY KEY AUTOINCREMENT,
  batch_id        INTEGER NOT NULL,
  platform        TEXT,                       -- 来源平台（按 Sheet 分流）
  sheet_name      TEXT,                       -- 原始 Sheet 名
  waybill_no      TEXT,                       -- 快递单号（查询主键）
  owner_name      TEXT,                       -- 货主
  shop_name       TEXT,                       -- 店铺 / 渠道
  express_company TEXT,                       -- 快递公司（原值）
  carrier         TEXT,                       -- 规范化快递公司（申通快递等）
  is_shentong     INTEGER NOT NULL DEFAULT 0, -- 是否申通（分析范围默认只看申通）
  order_date      TEXT,                       -- YYYY-MM-DD
  to_province     TEXT,
  to_city         TEXT,
  to_district     TEXT,
  region_class    TEXT NOT NULL DEFAULT '其他', -- 大偏远/小偏远/正常/其他
  quantity        REAL NOT NULL DEFAULT 1,
  receiver_name   TEXT,
  receiver_address TEXT,
  raw_json        TEXT,                       -- 原始行快照（JSON，截断长文本）
  created_at      TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE INDEX IF NOT EXISTS idx_oih_waybill  ON oih_rows(waybill_no);
CREATE INDEX IF NOT EXISTS idx_oih_batch    ON oih_rows(batch_id);
CREATE INDEX IF NOT EXISTS idx_oih_region   ON oih_rows(is_shentong, region_class, order_date);
CREATE INDEX IF NOT EXISTS idx_oih_platform ON oih_rows(platform);
CREATE INDEX IF NOT EXISTS idx_oih_owner    ON oih_rows(owner_name);
-- ★ 230万行大数据优化（2026-11-21）：地区看板聚合走覆盖索引，避免全表扫描
--   实测：by_province 聚合 3412ms → 107ms（本地库），FaaS 慢盘上提升更明显
CREATE INDEX IF NOT EXISTS idx_oih_st_date       ON oih_rows(is_shentong, order_date);
CREATE INDEX IF NOT EXISTS idx_oih_st_region_prov ON oih_rows(is_shentong, region_class, to_province);

-- ★ 地区分析结果缓存（FaaS 多实例共享）：230万行实时聚合在 FaaS 慢盘上要 29 秒甚至 504 超时，
--   而地区数据在两次导入之间不变。缓存命中直接返回，导入/删除数据时清空。
CREATE TABLE IF NOT EXISTS oih_dash_cache (
  cache_key TEXT PRIMARY KEY,
  data      TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);

-- 导入异常明细：记录每条「跳过/失败」的行及原因，供用户查看/下载（用户 2026-11-21 需求）
--   reason_type: duplicate(批次内重复) / empty(单号与货主均为空) / write_error(写入异常)
--   raw_json: 原始行快照（截断），用于还原该行为什么不合格
CREATE TABLE IF NOT EXISTS oih_rejects (
  reject_id   INTEGER PRIMARY KEY AUTOINCREMENT,
  batch_id    INTEGER NOT NULL,
  platform    TEXT,
  sheet_name  TEXT,
  excel_row   INTEGER,          -- Excel 中的行号（表头为第1行）
  reason_type TEXT NOT NULL,
  reason      TEXT NOT NULL,    -- 中文可读原因
  waybill_no  TEXT,
  owner_name  TEXT,
  raw_json    TEXT,
  created_at  TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE INDEX IF NOT EXISTS idx_oih_rejects_batch ON oih_rejects(batch_id, reason_type);

-- 分批流式导入去重表：跨批共享（落 DB，不依赖进程内存，适配 FaaS 多实例/重启）
CREATE TABLE IF NOT EXISTS oih_dedup (
  batch_id   INTEGER NOT NULL,
  dedup_key  TEXT NOT NULL,
  sheet_name TEXT,
  excel_row  INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  PRIMARY KEY (batch_id, dedup_key)
);

-- 大文件分片上传暂存（线上网关限制单请求体大小，33MB 文件需切片上传后再合并）
-- 用 DB BLOB 而非本地文件：多实例部署时各请求可能落到不同实例，DB 是唯一共享存储。
CREATE TABLE IF NOT EXISTS oih_upload_chunks (
  upload_id  TEXT NOT NULL,
  idx        INTEGER NOT NULL,
  data       BLOB NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  PRIMARY KEY (upload_id, idx)
);
CREATE TABLE IF NOT EXISTS oih_upload_sessions (
  upload_id    TEXT PRIMARY KEY,
  file_name    TEXT NOT NULL,
  file_size    INTEGER NOT NULL DEFAULT 0,
  total_chunks INTEGER NOT NULL DEFAULT 0,
  received     INTEGER NOT NULL DEFAULT 0,
  status       TEXT NOT NULL DEFAULT 'uploading',  -- uploading / merging / done / failed
  created_at   TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);

-- ============================================================
-- 回收站（2026-11-26）：用户主动删除的数据统一在此留档，30 天后自动清理
-- ------------------------------------------------------------
--  * 只存「删除瞬间的整行快照」（payload JSON），不建立指向原表的外键——
--    原表行被物理删除后仍需能完整恢复；恢复时按 payload.tables 顺序 INSERT。
--  * payload 结构：{ tables: [{ table, pk, rows: [原始行对象...] }], extras: {...} }
--    tables 按「恢复时的插入顺序」存放（父表在前、子表在后），与删除顺序相反。
--  * soft 模式（如客户资料 is_deleted=1）：payload 可为空对象，恢复时按
--    meta.softUpdate 描述的 UPDATE 语句把标记改回，绝不 INSERT 重插。
--  * 过期清理：deleted_at 超过 30 天（expires_at < now）的行会被 purge/定时删除。
-- ============================================================
CREATE TABLE IF NOT EXISTS recycle_bin (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  module          TEXT NOT NULL DEFAULT '',        -- 业务模块名（展示用，如『客户资料』）
  table_name      TEXT NOT NULL DEFAULT '',        -- 主表名（列表筛选用）
  record_id       TEXT NOT NULL DEFAULT '',        -- 主记录 id（多表用逗号拼接）
  label           TEXT NOT NULL DEFAULT '',        -- 列表展示名（公司名/单号/编码等）
  payload         TEXT NOT NULL DEFAULT '{}',      -- 删除快照 JSON（见上文结构）
  delete_mode     TEXT NOT NULL DEFAULT 'insert',  -- insert=物理删除后重插 / soft=软标记还原
  deleted_by      INTEGER,                        -- 删除人 user_id
  deleted_by_name TEXT NOT NULL DEFAULT '',        -- 删除人名字快照
  deleted_at      TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  expires_at      TEXT NOT NULL,                   -- 过期时间 = restored_at/deleted_at + 30 天（恢复后顺延）
  restored_at     TEXT,                           -- 恢复时间（NULL=未恢复）
  meta            TEXT NOT NULL DEFAULT '{}'       -- 额外元数据 JSON（softUpdate / note 等）
);
CREATE INDEX IF NOT EXISTS idx_recycle_expires ON recycle_bin(expires_at);
CREATE INDEX IF NOT EXISTS idx_recycle_deleted_at ON recycle_bin(deleted_at);
CREATE INDEX IF NOT EXISTS idx_recycle_deleted_by ON recycle_bin(deleted_by);
CREATE INDEX IF NOT EXISTS idx_recycle_table ON recycle_bin(table_name, record_id);

-- ============================================================
-- 充值记录（顶级直达主菜单）：快递充值 + 客户充值
--  ------------------------------------------------------------
--  ★ 快照原则：充值/领用记录一经录入，金额、单价、折算单号数为快照，
--    后续单价变更绝不回溯修改历史记录。单价变更另存 *_price_history，
--    变更只对「变更后新录入」的记录生效（实时生效，自动记操作人与时间）。
--  ★ 库存统计不存冗余值：按 customer_id + carrier 实时聚合
--    SUM(折算单号) - SUM(领用数量)（见 routes/recharge.js /stock）。
--  ★ 图片存 BLOB（与业务数据同库，随备份/恢复自动带走）。
-- ============================================================
CREATE TABLE IF NOT EXISTS rc_express_companies (
  company_id    INTEGER PRIMARY KEY AUTOINCREMENT,
  company_name  TEXT NOT NULL,                       -- 快递公司名称（唯一，应用层校验软删除后唯一）
  current_price REAL NOT NULL DEFAULT 0,             -- 当前充值单价（>0；应用层 round 4）
  remark        TEXT NOT NULL DEFAULT '',
  is_deleted    INTEGER NOT NULL DEFAULT 0,
  created_at    TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  updated_at    TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);

CREATE TABLE IF NOT EXISTS rc_express_price_history (
  history_id    INTEGER PRIMARY KEY AUTOINCREMENT,
  company_id    INTEGER NOT NULL REFERENCES rc_express_companies(company_id),
  old_price     REAL NOT NULL DEFAULT 0,
  new_price     REAL NOT NULL,
  effective_at  TEXT NOT NULL DEFAULT (datetime('now','localtime')), -- 生效时间（实时）
  operator      TEXT NOT NULL DEFAULT '',             -- 操作人显示名快照
  created_at    TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE INDEX IF NOT EXISTS idx_rc_exp_ph_company ON rc_express_price_history(company_id, effective_at);

CREATE TABLE IF NOT EXISTS rc_customer_carriers (
  link_id       INTEGER PRIMARY KEY AUTOINCREMENT,
  customer_id   INTEGER NOT NULL REFERENCES customers(customer_id), -- 复用客户资料
  customer_name TEXT NOT NULL DEFAULT '',              -- 客户名称快照（展示用，关联后仍保留）
  carrier       TEXT NOT NULL DEFAULT '',              -- 快递名称（同一客户下不同快递独立单价）
  current_price REAL NOT NULL DEFAULT 0,               -- 该客户+快递的当前充值单价
  remark        TEXT NOT NULL DEFAULT '',
  is_deleted    INTEGER NOT NULL DEFAULT 0,
  created_at    TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  updated_at    TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  UNIQUE (customer_id, carrier)
);

CREATE TABLE IF NOT EXISTS rc_customer_price_history (
  history_id    INTEGER PRIMARY KEY AUTOINCREMENT,
  link_id       INTEGER NOT NULL REFERENCES rc_customer_carriers(link_id),
  old_price     REAL NOT NULL DEFAULT 0,
  new_price     REAL NOT NULL,
  effective_at  TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  operator      TEXT NOT NULL DEFAULT '',
  created_at    TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE INDEX IF NOT EXISTS idx_rc_cust_ph_link ON rc_customer_price_history(link_id, effective_at);

-- 充值记录（快递/客户共用一张表：scope=express/customer）
-- 单价/折算单号为快照：保存后不可改（编辑仅允许金额/备注/截图；金额变化时按原快照单价重算折算）。
CREATE TABLE IF NOT EXISTS rc_recharge_records (
  record_id     INTEGER PRIMARY KEY AUTOINCREMENT,
  scope         TEXT NOT NULL CHECK(scope IN ('express','customer')),
  company_id    INTEGER,                              -- scope=express：快递公司档案 id
  customer_id   INTEGER,                              -- scope=customer：客户资料 id（express 旧数据兼容，新数据恒 NULL）
  shop_id       INTEGER,                              -- scope=express：店铺 id（rc_shops；旧数据回填历史迁移店铺）
  link_id       INTEGER,                              -- scope=customer：客户+快递关系 id
  carrier       TEXT NOT NULL DEFAULT '',              -- 快递名称快照（两个 scope 都存，便于筛选）
  company_name  TEXT NOT NULL DEFAULT '',              -- 快递公司/客户名称快照（展示用）
  customer_name TEXT NOT NULL DEFAULT '',              -- 客户名称快照（scope=customer）
  amount        REAL NOT NULL,                         -- 充值金额（快照；可人工修正）
  unit_price    REAL NOT NULL,                         -- 单价快照（录入时取当前单价；录入后锁定不可改）
  waybill_count INTEGER NOT NULL,                      -- 折算单号数快照 = floor(amount / unit_price)
  recharge_time TEXT NOT NULL DEFAULT '',              -- 充值时间 YYYY-MM-DD HH:mm（精确到分钟）
  image_blob    BLOB,                                  -- 打款截图（原图二进制）
  image_mime    TEXT,                                  -- image/jpeg、image/png 等
  image_name    TEXT NOT NULL DEFAULT '',              -- 原始文件名
  remark        TEXT NOT NULL DEFAULT '',
  batch_id      TEXT NOT NULL DEFAULT '',       -- 批次号（同一次「确认添加」多行共用；历史行='rec_'||record_id 每条自成一批）
  created_by    TEXT NOT NULL DEFAULT '',
  created_by_id INTEGER,
  is_deleted    INTEGER NOT NULL DEFAULT 0,     -- 软删除：1=已删除（进回收站，可恢复）
  deleted_at    TEXT,
  created_at    TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  updated_at    TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE INDEX IF NOT EXISTS idx_rc_rec_scope_time ON rc_recharge_records(scope, recharge_time);
CREATE INDEX IF NOT EXISTS idx_rc_rec_company ON rc_recharge_records(company_id);
CREATE INDEX IF NOT EXISTS idx_rc_rec_link ON rc_recharge_records(link_id);
CREATE INDEX IF NOT EXISTS idx_rc_rec_customer ON rc_recharge_records(customer_id);
-- ★ idx_rc_rec_batch 与 idx_rc_rec_shop 均不写在本文件顶层：老库 rc_recharge_records
--   可能缺 shop_id / batch_id 列，顶层 exec 会崩进程（2026-11-29 发布事故教训）；
--   两个索引均由 migrateRecharge.js 在补列后守卫创建。

-- 面单领用记录（客户+快递维度；记录一经录入不可改单价，领用数量为事实快照）
CREATE TABLE IF NOT EXISTS rc_label_issues (
  issue_id      INTEGER PRIMARY KEY AUTOINCREMENT,
  customer_id   INTEGER NOT NULL REFERENCES customers(customer_id),
  link_id       INTEGER NOT NULL REFERENCES rc_customer_carriers(link_id),
  customer_name TEXT NOT NULL DEFAULT '',
  carrier       TEXT NOT NULL DEFAULT '',
  quantity      INTEGER NOT NULL,                      -- 领用单号数量（正整数）
  issue_time    TEXT NOT NULL DEFAULT '',              -- 领用时间 YYYY-MM-DD HH:mm
  issued_by     TEXT NOT NULL DEFAULT '',              -- 领用人（手动输入，必填）
  remark        TEXT NOT NULL DEFAULT '',
  created_by    TEXT NOT NULL DEFAULT '',
  created_by_id INTEGER,
  is_deleted    INTEGER NOT NULL DEFAULT 0,           -- 软删除：1=已删除（进回收站，可恢复）
  deleted_at    TEXT,
  created_at    TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  updated_at    TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE INDEX IF NOT EXISTS idx_rc_issue_link ON rc_label_issues(link_id);
CREATE INDEX IF NOT EXISTS idx_rc_issue_time ON rc_label_issues(issue_time);
-- 按月对账：客户+快递分组 + 时间范围聚合（CASE WHEN 单次扫描）
CREATE INDEX IF NOT EXISTS idx_rc_rec_link_time ON rc_recharge_records(link_id, recharge_time);
CREATE INDEX IF NOT EXISTS idx_rc_issue_link_time ON rc_label_issues(link_id, issue_time);

-- 充值账号（全局维护卡片；点击复制账号文本）
CREATE TABLE IF NOT EXISTS rc_recharge_accounts (
  account_id   INTEGER PRIMARY KEY AUTOINCREMENT,
  account_name TEXT NOT NULL DEFAULT '',
  account_no   TEXT NOT NULL DEFAULT '',
  bank_name    TEXT NOT NULL DEFAULT '',
  remark       TEXT NOT NULL DEFAULT '',
  sort         INTEGER NOT NULL DEFAULT 0,
  created_at   TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  updated_at   TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);

-- ★ 平台表 / 店铺表（2026-11-29 重构）：充值记录独立账本，与系统客户资料彻底解耦
CREATE TABLE IF NOT EXISTS rc_platforms (
  platform_id   INTEGER PRIMARY KEY AUTOINCREMENT,
  platform_name TEXT NOT NULL,
  sort          INTEGER NOT NULL DEFAULT 0,
  is_deleted    INTEGER NOT NULL DEFAULT 0,
  created_at    TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE TABLE IF NOT EXISTS rc_shops (
  shop_id     INTEGER PRIMARY KEY AUTOINCREMENT,
  platform_id INTEGER NOT NULL REFERENCES rc_platforms(platform_id),
  shop_name   TEXT NOT NULL,
  is_deleted  INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE INDEX IF NOT EXISTS idx_rc_shops_platform ON rc_shops(platform_id);

-- ★ 快递公司×店铺绑定关系（2026-11-29 重构为 shop_id）：只有绑定过的店铺才能在快递充值录入时选择
CREATE TABLE IF NOT EXISTS rc_company_shops (
  company_id INTEGER NOT NULL REFERENCES rc_express_companies(company_id),
  shop_id    INTEGER NOT NULL REFERENCES rc_shops(shop_id),
  created_at  TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  PRIMARY KEY (company_id, shop_id)
);
-- ★ idx_rc_cs_shop 不写在本文件：老库 rc_company_shops 是 customer_id 旧结构，无 shop_id 列
--   （2026-11-29 发布事故根因）；由 migrateRecharge.js 重建分支守卫创建。

-- ★ 2026-11-28 第二批性能优化索引（幂等；schema.sql 启动时同步执行，老库自动生效）
-- 订单导入查重按 order_no 分批 IN 查询；地区级联下拉 DISTINCT 走 (to_province,to_city,to_district) 有序扫描
-- 注：索引语句在 src/db/index.js 中以列存在性守卫执行，兼容旧版精简测试夹具库（缺列自动跳过）

