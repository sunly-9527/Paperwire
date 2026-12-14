#!/bin/bash
# ─── 局域网传输 · 注册开机自启（macOS）─────────────────────────────────
#
# 用法（任选其一）：
#   双击本文件
#   终端里执行：bash 开机自启.command
#
# 原则：**只加不删**。已经注册好的不会被拆掉重来；注册失败也不会动正在跑的服务。
#
# 做四件事：
#   1. 调 setup.js 写好浏览器清单与 LaunchAgent 配置（幂等）
#   2. 让 launchd 接管（未注册才 bootstrap；已注册就 kickstart 重启）
#   3. 接管成功后才停掉游离的裸进程，避免两个实例抢 8765
#   4. 分开验证「服务在跑」和「launchd 已接管」，把真实报错打出来
#
# 卸载：node setup.js uninstall
set -uo pipefail

LABEL="com.lantransfer.host"
PORT=8765
HERE="$(cd "$(dirname "$0")" && pwd)"
HOST_DIR="$HERE/chrome-extension/native-host"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
LOG_DIR="$HOST_DIR/data"
DOMAIN="gui/$(id -u)"

say()  { printf '%s\n' "$*"; }
ok()   { printf '\033[32m✓\033[0m %s\n' "$*"; }
bad()  { printf '\033[31m✗\033[0m %s\n' "$*"; }
warn() { printf '\033[33m!\033[0m %s\n' "$*"; }
dim()  { printf '\033[2m%s\033[0m\n' "$*"; }
pause_exit() {
  say ""
  read -r -p "按回车关闭窗口…" _
  exit "${1:-0}"
}

say ""
say "局域网传输 · 注册开机自启（macOS）"
say "────────────────────────────────────────────"

# ── 0. 找 node ─────────────────────────────────────────────────────────
NODE=""
for c in /opt/homebrew/bin/node /usr/local/bin/node /usr/bin/node; do
  [ -x "$c" ] && NODE="$c" && break
done
if [ -z "$NODE" ]; then
  NODE="$(command -v node 2>/dev/null || true)"
  # IDE 自带的 node 会随 IDE 迁移/卸载，能不用就不用
  if [ -n "$NODE" ] && printf '%s' "$NODE" | grep -q '\.workbuddy'; then
    NV="$(ls -d "$HOME"/.nvm/versions/node/*/bin/node 2>/dev/null | sort -V | tail -1)"
    [ -n "$NV" ] && NODE="$NV"
  fi
fi
[ -z "$NODE" ] && NODE="$(ls -d "$HOME"/.nvm/versions/node/*/bin/node 2>/dev/null | sort -V | tail -1)"
if [ -z "$NODE" ] || [ ! -x "$NODE" ]; then
  bad "没找到 Node.js（需要 18+）：https://nodejs.org"
  pause_exit 1
fi
ok "node：$NODE"

if [ ! -f "$HOST_DIR/host.js" ]; then
  bad "找不到服务源码：$HOST_DIR/host.js"
  dim "请把本脚本放回项目根目录后再运行"
  pause_exit 1
fi
export PATH="$(dirname "$NODE"):/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:$PATH"

# ── 1. 生成清单与 LaunchAgent 配置 ─────────────────────────────────────
say ""
say "· 写入浏览器清单与常驻配置…"
if ! "$NODE" "$HERE/setup.js" >/tmp/lantransfer-setup.out 2>&1; then
  warn "setup.js 有告警（不影响下面注册，继续）："
  tail -12 /tmp/lantransfer-setup.out | sed 's/^/    /'
else
  grep -E "扩展 ID|清单 →|服务已" /tmp/lantransfer-setup.out | sed 's/^/  /' || true
fi

if [ ! -f "$PLIST" ]; then
  bad "没能生成 $PLIST"
  dim "先单独跑一次 node setup.js 看报错，再把输出发过来"
  pause_exit 1
fi
ok "配置就绪：${PLIST/#$HOME/~}"

# ── 2. 让 launchd 接管（只加不删）──────────────────────────────────────
say ""
say "· 让 launchd 接管这个服务…"
REGISTERED=0

if launchctl print "$DOMAIN/$LABEL" >/dev/null 2>&1; then
  REGISTERED=1
  ok "launchd 里已有这条服务，直接重启它"
else
  ERR="$(launchctl bootstrap "$DOMAIN" "$PLIST" 2>&1)"
  if [ -z "$ERR" ]; then
    REGISTERED=1
    ok "bootstrap 注册成功"
  else
    warn "bootstrap 未成功：$(printf '%s' "$ERR" | head -1)"
    ERR2="$(launchctl load -w "$PLIST" 2>&1)"
    if [ -z "$ERR2" ]; then
      REGISTERED=1
      ok "已用兼容方式（load -w）注册"
    else
      bad "注册失败：$(printf '%s' "$ERR2" | head -1)"
      dim "注册没成功，但不会影响现在正在跑的服务（下面继续检查）"
    fi
  fi
fi

if [ "$REGISTERED" = "1" ]; then
  # 接管成功才让位：先停掉游离的裸进程，否则 launchd 起的那个会因端口被占而退出
  for pid in $(lsof -nP -iTCP:"$PORT" -sTCP:LISTEN -t 2>/dev/null); do
    cmd="$(ps -p "$pid" -o command= 2>/dev/null || true)"
    case "$cmd" in
      *host.js*)
        kill "$pid" 2>/dev/null && say "  停掉游离进程 $pid"
        ;;
    esac
  done
  sleep 1
  launchctl kickstart -k "$DOMAIN/$LABEL" >/dev/null 2>&1 || true
fi

# ── 3. 分别验证「服务在跑」和「launchd 已接管」─────────────────────────
say ""
say "· 验证…"
CODE=""
for _ in 1 2 3 4 5 6 7 8 9 10; do
  sleep 0.6
  CODE="$(curl -s -m 1 -o /dev/null -w '%{http_code}' "http://127.0.0.1:$PORT/api/status" 2>/dev/null)"
  [ "$CODE" = "200" ] && break
done
SVC_OK=0
[ "$CODE" = "200" ] && SVC_OK=1
# 再确认一次 launchd 是否真的持有（上面 kickstart 之后可能又掉了）
launchctl print "$DOMAIN/$LABEL" >/dev/null 2>&1 && REGISTERED=1 || REGISTERED=0

say ""
if [ "$REGISTERED" = "1" ] && [ "$SVC_OK" = "1" ]; then
  LAN_IP="$(curl -s -m 2 "http://127.0.0.1:$PORT/api/status" | sed -n 's/.*"ip":"\([^"]*\)".*/\1/p')"
  ok "launchd 已接管，服务正在运行"
  say "  本机：http://127.0.0.1:$PORT"
  [ -n "$LAN_IP" ] && say "  手机：http://$LAN_IP:$PORT"
  say ""
  ok "开机自启已生效 —— 以后登录系统自动运行，不用再管"
elif [ "$SVC_OK" = "1" ]; then
  warn "服务在跑，但 launchd 没接管 —— 开机自启本次没生效"
  dim "当前这个进程是临时拉起的，重启电脑后不会自己回来。"
  dim "原因一般是这条命令不在图形登录会话里执行（IDE 内置终端 / 远程 shell）。"
  dim "解决办法：在 Finder 里双击 开机自启.command（会打开「终端」App），再跑一次。"
  dim "若那时仍报 Input/output error，把 launchctl print 的输出发我。"
elif [ "$REGISTERED" = "1" ]; then
  bad "launchd 已接管，但服务没起来（HTTP $CODE）"
  say ""
  dim "── launchd 状态 ──"
  launchctl print "$DOMAIN/$LABEL" 2>&1 | grep -E "state =|pid =|last exit code" | sed 's/^/  /' || true
  say ""
  dim "── 日志尾部 ──"
  for f in service.err.log service.out.log host-launch.log; do
    [ -s "$LOG_DIR/$f" ] && { say "  [$f]"; tail -6 "$LOG_DIR/$f" | sed 's/^/    /'; }
  done
  say ""
  dim "常见原因：nvm 里的 node 被升级/删除、8765 被别的程序占用"
  pause_exit 1
else
  bad "两头都没成：launchd 未接管，服务也没起来"
  dim "先手动确认服务能跑：node $HERE/setup.js start"
  dim "日志：${LOG_DIR/#$HOME/~}/"
  pause_exit 1
fi

say ""
dim "查看状态：node setup.js status    停止：node setup.js stop    卸载：node setup.js uninstall"
dim "日志：${LOG_DIR/#$HOME/~}/host-launch.log、service.err.log"
pause_exit 0
