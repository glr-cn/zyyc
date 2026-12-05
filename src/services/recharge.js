// ============================================================
//  充值记录业务服务层（纯业务计算 / 校验 / 数据访问）
//  ------------------------------------------------------------
//  路由层只负责：取 req 参数 → 调本服务 → res.json / writeLog。
//  本文件集中所有折算、校验、库存聚合等可测试逻辑。
//
//  铁律（与 routes/recharge.js 保持一致）：
//   - 快照：amount / unit_price / waybill_count 录入后锁定；
//     口径：操作员录「充值单号数」，总金额 = 单号 × 单价 后端反算（round2）；
//     编辑单号数时按原快照单价反算金额（会改变库存，前端需二次确认）。
//   - 单价变更实时生效，只影响变更后新录入的记录，历史不重算。
//   - 充值/领用记录软删除（is_deleted=1），由路由接入回收站。
//   - 库存按 link_id 实时聚合，且排除软删行；不存冗余字段。
//   - 超额领用拦截：qty > remaining 时抛错（路由映射为 400）。
// ============================================================
'use strict';
const { escLike } = require('../utils/likeEscape');
const { isValidYMD } = require('../utils/date');

const TABLE_COMPANY = 'rc_express_companies';
const TABLE_EXP_PH = 'rc_express_price_history';
const TABLE_LINK = 'rc_customer_carriers';
const TABLE_CUST_PH = 'rc_customer_price_history';
const TABLE_RECORD = 'rc_recharge_records';
const TABLE_ISSUE = 'rc_label_issues';
const TABLE_PLATFORMS = 'rc_platforms';
const TABLE_SHOPS = 'rc_shops';

// ---------- 工具（纯函数） ----------
function clean(v) { return v == null ? '' : String(v).trim(); }
function operatorName(req) {
  return clean(req && req.user && req.user.display_name) || clean(req && req.user && req.user.username) || '未知用户';
}
function round4(x) {
  const n = Number(x);
  return isFinite(n) ? Math.round((Math.abs(n) + Number.EPSILON) * 10000) / 10000 * Math.sign(n || 1) : 0;
}
function round2(x) {
  const n = Number(x);
  return isFinite(n) ? Math.round((Math.abs(n) + Number.EPSILON) * 100) / 100 * Math.sign(n || 1) : 0;
}
function parsePositive(v, field) {
  const n = Number(v);
  if (!isFinite(n) || n <= 0) throw new Error(field + '必须大于 0');
  return n;
}
function parseAmount(v) {
  const n = Number(v);
  if (!isFinite(n) || n <= 0) throw new Error('充值金额必须大于 0');
  return round2(n);
}
function parseTime(v) {
  // ★ m05748 终极兜底：后端统一归一化 —— 斜杠→连字符、T→空格（防范旧客户端/兼容性脏值）
  const s = clean(v).replace(/\//g, '-').replace('T', ' ').trim();
  if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(s)) throw new Error('时间格式应为 YYYY-MM-DD HH:mm');
  if (!isValidYMD(s.slice(0, 10))) throw new Error('时间格式应为 YYYY-MM-DD HH:mm');
  const hh = Number(s.slice(11, 13));
  const mm = Number(s.slice(14, 16));
  if (!(hh >= 0 && hh <= 23) || !(mm >= 0 && mm <= 59)) throw new Error('时间格式应为 YYYY-MM-DD HH:mm');
  return s.replace('T', ' ');
}
function floorCount(amount, price) { return Math.floor(amount / price); }
function validImage(buf) {
  if (!buf || buf.length < 8) return null;
  const sig = buf.slice(0, 8).toString('hex');
  if (sig.startsWith('ffd8ff')) return 'image/jpeg';
  if (sig.startsWith('89504e470d0a1a0a')) return 'image/png';
  if (sig.startsWith('474946383761') || sig.startsWith('474946383961')) return 'image/gif';
  if (sig.startsWith('52494646') && buf.slice(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  if (buf.slice(0, 2).toString('hex') === '424d') return 'image/bmp';
  return null;
}
function parsePagination(query, opts) {
  const q = query || {};
  const max = (opts && opts.maxPageSize) || 200;
  const page = Math.max(1, parseInt(q.page, 10) || 1);
  const pageSize = Math.min(max, Math.max(1, parseInt(q.pageSize, 10) || 20));
  return { page, pageSize, offset: (page - 1) * pageSize };
}
function extractImage(file) {
  if (!file) return { blob: null, mime: null, name: '' };
  const mime = validImage(file.buffer);
  if (!mime) throw new Error('图片格式不支持，请上传 JPG/PNG/GIF/WEBP/BMP');
  return { blob: file.buffer, mime, name: clean(file.originalname).slice(0, 255) };
}

// ---------- 主体解析（单价来源） ----------
// ★ 客户充值仅共享单号（link_id）。原常规仓共享额度池 pool=1 入口已废弃。
//   POOL_CARRIER 仅保留用于历史虚拟行查询排除，不再创建新链接。
const POOL_CARRIER = '共享额度';

function resolveScopeRefs(db, body, scope) {
  if (scope === 'express') {
    const companyId = Number(body.company_id);
    const company = db.prepare(`SELECT * FROM ${TABLE_COMPANY} WHERE company_id=? AND is_deleted=0`).get(companyId);
    if (!company) throw new Error('快递公司不存在或已停用');
    // ★ 店铺维度（2026-11-29 重构为独立 rc_shops，与系统客户资料彻底解耦）：
    //   body.shop_id 必须存在且已绑定到该公司；customer_name 列存「平台-店铺名」快照防改名回溯。
    //   link_id 恒为 NULL，库存聚合（WHERE scope='customer' AND link_id=…）天然排除本 scope。
    // ★ m06303 业务红线（严格模式）：先绑店才能录入——shop_id 缺省/null/空白一律拒绝，
    //   堵死"直接 API 调用绕过前端、创建未指定店铺记录"的漏洞。
    //   历史未指定记录（shop_id IS NULL）仍可查询/导出，不受影响（本函数只用于新建）。
    const rawShop = clean(body.shop_id);
    if (rawShop === '') throw new Error('请选择店铺：该快递公司需先绑定店铺才能充值');
    const shopId = Number(rawShop);
    if (!Number.isInteger(shopId) || shopId <= 0) throw new Error('请选择有效的店铺');
    const shop = db.prepare(`SELECT s.shop_id, s.shop_name, p.platform_name
      FROM ${TABLE_SHOPS} s JOIN ${TABLE_PLATFORMS} p ON p.platform_id = s.platform_id
      WHERE s.shop_id=? AND s.is_deleted=0 AND p.is_deleted=0`).get(shopId);
    if (!shop) throw new Error('店铺不存在或已删除');
    // ★ 绑定硬校验：只有已绑定到该快递公司的店铺才能录入（防绕过前端脏写）
    const bound = db.prepare('SELECT 1 FROM rc_company_shops WHERE company_id=? AND shop_id=?').get(companyId, shopId);
    if (!bound) throw new Error('店铺「' + shop.platform_name + '-' + shop.shop_name + '」未绑定到快递公司「' + company.company_name + '」，请先在快递公司维护中绑定');
    const shopName = shop.platform_name + '-' + shop.shop_name;
    return {
      company_id: companyId, shop_id: shopId, customer_id: null, link_id: null,
      carrier: company.company_name, company_name: company.company_name, customer_name: shopName,
      price: company.current_price,
    };
  }
  // ★ 仅共享单号：必须指定 link_id，pool=1 已废弃
  if (clean(body.pool) === '1') throw new Error('共享额度充值入口已停用，客户充值仅支持共享单号（按客户快递录入）');
  const linkId = Number(body.link_id);
  if (!linkId) throw new Error('请选择客户快递');
  const link = db.prepare(`SELECT * FROM ${TABLE_LINK} WHERE link_id=? AND is_deleted=0`).get(linkId);
  if (!link) throw new Error('客户快递配置不存在或已停用');
  return {
    // ★ m06004：必须显式返回 shop_id:null —— 缺此字段会让 INSERT 第4个参数(shop_id)为 undefined，
    //   native node:sqlite 绑定 undefined 直接抛 "Provided value cannot be bound to SQLite parameter 4"。
    //   （express 分支在 :131 已显式返回 shop_id，customer 分支此前遗漏）
    company_id: null, customer_id: link.customer_id, shop_id: null, link_id: link.link_id,
    carrier: link.carrier, company_name: link.customer_name, customer_name: link.customer_name,
    price: link.current_price,
  };
}

// ---------- 快递公司档案 ----------
function listCompanies(db, query) {
  const q = clean(query.q);
  const includeDeleted = query.includeDeleted === '1';
  const where = [];
  const params = [];
  if (!includeDeleted) where.push('is_deleted=0');
  if (q) { where.push('company_name LIKE ? ESCAPE char(92)'); params.push('%' + escLike(q) + '%'); }
  const sql = where.length ? 'WHERE ' + where.join(' AND ') : '';
  const rows = db.prepare(`SELECT * FROM ${TABLE_COMPANY} ${sql} ORDER BY company_id DESC`).all(...params);
  const cH = db.prepare(`SELECT COUNT(*) c FROM ${TABLE_EXP_PH} WHERE company_id=?`);
  // ★ 绑定店铺（2026-11-29）：每公司附 shop_ids 数组 + shop_count（维护弹窗与录入卡共用）
  const cS = db.prepare(`SELECT shop_id FROM rc_company_shops WHERE company_id=? ORDER BY shop_id`);
  return {
    data: rows.map((r) => {
      const shopIds = cS.all(r.company_id).map((x) => x.shop_id);
      return { ...r, shop_ids: shopIds, shop_count: shopIds.length, price_history_count: cH.get(r.company_id).c };
    }),
    total: rows.length,
  };
}

// ★ 校验并规范 shop_ids：去重、转数字、过滤 0/NaN，校验店铺存在且未删除
function sanitizeShopIds(db, rawIds) {
  const ids = Array.from(new Set((Array.isArray(rawIds) ? rawIds : [])
    .map((x) => Number(x)).filter((x) => Number.isInteger(x) && x > 0)));
  if (!ids.length) return [];
  const chk = db.prepare(`SELECT 1 FROM ${TABLE_SHOPS} WHERE shop_id=? AND is_deleted=0`);
  for (const id of ids) {
    if (!chk.get(id)) throw new Error('店铺 ID ' + id + ' 不存在或已删除，无法绑定');
  }
  return ids;
}

// ★ 全量替换某快递公司的绑定店铺（调用方需处于事务内）
function replaceCompanyShops(db, companyId, shopIds) {
  const del = db.prepare('DELETE FROM rc_company_shops WHERE company_id=? AND shop_id NOT IN (' +
    (shopIds.length ? shopIds.map(() => '?').join(',') : 'NULL') + ')');
  del.run(companyId, ...shopIds);
  const ins = db.prepare('INSERT OR IGNORE INTO rc_company_shops (company_id, shop_id) VALUES (?,?)');
  for (const sid of shopIds) ins.run(companyId, sid);
}

// ★ 某快递公司绑定的店铺明细（录入卡按此渲染）
function listCompanyShops(db, id) {
  const company = db.prepare(`SELECT company_id, company_name FROM ${TABLE_COMPANY} WHERE company_id=? AND is_deleted=0`).get(Number(id));
  if (!company) { const e = new Error('快递公司不存在'); e.code = 404; throw e; }
  const rows = db.prepare(`SELECT s.shop_id, p.platform_name, s.shop_name, s.created_at
    FROM rc_company_shops cs
    JOIN ${TABLE_SHOPS} s ON s.shop_id = cs.shop_id AND s.is_deleted = 0
    JOIN ${TABLE_PLATFORMS} p ON p.platform_id = s.platform_id AND p.is_deleted = 0
    WHERE cs.company_id = ?
    ORDER BY p.sort, p.platform_name, s.shop_name`).all(Number(id));
  return { ok: true, company_id: company.company_id, company_name: company.company_name,
    data: rows.map((r) => ({ ...r, display_name: r.platform_name + '-' + r.shop_name })) };
}
function createCompany(db, body, operator) {
  const name = clean(body.company_name);
  if (!name) throw new Error('快递公司名称必填');
  const price = parsePositive(body.current_price, '当前充值单价');
  if (db.prepare(`SELECT 1 FROM ${TABLE_COMPANY} WHERE company_name=? AND is_deleted=0`).get(name)) {
    throw new Error('快递公司名称已存在');
  }
  // ★ m06653：店铺合法性校验提到事务前（只读）——店铺无效时连公司都不建，杜绝孤儿档案
  const shopIds = sanitizeShopIds(db, body.shop_ids);
  let companyId;
  withImmediateTx(db, () => {
    const info = db.prepare(`INSERT INTO ${TABLE_COMPANY} (company_name,current_price,remark) VALUES (?,?,?)`)
      .run(name, round4(price), clean(body.remark));
    companyId = Number(info.lastInsertRowid);
    db.prepare(`INSERT INTO ${TABLE_EXP_PH} (company_id,old_price,new_price,operator) VALUES (?,?,?,?)`)
      .run(companyId, 0, round4(price), operator);
    // ★ 绑定店铺（可选）：创建时一并写入；三步同一事务，任一步失败整段回滚
    replaceCompanyShops(db, companyId, shopIds);
  });
  return companyId;
}
function updateCompany(db, id, body, operator) {
  const old = db.prepare(`SELECT * FROM ${TABLE_COMPANY} WHERE company_id=? AND is_deleted=0`).get(id);
  if (!old) { const e = new Error('快递公司不存在'); e.code = 404; throw e; }
  const name = clean(body.company_name) || old.company_name;
  if (db.prepare(`SELECT 1 FROM ${TABLE_COMPANY} WHERE company_name=? AND is_deleted=0 AND company_id<>?`).get(name, id)) {
    throw new Error('快递公司名称已存在');
  }
  const p = round4(parsePositive(body.current_price, '当前充值单价'));
  const shopsBefore = db.prepare('SELECT shop_id FROM rc_company_shops WHERE company_id=? ORDER BY shop_id').all(id).map((x) => x.shop_id);
  const shopIds = Array.isArray(body.shop_ids) ? sanitizeShopIds(db, body.shop_ids) : shopsBefore;
  db.exec('BEGIN');
  try {
    db.prepare(`UPDATE ${TABLE_COMPANY} SET company_name=?,remark=?,updated_at=datetime('now','localtime') WHERE company_id=?`)
      .run(name, clean(body.remark), id);
    if (p !== old.current_price) {
      db.prepare(`INSERT INTO ${TABLE_EXP_PH} (company_id,old_price,new_price,operator) VALUES (?,?,?,?)`)
        .run(id, old.current_price, p, operator);
      db.prepare(`UPDATE ${TABLE_COMPANY} SET current_price=? WHERE company_id=?`).run(p, id);
    }
    // ★ 绑定店铺：全量替换（未传 shop_ids 视为不修改）
    if (Array.isArray(body.shop_ids)) replaceCompanyShops(db, id, shopIds);
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  return { price_changed: p !== old.current_price, before: old,
    shops_changed: Array.isArray(body.shop_ids) && JSON.stringify(shopsBefore) !== JSON.stringify(shopIds) };
}
function deleteCompany(db, id) {
  const old = db.prepare(`SELECT * FROM ${TABLE_COMPANY} WHERE company_id=? AND is_deleted=0`).get(id);
  if (!old) { const e = new Error('快递公司不存在'); e.code = 404; throw e; }
  const used = db.prepare(`SELECT COUNT(*) c FROM ${TABLE_RECORD} WHERE scope='express' AND company_id=? AND is_deleted=0`).get(id).c;
  if (used > 0) throw new Error('该公司已有充值记录，不可删除（可改名或停用）');
  db.prepare(`UPDATE ${TABLE_COMPANY} SET is_deleted=1,updated_at=datetime('now','localtime') WHERE company_id=?`).run(id);
  return old;
}
function companyHistory(db, id) {
  const rows = db.prepare(`SELECT * FROM ${TABLE_EXP_PH} WHERE company_id=? ORDER BY effective_at DESC, history_id DESC`).all(id);
  return { data: rows, total: rows.length };
}

// ---------- 客户 + 快递关系 ----------
function listCustomers(db, query) {
  const q = clean(query.q);
  // ★ 仓库化（2026-11-29）：支持 warehouse 边界匹配 + customer_type 过滤
  //   口径与客户资料模块一致：'，' || warehouse || '，' LIKE '%,仓名,%'
  const where = ['is_deleted=0'];
  const params = [];
  const wh = clean(query.warehouse);
  if (wh) { where.push("',' || warehouse || ',' LIKE ? ESCAPE '\\'"); params.push('%,' + wh + ',%'); }
  const ctype = clean(query.customer_type);
  if (ctype) { where.push('customer_type = ?'); params.push(ctype); }
  if (q) {
    where.push('(company_name LIKE ? ESCAPE char(92) OR short_name LIKE ? ESCAPE char(92) OR customer_code LIKE ? ESCAPE char(92))');
    const like = '%' + escLike(q) + '%'; params.push(like, like, like);
  }
  const rows = db.prepare(`SELECT customer_id,company_name,short_name,customer_code,customer_type,ecommerce_platform,warehouse
    FROM customers WHERE ${where.join(' AND ')} ORDER BY company_name LIMIT 200`).all(...params);
  return { data: rows.map((r) => ({
    ...r,
    // 展示名：平台-客户名（与快递充值批量录入卡的店铺显示一致）
    display_name: clean(r.ecommerce_platform) ? clean(r.ecommerce_platform) + '-' + r.company_name : r.company_name,
  })), total: rows.length };
}
function listLinks(db, query) {
  const q = query || {};
  // ★ grouped=1：按客户维度合并（m05229 拍板）——一客户一行，快递名逗号拼接，
  //   单价一致显值否则 null（前端显示「多价」）；排除 pool 虚拟行「共享额度」。
  if (clean(q.grouped) === '1') return listLinksGrouped(db, q);
  const qc = clean(q.q);
  const customerId = clean(q.customer_id);
  const where = ['l.is_deleted=0'];
  const params = [];
  if (customerId) { where.push('l.customer_id=?'); params.push(customerId); }
  if (qc) {
    where.push('(l.customer_name LIKE ? ESCAPE char(92) OR l.carrier LIKE ? ESCAPE char(92))');
    const like = '%' + escLike(qc) + '%'; params.push(like, like);
  }
  const rows = db.prepare(`SELECT l.* FROM ${TABLE_LINK} l WHERE ${where.join(' AND ')}
    ORDER BY l.customer_name, l.carrier`).all(...params);
  const cH = db.prepare(`SELECT COUNT(*) c FROM ${TABLE_CUST_PH} WHERE link_id=?`);
  return { data: rows.map((r) => ({ ...r, price_history_count: cH.get(r.link_id).c })), total: rows.length };
}

// 按客户聚合的配置列表（分页）：两段式——①分页取客户 ②捞批内明细
function listLinksGrouped(db, q) {
  const qc = clean(q.q);
  const carrier = clean(q.carrier);
  const where = ["l.is_deleted=0", "l.carrier != '" + POOL_CARRIER + "'"];
  const params = [];
  if (qc) { where.push('l.customer_name LIKE ? ESCAPE char(92)'); params.push('%' + escLike(qc) + '%'); }
  // 快递筛选：客户包含选中快递即展示（link_id IN 子查询，与明细自联）
  if (carrier) {
    where.push(`l.link_id IN (SELECT link_id FROM ${TABLE_LINK} WHERE is_deleted=0 AND carrier=?)`);
    params.push(carrier);
  }
  const wSql = where.join(' AND ');
  const total = db.prepare(`SELECT COUNT(DISTINCT l.customer_id) c FROM ${TABLE_LINK} l WHERE ${wSql}`).get(...params).c;
  const page = Math.max(1, Number(q.page) || 1);
  const pageSize = Math.min(100, Math.max(5, Number(q.pageSize) || 20));
  // GROUP_CONCAT 数字列需 CAST AS TEXT（用户执行要求：carrier 类型转换）
  const rows = db.prepare(`SELECT l.customer_id,
      MAX(l.customer_name) customer_name,
      GROUP_CONCAT(CAST(l.carrier AS TEXT), ',') carriers,
      GROUP_CONCAT(l.link_id) link_ids,
      COUNT(*) n,
      CASE WHEN MIN(l.current_price)=MAX(l.current_price) THEN MIN(l.current_price) ELSE NULL END unit_price
    FROM ${TABLE_LINK} l WHERE ${wSql}
    GROUP BY l.customer_id ORDER BY customer_name LIMIT ? OFFSET ?`)
    .all(...params, pageSize, (page - 1) * pageSize);
  // ② 批内明细（含变更次数），内存组装 records[] 免二次请求（pool 虚拟行同查询排除）
  const detail = db.prepare(`SELECT l.*, (SELECT COUNT(*) FROM ${TABLE_CUST_PH} h WHERE h.link_id=l.link_id) price_history_count
    FROM ${TABLE_LINK} l WHERE l.customer_id=? AND l.is_deleted=0 AND l.carrier != '` + POOL_CARRIER + `' ORDER BY l.carrier`);
  const data = rows.map((r) => {
    const links = detail.all(r.customer_id);
    const prices = links.map((x) => x.current_price);
    return {
      customer_id: r.customer_id, customer_name: r.customer_name,
      carriers: r.carriers, link_ids: r.link_ids, link_count: r.n,
      unit_price: prices.every((p) => p === prices[0]) ? prices[0] : null,
      links,
    };
  });
  return { data, rows: data, total, page, pageSize };
}
function createLink(db, body, operator) {
  const customerId = Number(body.customer_id);
  const carrier = clean(body.carrier);
  if (!customerId || !carrier) throw new Error('请选择客户并填写快递名称');
  const cust = db.prepare('SELECT company_name FROM customers WHERE customer_id=? AND is_deleted=0').get(customerId);
  if (!cust) throw new Error('客户不存在或已删除');
  if (db.prepare(`SELECT 1 FROM ${TABLE_LINK} WHERE customer_id=? AND carrier=?`).get(customerId, carrier)) {
    throw new Error('该客户+快递已配置，请勿重复添加');
  }
  const price = parsePositive(body.current_price, '当前充值单价');
  const info = db.prepare(`INSERT INTO ${TABLE_LINK} (customer_id,customer_name,carrier,current_price,remark)
    VALUES (?,?,?,?,?)`).run(customerId, cust.company_name, carrier, round4(price), clean(body.remark));
  db.prepare(`INSERT INTO ${TABLE_CUST_PH} (link_id,old_price,new_price,operator) VALUES (?,?,?,?)`)
    .run(info.lastInsertRowid, 0, round4(price), operator);
  return Number(info.lastInsertRowid);
}
function updateLink(db, id, body, operator) {
  const old = db.prepare(`SELECT * FROM ${TABLE_LINK} WHERE link_id=? AND is_deleted=0`).get(id);
  if (!old) { const e = new Error('客户快递配置不存在'); e.code = 404; throw e; }
  // ★ m05229 拍板：允许修改快递名称（财务配错直接改，不必删了重建断链）
  const newCarrier = clean(body.carrier);
  if (newCarrier && newCarrier !== old.carrier) {
    // 唯一性：同客户下不能有两个同名快递（友好提示）
    const dup = db.prepare(`SELECT 1 FROM ${TABLE_LINK} WHERE customer_id=? AND carrier=? AND link_id!=? AND is_deleted=0`)
      .get(old.customer_id, newCarrier, id);
    if (dup) throw new Error('该客户下已存在快递「' + newCarrier + '」，请勿重复配置');
  }
  const p = round4(parsePositive(body.current_price, '当前充值单价'));
  db.exec('BEGIN');
  try {
    // 改名只更新 carrier 与 customer_name 快照无关（link_id 是充值/领用/月报的关联键，改名不断链）
    if (newCarrier && newCarrier !== old.carrier) {
      db.prepare(`UPDATE ${TABLE_LINK} SET carrier=? WHERE link_id=?`).run(newCarrier, id);
    }
    db.prepare(`UPDATE ${TABLE_LINK} SET remark=?,updated_at=datetime('now','localtime') WHERE link_id=?`)
      .run(clean(body.remark), id);
    if (p !== old.current_price) {
      db.prepare(`INSERT INTO ${TABLE_CUST_PH} (link_id,old_price,new_price,operator) VALUES (?,?,?,?)`)
        .run(id, old.current_price, p, operator);
      db.prepare(`UPDATE ${TABLE_LINK} SET current_price=? WHERE link_id=?`).run(p, id);
    }
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  return { price_changed: p !== old.current_price, carrier_changed: !!(newCarrier && newCarrier !== old.carrier), before: old };
}
function deleteLink(db, id) {
  const old = db.prepare(`SELECT * FROM ${TABLE_LINK} WHERE link_id=? AND is_deleted=0`).get(id);
  if (!old) { const e = new Error('客户快递配置不存在'); e.code = 404; throw e; }
  const used = db.prepare(`SELECT COUNT(*) c FROM ${TABLE_RECORD} WHERE scope='customer' AND link_id=? AND is_deleted=0`).get(id).c
    + db.prepare(`SELECT COUNT(*) c FROM ${TABLE_ISSUE} WHERE link_id=? AND is_deleted=0`).get(id).c;
  if (used > 0) throw new Error('该配置已有充值/领用记录，不可删除');
  db.prepare(`UPDATE ${TABLE_LINK} SET is_deleted=1,updated_at=datetime('now','localtime') WHERE link_id=?`).run(id);
  return old;
}
function linkHistory(db, id) {
  const rows = db.prepare(`SELECT * FROM ${TABLE_CUST_PH} WHERE link_id=? ORDER BY effective_at DESC, history_id DESC`).all(id);
  return { data: rows, total: rows.length };
}

// ---------- 充值记录 ----------
function queryRecords(db, query) {
  const q = query || {};
  const scope = q.scope === 'customer' ? 'customer' : 'express';
  const where = ['scope=?', 'is_deleted=0'];
  const params = [scope];
  if (scope === 'express') {
    const cid = clean(q.company_id);
    if (cid) { where.push('company_id=?'); params.push(cid); }
    // ★ 店铺筛选（shop_id）：历史旧记录 shop_id=NULL 归入「未指定」档，
    //   前端下拉的 value='none' 映射为 shop_id IS NULL
    if (q.shop_id === 'none') { where.push('shop_id IS NULL'); }
    else {
      const sid = clean(q.shop_id);
      if (sid) { where.push('shop_id=?'); params.push(sid); }
    }
  } else {
    const cid = clean(q.customer_id);
    if (cid) { where.push('customer_id=?'); params.push(cid); }
    const lid = clean(q.link_id);
    if (lid) { where.push('link_id=?'); params.push(lid); }
    // ★ 客户名称模糊搜索（替代旧下拉的精确 customer_id）
    const cq = clean(q.customer_q);
    if (cq) { where.push('customer_name LIKE ? ESCAPE char(92)'); params.push('%' + escLike(cq) + '%'); }
  }
  const carrier = clean(q.carrier);
  if (carrier) { where.push('carrier = ?'); params.push(carrier); }
  const dtFrom = clean(q.dateFrom);
  if (dtFrom) { where.push('recharge_time >= ?'); params.push(dtFrom.length === 10 ? dtFrom + ' 00:00' : dtFrom); }
  const dtTo = clean(q.dateTo);
  if (dtTo) { where.push('recharge_time <= ?'); params.push(dtTo.length === 10 ? dtTo + ' 23:59' : dtTo); }
  const keyword = clean(q.q);
  if (keyword) {
    where.push('(company_name LIKE ? ESCAPE char(92) OR customer_name LIKE ? ESCAPE char(92) OR remark LIKE ? ESCAPE char(92))');
    const like = '%' + escLike(keyword) + '%'; params.push(like, like, like);
  }
  const whereSql = 'WHERE ' + where.join(' AND ');
  const { page, pageSize, offset } = parsePagination(q, q._export ? { maxPageSize: 200000 } : undefined);
  const total = db.prepare(`SELECT COUNT(*) c FROM ${TABLE_RECORD} ${whereSql}`).get(...params).c;
  const rows = db.prepare(`SELECT record_id,scope,company_id,customer_id,shop_id,link_id,carrier,company_name,customer_name,
    amount,unit_price,waybill_count,recharge_time,image_mime,image_name,remark,batch_id,created_by,created_at,updated_at
    FROM ${TABLE_RECORD} ${whereSql} ORDER BY recharge_time DESC, record_id DESC LIMIT ? OFFSET ?`)
    .all(...params, pageSize, offset);
  return { rows, data: rows, total, page, pageSize };
}

// ★ 批次聚合查询（2026-11-29 批量合并流水）：同一「确认添加」批次在流水列表合并为一行汇总。
//   两段式：① 筛选明细 → 按 batch_id 分组分页（排序键=批内 MAX(recharge_time)/MAX(record_id)）；
//           ② 取当前页批次全部明细，内存组装汇总行（amount/waybill_count=SUM 只算命中明细，
//              筛选命中的店铺数/名称、单价一致显示单价否则「多价」、凭证图取批内任一行）。
//   每个汇总行携带 records[]（批内明细），前端明细弹窗无需二次请求。
function queryRecordsGrouped(db, query) {
  const q = query || {};
  const scope = q.scope === 'customer' ? 'customer' : 'express';
  const where = ['scope=?', 'is_deleted=0'];
  const params = [scope];
  if (scope === 'express') {
    const cid = clean(q.company_id);
    if (cid) { where.push('company_id=?'); params.push(cid); }
    if (q.shop_id === 'none') { where.push('shop_id IS NULL'); }
    else {
      const sid = clean(q.shop_id);
      if (sid) { where.push('shop_id=?'); params.push(sid); }
    }
  } else {
    const cid = clean(q.customer_id);
    if (cid) { where.push('customer_id=?'); params.push(cid); }
    const lid = clean(q.link_id);
    if (lid) { where.push('link_id=?'); params.push(lid); }
    // ★ 客户名称模糊搜索（替代旧下拉的精确 customer_id）
    const cq = clean(q.customer_q);
    if (cq) { where.push('customer_name LIKE ? ESCAPE char(92)'); params.push('%' + escLike(cq) + '%'); }
  }
  // ★ 快递筛选精确匹配（选项来自已维护快递名，不再做模糊匹配拼客户名）
  const carrier = clean(q.carrier);
  if (carrier) { where.push('carrier = ?'); params.push(carrier); }
  // ★ 批次号精确筛选（前端明细弹窗按 batch_id 拉批内明细）
  const batchIdQ = clean(q.batch_id);
  if (batchIdQ) { where.push('batch_id=?'); params.push(batchIdQ); }
  const dtFrom = clean(q.dateFrom);
  if (dtFrom) { where.push('recharge_time >= ?'); params.push(dtFrom.length === 10 ? dtFrom + ' 00:00' : dtFrom); }
  const dtTo = clean(q.dateTo);
  if (dtTo) { where.push('recharge_time <= ?'); params.push(dtTo.length === 10 ? dtTo + ' 23:59' : dtTo); }
  const keyword = clean(q.q);
  if (keyword) {
    where.push('(company_name LIKE ? ESCAPE char(92) OR customer_name LIKE ? ESCAPE char(92) OR remark LIKE ? ESCAPE char(92))');
    const like = '%' + escLike(keyword) + '%'; params.push(like, like, like);
  }
  const whereSql = 'WHERE ' + where.join(' AND ');
  const { page, pageSize, offset } = parsePagination(q, q._export ? { maxPageSize: 200000 } : undefined);
  // ① 分组分页：总批数 = 命中明细的 DISTINCT batch_id 数
  const total = db.prepare(`SELECT COUNT(DISTINCT batch_id) c FROM ${TABLE_RECORD} ${whereSql}`).get(...params).c;
  const batchRows = db.prepare(`SELECT batch_id,
      MAX(recharge_time) AS recharge_time, MAX(record_id) AS last_record_id
    FROM ${TABLE_RECORD} ${whereSql}
    GROUP BY batch_id
    ORDER BY recharge_time DESC, last_record_id DESC
    LIMIT ? OFFSET ?`).all(...params, pageSize, offset);
  if (!batchRows.length) return { data: [], rows: [], total, page, pageSize };
  // ② 批内明细一次捞出（复用同 where 再加 batch_id IN）
  const ids = batchRows.map((b) => b.batch_id);
  const detailWhere = whereSql + ` AND batch_id IN (${ids.map(() => '?').join(',')})`;
  const details = db.prepare(`SELECT record_id,scope,company_id,customer_id,shop_id,link_id,carrier,company_name,customer_name,
      amount,unit_price,waybill_count,recharge_time,image_mime,image_name,image_blob,remark,batch_id,created_by,created_at,updated_at
    FROM ${TABLE_RECORD} ${detailWhere}
    ORDER BY recharge_time DESC, record_id DESC`).all(...params, ...ids);
  const byBatch = new Map();
  for (const d of details) {
    if (!byBatch.has(d.batch_id)) byBatch.set(d.batch_id, []);
    byBatch.get(d.batch_id).push(d);
  }
  const data = batchRows.map((b) => {
    const rows = byBatch.get(b.batch_id) || [];
    const first = rows[0] || {};
    const prices = [...new Set(rows.map((x) => round4(x.unit_price)))];
    const shopKey = scope === 'express' ? 'customer_name' : 'carrier';
    const names = [...new Set(rows.map((x) => clean(x[shopKey]) || '未指定'))];
    // ★ 凭证图必须同时有 image_mime 与非空 image_blob——只看 mime 会选到
    //   「有类型但 BLOB 空/损坏」的行（历史坏数据），导致缩略图/弹窗裂图。
    const imgRow = rows.find((x) => x.image_mime && x.image_blob && x.image_blob.length > 0) || null;
    return {
      batch_id: b.batch_id,
      recharge_time: first.recharge_time,
      company_name: first.company_name,   // express：快递公司；customer：客户名（同批同客户/公司，取任意行）
      customer_name: first.customer_name,
      carrier: first.carrier,
      // ★ 汇总值 = SUM(命中筛选的明细)；单店批正常展示，多店批前端显示「N 家店铺」
      amount: round2(rows.reduce((s, x) => s + x.amount, 0)),
      waybill_count: rows.reduce((s, x) => s + x.waybill_count, 0),
      unit_price: prices.length === 1 ? prices[0] : null,   // null → 前端显示「多价」
      unit_prices: prices,
      shop_count: names.length,
      shop_names: names,
      image_mime: imgRow ? imgRow.image_mime : null,
      image_record_id: imgRow ? imgRow.record_id : null,
      remark: first.remark,
      created_by: first.created_by,
      created_at: first.created_at,
      record_count: rows.length,
      // ★ 剔除 image_blob（BLOB 不该随列表 JSON 序列化下发，会变成巨大对象；
      //   BLOB 只在上面挑选凭证图时内存判断用，前端看图走 /image/:id）。
      records: rows.map(({ image_blob, ...rest }) => rest),
    };
  });
  return { data, rows: data, total, page, pageSize };
}
function getRecord(db, id) {
  return db.prepare(`SELECT * FROM ${TABLE_RECORD} WHERE record_id=? AND is_deleted=0`).get(id);
}
function readImage(db, id) {
  const row = db.prepare(`SELECT image_blob,image_mime FROM ${TABLE_RECORD} WHERE record_id=? AND is_deleted=0`).get(Number(id));
  // ★ BLOB 空对象（native 驱动 Uint8Array(0) 是 truthy）也要判空，避免 send 空响应导致前端裂图
  if (!row || !row.image_blob || !row.image_blob.length) { const e = new Error('图片不存在'); e.code = 404; throw e; }
  return row;
}
function createRecord(db, body, file, user, batchId) {
  const scope = body.scope === 'customer' ? 'customer' : 'express';
  const refs = resolveScopeRefs(db, body, scope);
  // ★ 口径反转：操作员录「充值单号数」（正整数），总金额 = 单号 × 单价 由后端反算快照。
  //   反算金额保留 2 位小数（round2），财务对账口径 = 展示口径 = count × price。
  const price = body.unit_price !== '' && body.unit_price != null
    ? parsePositive(body.unit_price, '单价') : refs.price;
  if (!(price > 0)) throw new Error('单价必须大于 0');
  const count = parsePositive(body.waybill_count, '充值单号');
  if (!Number.isInteger(count) || count <= 0) throw new Error('充值单号必须为正整数');
  const amount = round2(count * price);
  const t = parseTime(body.recharge_time);
  const img = extractImage(file);
  // ★ m06004 兜底：native node:sqlite 绑定 undefined 会抛 "Provided value cannot be bound to SQLite parameter N"，
  //   而 wasm 回退驱动会把 undefined 当 null。统一 undefined→null，杜绝驱动差异导致的隐藏分叉。
  const nn = (v) => (v === undefined ? null : v);
  const info = db.prepare(`INSERT INTO ${TABLE_RECORD}
    (scope,company_id,customer_id,shop_id,link_id,carrier,company_name,customer_name,amount,unit_price,waybill_count,
     recharge_time,image_blob,image_mime,image_name,remark,batch_id,created_by,created_by_id)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(nn(scope), nn(refs.company_id), nn(refs.customer_id), nn(refs.shop_id), nn(refs.link_id), nn(refs.carrier),
      nn(refs.company_name), nn(refs.customer_name), nn(amount), nn(round4(price)), nn(count), nn(t),
      nn(img.blob), nn(img.mime), nn(img.name), nn(clean(body.remark)),
      nn(clean(batchId) || ('rec_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8))),
      nn(operatorName({ user })), nn(user && user.user_id));
  return { record_id: Number(info.lastInsertRowid), waybill_count: count, amount, scope,
    batch_id: clean(batchId) || ('rec_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8)) };
}
// 编辑单号数：按原快照单价反算金额（库存随之变化，由前端二次确认承担告知义务）
function updateRecord(db, id, body, file) {
  const old = getRecord(db, id);
  if (!old) { const e = new Error('充值记录不存在'); e.code = 404; throw e; }
  const count = parsePositive(body.waybill_count, '充值单号');
  if (!Number.isInteger(count) || count <= 0) throw new Error('充值单号必须为正整数');
  const amount = round2(count * Number(old.unit_price));
  let imageBlob = old.image_blob, imageMime = old.image_mime, imageName = old.image_name;
  if (file) {
    const img = extractImage(file);
    imageBlob = img.blob; imageMime = img.mime; imageName = img.name;
  }
  db.prepare(`UPDATE ${TABLE_RECORD} SET amount=?,waybill_count=?,remark=?,
    image_blob=?,image_mime=?,image_name=?,updated_at=datetime('now','localtime') WHERE record_id=?`)
    .run(amount, count, clean(body.remark), imageBlob, imageMime, imageName, id);
  return { waybill_count: count, amount, before: { amount: old.amount, waybill_count: old.waybill_count }, after: { amount, waybill_count: count } };
}
/** 软删除：只返回旧行，UPDATE 由路由在回收站归档后执行（保证同一事务） */
function markRecordDeleted(db, id) {
  const old = getRecord(db, id);
  if (!old) { const e = new Error('充值记录不存在'); e.code = 404; throw e; }
  db.prepare(`UPDATE ${TABLE_RECORD} SET is_deleted=1,deleted_at=datetime('now','localtime'),updated_at=datetime('now','localtime') WHERE record_id=?`).run(id);
  return old;
}

// ★ 整批软删（2026-11-29 批量合并流水）：返回批内全部未删行，UPDATE 由路由在回收站归档后执行。
function markBatchDeleted(db, batchId) {
  const rows = db.prepare(`SELECT * FROM ${TABLE_RECORD} WHERE batch_id=? AND is_deleted=0 ORDER BY record_id`).all(clean(batchId));
  if (!rows.length) { const e = new Error('批次不存在或已删除'); e.code = 404; throw e; }
  db.prepare(`UPDATE ${TABLE_RECORD} SET is_deleted=1,deleted_at=datetime('now','localtime'),updated_at=datetime('now','localtime')
    WHERE batch_id=? AND is_deleted=0`).run(clean(batchId));
  return rows;
}

// ---------- 面单领用 ----------
function queryIssues(db, query) {
  const q = query || {};
  const where = ['is_deleted=0'];
  const params = [];
  const lid = clean(q.link_id);
  if (lid) { where.push('link_id=?'); params.push(lid); }
  const cid = clean(q.customer_id);
  if (cid) { where.push('customer_id=?'); params.push(cid); }
  const carrier = clean(q.carrier);
  if (carrier) { where.push('carrier = ?'); params.push(carrier); }
  // ★ 客户名模糊过滤（客户维度领用历史）
  const cq = clean(q.customer_q);
  if (cq) { where.push('customer_name LIKE ? ESCAPE char(92)'); params.push('%' + escLike(cq) + '%'); }
  const dtFrom = clean(q.dateFrom);
  if (dtFrom) { where.push('issue_time >= ?'); params.push(dtFrom.length === 10 ? dtFrom + ' 00:00' : dtFrom); }
  const dtTo = clean(q.dateTo);
  if (dtTo) { where.push('issue_time <= ?'); params.push(dtTo.length === 10 ? dtTo + ' 23:59' : dtTo); }
  const { page, pageSize, offset } = parsePagination(q, q._export ? { maxPageSize: 200000 } : undefined);
  const w = 'WHERE ' + where.join(' AND ');
  const total = db.prepare(`SELECT COUNT(*) c FROM ${TABLE_ISSUE} ${w}`).get(...params).c;
  const rows = db.prepare(`SELECT * FROM ${TABLE_ISSUE} ${w} ORDER BY issue_time DESC, issue_id DESC LIMIT ? OFFSET ?`)
    .all(...params, pageSize, offset);
  return { rows, data: rows, total, page, pageSize };
}
function getIssue(db, id) {
  return db.prepare(`SELECT * FROM ${TABLE_ISSUE} WHERE issue_id=? AND is_deleted=0`).get(id);
}
/** 实时剩余库存（排除软删）；供超额领用拦截与库存统计共用 */
function getRemaining(db, linkId) {
  const rec = db.prepare(`SELECT COALESCE(SUM(waybill_count),0) n FROM ${TABLE_RECORD}
    WHERE scope='customer' AND link_id=? AND is_deleted=0`).get(linkId).n;
  const iss = db.prepare(`SELECT COALESCE(SUM(quantity),0) n FROM ${TABLE_ISSUE}
    WHERE link_id=? AND is_deleted=0`).get(linkId).n;
  return rec - iss;
}
// ★ 库存红线：领用的「查库存 + 写记录」必须在 BEGIN IMMEDIATE 写事务内串行化，
//   杜绝两人同时领用最后一个单号时双重通过校验的超扣。
//   - 支持嵌套：若调用方已开事务（如回收站软删），复用外层事务，不重复 BEGIN。
//   - 兼容 native(node:sqlite) / wasm 两种驱动：均为 db.exec 透传。
//   - 任何异常都 ROLLBACK，绝不留下半条领用。
function withImmediateTx(db, fn) {
  if (db.__rcTxDepth > 0) return fn(); // 已在本模块的写事务内，外层负责原子性
  let began = false;
  try {
    db.exec('BEGIN IMMEDIATE');
    began = true;
  } catch (e) {
    // 已被外部事务包裹（非本模块开启）：外层已保证原子性，直接执行其内的读改写
    if (/transaction/i.test(e.message || '')) return fn();
    throw e;
  }
  db.__rcTxDepth = 1;
  try {
    const ret = fn();
    db.exec('COMMIT');
    return ret;
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch (_) { /* 回滚失败不覆盖原始错误 */ }
    throw e;
  } finally {
    db.__rcTxDepth = 0;
  }
}
function createIssue(db, body, user) {
  return withImmediateTx(db, () => {
    const linkId = Number(body.link_id);
    const link = db.prepare(`SELECT * FROM ${TABLE_LINK} WHERE link_id=? AND is_deleted=0`).get(linkId);
    if (!link) throw new Error('客户快递配置不存在或已停用');
    const qty = Number(body.quantity);
    if (!Number.isInteger(qty) || qty <= 0) throw new Error('领用单号数量必须为正整数');
    const issuedBy = clean(body.issued_by);
    if (!issuedBy) throw new Error('领用人必填');
    const t = parseTime(body.issue_time);
    // ★ 超额领用拦截（写事务内实时查询，串行化后不会击穿）
    const remaining = getRemaining(db, linkId);
    if (qty > remaining) {
      throw new Error('领用数量超过剩余库存（当前剩余 ' + remaining + ' 个，领用 ' + qty + ' 个）');
    }
    let info;
    try {
      info = db.prepare(`INSERT INTO ${TABLE_ISSUE}
        (customer_id,link_id,customer_name,carrier,quantity,issue_time,issued_by,remark,created_by,created_by_id)
        VALUES (?,?,?,?,?,?,?,?,?,?)`)
        .run(link.customer_id, linkId, link.customer_name, link.carrier, qty, t,
          issuedBy, clean(body.remark), operatorName({ user }), user.user_id);
    } catch (e) {
      // ★ 老库缺列防御：迁移未生效时给明确提示，而不是晦涩的 500（2026-11-30 领用卡死排查）
      if (/no such column.*issued_by/i.test(e.message || '')) {
        throw new Error('数据库尚未升级（缺少领用人字段 issued_by），请联系管理员重启服务执行迁移');
      }
      throw e;
    }
    return { issue_id: Number(info.lastInsertRowid), remaining_after: remaining - qty };
  });
}
function updateIssue(db, id, body) {
  return withImmediateTx(db, () => {
    const old = getIssue(db, id);
    if (!old) { const e = new Error('领用记录不存在'); e.code = 404; throw e; }
    const qty = Number(body.quantity);
    if (!Number.isInteger(qty) || qty <= 0) throw new Error('领用单号数量必须为正整数');
    const issuedBy = clean(body.issued_by);
    if (!issuedBy) throw new Error('领用人必填');
    const t = parseTime(body.issue_time);
    // 编辑同样不允许扣成负数：可用上限 = 当前剩余 + 本条原领用数量（写事务内串行）
    const available = getRemaining(db, old.link_id) + Number(old.quantity);
    if (qty > available) {
      throw new Error('领用数量超过可用库存（当前可领用 ' + available + ' 个，改为 ' + qty + ' 个）');
    }
    db.prepare(`UPDATE ${TABLE_ISSUE} SET quantity=?,issue_time=?,issued_by=?,remark=?,updated_at=datetime('now','localtime') WHERE issue_id=?`)
      .run(qty, t, issuedBy, clean(body.remark), id);
    return { before: old, after: { quantity: qty, issue_time: t, issued_by: issuedBy } };
  });
}
function markIssueDeleted(db, id) {
  const old = getIssue(db, id);
  if (!old) { const e = new Error('领用记录不存在'); e.code = 404; throw e; }
  db.prepare(`UPDATE ${TABLE_ISSUE} SET is_deleted=1,deleted_at=datetime('now','localtime'),updated_at=datetime('now','localtime') WHERE issue_id=?`).run(id);
  return old;
}

// ---------- 充值账号（全局维护，卡片点击复制账号） ----------
const TABLE_ACCOUNT = 'rc_recharge_accounts';
function listAccounts(db) {
  return db.prepare(`SELECT * FROM ${TABLE_ACCOUNT} ORDER BY sort, account_id`).all();
}
function createAccount(db, body, user) {
  const name = clean(body.account_name);
  const no = clean(body.account_no);
  if (!name) throw new Error('账号名称必填');
  if (!no) throw new Error('账号必填');
  const info = db.prepare(`INSERT INTO ${TABLE_ACCOUNT}
    (account_name,account_no,bank_name,remark,sort,created_at,updated_at)
    VALUES (?,?,?,?,?,datetime('now','localtime'),datetime('now','localtime'))`)
    .run(name, no, clean(body.bank_name), clean(body.remark), Number(body.sort) || 0);
  return getAccount(db, Number(info.lastInsertRowid));
}
function getAccount(db, id) {
  return db.prepare(`SELECT * FROM ${TABLE_ACCOUNT} WHERE account_id=?`).get(id);
}
function updateAccount(db, id, body) {
  const old = getAccount(db, id);
  if (!old) { const e = new Error('充值账号不存在'); e.code = 404; throw e; }
  const name = clean(body.account_name);
  const no = clean(body.account_no);
  if (!name) throw new Error('账号名称必填');
  if (!no) throw new Error('账号必填');
  db.prepare(`UPDATE ${TABLE_ACCOUNT} SET account_name=?,account_no=?,bank_name=?,remark=?,sort=?,updated_at=datetime('now','localtime') WHERE account_id=?`)
    .run(name, no, clean(body.bank_name), clean(body.remark), Number(body.sort) || 0, id);
  return getAccount(db, id);
}
function deleteAccount(db, id) {
  const old = getAccount(db, id);
  if (!old) { const e = new Error('充值账号不存在'); e.code = 404; throw e; }
  db.prepare(`DELETE FROM ${TABLE_ACCOUNT} WHERE account_id=?`).run(id);
  return old;
}
// ★ 客户维度批量领用：单事务逐条校验超额并插入，任一条失败整批回滚
function createIssuesBatch(db, body, user) {
  return withImmediateTx(db, () => {
    const rows = Array.isArray(body.rows) ? body.rows : [];
    if (!rows.length) throw new Error('请至少填写一行有效的领用数量');
    const issuedBy = clean(body.issued_by);
    if (!issuedBy) throw new Error('领用人必填');
    const t = parseTime(body.issue_time);
    if (!t) throw new Error('请填写领用时间');
    const result = [];
    const seen = new Map();
    for (const row of rows) {
      const linkId = Number(row.link_id);
      const qty = Number(row.quantity);
      const link = db.prepare(`SELECT * FROM ${TABLE_LINK} WHERE link_id=? AND is_deleted=0`).get(linkId);
      if (!link) throw new Error('客户快递配置不存在或已停用（link_id=' + linkId + '）');
      if (!Number.isInteger(qty) || qty <= 0) throw new Error('「' + link.carrier + '」领用数量必须为正整数');
      // 同一快递多行合并校验，避免单条都小于剩余但合计超额
      const used = (seen.get(linkId) || 0) + qty;
      seen.set(linkId, used);
      const remaining = getRemaining(db, linkId);
      if (used > remaining) throw new Error('「' + link.carrier + '」领用数量超过剩余库存（剩余 ' + remaining + ' 个）');
      let info;
      try {
        info = db.prepare(`INSERT INTO ${TABLE_ISSUE}
          (customer_id,link_id,customer_name,carrier,quantity,issue_time,issued_by,remark,created_by,created_by_id)
          VALUES (?,?,?,?,?,?,?,?,?,?)`)
          .run(link.customer_id, linkId, link.customer_name, link.carrier, qty, t,
            issuedBy, clean(body.remark), operatorName({ user }), user.user_id);
      } catch (e) {
        if (/no such column.*issued_by/i.test(e.message || '')) {
          throw new Error('数据库尚未升级（缺少领用人字段 issued_by），请联系管理员重启服务执行迁移');
        }
        throw e;
      }
      result.push({ issue_id: Number(info.lastInsertRowid), link_id: linkId, carrier: link.carrier, quantity: qty });
    }
    return { rows: result, total_quantity: result.reduce((s, x) => s + x.quantity, 0) };
  });
}

// ---------- 库存统计（按客户+快递实时聚合，排除软删） ----------
function stockRows(db, query) {
  const q = query || {};
  const where = ['l.is_deleted=0'];
  const params = [];
  const cid = clean(q.customer_id);
  if (cid) { where.push('l.customer_id=?'); params.push(cid); }
  // ★ 客户名称模糊搜索（库存统计）
  const cq = clean(q.customer_q);
  if (cq) { where.push('l.customer_name LIKE ? ESCAPE char(92)'); params.push('%' + escLike(cq) + '%'); }
  const carrier = clean(q.carrier);
  if (carrier) { where.push('l.carrier LIKE ? ESCAPE char(92)'); params.push('%' + escLike(carrier) + '%'); }
  const w = 'WHERE ' + where.join(' AND ');
  const rows = db.prepare(`SELECT l.link_id,l.customer_id,l.customer_name,l.carrier,l.current_price,
    COALESCE(rs.total_recharge,0) AS total_recharge,
    COALESCE(iss.total_issued,0) AS total_issued
    FROM ${TABLE_LINK} l
    LEFT JOIN (SELECT link_id, SUM(waybill_count) AS total_recharge FROM ${TABLE_RECORD}
               WHERE scope='customer' AND is_deleted=0 GROUP BY link_id) rs ON rs.link_id=l.link_id
    LEFT JOIN (SELECT link_id, SUM(quantity) AS total_issued FROM ${TABLE_ISSUE}
               WHERE is_deleted=0 GROUP BY link_id) iss ON iss.link_id=l.link_id
    ${w}
    ORDER BY l.customer_name, l.carrier`).all(...params);
  return rows.map((r) => ({ ...r, remaining: r.total_recharge - r.total_issued }));
}

// ---------- 按月对账报表（纯只读聚合，零表结构改动） ----------
/**
 * 解析对账区间：month=YYYY-MM 取当月 [月初, 下月初)；否则用 dateFrom/dateTo 自定义区间。
 * 统一返回 'YYYY-MM-DD HH:mm' 字符串，与 recharge_time / issue_time 的落库格式一致，
 * 左闭右开 [start, next) 比较，跨月不重不漏。
 */
function monthRange(query) {
  const q = query || {};
  const month = clean(q.month);
  if (month) {
    const m = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(month);
    if (!m) throw new Error('月份格式应为 YYYY-MM');
    const y = Number(m[1]), mo = Number(m[2]);
    const start = y + '-' + String(mo).padStart(2, '0') + '-01 00:00';
    const ny = mo === 12 ? y + 1 : y;
    const nm = mo === 12 ? 1 : mo + 1;
    const next = ny + '-' + String(nm).padStart(2, '0') + '-01 00:00';
    return { start, next, label: month };
  }
  const from = clean(q.dateFrom || q.start);
  const to = clean(q.dateTo || q.end);
  if (!from || !to) throw new Error('请选择月份或时间段');
  const fd = /^(\d{4}-\d{2}-\d{2})/.exec(from);
  const td = /^(\d{4}-\d{2}-\d{2})/.exec(to);
  if (!fd || !td || !isValidYMD(fd[1]) || !isValidYMD(td[1])) throw new Error('时间段格式应为 YYYY-MM-DD');
  if (fd[1] > td[1]) throw new Error('开始日期不能晚于结束日期');
  const d = new Date(td[1] + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + 1);
  return { start: fd[1] + ' 00:00', next: d.toISOString().slice(0, 10) + ' 00:00', label: fd[1] + ' ~ ' + td[1] };
}

/**
 * 客户+快递维度月报：期初 / 本月充值（含退款负数）/ 本月领用 / 期末 / 本月充值金额。
 * 关键：rec / iss 两个 CTE 各只扫一遍表，用 CASE WHEN 一次分桶算出「期初(<start)」与
 * 「本月(>=start AND <next)」，避免按 link_id 逐个查两次（N 个关系 = 2N 次查询）。
 * 复杂度 O(记录总数)，与所选月份无关；期初包含历史退款负数，口径与库存实时统计一致。
 */
function monthlyStockRows(db, query) {
  const { start, next, label } = monthRange(query);
  const q = query || {};
  const params = [start, start, next, start, next, start, start, next];
  let extra = '';
  const cid = clean(q.customer_id);
  if (cid) { extra = ' AND l.customer_id=?'; params.push(cid); }
  const cq = clean(q.customer_q);
  if (cq) { extra += ' AND l.customer_name LIKE ? ESCAPE char(92)'; params.push('%' + escLike(cq) + '%'); }
  const rows = db.prepare(`WITH rec AS (
      SELECT link_id,
        SUM(CASE WHEN recharge_time <  ? THEN waybill_count ELSE 0 END) AS opening_rec,
        SUM(CASE WHEN recharge_time >= ? AND recharge_time < ? THEN waybill_count ELSE 0 END) AS month_rec,
        SUM(CASE WHEN recharge_time >= ? AND recharge_time < ? THEN amount ELSE 0 END) AS month_amount
      FROM ${TABLE_RECORD}
      WHERE is_deleted=0 AND scope='customer' AND link_id IS NOT NULL GROUP BY link_id
    ), iss AS (
      SELECT link_id,
        SUM(CASE WHEN issue_time <  ? THEN quantity ELSE 0 END) AS opening_iss,
        SUM(CASE WHEN issue_time >= ? AND issue_time < ? THEN quantity ELSE 0 END) AS month_iss
      FROM ${TABLE_ISSUE}
      WHERE is_deleted=0 GROUP BY link_id
    )
    SELECT l.customer_name, l.carrier,
      COALESCE(r.opening_rec,0)-COALESCE(i.opening_iss,0) AS opening,
      COALESCE(r.month_rec,0) AS month_recharge,
      COALESCE(i.month_iss,0) AS month_issue,
      COALESCE(r.opening_rec,0)-COALESCE(i.opening_iss,0)
        +COALESCE(r.month_rec,0)-COALESCE(i.month_iss,0) AS closing,
      COALESCE(r.month_amount,0) AS month_amount
    FROM ${TABLE_LINK} l
    LEFT JOIN rec r ON r.link_id=l.link_id
    LEFT JOIN iss i ON i.link_id=l.link_id
    WHERE l.is_deleted=0${extra}
    ORDER BY l.customer_name, l.carrier`).all(...params);
  return { start, next, label, rows };
}

/**
 * 快递公司维度流水（可选区块）：快递充值无领用记录，只有充值流水，
 * 展示期初单号 / 本月充值单号 / 本月充值金额 / 期末单号。
 */
function monthlyExpressRows(db, query) {
  const { start, next, label } = monthRange(query);
  const rows = db.prepare(`SELECT co.company_name,
      SUM(CASE WHEN r.recharge_time <  ? THEN r.waybill_count ELSE 0 END) AS opening,
      SUM(CASE WHEN r.recharge_time >= ? AND r.recharge_time < ? THEN r.waybill_count ELSE 0 END) AS month_recharge,
      SUM(CASE WHEN r.recharge_time >= ? AND r.recharge_time < ? THEN r.amount ELSE 0 END) AS month_amount,
      SUM(CASE WHEN r.recharge_time <  ? THEN r.waybill_count ELSE 0 END) AS closing
    FROM ${TABLE_RECORD} r
    JOIN ${TABLE_COMPANY} co ON co.company_id=r.company_id
    WHERE r.is_deleted=0 AND r.scope='express' AND r.company_id IS NOT NULL
    GROUP BY co.company_id, co.company_name
    ORDER BY co.company_name`).all(start, start, next, start, next, next);
  return { start, next, label, rows };
}

/**
 * ★ 公司×店铺成本拆分月报（2026-11-29 重构为独立 rc_shops）：
 * 快递充值（scope='express'）按「快递公司 × 平台 × 店铺(shop_id)」分组聚合，
 * 未绑店铺的历史记录归入「（未指定）」行。纯只读聚合，零表结构改动。
 */
function monthlyShopRows(db, query) {
  const { start, next, label } = monthRange(query);
  const rows = db.prepare(`SELECT co.company_name,
      COALESCE(NULLIF(p.platform_name || '-' || s.shop_name, '-'), '（未指定）') AS shop_name,
      SUM(CASE WHEN r.recharge_time >= ? AND r.recharge_time < ? THEN r.waybill_count ELSE 0 END) AS month_recharge,
      SUM(CASE WHEN r.recharge_time >= ? AND r.recharge_time < ? THEN r.amount ELSE 0 END) AS month_amount
    FROM ${TABLE_RECORD} r
    JOIN ${TABLE_COMPANY} co ON co.company_id=r.company_id
    LEFT JOIN ${TABLE_SHOPS} s ON s.shop_id = r.shop_id
    LEFT JOIN ${TABLE_PLATFORMS} p ON p.platform_id = s.platform_id
    WHERE r.is_deleted=0 AND r.scope='express' AND r.company_id IS NOT NULL
    GROUP BY co.company_id, co.company_name, r.shop_id
    HAVING month_recharge > 0 OR month_amount > 0
    ORDER BY co.company_name, shop_name`).all(start, next, start, next);
  return { start, next, label, rows };
}

// ---------- 平台与店铺（独立账本，与系统客户资料彻底解耦） ----------
function listPlatforms(db, query) {
  const q = clean(query && query.q);
  const includeDeleted = query && query.includeDeleted === '1';
  const where = [];
  const params = [];
  if (!includeDeleted) where.push('is_deleted=0');
  if (q) { where.push('platform_name LIKE ? ESCAPE char(92)'); params.push('%' + escLike(q) + '%'); }
  const sql = where.length ? 'WHERE ' + where.join(' AND ') : '';
  const rows = db.prepare(`SELECT p.*, (SELECT COUNT(*) FROM ${TABLE_SHOPS} s WHERE s.platform_id=p.platform_id AND s.is_deleted=0) AS shop_count
    FROM ${TABLE_PLATFORMS} p ${sql} ORDER BY p.sort, p.platform_id DESC`).all(...params);
  return { data: rows, total: rows.length };
}
function createPlatform(db, body) {
  const name = clean(body.platform_name);
  if (!name) throw new Error('平台名称必填');
  if (db.prepare(`SELECT 1 FROM ${TABLE_PLATFORMS} WHERE platform_name=? AND is_deleted=0`).get(name)) {
    throw new Error('平台名称已存在');
  }
  const sort = Number(body.sort);
  const info = db.prepare(`INSERT INTO ${TABLE_PLATFORMS} (platform_name,sort) VALUES (?,?)`)
    .run(name, Number.isInteger(sort) ? sort : 0);
  return Number(info.lastInsertRowid);
}
function updatePlatform(db, id, body) {
  const old = db.prepare(`SELECT * FROM ${TABLE_PLATFORMS} WHERE platform_id=? AND is_deleted=0`).get(Number(id));
  if (!old) { const e = new Error('平台不存在'); e.code = 404; throw e; }
  const name = clean(body.platform_name) || old.platform_name;
  if (db.prepare(`SELECT 1 FROM ${TABLE_PLATFORMS} WHERE platform_name=? AND is_deleted=0 AND platform_id<>?`).get(name, id)) {
    throw new Error('平台名称已存在');
  }
  const sort = Number(body.sort);
  db.prepare(`UPDATE ${TABLE_PLATFORMS} SET platform_name=?, sort=? WHERE platform_id=?`)
    .run(name, Number.isInteger(sort) ? sort : old.sort, Number(id));
  return Number(id);
}
function deletePlatform(db, id) {
  const old = db.prepare(`SELECT * FROM ${TABLE_PLATFORMS} WHERE platform_id=? AND is_deleted=0`).get(Number(id));
  if (!old) { const e = new Error('平台不存在'); e.code = 404; throw e; }
  const n = db.prepare(`SELECT COUNT(*) n FROM ${TABLE_SHOPS} WHERE platform_id=? AND is_deleted=0`).get(Number(id)).n;
  if (n > 0) { const e = new Error('该平台下还有 ' + n + ' 家店铺，请先删除或转移店铺'); e.code = 400; throw e; }
  db.prepare(`UPDATE ${TABLE_PLATFORMS} SET is_deleted=1 WHERE platform_id=?`).run(Number(id));
  return Number(id);
}
function listShops(db, query) {
  const q = clean(query && query.q);
  const platformId = Number(query && query.platform_id);
  const includeDeleted = query && query.includeDeleted === '1';
  const where = ['1=1'];
  const params = [];
  if (!includeDeleted) where.push('s.is_deleted=0 AND p.is_deleted=0');
  if (Number.isInteger(platformId) && platformId > 0) { where.push('s.platform_id=?'); params.push(platformId); }
  if (q) {
    where.push('(s.shop_name LIKE ? ESCAPE char(92) OR p.platform_name LIKE ? ESCAPE char(92))');
    const like = '%' + escLike(q) + '%';
    params.push(like, like);
  }
  const rows = db.prepare(`SELECT s.shop_id, s.platform_id, s.shop_name, p.platform_name,
      p.platform_name || '-' || s.shop_name AS display_name
    FROM ${TABLE_SHOPS} s JOIN ${TABLE_PLATFORMS} p ON p.platform_id = s.platform_id
    WHERE ${where.join(' AND ')}
    ORDER BY p.sort, p.platform_name, s.shop_name`).all(...params);
  return { data: rows, total: rows.length };
}
function createShop(db, body) {
  const name = clean(body.shop_name);
  if (!name) throw new Error('店铺名称必填');
  const platformId = Number(body.platform_id);
  const p = db.prepare(`SELECT 1 FROM ${TABLE_PLATFORMS} WHERE platform_id=? AND is_deleted=0`).get(platformId);
  if (!p) throw new Error('所属平台不存在或已删除');
  if (db.prepare(`SELECT 1 FROM ${TABLE_SHOPS} WHERE platform_id=? AND shop_name=? AND is_deleted=0`).get(platformId, name)) {
    throw new Error('该平台下店铺名称已存在');
  }
  const info = db.prepare(`INSERT INTO ${TABLE_SHOPS} (platform_id,shop_name) VALUES (?,?)`).run(platformId, name);
  return Number(info.lastInsertRowid);
}
function updateShop(db, id, body) {
  const old = db.prepare(`SELECT * FROM ${TABLE_SHOPS} WHERE shop_id=? AND is_deleted=0`).get(Number(id));
  if (!old) { const e = new Error('店铺不存在'); e.code = 404; throw e; }
  const name = clean(body.shop_name) || old.shop_name;
  const platformId = Number(body.platform_id) || old.platform_id;
  const p = db.prepare(`SELECT 1 FROM ${TABLE_PLATFORMS} WHERE platform_id=? AND is_deleted=0`).get(platformId);
  if (!p) throw new Error('所属平台不存在或已删除');
  if (db.prepare(`SELECT 1 FROM ${TABLE_SHOPS} WHERE platform_id=? AND shop_name=? AND is_deleted=0 AND shop_id<>?`).get(platformId, name, id)) {
    throw new Error('该平台下店铺名称已存在');
  }
  db.prepare(`UPDATE ${TABLE_SHOPS} SET platform_id=?, shop_name=? WHERE shop_id=?`).run(platformId, name, Number(id));
  return Number(id);
}
function deleteShop(db, id) {
  const old = db.prepare(`SELECT * FROM ${TABLE_SHOPS} WHERE shop_id=? AND is_deleted=0`).get(Number(id));
  if (!old) { const e = new Error('店铺不存在'); e.code = 404; throw e; }
  const n = db.prepare(`SELECT COUNT(*) n FROM ${TABLE_RECORD} WHERE scope='express' AND shop_id=? AND is_deleted=0`).get(Number(id)).n;
  if (n > 0) { const e = new Error('该店铺已有 ' + n + ' 条充值记录，不能删除（历史账目不可变）'); e.code = 400; throw e; }
  db.prepare(`DELETE FROM rc_company_shops WHERE shop_id=?`).run(Number(id));
  db.prepare(`UPDATE ${TABLE_SHOPS} SET is_deleted=1 WHERE shop_id=?`).run(Number(id));
  return Number(id);
}

// 日历「有数据」标注：按 scope 取有充值记录的日期集合（yyyy-MM-dd）。
// 与 queryRecords 共用 scope 口径；仅做日期 DISTINCT，不暴露金额/单号。
function recordCoverage(db, query) {
  const q = query || {};
  const scope = q.scope === 'customer' ? 'customer' : 'express';
  const from = clean(q.dateFrom);
  const to = clean(q.dateTo);
  const where = ["scope=?", "is_deleted=0", "recharge_time IS NOT NULL AND recharge_time<>''"];
  const params = [scope];
  if (from) { where.push('recharge_time >= ?'); params.push(from.length === 10 ? from + ' 00:00' : from); }
  if (to) { where.push('recharge_time <= ?'); params.push(to.length === 10 ? to + ' 23:59' : to); }
  const rows = db.prepare(`SELECT DISTINCT substr(recharge_time,1,10) day FROM ${TABLE_RECORD}
    WHERE ${where.join(' AND ')} ORDER BY day`).all(...params);
  return { days: rows.map((r) => r.day) };
}

module.exports = {
  TABLE_COMPANY, TABLE_EXP_PH, TABLE_LINK, TABLE_CUST_PH, TABLE_RECORD, TABLE_ISSUE,
  TABLE_PLATFORMS, TABLE_SHOPS, TABLE_ACCOUNT,
  clean, operatorName, round4, round2, parsePositive, parseAmount, parseTime, floorCount,
  validImage, parsePagination, extractImage, resolveScopeRefs, withImmediateTx,
  listPlatforms, createPlatform, updatePlatform, deletePlatform,
  listShops, createShop, updateShop, deleteShop,
  listCompanies, createCompany, updateCompany, deleteCompany, companyHistory,
  sanitizeShopIds, replaceCompanyShops, listCompanyShops,
  listCustomers, listLinks, listLinksGrouped, createLink, updateLink, deleteLink, linkHistory,
  queryRecords, queryRecordsGrouped, recordCoverage, getRecord, readImage, createRecord, updateRecord,
  markRecordDeleted, markBatchDeleted,
  queryIssues, getIssue, getRemaining, createIssue, createIssuesBatch, updateIssue, markIssueDeleted,
  listAccounts, createAccount, getAccount, updateAccount, deleteAccount,
  stockRows, monthRange, monthlyStockRows, monthlyExpressRows, monthlyShopRows,
};
