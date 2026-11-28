// ============================================================================
//  回收站核心服务（2026-11-26）
//  ----------------------------------------------------------------------------
//  设计约束：
//   1) 删除端点的改造必须「先归档、后删除」；归档失败（如 payload 过大）应阻断
//      删除（fail-closed），避免数据进了黑洞却无法恢复。
//   2) payload 按「恢复时的插入顺序」保存：父表在前、子表在后。恢复时按数组
//      顺序逐表 INSERT；彻底删除（purge）当前版本不做任何原表操作（数据早在
//      用户删除时就已物理删除，回收站只保存快照）。
//   3) 软删除模式（客户资料 is_deleted=1）：meta.softUpdate = { table, set, where,
//      params }，恢复时执行 UPDATE ... 改回标记，绝不 INSERT 重插。
//   4) 30 天自动过期：expires_at = deleted_at + 30 天；定时/启动清理直接 DELETE
//      过期的 recycle_bin 行（快照本身也清理，符合「30 天数据自动清理」）。
// ============================================================================
const db = require('../db');

const RETENTION_DAYS = 30;

// 单表归档行数上限：超过此值的批量清空（如 230 万行订单导入）不做逐行快照，
// 只保留行数/筛选条件等元数据，避免回收站把数据库撑爆、删除接口卡死。
// 这类条目标记 meta.incomplete=true，恢复接口会明确拒绝并提示用备份恢复。
const MAX_ROWS_PER_TABLE = Math.max(1000, Number(process.env.ERP_RECYCLE_MAX_ROWS || 50000));

// ---------- 小工具 ----------
const asText = (v) => (v == null ? '' : String(v));
function jsonParse(text, fallback) {
  if (!text) return fallback;
  try { return JSON.parse(text); } catch (_) { return fallback; }
}

function actorOf(req) {
  const u = (req && req.user) || {};
  return {
    id: u.user_id == null ? null : u.user_id,
    name: String(u.display_name || u.username || '未知用户').slice(0, 80),
  };
}

/**
 * 归档一批即将/已经被删除的行。
 * @param {Object} opts
 *   module:     模块名（展示）
 *   table:      主表名
 *   recordId:   主记录 id（可逗号拼接）
 *   label:      列表展示名
 *   tables:     [{ table, pk, rows }] —— 按恢复插入顺序排列（父表在前）；rows 为原始行对象数组
 *   extras:     额外元数据（如归档单附带删除的报告），合并进 payload
 *   deleteMode: 'insert'（默认，物理删除后重插）| 'soft'（软标记还原）
 *   softUpdate: deleteMode='soft' 时必填：{ table, set, where, params }（UPDATE 片段，不含关键词）
 *   note:       备注（如删除原因/批量条数）
 *   req:        Express 请求（取 user）
 * @returns {number} 新建的 recycle_bin.id
 */
function archiveRows(opts = {}) {
  const actor = actorOf(opts.req);
  const moduleName = asText(opts.module).slice(0, 60);
  const tableName = asText(opts.table).slice(0, 80);
  const recordId = asText(opts.recordId).slice(0, 500);
  const label = asText(opts.label).slice(0, 200);
  const deleteMode = opts.deleteMode === 'soft' ? 'soft' : 'insert';
  let tables = Array.isArray(opts.tables) ? opts.tables : [];
  let truncated = false;
  let totalRows = 0;
  // 大批量保护：逐表裁剪到上限；一旦裁剪，整条快照标记 incomplete（不可恢复，
  // 但仍保留计数/条件元数据作为审计线索）。
  for (const t of tables) {
    totalRows += (t.rows || []).length;
    if (Array.isArray(t.rows) && t.rows.length > MAX_ROWS_PER_TABLE) {
      t.rows = t.rows.slice(0, MAX_ROWS_PER_TABLE);
      t.truncated = true;
      truncated = true;
    }
  }
  const payload = JSON.stringify({ tables, extras: opts.extras || {} });
  const meta = JSON.stringify({
    softUpdate: deleteMode === 'soft' ? (opts.softUpdate || null) : null,
    note: opts.note || '',
    tool: 'recycle-bin',
    incomplete: truncated,
    totalRows,
    restoreUpdates: opts.restoreUpdates || [],
  });

  // expires_at 用 SQLite 的 datetime('now','localtime','+30 days')，避免 JS/DB 时区分歧
  const info = db.prepare(`
    INSERT INTO recycle_bin
      (module, table_name, record_id, label, payload, delete_mode,
       deleted_by, deleted_by_name, deleted_at, expires_at, meta)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now','localtime'),
            datetime('now','localtime','+${RETENTION_DAYS} days'), ?)
  `).run(moduleName, tableName, recordId, label, payload, deleteMode,
    actor.id, actor.name, meta);
  return Number(info.lastInsertRowid);
}

/**
 * 恢复一条回收站记录。
 * @returns {{ok:true, restoredTables:Array, soft:boolean}|{ok:false, error:string, code?:string}}
 */
function restore(id) {
  const row = db.prepare('SELECT * FROM recycle_bin WHERE id=?').get(id);
  if (!row) return { ok: false, error: '回收站记录不存在', code: 404 };
  if (row.restored_at) return { ok: false, error: '该记录已恢复，请勿重复操作', code: 409 };

  const payload = jsonParse(row.payload, {});
  const meta = jsonParse(row.meta, {});

  // 大批量被裁剪过的快照：没有完整行，拒绝自动恢复（避免只恢复一部分造成数据错乱）
  if (meta.incomplete) {
    return { ok: false, error: '该批量删除数据量过大，快照仅保留摘要，无法自动恢复；请用删除前的整库备份恢复', code: 400 };
  }

  // 软删除：执行原恢复 UPDATE（如 customers.is_deleted=0）
  if (row.delete_mode === 'soft') {
    const su = meta.softUpdate;
    if (!su || !su.table || !su.set || !su.where) {
      return { ok: false, error: '软删除快照缺少恢复指令，无法自动恢复', code: 400 };
    }
    try {
      const sql = `UPDATE ${su.table} SET ${su.set} WHERE ${su.where}`;
      const params = Array.isArray(su.params) ? su.params : [];
      const info = db.prepare(sql).run(...params);
      if (!info.changes) {
        return { ok: false, error: '恢复失败：原记录可能已被清理或手动改回', code: 409 };
      }
      db.prepare("UPDATE recycle_bin SET restored_at=datetime('now','localtime'), expires_at=datetime('now','localtime','+" + RETENTION_DAYS + " days') WHERE id=?").run(row.id);
      return { ok: true, restoredTables: [su.table], soft: true };
    } catch (e) {
      return { ok: false, error: '恢复失败：' + e.message, code: 500 };
    }
  }

  // 物理删除：按 payload.tables 顺序插回
  const tables = Array.isArray(payload.tables) ? payload.tables : [];
  if (!tables.length) {
    return { ok: false, error: '快照中没有可恢复的数据', code: 400 };
  }
  try {
    db.exec('BEGIN');
    const inserted = [];
    for (const t of tables) {
      if (!t || !t.table || !Array.isArray(t.rows) || !t.rows.length) continue;
      const cols = Object.keys(t.rows[0]);
      if (!cols.includes(t.pk)) {
        throw new Error(`${t.table} 快照缺少主键列 ${t.pk}`);
      }
      const placeholders = cols.map(() => '?').join(',');
      const sql = `INSERT INTO ${t.table} (${cols.join(',')}) VALUES (${placeholders})`;
      const stmt = db.prepare(sql);
      for (const r of t.rows) {
        stmt.run(...cols.map((c) => (r[c] === undefined ? null : r[c])));
      }
      inserted.push(t.table);
    }
    // 恢复后的跟随 UPDATE（如蟹卡订单删除时把库存置为 available，恢复时需改回 assigned）
    if (Array.isArray(meta.restoreUpdates)) {
      for (const u of meta.restoreUpdates) {
        if (!u || !u.table || !u.set || !u.where) continue;
        db.prepare(`UPDATE ${u.table} SET ${u.set} WHERE ${u.where}`).run(...(u.params || []));
      }
    }
    db.prepare("UPDATE recycle_bin SET restored_at=datetime('now','localtime'), expires_at=datetime('now','localtime','+" + RETENTION_DAYS + " days') WHERE id=?").run(row.id);
    db.exec('COMMIT');
    return { ok: true, restoredTables: inserted, soft: false };
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch (_) {}
    // 主键/唯一键冲突：说明原记录已存在（用户可能已从其他入口恢复）
    if (/UNIQUE constraint|FOREIGN KEY/i.test(e.message || '')) {
      return { ok: false, error: '恢复失败：原数据已存在或关联数据缺失，请勿重复恢复', code: 409 };
    }
    return { ok: false, error: '恢复失败：' + e.message, code: 500 };
  }
}

/** 彻底删除回收站条目（不触碰原业务表；快照本身永久移除） */
function purge(id) {
  const info = db.prepare('DELETE FROM recycle_bin WHERE id=?').run(id);
  return info.changes > 0;
}

/** 30 天过期清理：删除所有已过期的快照行 */
function purgeExpired() {
  const info = db.prepare("DELETE FROM recycle_bin WHERE expires_at < datetime('now','localtime')").run();
  const n = info.changes || 0;
  if (n > 0) console.log(`[recycle-bin] 已自动清理 ${n} 条超过 ${RETENTION_DAYS} 天的过期记录`);
  return n;
}

module.exports = {
  RETENTION_DAYS,
  archiveRows,
  restore,
  purge,
  purgeExpired,
};
