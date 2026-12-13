#!/bin/bash
# 兼容入口：真正的安装逻辑已经统一到项目根目录的 setup.js（macOS / Windows / Linux 通用）。
# 这里保留只是为了老文档里的 `./install.sh mac --id ...` 还能跑。
#
# 推荐直接执行：
#   node setup.js
#   node setup.js status | start | stop | uninstall
cd "$(dirname "$0")/../.." || exit 1

if ! command -v node >/dev/null 2>&1; then
  for c in /opt/homebrew/bin/node /usr/local/bin/node /usr/bin/node; do
    [ -x "$c" ] && PATH="$(dirname "$c"):$PATH"
  done
fi
if ! command -v node >/dev/null 2>&1; then
  NODE_FALLBACK="$(ls -d "$HOME"/.nvm/versions/node/*/bin/node 2>/dev/null | sort -V | tail -1)"
  [ -n "$NODE_FALLBACK" ] && PATH="$(dirname "$NODE_FALLBACK"):$PATH"
fi
command -v node >/dev/null 2>&1 || {
  echo "没找到 node（需要 18+）：https://nodejs.org" >&2
  exit 1
}

# 老参数形式 `install.sh mac --id xxx` → 转成 `setup.js --id xxx`
args=()
skip_next=0
for a in "$@"; do
  if [ "$skip_next" = "1" ]; then
    args+=("$a")
    skip_next=0
    continue
  fi
  case "$a" in
    mac | macos | linux | windows | win) ;;
    --id | -i)
      args+=("--id")
      skip_next=1
      ;;
    *) args+=("$a") ;;
  esac
done

exec node setup.js "${args[@]}"
