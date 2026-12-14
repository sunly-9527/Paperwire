#!/bin/bash
# Native Messaging 清单里的入口：Chrome 只会按清单的 path 直接 exec 这个脚本，
# 而 Chrome 进程的 PATH 极简（/usr/bin:/bin:/usr/sbin:/sbin），nvm / Homebrew 装的
# node 在它眼里不存在，所以这里负责先把 node 找出来，再交给 host.js。
#
# 查找顺序：Homebrew / 系统常见位置 → 当前 PATH → nvm 最新版本。
# 诊断日志写 native-host/data/host-launch.log（超过 200 行自动截断）。
set -u

HERE="$(cd "$(dirname "$0")" && pwd)"
LOG_DIR="$HERE/data"
LOG="$LOG_DIR/host-launch.log"
mkdir -p "$LOG_DIR" 2>/dev/null

log() {
  if [ -f "$LOG" ] && [ "$(wc -l <"$LOG" 2>/dev/null || echo 0)" -gt 200 ]; then
    tail -n 100 "$LOG" >"$LOG.tmp" 2>/dev/null && mv "$LOG.tmp" "$LOG" 2>/dev/null
  fi
  printf '[%s] %s\n' "$(date '+%F %T')" "$*" >>"$LOG" 2>/dev/null
}

find_node() {
  local c
  for c in /opt/homebrew/bin/node /usr/local/bin/node /usr/bin/node; do
    [ -x "$c" ] && { printf '%s' "$c"; return 0; }
  done
  c="$(command -v node 2>/dev/null || true)"
  [ -n "$c" ] && [ -x "$c" ] && { printf '%s' "$c"; return 0; }
  c="$(ls -d "$HOME"/.nvm/versions/node/*/bin/node 2>/dev/null | sort -V | tail -1)"
  [ -n "$c" ] && [ -x "$c" ] && { printf '%s' "$c"; return 0; }
  return 1
}

NODE="$(find_node || true)"
if [ -z "${NODE:-}" ]; then
  log "找不到 node，无法启动本地服务（需 Node >= 18；可把 node 链接到 /usr/local/bin/node）"
  echo "lan-transfer: node not found (need Node >= 18)" >&2
  exit 78
fi

log "launch node=$NODE args=$*"

# ── 常驻实例的「让位等待」───────────────────────────────────────────────
# plist 写的是 KeepAlive{SuccessfulExit:false}：进程「正常退出(0)」等于告诉 launchd
# 「这个任务干完了」，它从此不会再拉起服务。
# 以前端口被 Chrome 拉起的实例占着时，这里直接走到 host.js 的「本进程不重复启动」
# 分支 exit 0 → launchd 认为任务完成 → 常驻服务永久消失，只剩那个跟 Chrome 同生共死
# 的进程。用户关掉插件界面约 90 秒后它自行退出，再点图标就变成「服务未启动 + 引导页」。
# 所以常驻模式下改成原地等：等占用端口的实例释放（Chrome 退出后它会自行退出），
# 再由本实例接管端口。进程不退，launchd 任务就一直活着。
port_arg=8765
prev=""
for a in "$@"; do
  [ "$prev" = "--port" ] && port_arg="$a"
  prev="$a"
done

probe_self() {
  /usr/bin/curl -s -m 1 "http://127.0.0.1:${port_arg}/api/status" 2>/dev/null | grep -q '"app":"lan-transfer"'
}

if [ "${CHROME_NATIVE_HOST:-}" = "0" ]; then
  waited=0
  while probe_self; do
    if [ "$waited" -eq 0 ]; then
      log "端口 ${port_arg} 上已有同一服务在跑：常驻实例原地等待接管（不退出，否则 launchd 不再拉起）"
    fi
    sleep 3
    waited=$((waited + 3))
  done
  [ "$waited" -gt 0 ] && log "端口 ${port_arg} 已空闲，常驻实例接管（等待 ${waited}s）"
fi

# 清掉会劫持文件读写的环境变量。
# 如果这个服务是从 IDE 内置终端 / 打包 App 里起来的，进程会继承 NODE_OPTIONS
# （里面 --require 了沙箱的 fs 代理）。那个代理依赖一个只在宿主进程里有效的 IPC 通道，
# 服务里一读文件就抛 "execution attempt 不存在或已关闭" 并把进程崩掉。
# 从 Chrome / launchd 拉起时本来没有这些变量，这里只是兜底。
unset NODE_OPTIONS NODE_PATH ELECTRON_RUN_AS_NODE 2>/dev/null || true
while IFS='=' read -r k _; do
  case "$k" in
    CODEBUDDY_*|WORKBUDDY_*|SANDBOX_*|TOYBOX_*|BAGGAGE) unset "$k" ;;
  esac
done < <(env)

# 必须用 exec 替换掉 bash 自己：Chrome 结束本地服务时只杀「清单里那个进程」，
# 如果这里留着 bash 当父进程，杀掉的只是 bash，node 会变成孤儿继续占着 8765，
# 下次启动就只能退到 8766/8767，还会出现多个实例共写同一份历史。
# exec 之后本 shell 进程号就是 node，Chrome 杀它等于杀 node。
exec "$NODE" "$HERE/host.js" "$@" 2>>"$LOG"
