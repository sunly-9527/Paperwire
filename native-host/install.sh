#!/usr/bin/env bash
# ─── 一键安装 Native Host ───────────────────────────────────────────────
# 用法：
#   ./install.sh mac          # macOS（Google Chrome）
#   ./install.sh win          # Windows（注册表）
#   ./install.sh linux        # Linux
#   ./install.sh mac --id <EXT_ID>   # 指定扩展 ID（不指定则从 Chrome Preferences  guessing）
#
# 原理：Chrome 扩展通过 Native Messaging 拉起本地进程提供服务。
#   macOS:  ~/Library/Application Support/Google/Chrome/NativeMessagingHosts/com.lantransfer.host.json
#   Linux:  ~/.config/google-chrome/NativeMessagingHosts/com.lantransfer.host.json
#   Windows: 注册表 HKCU\Software\Google\Chrome\NativeMessagingHosts\com.lantransfer.host.json
set -e
HERE="$(cd "$(dirname "$0")" && pwd)"
HOST_NAME="com.lantransfer.host.json"
EXT_ID="${EXT_ID:-}"

# 尝试从 Chrome Preferences 推断扩展 ID（unpack 模式也能用）
detect_ext_id() {
  if [ -n "$EXT_ID" ]; then echo "$EXT_ID"; return; fi
  # 从扩展目录 hash 无法反推；返回提示
  echo "REPLACE_WITH_EXTENSION_ID"
}

detect_ext_id() { :; }
HOST_JS="$HERE/host.js"
if [ ! -f "$HOST_JS" ]; then echo "host.js not found at $HOST_JS" >&2; exit 1; fi

install_posix() {
  local dir="$1"
  mkdir -p "$dir"
  cat > "$dir/$HOST_NAME" <<JSON
{
  "name": "lan_transfer",
  "description": "局域网传输 · 插件本机服务",
  "type": "stdio",
  "path": "$HOST_JS",
  "allowed_origins": ["chrome-extension://$EXT_ID"]
}
JSON
  echo "Installed (POSIX): $dir/$HOST_NAME"
  echo "  EXT_ID must be replaced after installing extension (see README)"
}

case "$1" in
  mac)
    install_posix "$HOME/Library/Application Support/Google/Chrome/NativeMessagingHosts"
    ;;
  linux)
    install_posix "$HOME/.config/google-chrome/NativeMessagingHosts"
    ;;
  win)
    echo "Windows: see install-win.ps1"
    ;;
  *)
    echo "Usage: $0 mac|linux|win [--id EXT_ID]"
    exit 1
    ;;
esac
