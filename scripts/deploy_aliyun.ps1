<#
.SYNOPSIS
  一键【零停机】发布 light-erp 到阿里云轻量服务器（蓝绿部署 + nginx）。

.DESCRIPTION
  架构：nginx 常驻 80 端口 -> upstream 在 blue(:3001) / green(:3002) 之间切换。
  发布流程：本机打包 -> scp -> 部署到【空闲槽位】-> 启动并等待其内部健康检查通过
  -> nginx 原子切流到新槽位 -> 停掉旧实例。全程至少有一个实例在服务，用户无感。

  数据安全铁律：打包【绝不包含任何数据库文件】；线上库在代码包之外
  /var/lib/light-erp/erp.db，本脚本永不触碰它。

  用法（本机 PowerShell，进入 D:\数据中心网站\light-erp）：
    .\scripts\deploy_aliyun.ps1                 # 蓝绿零停机发布
    .\scripts\deploy_aliyun.ps1 -DryRun         # 只打包验证，不上传不切流
    .\scripts\deploy_aliyun.ps1 -SkipHealth     # 不等新实例健康检查（不推荐）

  一次性切换（nginx + systemd 模板）已由 .tmp_setup_bluegreen.sh 完成。
  若需回滚：改 nginx 配置里的 upstream 端口再 nginx -s reload 即可。
#>
[CmdletBinding()]
param(
  [string]$HostName        = '120.53.25.43',
  [string]$User            = 'root',
  [string]$RemoteDir       = '/opt',
  [string]$HealthPath      = '/api/health',
  [int]$HealthTimeoutSec   = 180,
  [int]$HealthPort         = 80,
  [string]$NginxConfig     = '/etc/nginx/sites-available/light-erp',
  [switch]$SkipHealth,
  [switch]$DryRun
)

$ErrorActionPreference = 'Continue'
$ROOT = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$ts   = Get-Date -Format 'yyyyMMdd-HHmmss'
$pkgName = "light-erp-$ts.tar.gz"
$tmp     = [System.IO.Path]::GetTempPath()
$stage   = Join-Path $tmp "light-erp-stage-$ts"
$pkgPath = Join-Path $tmp $pkgName

function Write-Step($m) { Write-Host "`n=== $m ===" -ForegroundColor Cyan }
function Fail($m) { Write-Host "`n❌ [deploy] $m" -ForegroundColor Red; Write-Host "❌ 发布已中止，线上数据库未受影响，当前服务未切换。"; exit 1 }
# 把脚本文本按 UTF8 编成 base64，通过 ssh 在远端解码执行，彻底规避 CRLF/引号转义问题
function Invoke-RemoteScript([string]$sshTarget, [string]$script, [string]$interpreter) {
  $b64 = [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($script))
  & ssh $sshTarget "echo $b64 | base64 -d | $interpreter" | Out-Host
  return $LASTEXITCODE
}

# ---------------------------------------------------------------- 0. 预检
Write-Step '0. 预检'
foreach ($c in 'ssh','scp','tar','robocopy') {
  if (-not (Get-Command $c -ErrorAction SilentlyContinue)) { Fail "缺少命令：$c" }
}
Write-Host "源码目录：$ROOT"
Write-Host "目标服务器：$User@$HostName -> 蓝绿槽位 /opt/light-erp-{blue,green}（nginx :80 切流）"
if ($DryRun) { Write-Warning 'DRY-RUN：只打包并做安全校验，不上传、不切流。' }

$sshTarget = "$User@$HostName"
$probe = & ssh -o BatchMode=yes -o ConnectTimeout=6 $sshTarget 'echo LIGHTERP_SSH_OK' 2>$null
if ($LASTEXITCODE -ne 0 -or ($probe -notmatch 'LIGHTERP_SSH_OK')) {
  Write-Warning '未检测到 SSH 免密：接下来 scp/ssh 会分别提示输入密码（最多 3 次）。'
  Write-Warning '如 SSH 连不上，先确认阿里云防火墙 TCP 22 已放行你的公网 IP。'
}

# ---------------------------------------------------------------- 1. 打包
Write-Step '1. 本机打包（排除数据库 / 依赖 / 本地数据）'
if (Test-Path $stage) { Remove-Item -Recurse -Force $stage }
New-Item -ItemType Directory -Force -Path $stage | Out-Null

# robocopy 退出码 0-7 为成功，>=8 为失败
$null = robocopy $ROOT $stage /E /NFL /NDL /NJH /NJS /NP /MT:8 `
  /XD node_modules .git dist data logs .workbuddy .publish_staged_db .vscode __pycache__ tests `
      archive node_modules-apicache docs _samples `
  /XF *.db *.db-wal *.db-shm *.db-journal *.sqlite *.sqlite3 *.sqlite3-journal `
      *.bak *.bak-* *.backup *.backup-* *.snapshot *.snapshot-* *.pre-drop-* *.empty-* `
      *.log jwt.secret *.env exec_config.json version.json `
      *.tar.gz *.tgz test_*.txt test_*.js _query.sql _verify_*.js _tmp_*.js *.md
# ★ 注意：绝不全局排除 *.sql —— src/db/schema.sql 与 menu_seed.sql 是运行时必需的建表/菜单种子文件
$rc = $LASTEXITCODE
if ($rc -ge 8) { Fail "robocopy 打包失败（exit=$rc）" }
Write-Host "暂存目录：$stage"

# 安全校验（第二道防线）：包内不得出现任何数据库 / 备份 / 密钥配置文件
$bad = Get-ChildItem -Path $stage -Recurse -Force -File | Where-Object {
  $_.Extension -in @('.db','.sqlite','.sqlite3','.bak','.backup','.snapshot') -or
  $_.Name -match '\.(db|db-wal|db-shm|db-journal|sqlite3?)(-wal|-shm|-journal)?$' -or
  $_.Name -match '\.env($|\.)' -or $_.Name -in @('jwt.secret','exec_config.json')
}
if ($bad) {
  $list = ($bad | Select-Object -First 10 -ExpandProperty FullName) -join "`n"
  Fail "打包安全校验失败，发现数据库/备份/密钥文件（绝不允许上传）：`n$list"
}
$fileCount = (Get-ChildItem -Path $stage -Recurse -Force -File | Measure-Object).Count
Write-Host "安全校验通过：$fileCount 个文件，无数据库/备份/密钥文件。"

# ★ 关键文件存在性校验（第三道防线）：面单异常页依赖以下文件，缺任何一个
#   都会导致页面 404 → 空白（2026-12-05 事故：另一 git pull+deploy 流程用旧
#   git HEAD 部署，untracked 新文件不在 git → 包内缺失 → 线上空白）。
$required = @(
  'public/js/waybill-exception.js',
  'public/js/waybill-exception.grid.js',
  'public/js/vendor/revogrid-adapter.js',
  'public/js/vendor/revogrid.standalone.js',
  'public/js/_page_loader.js',
  'src/services/waybillException.js',
  'src/services/waybillExceptionFlow.js',
  'src/routes/waybill-exception.js'
)
$missing = $required | Where-Object { -not (Test-Path (Join-Path $stage $_)) }
if ($missing) {
  $list = $missing -join "`n  "
  Fail "打包缺失关键文件（会导致页面空白，绝不允许上线）：`n  $list`n若这些文件尚未 git add，请先提交——基于 git 的部署流程拿不到 untracked 文件。"
}

# ★ 在本机（有 .git 的源码目录）取真实 git SHA 写入 version.json 随包上传——
#   绝不能在服务器上取：包内 /XD .git 已排除 git 元数据，远端 git rev-parse 必然失败回退 unknown。
$buildSha = (& git -C $ROOT rev-parse --short HEAD 2>$null)
if (-not $buildSha) { $buildSha = 'unknown' }
$buildTime = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')
$versionJson = '{"build_version":"' + $buildSha + '-' + [DateTimeOffset]::UtcNow.ToUnixTimeSeconds() + '","build_time":"' + $buildTime + '"}'
[System.IO.File]::WriteAllText((Join-Path $stage 'version.json'), $versionJson, (New-Object System.Text.UTF8Encoding($false)))
Write-Host "版本号（本机 git SHA）：$buildSha"

if (Test-Path $pkgPath) { Remove-Item -Force $pkgPath }
& tar.exe -czf $pkgPath -C $stage .
if ($LASTEXITCODE -ne 0) { Fail "tar 压缩失败（exit=$LASTEXITCODE）" }
$pkgMB = [math]::Round((Get-Item $pkgPath).Length / 1MB, 2)
Write-Host "压缩包：$pkgPath （$pkgMB MB）"

if ($DryRun) {
  Write-Host "`n✅ DRY-RUN 完成：打包与安全校验通过，未上传。临时文件已清理。"
  Remove-Item -Recurse -Force $stage -ErrorAction SilentlyContinue
  Remove-Item -Force $pkgPath -ErrorAction SilentlyContinue
  exit 0
}

# ---------------------------------------------------------------- 2. 上传
Write-Step '2. 上传到服务器'
& scp $pkgPath "${sshTarget}:${RemoteDir}/${pkgName}"
if ($LASTEXITCODE -ne 0) { Fail "scp 上传失败（exit=$LASTEXITCODE）" }
Write-Host "已上传 -> ${RemoteDir}/${pkgName}"

# ---------------------------------------------------------------- 3. 部署到空闲槽位（当前实例继续服务）
Write-Step '3. 部署到空闲槽位（当前实例继续服务，零停机）'
$remoteDeploy = @'
set -e
PKG="__REMOTEDIR__/__PKGNAME__"
CFG="__NGINXCFG__"
if [ ! -f "$PKG" ]; then echo "[bg-deploy] 上传包不存在: $PKG"; exit 1; fi
# 从 nginx upstream 读出当前 active 端口，推出 idle 槽位
ACTIVE=$(grep -oE 'server[[:space:]]+127\.0\.0\.1:(3001|3002)' "$CFG" | grep -oE '(3001|3002)' | head -1)
if [ -z "$ACTIVE" ]; then echo "[bg-deploy] 无法确定当前 upstream 端口（检查 $CFG）"; exit 1; fi
if [ "$ACTIVE" = "3001" ]; then IDLE=green; IDLEPORT=3002; else IDLE=blue; IDLEPORT=3001; fi
APP="/opt/light-erp-$IDLE"
echo "[bg-deploy] active=$ACTIVE idle=$IDLE($IDLEPORT)"
# 失败时清理 idle 槽位并还原其旧代码；active 全程不动
rollback=1
cleanup() {
  if [ "$rollback" = "1" ]; then
    systemctl stop "light-erp@$IDLE" 2>/dev/null || true
    rm -rf "$APP"
    if [ -d "$APP.prev" ]; then mv "$APP.prev" "$APP"; fi
    echo "[bg-deploy] idle 槽位已回滚（active 未受影响）"
  fi
}
trap cleanup EXIT
rm -rf "$APP.prev"
if [ -d "$APP" ]; then mv "$APP" "$APP.prev"; fi
mkdir -p "$APP"
echo "[bg-deploy] 解压新代码 -> $APP"
tar -xzf "$PKG" -C "$APP"
# version.json 已在本机打包时用真实 git SHA 生成并随包上传（远端无 .git，绝不在此取 SHA）
echo "[bg-deploy] version.json: $(cat "$APP/version.json" 2>/dev/null || echo '缺失')"
echo "[bg-deploy] 安装依赖 (npm ci --omit=dev --ignore-scripts)..."
cd "$APP"
npm ci --omit=dev --ignore-scripts
echo "[bg-deploy] 启动 light-erp@$IDLE（内部端口 $IDLEPORT）..."
systemctl restart "light-erp@$IDLE"
rm -f "$PKG"
rollback=0
echo "[bg-deploy] 新代码已部署到 $IDLE，等待其内部健康检查通过后再切流"
'@
$remoteDeploy = $remoteDeploy.Replace('__REMOTEDIR__', $RemoteDir).Replace('__PKGNAME__', $pkgName).Replace('__NGINXCFG__', $NginxConfig)
$rc = Invoke-RemoteScript $sshTarget $remoteDeploy 'bash -s'
if ($rc -ne 0) { Fail "空闲槽位部署失败（exit=$rc），已自动回滚；当前服务未切换。" }

# ---------------------------------------------------------------- 4. 新实例内部健康检查（旧实例仍在服务）
if (-not $SkipHealth) {
  Write-Step "4. 新实例内部健康检查（最多等待 $HealthTimeoutSec 秒；期间用户访问不受影响）"
  $healthJs = @'
const fs = require("fs");
const cfg = fs.readFileSync("__NGINXCFG__", "utf8");
const m = cfg.match(/server\s+127\.0\.0\.1:(3001|3002)/);
const active = m ? m[1] : "3001";
const idle = active === "3001" ? "3002" : "3001";
const url = "http://127.0.0.1:" + idle + "/api/health";
const timeoutMs = __TIMEOUTMS__;
const t0 = Date.now();
(async () => {
  for (;;) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(5000) });
      if (r.ok) {
        const j = await r.json();
        console.log("HEALTH_OK " + JSON.stringify({
          slot: idle, status: j.status, dbPath: j.dbPath, dbSize: j.dbSize,
          jwtSecretConsistent: j.jwtSecretConsistent, counts: j.counts,
          elapsedSec: ((Date.now() - t0) / 1000).toFixed(1)
        }));
        process.exit(0);
      }
    } catch (e) {}
    if (Date.now() - t0 > timeoutMs) { console.log("HEALTH_TIMEOUT slot=" + idle); process.exit(1); }
    await new Promise(r => setTimeout(r, 3000));
  }
})();
'@
  $healthJs = $healthJs.Replace('__NGINXCFG__', $NginxConfig).Replace('__TIMEOUTMS__', ($HealthTimeoutSec * 1000).ToString())
  $rc = Invoke-RemoteScript $sshTarget $healthJs 'node -'
  if ($rc -ne 0) {
    Write-Warning '新实例健康检查未通过：本次不切流，当前服务继续运行。'
    Write-Warning "  手动排查：ssh $sshTarget 'journalctl -u light-erp@green -n 50'（或 blue）"
    exit 1
  }
} else {
  Write-Host "`n已跳过新实例健康检查（-SkipHealth，不推荐）。"
}

# ---------------------------------------------------------------- 5. nginx 原子切流
Write-Step '5. nginx 原子切流（毫秒级，用户无感）'
$remoteSwitch = @'
set -e
CFG="__NGINXCFG__"
ACTIVE=$(grep -oE 'server[[:space:]]+127\.0\.0\.1:(3001|3002)' "$CFG" | grep -oE '(3001|3002)' | head -1)
if [ -z "$ACTIVE" ]; then echo "[bg-switch] 无法确定当前 upstream 端口"; exit 1; fi
if [ "$ACTIVE" = "3001" ]; then NEW=3002; NEWSVC=green; OLDSVC=blue; else NEW=3001; NEWSVC=blue; OLDSVC=green; fi
echo "[bg-switch] $ACTIVE -> $NEW ($OLDSVC -> $NEWSVC)"
cp -f "$CFG" "$CFG.bak-switch"
# 失败时把 upstream 配置回滚到切换前（nginx -t 失败/健康检查失败都覆盖）
rollback=1
cleanup() {
  if [ "$rollback" = "1" ]; then
    echo "[bg-switch] 回滚 upstream 配置"
    cp -f "$CFG.bak-switch" "$CFG"
    nginx -t && nginx -s reload || true
  fi
}
trap cleanup EXIT
# sed -E 正则容错：server 与地址间允许任意空白（\s+），与上面 grep 的 [[:space:]]+ 同口径
sed -i -E "s/server[[:space:]]+127\.0\.0\.1:$ACTIVE/server 127.0.0.1:$NEW/" "$CFG"
# 切流前先验证配置合法，避免把坏配置 reload 到线上
nginx -t
if ! grep -qE "server[[:space:]]+127\.0\.0\.1:$NEW" "$CFG"; then
  echo "[bg-switch] upstream 未成功替换为 $NEW（配置格式可能异常）"; exit 1
fi
nginx -s reload
sleep 3
# --max-time 防假死；失败时 cleanup trap 会自动回滚
if ! curl -fsS --max-time 10 http://127.0.0.1/__HEALTHPATH__ 2>/dev/null | grep -q '"status":"ok"'; then
  echo "[bg-switch] 切流后健康检查失败"
  exit 1
fi
rollback=0
rm -f "$CFG.bak-switch"
echo "[bg-switch] 切流成功，等待旧连接排空..."
sleep 15
systemctl stop "light-erp@$OLDSVC" 2>/dev/null || true
echo "[bg-switch] 已停止旧实例 $OLDSVC；发布完成"
'@
$remoteSwitch = $remoteSwitch.Replace('__NGINXCFG__', $NginxConfig).Replace('__HEALTHPATH__', $HealthPath.TrimStart('/'))
$rc = Invoke-RemoteScript $sshTarget $remoteSwitch 'bash -s'
if ($rc -ne 0) { Fail "nginx 切流失败（exit=$rc），已回滚 upstream；当前服务未受影响。" }

# ---------------------------------------------------------------- 6. 完成
Write-Step '6. 完成'
Remove-Item -Recurse -Force $stage -ErrorAction SilentlyContinue
Remove-Item -Force $pkgPath -ErrorAction SilentlyContinue
Write-Host "✅ 零停机发布完成！访问 http://$HostName/" -ForegroundColor Green
Write-Host '核对线上业务行数（发布前后应一致）：customers / orders / inventory_transactions / work_hours'
Write-Host '回滚方法：把 nginx 配置 upstream 端口改回另一个槽位，nginx -s reload 即可秒级切回。'
