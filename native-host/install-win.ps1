# ─── Windows 安装 Native Host ──────────────────────────────────────────
param(
  [string]$ExtensionId = "REPLACE_WITH_EXTENSION_ID"
)
$ErrorActionPreference = "Stop"

$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$hostJs = Join-Path $here "host.js"
$cmd = "`"$env:ProgramFiles\nodejs\node.exe`" `"$hostJs`""
# 如果系统没有全局 Node，改用 npx 或打包后的 exe（见 README）

$manifest = [ordered]@{
  name = "lan_transfer"
  description = "局域网传输 · 插件本机服务"
  type = "stdio"
  path = $hostJs
  allowed_origins = @("chrome-extension://$ExtensionId")
}

$manifestPath = Join-Path $here "com.lantransfer.host.json"
$manifest | ConvertTo-Json -Depth 3 | Set-Content -Path $manifestPath -Encoding UTF8

# 注册表
$regKey = "HKCU:\Software\Google\Chrome\NativeMessagingHosts\lan_transfer"
New-Item -Path $regKey -Force | Out-Null
Set-ItemProperty -Path $regKey -Name "(Default)" -Value $manifestPath

Write-Host "Installed Windows Native Host:"
Write-Host "  Manifest: $manifestPath"
Write-Host "  Registry: $regKey"
Write-Host "  ExtensionId: $ExtensionId (after installing extension, replace this)"
