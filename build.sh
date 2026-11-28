#!/bin/sh
set -eu

export NPM_CONFIG_REGISTRY='https://registry.npmjs.org/'
npm ci --registry='https://registry.npmjs.org/'
npm prune --omit=dev
mkdir -p dist

# 【永久规则 1】生成构建版本号（git short SHA + Unix timestamp）
SHA=$(git rev-parse --short HEAD 2>/dev/null || echo "unknown")
TS=$(date +%s)
VJ="{\"build_version\":\"${SHA}-${TS}\",\"build_time\":\"$(date -Iseconds)\"}"
echo "$VJ" > version.json
echo "$VJ" > dist/version.json

cp run.sh dist/
cp package.json dist/
cp package-lock.json dist/
cp -R src dist/src
cp -R public dist/public
cp -R node_modules dist/node_modules

if [ -d templates ]; then cp -R templates dist/templates; fi

# ============================================================================
#  ★ 2026-11-23 最终确定的架构（已实战验证）：
#  ----------------------------------------------------------------------------
#  铁证：deployments create → 新 deploy_resource → $HOME 是空目录 →
#  ~/.wbapp-erp-data/backups/ 也跟着没了。**没有任何东西跨 deployment 保留**。
#  之前尝试的 Plan C（依赖持久化目录自身的 backups/）死路一条。
#
#  所以：发布包里的 data/erp.restore-from-local.db 是**唯一**能跨 deployment
#  保留业务数据的通道。run.sh 三级 fallback：
#    1) 持久库存在 → 跳过（Node trySelfHeal 扫自身 backups/ 自愈）
#    2) backups/ 有快照 → 用快照（如果 deploy_resource 真复用了）
#    3) 包内恢复包 → 用恢复包（新 deploy_resource 首次启动）
#
#  恢复包在本地由 deploy.js 负责 prepublish-export 后拷入 source dir，
#  本脚本只负责把它从 source dir/data/ 移到 dist/data/。
# ============================================================================
if [ -f data/erp.restore-from-local.db ]; then
  mkdir -p dist/data
  cp data/erp.restore-from-local.db dist/data/
  echo "[build] ✅ 已打入恢复包 data/erp.restore-from-local.db ($(wc -c < data/erp.restore-from-local.db) 字节)"
else
  echo "[build] ⚠️  恢复包不存在！run.sh 将只能依赖持久化目录自身的 backups/ 恢复，"
  echo "[build]    如果这是新 deploy_resource，持久化目录也是空的 → 会得到空库。"
  echo "[build]    请确认 deploy.js 已正确将恢复包放进 source dir/data/"
fi

chmod 755 dist/run.sh
echo "[build] ✅ 构建完成"
