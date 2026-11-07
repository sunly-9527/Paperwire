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

**效果**：装上插件、点开它，服务就自动起来了，不用手动跑 `python3 server.py`。手机扫二维码连进来，PC 在插件里聊天。

## 安装

### 1. 安装扩展（unpack 模式）

`chrome://extensions/` → 开发者模式 → 「加载已解压的扩展程序」→ 选 `../chrome-extension/`。
记下扩展 ID（如 `abcdefghijklmnopabcdefghijklmnop`）—— 在 `chrome://extensions/` 卡片上能看到。

### 2. 安装 Native Host

```bash
cd native-host

# macOS
EXT_ID=你的扩展ID ./install.sh mac

# Linux
EXT_ID=你的扩展ID ./install.sh linux

# Windows（PowerShell，以管理员不需）
.\install-win.ps1 -ExtensionId 你的扩展ID
```

### 3. 重启 Chrome，点插件图标

插件会自动通过 `chrome.runtime.connectNative("lan_transfer")` 拉起 `host.js`，
终端里会看到 `局域网传输 · Native Host 已启动 http://192.168.x.x:8765/`。
点插件右上角「📷 扫码」或 ⧉ 打开完整窗口，手机扫码进来即可。

## 目录

```
native-host/
├── host.js                 # 零依赖 Node 服务（HTTP + WebSocket + 原生协议）
├── page.html               # 手机端页面（从 server.py 提取，与 Python 版完全一致）
├── package.json
├── com.lantransfer.host.json  # Native Messaging 清单模板（install.sh 会生成）
├── install.sh              # macOS/Linux 安装脚本
├── install-win.ps1         # Windows 安装脚本
├── uploads/                # 运行时上传的文件（自动创建）
└── data/history.json       # 运行时历史记录（自动创建）
```

## 配置

```bash
# 手动调试（不走 Native Messaging）
CHROME_NATIVE_HOST=0 node host.js --port 8765
```

## 故障排查

- **扩展连不上 / 扫码打不开**：检查 `~/Library/Application Support/Google/Chrome/NativeMessagingHosts/com.lantransfer.host.json`（Win 注册表 `HKCU\Software\Google\Chrome\NativeMessagingHosts`）里 `allowed_origins` 是否填对扩展 ID。
- **端口被占用**：改 `--port` 或杀掉旧进程。
- **Node 未装**：`node -v` 需 >= 18；Windows 需把 `node.exe` 放 PATH 或改 `com.lantransfer.host.json` 的 `path` 为完整路径。

## 与 Python 版的关系

- `host.js` 是 `server.py` 的零依赖 Node 重写：协议（`/ws`、`/upload`、`/files/*`、`/qr`、`/api/status`、`/clear`）、页面（`page.html`）完全兼容，手机端无感知。
- 若已有 Python 版在跑，可继续用；插件也可以直连它（方式 A）。两者共用同一套 `uploads/` 与 `data/` 约定，文件互通。
