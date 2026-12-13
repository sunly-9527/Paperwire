# 「启动服务」功能实现方案（拷问定稿）

> 日期：2026-12-13。来源：grill-me 两轮访谈，问题与结论已对齐。
> 状态：定稿，待实现。验收标准见文末。

## 现状（为什么按钮是假的）

- `popup.js` 的 `welcome-start` 只扫描 8765-8775 找**已在运行**的服务，从不启动任何进程。
- 找不到时只在状态条显示"请先在终端运行 node host.js"。
- 真正的启动链路已经存在但没接上：`background.js` 的 `ensureNativeHost()`
  → `chrome.runtime.connectNative("lan_transfer")` → Chrome 拉起 `host.js`
  → host 回传 `started {port, lanUrl, ip}` → background 自动 `connect()`。
  前提：Native Host 已通过 `native-host/install.sh`（macOS）或
  `install-win.ps1`（Windows）注册过。

## 定案（访谈结论）

1. **主路径**：扫描优先 —— 先扫 8765-8775，扫到直接连，不重复拉起；
   扫不到才走 background 的 connectNative 拉起 host.js。
2. **未安装**：引导页切换到「安装」状态：给出两步指引
   （复制安装脚本内容到剪贴板 → 粘贴到终端执行），
   用户跑完后点「我已安装」重试。脚本从扩展包内
   `native-host/install.sh` / `install-win.ps1` 直接 fetch（扩展页面
   可以自由读取自身包内文件，不需要 web_accessible_resources，
   也不需要另存副本——包内文件本身就是那份副本）。
3. **生命周期（简化版，取代 v2 方案里"关闭弹窗不影响传输"）**：
   服务只在弹窗/侧栏打开期间存活。关掉就断。
4. **端口已占用**：直接连上别人的服务，不报错、不重复拉起。
5. **三态反馈**：未安装 / 启动中 / 已连接，启动中最多等 5 秒。

## 状态机

```
[扫描 8765-8775]
   ├─ 扫到 ──────────────────► 已连接（连上现有服务）
   └─ 扫不到
        [background: connectNative]
        ├─ 端口立即断开 ──────► 未安装（引导安装态）
        ├─ 收到 started ─────► 已连接
        └─ 5 秒无 started ───► 启动超时（提示重试或查看安装命令）
```

- 「未安装」与「超时」的判据：`onDisconnect`（且拿不到 started）= 未安装；
  发出 start 后 5 秒无回音 = 超时。

## 改动清单（host.js 不改）

### background.js
- 暴露 `startService` 消息处理：先复用现有端口扫描，失败走
  `ensureNativeHost()`，把三态结果（installed / started+port+lanUrl /
  disconnected / timeout）回给调用页。
- **页面保活计数**：每个打开的扩展页面（popup/侧栏/fullpage）连一个
  `chrome.runtime.connect` 端口；SW 记录存活页面数。页面 unload 端口断开，
  **最后一个页面断开时**，background 显式断开 Native Messaging 端口 →
  Chrome 终止 host 进程（Native Messaging 断开时 Chrome 会杀掉 host，
  host.js 现有的 SIGTERM 处理已覆盖，无需改动）。
  这样同时开弹窗+侧栏时以最后关闭的页面为准，也不依赖不可靠的
  unload 事件。
- 服务下线后手机端的表现：沿用现有断线横幅
  （"连接已断开，正在重连…"）。不做专门的"服务已下线"广播 —— 这是
  「host.js 不改」决定的直接取舍。

### popup.js / popup.html（引导页）
- `welcome-start` 改为：调 `startService` → 按状态机三态渲染。
- 「安装」状态：按 UA 显示 macOS 或 Windows 指引：
  1. 「复制安装命令」按钮：fetch 包内 `install.sh`（或 `install-win.ps1`）
     全文写入剪贴板；
  2. 文案：粘贴到终端执行（macOS 用终端，Windows 用 PowerShell）；
  3. 「我已安装，重试」按钮：重新走状态机。
- 「启动中」：按钮转禁用态 + 文案，5 秒超时落回可重试。
- 已连接：沿用现有逻辑隐藏引导页、进入聊天。
- 状态条 `native-status` 文案与三态同步。

## 验收（五步，干净环境）

1. 未注册 Native Host 的干净环境加载扩展 → 引导页显示「未安装」态。
2. 点按钮 → 出现两步安装指引；复制脚本 → 终端执行成功。
3. 点「我已安装」→ 引导页进入「启动中」→ 数秒内「已连接」进入聊天。
4. 手机扫码连入，互传一条文本、一张图片成功。
5. 关掉弹窗/侧栏 → 验证 host.js 进程退出（端口关闭），
   手机端出现断线横幅。

## 待实测风险（实现后第一时间验证）

- **SW 保活**：connectNative 的长连接在 Chrome 110+ 应保持 SW 存活；
  若实测弹窗开着仍被休眠（表现为传到一半服务死掉），兜底方案是
  页面保活端口上周期性 ping，把 SW 寿命续住。这点放在验收第 4 步一起看。
- 「我已安装」重试的入口依赖用户真的把脚本跑成功；脚本自身失败
  （Node 未装、权限不足）时终端输出就是唯一线索，引导页文案里
  要写明"终端报错时看最后一行"。
