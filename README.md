# 局域网传输 · Chrome 插件（插件即 PC 端 + 本机服务）

> **设计**：装上插件、点开它，服务就起来了，**不用手动跑任何后端**。手机扫码连进来互传。
>
> 技术原理：浏览器本身不能监听端口，所以插件通过 **Chrome Native Messaging** 拉起本机的 Node 进程（`native-host/host.js`）提供 LAN 服务 —— 这是 Chrome 扩展官方提供的「本地服务」机制。

## 目录

```
chrome-extension/               # Chrome 插件（PC 端）
├── manifest.json
├── background.js               # 插件后台（Native Host 桥接 + WS 客户端）
├── popup.html / popup.js       # 工具栏常驻弹窗
├── fullpage.html / fullpage.js # ⧉ 打开的完整窗口
├── content.js                  # 任意页面右键发送
├── icons/
└── native-host/                # 插件的本地服务（零依赖 Node）
    ├── host.js                 # HTTP + WebSocket 服务（与 server.py 同协议）
    ├── page.html               # 手机端页面（与 Python 版一致）
    ├── package.json
    ├── com.lantransfer.host.json
    ├── install.sh / install-win.ps1
    └── README.md
```

## 安装

### 1. 安装扩展

`chrome://extensions/` → 开发者模式 → 「加载已解压的扩展程序」→ 选 `chrome-extension/`。
记下**扩展 ID**（卡片上能看到）。

### 2. 安装 Native Host（一次性）

```bash
cd chrome-extension/native-host

# macOS
EXT_ID=你的扩展ID ./install.sh mac

# Linux
EXT_ID=你的扩展ID ./install.sh linux

# Windows（PowerShell）
.\install-win.ps1 -ExtensionId 你的扩展ID
```

### 3. 重启 Chrome，点插件图标

插件会自动拉起 `host.js`（`node host.js --port 8765`），点「📷 扫码」或 ⧉
打开完整窗口，手机扫码 `http://<LAN_IP>:8765/` 进来即可。

## 功能对照（与网页版一致）

- 互传文本（Enter 发送）/ 文件（📎 / 拖拽）
- 图片直接内联缩略图，点击全屏看原图
- 右键消息 → 复制 / 保存图片 / 下载 / 复制链接（微信式）
- 扫码按钮仅在 PC 端显示，二维码内容是真实 LAN IP
- 设备状态：顶部计数 + 加入/离开提示，工具栏徽章显示设备数
- 刷新不丢：Native Host 用 `data/history.json` 落盘 + WS 重连 + 插件本地缓存
- 多形态界面：工具栏弹窗 / 侧栏（`Ctrl+Shift+L`）/ 完整窗口（⧉）

## 故障排查

| 情况 | 检查 |
|---|---|
| 点插件无反应 / 扫码打不开 | `~/Library/Application Support/Google/Chrome/NativeMessagingHosts/com.lantransfer.host.json`（Win 注册表 `HKCU\Software\Google\Chrome\NativeMessagingHosts`）里 `allowed_origins` 是否为 `chrome-extension://<你的扩展ID>` |
| 端口被占用 | 杀掉旧 `node host.js` 进程，或改端口 |
| Node 未装 | `node -v` ≥ 18；Windows 把 `node.exe` 放 PATH 或改清单 `path` 为绝对路径 |
| 手机连不上 | 手机与 PC 同一 WiFi；插件顶部的二维码地址是 `http://192.168.x.x:8765/`，手动在手机浏览器键入试试 |

## 兜底模式

若 Native Host 未安装，插件退化为「手动填服务端地址」模式（可以直连 `server.py` 或其它 LAN 服务），并在 UI 给出提示。两者协议完全兼容。
