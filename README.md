# 局域网传输 — PC ⇄ 手机互传文本 / 文件

在同一 WiFi 下，PC 与手机浏览器之间实时互传文本和文件，刷新、断线重连都不丢消息。

## 推荐用法：Chrome 插件（Mac / Windows 通用）

1. `chrome://extensions/` → 开发者模式 → 「加载已解压的扩展程序」→ 选 `chrome-extension/`
2. 装一次本机服务，**二选一**（都只需做一次，之后开机自动运行）：
   - **双击**：macOS 双击项目根目录的 `安装并启动.command`；Windows 双击 `setup.bat`
   - **一行命令**：在项目根目录执行 `node setup.js`
3. 回插件，点「我已装好，重试」即可（服务已在跑，不用再重启 Chrome）

`setup.js` 是一件式安装：自动识别扩展 ID、写好各浏览器（Chrome / Edge / Brave / Chromium）的本机服务清单、
注册开机自启，并立刻把服务跑起来。跨平台，只用 Node 内置模块，无第三方依赖。

日常只用到这几条命令：

| 命令 | 作用 |
|---|---|
| `node setup.js` | 安装并启动（装过就直接启动） |
| `node setup.js start` | 只启动服务 |
| `node setup.js stop` | 停止服务（含注销开机自启） |
| `node setup.js status` | 看服务在不在跑、局域网地址是多少 |
| `node setup.js rotate` | 轮换访问口令（旧二维码立即作废，所有设备断开） |
| `node setup.js uninstall` | 卸载清单 / 自启 / 进程 |

> 开机自启没生效（常见于从 IDE 内置终端安装）就双击 `开机自启.command`：
> 它在「终端」App 里执行，只做 launchd 注册 + 验证，不会动正在跑的服务。
> 完整改动记录见 [CHANGELOG.md](CHANGELOG.md)。

> 服务常驻在本机（`http://127.0.0.1:8765`），插件和手机浏览器都只是连它。
> **关掉插件面板、切走页面、关掉整个 Chrome，都不会影响它**——进程活着就一直是「已连接」。
> 只有在「服务没在跑、又没注册开机自启」时，才需要**完全退出 Chrome（⌘Q）** 让浏览器重新读一次清单；
> 平时改完代码只要 `node setup.js start`，不用碰浏览器。

> 服务真的在常驻吗？一条命令看清楚：
> ```bash
> launchctl print gui/$(id -u)/com.lantransfer.host | grep -E "state|pid"
> ```
> `state = running` 才算生效；若显示 `已注册但常驻进程没在跑`，跑一次 `node setup.js start` 让它接管。

详见 [chrome-extension/README.md](chrome-extension/README.md)。

## 目录说明

- `chrome-extension/` — 插件本体（MV3），加载这个目录即可
- `chrome-extension/native-host/` — 本机常驻服务（`host.js`，零依赖）
  - `native-host/uploads/` — 收到的文件（自动创建，不入库）
  - `native-host/data/history.json` — 聊天记录（自动创建，不入库）
- `setup.js` — 一件式安装 / 启动 / 停止 / 状态 / 卸载
- `安装并启动.command`、`开机自启.command`、`setup.bat` — 双击入口（等价于 `node setup.js`）
- `CHANGELOG.md` — 改动记录

## 使用

- **PC 端**：点浏览器工具栏的插件图标（或 `⌘/Ctrl + Shift + T`），弹窗 / 全屏 / 侧栏三处同源
- **手机端**：点插件里的「扫码」，用相机或微信扫一下，页面直接在手机浏览器里打开
- 输入文字按 Enter 发送，Shift+Enter 换行；点附件按钮选文件，或直接把文件拖进窗口
- 顶栏显示当前接入台数，点开可看设备列表
- **投屏**：点插件里的「共享」（侧栏宽度不够时会收起，用 ⧉ 打开完整窗口）→ 全屏页右上「共享」→
  在系统弹窗里选整屏 / 窗口 / 标签页。手机端会出一条 LIVE 直播条，点开进全屏观看。
  只允许一路共享，最多 4 台设备同时看。
- **横屏 / 全屏**：手机把机器横过来，画面自动吃满整屏、工具条浮在底部；也可以点「全屏」让浏览器
  收掉地址栏（Android 生效，iOS 用横屏）。
- **标记**：手机上点「标记」，直接在画面上圈画，笔画实时同步到 PC 共享者的预览上（可以"指这里"）。
  支持撤销、清空；共享结束自动擦掉。

## 功能说明

| 功能 | 说明 |
|---|---|
| 互传文本 | 支持多行（Shift+Enter 换行），单条上限 5000 字 |
| 互传文件 | 单文件上限 100MB，支持拖拽 |
| 屏幕共享 | PC 投屏到手机 / 其它 PC，WebRTC 直连局域网，延迟 <100ms；单路共享、最多 4 端观看，可带声音 |
| 画面标记 | 手机上圈画重点，实时同步到 PC 共享端（归一化坐标，旋转/全屏重绘不偏移）；撤销 / 清空 |
| 访问口令 | 局域网请求需带扫码链接里的 token；可 `node setup.js rotate` 一键轮换 |
| 扫码接入 | 服务端生成二维码，含当前局域网地址，手机扫完即连 |
| 刷新不丢 | 消息落盘到 `native-host/data/history.json`，刷新 / 断线重连自动补齐 |
| 离线可用 | 不登录、不上云、不经第三方中转，只在本机与局域网内跑 |
| 清空记录 | 点「清空」清除所有人记录（已收文件仍留在 `native-host/uploads/`） |

> 消息只有点「清空」才会被清除；服务重启后历史仍在，已连接的设备会自动重连补齐。
