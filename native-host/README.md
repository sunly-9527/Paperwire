# 局域网传输 · Native Host（插件本机服务）

插件本身不能在浏览器里开 HTTP/WS 监听（Service Worker 只会睡着）。所以采用 **Chrome Native Messaging**：

```
┌─────────────────────────────────────────────────────────────────┐
│  Chrome 插件（PC 端 UI）                                        │
│   popup / sidepanel / fullpage ──> background.js                │
│                                    │ connectNative("lan_transfer")│
└────────────────────────────────────┼───────────────────────────┘
                                     │ (stdio 帧协议)
┌────────────────────────────────────▼───────────────────────────┐
│  本机 Node 进程 host.js（零依赖，Node >= 18）                    │
│   - 监听 http://0.0.0.0:8765 (HTTP + WS /ws)                   │
│   - 手机浏览器扫码打开 http://<LAN_IP>:8765/                    │
│   - 文件上传/下载、二维码、历史 (uploads/ + data/history.json)   │
└─────────────────────────────────────────────────────────────────┘
```

**效果**：装上插件、点开它，服务就自动起来了，不用手动起服务。手机扫二维码连进来，PC 在插件里聊天。

## 安装

安装逻辑已经统一到项目根目录的 `setup.js`（跨平台，只用 Node 内置模块）。
**不用记扩展 ID**，脚本会自己从浏览器配置里认出来。

```bash
cd ../..            # 回到项目根目录
node setup.js       # 装清单 + 注册开机自启 + 立即启动
```

或者双击：macOS `安装并启动.command`，Windows `setup.bat`。

常用：

| 命令 | 作用 |
|---|---|
| `node setup.js` | 安装并启动 |
| `node setup.js start` / `stop` | 启动 / 停止 |
| `node setup.js status` | 状态与局域网地址 |
| `node setup.js uninstall` | 卸载清单 / 自启 / 进程 |

老参数形式仍然可用（内部转给 `setup.js`）：`./install.sh mac --id <EXT_ID>`。

### 服务怎么被拉起来的

优先走**常驻**：`setup.js` 注册 macOS LaunchAgent（`~/Library/LaunchAgents/com.lantransfer.host.plist`）
或 Windows 启动项，登录就自动跑 `host-wrapper.sh`（由它现场找 node 再 exec `host.js`）。

Native Messaging（插件 `connectNative("lan_transfer")`）是**兜底**：插件发现端口上没有服务时才用。
装了常驻之后，插件只做端口探测，不再依赖浏览器去拉起进程，所以改完代码
`node setup.js start` 就生效，不用重启浏览器。

## 目录

```
native-host/
├── host.js                 # 零依赖 Node 服务（HTTP + WebSocket + 原生协议）
├── page.html               # 手机端页面（手机浏览器扫码打开）
├── package.json
├── host-wrapper.sh         # 清单入口：找 node 并 exec host.js（macOS / Linux）
├── host-launcher.cmd       # 清单入口（Windows）
├── install.sh              # 兼容入口 → 转给根目录 setup.js
├── uploads/                # 运行时上传的文件（自动创建）
└── data/history.json       # 运行时历史记录（自动创建）
```

## 配置

```bash
# 手动调试（不走 Native Messaging）
CHROME_NATIVE_HOST=0 node host.js --port 8765
```

## 故障排查

- **插件报 `ws://127.0.0.1:8765/ws` ERR_CONNECTION_REFUSED**：服务没在跑。先 `node setup.js status`；
  起不来就 `node setup.js start`，日志在 `native-host/data/service.log`。
- **提示「本地服务未启动」但命令已经跑过**：服务在跑、只是浏览器还没读新清单。完全退出 Chrome（⌘Q）再打开即可，
  一次性动作。
- **端口被占用**：`lsof -nP -iTCP:8765` 看是谁；host.js 发现同一服务已在跑会直接复用（单实例），
  是别的程序则自动顺延到 8766+。
- **Node 未装**：`node -v` 需 >= 18；`host-wrapper.sh` 会依次找 Homebrew / PATH / nvm 最新版，
  找不到时在 `data/host-launch.log` 里留原因。

## 协议

- `host.js` 零依赖，只用 Node 内置模块实现 `/`、`/ws`、`/upload`、`/files/*`、`/qr`、
  `/api/status`、`/clear`、`/rotate` 八组接口；`page.html` 由服务端同源提供，手机端不装任何东西。
- 文件与历史分别落在 `uploads/` 与 `data/`，插件侧与手机页共用同一套约定。

### 访问口令（2.0）

- `data/token`：32 位十六进制，首次启动生成、0600、重启不变。二维码就是它的载体：
  `/qr` 固定生成 `http://<ip>:<port>/?k=<token>`。
- `GET /?k=<token>` 校验通过后下发 `lt` cookie（一年 / HttpOnly / SameSite=Lax），
  之后 `/ws`、`/upload`、`/files/*`、`/clear`、`/rotate` 自动携带，不必再拼参数。
- 回环请求放行（扩展页面与 `setup.js` 都在本机），但**网页来源（`http(s)://` Origin）
  一律 401** —— 否则任意网站都能 `fetch` 到本机服务。非回环来源没有 token 就 403/401。
- `POST /rotate` 轮换口令并断开所有连接；CLI 等价命令是 `node setup.js rotate`。
  密码学上没有"撤销"这回事，轮换就是唯一的自救。

### 屏幕共享的信令

媒体走 WebRTC 直连（`iceServers: []`，局域网 host candidate 足够），WS 只跑信令：

| 消息 | 方向 | 说明 |
|---|---|---|
| `share:start` / `share:stop` | 客户端 → 服务端 | 单路仲裁；占用时回 `share:reject{busy}`，成功回 `share:ok` |
| `share` | 服务端 → 全部 | `{action: "start"|"stop", share:{id,sharerId,sharerName,since}}`，**不落历史** |
| `rtc:want` | 观看者 → 共享者 | "我要看"，由共享者决定发不发 offer（谁发 offer 谁持有媒体） |
| `rtc:offer` / `rtc:answer` / `rtc:ice` / `rtc:bye` | 双向定向 | 必须带 `to`；只允许「共享者 ↔ 观看者」这一对之间转发，单帧上限 64KB |

`history` 消息新增 `share` 字段（未共享为 `null`），让刷新 / 重连 / 后接入的设备
能立刻还原直播条。共享者最后一个页签关掉时，服务端广播 `share stop(reason: sharer-gone)`。
