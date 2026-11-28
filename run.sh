#!/bin/sh
# ============================================================================
#  【铁律·绝对不覆盖持久化目录的数据】（2026-11-23 修订）
# ----------------------------------------------------------------------------
#  架构认知升级：TraeSite 的 $HOME/.wbapp-erp-data/ 跨 deployment 保留！
#  之前误以为每次 deployments create 都会清空 $HOME → 用包内恢复包注入。
#  实际上持久化目录一直存在、自动备份一直在更新，run.sh 注入反而成了
#  「用旧快照覆盖新数据」的元凶（11/23 数据丢失根因）。
#
#  新原则：
#    ① run.sh 只做「创建目录 + 找到可用库 + 交给 Node」
#    ② 绝不执行 cp 恢复包 → 持久库（那会覆盖真实数据）
#    ③ 自愈逻辑只在「持久库完全不存在」时才介入，且优先从
#       持久化目录自身的 backups/ 里找最新快照恢复
#    ④ 包内 data/erp.restore-from-local.db 仅作为「首次部署」场景的
#       最后兜底（Site 从未启动过 → 连 backups/ 都没有）
#    ⑤ 日常自愈（空库 / 部分丢失 / _bak 表残留）全部由 Node 进程
#       里的 trySelfHeal() / restoreFromBakTables() 处理，run.sh 不碰
# ============================================================================
cd "$(dirname "$0")"

PERSIST_DIR="${HOME}/.wbapp-erp-data"
PERSIST_DB="${PERSIST_DIR}/erp.db"
PERSIST_BACKUPS="${PERSIST_DIR}/backups"
BUNDLE_BACKUP="./data/erp.restore-from-local.db"

mkdir -p "$PERSIST_DIR" "$PERSIST_BACKUPS"

# ---------- 分支 1：持久库已经存在（绝大多数情况） ----------
if [ -f "$PERSIST_DB" ]; then
  echo "[run] ✅ 持久库已存在，跳过 run.sh 注入 → 交给 Node 进程内自愈（trySelfHeal + restoreFromBakTables）"
  exec node src/server.js
fi

# ---------- 分支 2：持久库不存在（首次部署 OR 真·deploy_resource 重置） ----------
echo "[run] ⚠️  持久库不存在 → 尝试自愈恢复"

# 2a：优先从持久化目录自身的 backups/ 扫描最新快照
#     backupScheduler 每 6h 自动备份；即使 deploy_resource 真换了，
#     如果 backups/ 目录跨 deployment 保留，这里就能恢复到最近一次快照
LATEST_SNAPSHOT=""
if [ -d "$PERSIST_BACKUPS" ]; then
  # 文件名约定：erp-YYYYMMDD-HHMMSS.db（定时）或 erp-<ts>-pre-migrate.db
  # 按修改时间倒序取第一个
  LATEST_SNAPSHOT=$(ls -t "$PERSIST_BACKUPS"/erp-*.db 2>/dev/null | head -n 1)
fi

if [ -n "$LATEST_SNAPSHOT" ] && [ -f "$LATEST_SNAPSHOT" ]; then
  SNAP_SIZE=$(stat -c %s "$LATEST_SNAPSHOT" 2>/dev/null || stat -f %z "$LATEST_SNAPSHOT" 2>/dev/null || echo "?")
  SNAP_MTIME=$(stat -c %y "$LATEST_SNAPSHOT" 2>/dev/null || stat -f %Sm "$LATEST_SNAPSHOT" 2>/dev/null || echo "?")
  echo "[run] 🔄 从持久化目录 backups/ 恢复 → $LATEST_SNAPSHOT (size=$SNAP_SIZE, mtime=$SNAP_MTIME)"
  cp "$LATEST_SNAPSHOT" "$PERSIST_DB"
  echo "[run] ✅ 恢复完成"
  exec node src/server.js
fi

# 2b：backups/ 也空 → 最后兜底用包内恢复包（仅首次部署有效）
if [ -f "$BUNDLE_BACKUP" ]; then
  BUNDLE_SIZE=$(stat -c %s "$BUNDLE_BACKUP" 2>/dev/null || stat -f %z "$BUNDLE_BACKUP" 2>/dev/null || echo "?")
  BUNDLE_MTIME=$(stat -c %y "$BUNDLE_BACKUP" 2>/dev/null || stat -f %Sm "$BUNDLE_BACKUP" 2>/dev/null || echo "?")
  echo "[run] 🔄 backups/ 也为空 → 用包内恢复包（首次部署兜底） size=$BUNDLE_SIZE, mtime=$BUNDLE_MTIME"
  cp "$BUNDLE_BACKUP" "$PERSIST_DB"
  echo "[run] ✅ 恢复完成（注意：这是打包时的快照，不是线上最新数据）"
  exec node src/server.js
fi

# 2c：全部兜底都没 → Node 会建全新空库 + 跑种子
echo "[run] ⚠️  无任何可用备份 → Node 将初始化全新空库"
exec node src/server.js
