# encoding: UTF-8 with BOM
# 修复 deploy_aliyun.ps1 编码问题 — PS5 需要 BOM 才能识别 UTF-8
$src = Join-Path $PSScriptRoot 'deploy_aliyun.ps1'
$content = [System.IO.File]::ReadAllText($src, [System.Text.Encoding]::UTF8)
# 加 BOM 写回
$utf8Bom = New-Object System.Text.UTF8Encoding($true)
[System.IO.File]::WriteAllText($src, $content, $utf8Bom)
Write-Host "✓ 已加 BOM: $src"

# 现在运行原脚本
& $src @args
exit $LASTEXITCODE
