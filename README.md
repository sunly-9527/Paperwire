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
    ├── host.js                 # HTTP + WebSocket 服务（插件与手机共用）
    ├── page.html               # 手机端页面（手机浏览器扫码打开）
    ├── package.json
    ├── lan_transfer.json
    ├── host-wrapper.sh           # 找 node 并 exec（Linux/macOS 入口）
    ├── host-launcher.cmd         # Windows 入口
    └── README.md
```

## 安装

### 1. 加载扩展

`chrome://extensions/` → 开发者模式 → 「加载已解压的扩展程序」→ 选 `chrome-extension/`。

### 2. 装一次本机服务（一次性，二选一）

```bash
# 在项目根目录
node setup.js
```

或者在 Finder / 资源管理器里直接双击：macOS `安装并启动.command`，Windows `setup.bat`。

`setup.js` 会做完所有事，不需要你再填扩展 ID：

- 自动识别扩展 ID（读浏览器配置里 `path` 指向本项目的扩展条目）
- 给已安装的每个 Chromium 系浏览器（Chrome / Edge / Brave / Chromium）写本机服务清单
- 注册开机自启（macOS LaunchAgent / Windows 启动项），登录即自动运行
- 立刻启动服务，并打印局域网地址

### 3. 回插件点「我已装好，重试」

服务常驻在本机 `http://127.0.0.1:8765`，插件只是连它，所以**通常不用重启 Chrome**。
只有「服务没在跑且没注册开机自启」时，才需要完全退出 Chrome（⌘Q）让浏览器重读一次清单。

之后点「📷 扫码」或 ⧉ 打开完整窗口，手机扫码 `http://<LAN_IP>:8765/` 进来即可。

### 常用命令

| 命令                           | 作用                   |
| ------------------------------ | ---------------------- |
| `node setup.js`                | 安装并启动             |
| `node setup.js start` / `stop` | 启动 / 停止服务        |
| `node setup.js status`         | 服务状态与局域网地址   |
| `node setup.js uninstall`      | 卸载清单 / 自启 / 进程 |

## 功能对照（与网页版一致）

- 互传文本（Enter 发送）/ 文件（📎 / 拖拽）
- 图片直接内联缩略图，点击全屏看原图
- 右键消息 → 复制 / 保存图片 / 下载 / 复制链接（微信式）
- 扫码按钮仅在 PC 端显示，二维码内容是真实 LAN IP
- 设备状态：顶部计数 + 加入/离开提示，工具栏徽章显示设备数
- 刷新不丢：Native Host 用 `data/history.json` 落盘 + WS 重连 + 插件本地缓存
- 多形态界面：工具栏弹窗 / 侧栏（`Ctrl+Shift+L`）/ 完整窗口（⧉）

## 故障排查

| 情况                                    | 检查                                                                                                                                   |
| --------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| 插件报 `ws://127.0.0.1:8765` 连接被拒绝 | 服务没在跑：`node setup.js status`；起不来就 `node setup.js start` 并看 `native-host/data/service.log`                                 |
| 提示「本地服务未启动」但命令跑过了      | 多半是最后一次改清单后没重启过 Chrome。完全退出 Chrome（⌘Q）再打开，让它重读清单                                                       |
| 端口被占用                              | `node setup.js status` 会显示实际端口；要换端口：`node setup.js --port 9000`                                                           |
| Node 未装 / 版本太老                    | `node -v` ≥ 18。`host-wrapper.sh` 每次启动会依次找 Homebrew → PATH → nvm 最新版，找不到时把原因写进 `native-host/data/host-launch.log` |
| 手机连不上                              | 手机与 PC 同一 WiFi；插件二维码里的地址应是 `http://192.168.x.x:8765/`，手动在手机浏览器键入试试                                       |

## 兜底模式

若 Native Host 未安装，插件退化为「手动填服务端地址」模式（可以直连任意符合本协议的 LAN 服务），并在 UI 给出提示。
