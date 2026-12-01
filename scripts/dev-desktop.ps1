# RemoteBridge Desktop 开发启动脚本
# better-sqlite3 v13 uses N-API prebuilds, so no Electron-specific rebuild is needed.

$ErrorActionPreference = "Stop"
Set-Location "$PSScriptRoot\..\apps\desktop"

Write-Host "🚀 启动 Desktop..."
pnpm dev
