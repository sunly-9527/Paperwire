#!/bin/bash
# 双击运行即可：装好本机服务并立即启动（macOS）
# 等价于在终端执行 node setup.js
cd "$(dirname "$0")" || exit 1
# 双击时 Terminal 的 PATH 不含 Homebrew / nvm，补一下
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
export LAN_TRANSFER_NO_PAUSE=0

if ! command -v node >/dev/null 2>&1; then
  NODE_FALLBACK="$(ls -d "$HOME"/.nvm/versions/node/*/bin/node 2>/dev/null | sort -V | tail -1)"
  if [ -n "$NODE_FALLBACK" ]; then
    export PATH="$(dirname "$NODE_FALLBACK"):$PATH"
  else
    echo "没找到 Node.js，先装一个再回来双击：https://nodejs.org"
    echo
    read -r -p "按回车关闭…" _
    exit 1
  fi
fi

node setup.js "$@"
echo
read -r -p "按回车关闭窗口…" _
