# 更新说明

## v2.0.0 · 2026-12-14

### 一句话

屏幕共享上线（PC 投屏到手机，WebRTC 直连），并给局域网访问补上一次性口令 ——
在此之前，同一个 WiFi 下任何人敲开 8765 都能读聊天记录、下载文件。

### 1. 先说为什么先补口令

服务监听 `0.0.0.0:8765`，1.x 一直是这样。传文件时代这已经算裸奔，屏幕共享会把它放大
一个量级：不再是"我传过的文件被看到"，而是"我此刻屏幕上的一切被实时看着"。
所以 2.0 的顺序是 **先口令，后共享**。

口令实现上有一条绕不开的现实：`getDisplayMedia` 之外，**native messaging 到不了正在
服务的那个进程**（常驻模式由 launchd 拉起，Chrome 的 `connectNative` 会另起一个进程去
占端口，然后自己退出）。这意味着"插件去取 token 再带上"这条路是死结。

于是判定分成两层：

| 来源 | 判定 |
|---|---|
| 回环 + `chrome-extension://` 源 | 放行（插件自己的页面与 SW） |
| 回环 + 无 Origin（curl / `setup.js`） | 放行（本机进程） |
| 回环 + `http(s)://` 源 | **401**（网页去读本机服务的路被堵死） |
| 任何非回环来源 | 必须带 token（`?k=` / `Cookie: lt=` / `X-Lan-Token`） |

扫码链接本身就是载体：`GET /?k=<32位>` 校验通过后落一个 `lt` cookie（一年、HttpOnly、
SameSite=Lax），此后 `/ws`、`/upload`、`/files/*` 全部自动携带，日常零摩擦。
不带 token 的局域网请求拿到 403 的一张纸条页，写着"请在插件里重新扫码"。

`/qr` 也收紧了：不再接受 `?url=` 任意链接（那等于开一个"帮你生成二维码"的免费接口，
还会把口令拼进去），只在服务端生成 `http://<ip>:<port>/?k=<token>`。

口令落盘在 `native-host/data/token`（0600，已被 `.gitignore` 覆盖），重启不变，
`node setup.js rotate` 可轮换 —— 轮换会立即断开所有连接、作废所有旧二维码。
这是口令泄漏时唯一的自救手段，所以必须有一条真能走到的路径（走 HTTP，不走 native messaging）。

### 2. 屏幕共享

**采集**：`fullpage.html` 里的「共享」按钮 → `getDisplayMedia({ video, audio: true })`。
必须是用户亲手点：`getDisplayMedia` 要求瞬时用户激活，从弹窗 `chrome.tabs.create()`
再调用时手势已过期，只会抛 `NotAllowedError`；弹窗本身还会失焦关闭，流也跟着断。
所以弹窗和侧栏里的入口只负责"把完整窗口打开"，采集一律在全屏页发生。

**传输**：WebRTC 直连，`iceServers: []`。同一个局域网里 host candidate 就够，
不需要 STUN/TURN，实测建立连接 **50ms**、两端各只有 host 候选。服务端只做信令：
`rtc:want / rtc:offer / rtc:answer / rtc:ice / rtc:bye` 五类，定向转发给对端，
不解析 SDP、不经手媒体，单帧上限 64KB，并且只允许「共享者 ↔ 观看者」这一对之间转发。

**为什么手机能看、却不能投**：手机页是 `http://192.168.x.x:8765`，非安全上下文，
`navigator.mediaDevices` 直接是 `undefined`；但 `RTCPeerConnection` 不受这个限制。
所以 2.0 是单向的 PC → 手机。要解锁手机采集只能上自签 HTTPS，为了反向投屏不值得。

**单路仲裁**：同一时刻只允许一个共享者。第二个发起的人收到 `share:reject(busy)`，
不做"顶掉"——投屏被抢在演示场景里等于事故。观看上限 4 路。
共享状态**不写进 `history.json`**，走独立的 `share` 广播 + 新连接时单独下发，
否则刷新后消息流里会冒出"三小时前有人共享过屏幕"这种毫无意义的东西。

**手机端**：先出一条 16:9 的直播条（首帧缩略图 + 朱红呼吸点 + 共享者名），点开才进
全屏横屏浮层。不自动弹全屏——共享可能是"先开着，我一会儿看"，弹出来只会打断聊天；
首帧用 canvas 抓帧而不是 `<video>` 播放，这样带音轨时也不会被自动播放策略拦掉。

**PC 端**：全屏页里一块舞台，共享者看到的是本地预览（零延迟，所见即所发），
其他人看到远端流。`⤢` 展开铺满整窗，适合讲代码。音轨拿得到就随视频一起发
（标签页音频稳、整屏系统声音看系统版本），拿不到静默降级，不做任何承诺。

### 3. 顺手补的一处 1.x 隐患

手机锁屏、切后台、Wi-Fi 掉线时，TCP 可能既不 FIN 也不 RST，`close` 永远不来：
`wsClients` 里留一条僵尸连接、设备页计数永不归零。1.x 只影响设备列表好看不好看，
2.0 会要命 —— 共享者的僵尸连接让「共享中」永远停不下来。现在每 25s 发一次 WS ping，
两轮半收不到 pong 就主动销毁并走收尾流程；另外补了 `end` 事件监听（浏览器关页签
会发 FIN，1.x 只监听 `close`）。

### 4. 实测

| 项目 | 结果 |
|---|---|
| http 局域网源上 `RTCPeerConnection` | 非安全上下文、`navigator.mediaDevices` 为 `undefined`，RTC 仍可用，连接 50ms，收到视频轨（320×180 解码成功） |
| 口令闸门 | 局域网无口令 `/`→403、`/api/status`→401、`/qr`→401、WS 握手→401；带口令→101；回环 + 网页源→401；回环 + 扩展源→200 |
| 共享信令（原始 socket 模拟两设备） | 16/16：单路仲裁、定向转发、越权丢弃、停止后不再转发、共享者断开自动收尾、中途重连能从 history 读到状态 |
| 手机页直播条 | 无头 Chrome 以 iPhone UA 打开 `?k=` 页面，直播条渲染正常（LIVE 标 / 共享者名 / 点击观看） |

### 5. 手机横屏 + 画面标记（同日追加）

**横屏**：手机竖着看 16:9，画面只有一条。横过来后视频吃满整屏、工具条从"底部占一行"改成
浮在底部的渐变条，不再挤压高度；另给一个「全屏」按钮（Android 上 `requestFullscreen` 收掉
地址栏，iOS 不支持网页全屏，提示"横过来即可"）。竖屏时顶部浮一条"横过来更清楚"的提示，
4 秒后淡出，只在画面本身是横向时出现。

**标记**：手机观看浮层里点「标记」，直接在画面上圈画，笔画实时同步到 PC 共享者的预览上 ——
用来"指这里"，比自己描述位置快。

| 设计点 | 做法 |
|---|---|
| 坐标 | 归一化到 0..1，**相对视频内容区而非元素框**（`object-fit: contain` 有黑边，按元素算会整体偏移） |
| 传输 | 走现有 WS 复用 `ink:stroke/undo/clear`，每笔按 ~50ms 或 16 点分批，单条上限 8KB，服务端只做裁剪 + 每秒 80 条限流 + 定向给共享者 |
| 渲染 | 手机 canvas 本地即时画，PC 端 canvas 叠在 `.stage-body` 上重绘；`ResizeObserver` 管尺寸变化，旋转 / 放大后按归一化坐标重算，不糊不偏 |
| 权限 | 只接受观看端发来的笔画（共享者自己发的不回传），共享结束后两端都清空 |

**实测**：信令 11/11（未共享不转发、坐标裁剪、非法点丢弃、超宽笔宽夹到 0.02、超大包丢弃、
undo/clear 转发、结束后不转发）；手机端 13/13（真实鼠标拖动画出 962 像素、PC 收到 7 批同一 `sid`
的笔画、撤销归零、横屏后工具条 `position:absolute`、画面与标记层都是 844×390、无横向溢出、
横屏下仍能同步）；PC 渲染 845 像素命中。

### 6. 仓库根上移一层（同日追加）

`.git` 原先在 `chrome-extension/` 里，而 `setup.js` 的 `ROOT = __dirname`、`EXT_DIR = ROOT/chrome-extension`
决定了它必须待在 `chrome-extension` 的**父目录** —— 两个方向刚好拧着，结果就是
`git clone` 下来拿到一个没有安装器的仓库，README 里第一条命令 `node setup.js` 直接不存在。

改法是把仓库根上提到项目根：`.git` 上移一层，`setup.js` / `setup.bat` / 两个 `.command` /
`README.md` / `CHANGELOG.md` 与 `chrome-extension/` 同级入库。本地目录布局一个文件都没动，
服务与 LaunchAgent 不受影响（只是版本控制的范围变了）。原有 23 个文件在 Git 里识别为纯重命名，
`git log --follow chrome-extension/native-host/host.js` 仍能追到完整历史。

`.gitignore` 合并成根目录一份：运行时产物（`uploads/`、`data/`、`*.log`）照旧忽略，
另外把 `.workbuddy/`（会话记录与记忆）也挡在库外。

## v1.0.23 · 2026-12-13

### 一句话

把「2 台」从刊名旁边挪进副标题行，和 `LAN TRANSFER` 并成一行元信息；
顺手修掉同一台 Mac 在设备列表里出现两次的问题。

### 1. 为什么它只能贴着刊名

侧栏拖到 260px 时，顶栏这一行要塞下：刊名 88 + 台数 40 + 扫码 53 + 全屏 23 + 清空 36 + 四道缝，
合计已经等于可用宽度。台数没有可退让的空间，只能紧贴刊名 6px —— 再怎么调间距也挤不出来，
因为**根本不存在富余**。

### 2. 改法：把台数变成副标题行的一部分

```
局域网传输
● LAN TRANSFER · 2 台                    ← 原来「2 台」孤零零挂在刊名右侧
```

顶栏从「刊名 / 副题 / 台数 / 三个按钮」五件并排，变成「刊名 + 副行 / 三个按钮」两组。
副行是等宽小字，台数用 `·` 与副题分隔，仍是可点入口（点开设备列表）。
宽度不够时，顶栏让位的是按钮而不是台数。

窄宽度（≤300px）另收一档：扫码只留图标（省 28px）、缝隙 10→6、刊名 17→16px。

### 3. 顺手修：同一台 Mac 算了两次

插件有时连 `127.0.0.1`、有时按缓存的局域网地址连 `192.168.0.100`，
服务端按来源地址做设备身份，于是同一台机器变成两台「Mac」。
`deviceKey()` 现在把「回环 / 本机局域网 IP」统一归一成 `self`。

### 4. 实测

| 宽度 | 副行内容 | 裁切 | 顶栏溢出 |
|---|---|---|---|
| 260（极窄侧栏） | ● LAN TRANSFER · 2 台 | 无 | 无 |
| 320（侧栏常用） | 同上 | 无 | 无 |
| 400（弹窗） | 同上 | 无 | 无 |
| 1280（全屏） | 同上 | 无 | 无 |

设备身份：分别经 `127.0.0.1` 与 `192.168.0.100` 各连一条，`selfId` 一致，设备数 1。

### 5. 你要做的一步

`chrome://extensions` → 点「重新加载」（版本 **1.0.23**）。
服务端已重启（`deviceKey` 改动需重启生效）。

## v1.0.22 · 2026-12-13

### 一句话

把窄容器适配改成两级：**320px（侧栏日常宽度）保持按钮原尺寸**，只有 <300px 才进一步压缩。

### 1. 为什么要分两级

v1.0.21 用一档 `max-width: 360px` 兜到底，结果 320px 这种最常用的侧栏宽度也被一起压缩：
附件按钮缩到 34、发送按钮缩到 52×34，明明放得下却显得局促。

### 2. 现在的规则

| 宽度 | 留白 / 缝隙 | 附件 | 发送 | 输入框 | 提示语 |
|---|---|---|---|---|---|
| ≥361（弹窗 400 / 全屏） | 15 / 8 | 36 | 62×36 | 255+ | 完整 |
| 321–360 | 12 / 6 | 36 | 56×36 | 212 | 完整 |
| **300–320（侧栏常用）** | **12 / 6** | **36** | **56×36** | **192** | **完整** |
| <300（极限） | 12 / 6 | 34 | 52×34 | 165 | 短句「输入消息…」 |

320px 与 288px 都能一行放下、无滚动条；320 用的是完整提示语。

### 3. 实测

| 宽度 | 输入框宽 | 附件 / 发送 | 滚动条 | 提示语 |
|---|---|---|---|---|
| 288 | 165.5 | 34 / 53×34 | 无 | 输入消息… |
| **320** | **192.2** | **36 / 56×36** | **无** | **完整** |
| 340 | 212.2 | 36 / 56×36 | 无 | 完整 |

### 4. 你要做的一步

`chrome://extensions` → 点「重新加载」（版本 **1.0.22**）。

## v1.0.21 · 2026-12-13

### 一句话

修好侧边栏拖窄后底部输入框被挤扁、提示语折成两行、框里还挂一条滚动条的问题。

### 1. 症状

侧边栏（`sidePanel`）里把宽度拖到 300px 上下时：输入框只剩约 144px，
「输入消息，Enter 发送」折成两行，右侧还多出一条竖直滚动条；发送按钮和附件按钮挤在一起。

### 2. 三个原因

| 原因 | 说明 |
|---|---|
| 一行里塞了太多东西 | 附件 36 + 输入框 + 发送 62 + 两道 8px 缝 + 2×15px 留白；288px 时输入框只剩 144px |
| 提示语比输入框还长 | 「输入消息，Enter 发送」约 156px，而可用内容宽只有 122px |
| 高度永远差 2px | 输入框按 `scrollHeight` 设高，但 `box-sizing: border-box` 下总高还要加上下 1px 边框，`scrollHeight 40 / 可视 38`，一行字也能顶出滚动条 |

第三条是**一直存在**的：400px 正常弹窗里同样挂着一条滚动条，只是不容易注意到。

### 3. 改法

- **边框改成内描边**（`box-shadow: inset 0 0 0 1px`），高度不再被边框吃掉 2px，
  滚动条只在真的超过 5 行时才出现；滚动条本身也收细到 6px。
- **窄容器（≤360px）收一档**：留白 15→12、缝隙 8→6、附件按钮 36→34、
  发送按钮 62×36→52×34（字号 12.5）、输入框内边距同步收窄。
- **提示语按宽度换**：输入框可用宽 <190px 时显示「输入消息…」，否则显示完整提示；
  用 `ResizeObserver` 跟着窗口/侧栏宽度实时切换，宽度变回来提示也跟着变长。
- 输入框单行高度 42→38px，与 36px 的按钮基本齐平，不再顶出一截。

### 4. 实测（无头 Chrome 量 `getBoundingClientRect`）

| 宽度 | 输入框宽 | 提示语 | 滚动条 | 高度 |
|---|---|---|---|---|
| 288（窄侧栏） | 144 → **165.5** | 「输入消息…」 | 无 | 37 |
| 330（窄侧栏） | 178 → **207.5** | 完整提示 | 无 | 37 |
| 400（弹窗） | 255.4 | 完整提示 | 无（原来有） | 38 |
| 320（完整窗口分屏） | 197.5 | 完整提示 | 无 | 37 |

多行自适应：1 行 37 / 2 行 58 / 8 行封顶 80（此时才出现细滚动条）/ 发送后回缩 37。

### 5. 你要做的一步

`chrome://extensions` → 点「重新加载」（版本 **1.0.21**）。服务端没改，不用重启。

## v1.0.20 · 2026-12-13

### 一句话

整套界面换成「电报纸」：暖白纸、墨黑字、唯一一枚朱红印章；消息从圆角气泡改成分置的纸条。
弹窗、完整窗口、手机网页共用同一套令牌。

### 1. 上一版到底丑在哪

不是「不够花」，是三件具体的事：

| 病灶 | 证据 |
|---|---|
| 层次糊 | 页面 `#151310` / 面板 `#1c1915` / 抬升 `#26211a`，三者明度差不到 5%，整屏一坨棕 |
| 线条打架 | 边框 `#37301f` 是橄榄褐，和强调色琥珀同一个色相，分隔线跟主色抢戏 |
| 没有字体 | 全站 `-apple-system 14px`，标题和正文一样大，没有任何字体性格 |

### 2. 新视觉系统：纸 / 墨 / 印

| 令牌 | 值 | 用途 |
|---|---|---|
| `--paper` | `#f2ebdc` | 纸面：页面底、消息区 |
| `--paper-lo` | `#e8dfca` | 沉降：状态条、输入底栏 |
| `--paper-hi` | `#fcf7ec` | 抬升：输入框、弹层、卡片 |
| `--ink` | `#1c1913` | 正文（对纸面 14.6:1） |
| `--ink-2` / `--ink-3` | `#443c2f` / `#6b6150` | 次要 / 弱化文字（5.1:1） |
| `--rule` / `--rule-soft` | `#d2c6ac` / `#e2d8c3` | 分隔线，中性暖灰，与印色不同色相 |
| `--seal` | `#b03a2a` | 唯一强调色：发送、印章、标记「我」（对纸面 5.1:1） |

字体三层：**宋体**做标题（`Songti SC / 思源宋体 / 宋体`）、**苹方**做正文、**等宽**做地址 / 端口 / 时间。
氛围层两层：顶部一束暖光渐变 + 5% 的 `feTurbulence` 纸纤维颗粒（`mix-blend-mode: multiply`）。

### 3. 消息：从气泡改成纸条

- 取消气泡底色和圆角，圆角全站 ≤ 3px —— 纸不滚圆。
- 对方的纸条靠左、左侧一道 2px 墨灰竖痕；自己的靠右、右侧一道朱红竖痕。
- 发件人一行是等宽小字，前面一枚 5px 方印点：实心朱红=我，空心墨=对方。
- 自己的纸条有一层 8% 的朱红薄雾，从竖痕往左渐隐。
- 系统提示改成两侧各一条细线的居中栏。
- 文件用小纸片 SVG 图标（不再用 📄 emoji），下载是朱红下划线文字。

### 4. 其他重做的地方

- **顶栏**：宋体刊名 + `LAN TRANSFER` 等宽副题（kicker），下方一道墨线收口，像杂志报头。
  连接指示从圆点改成 5px 方块（圆点太「App」）。
- **顶栏按钮**：去掉边框和底色，悬停时一道墨线从左扫过。
- **设备列表**：胶囊标签改成等宽文字 + `·` 分隔，前缀「接入」小标。
- **输入区**：沉降底栏 + 抬升输入框，像贴在表格上的白格纸条；聚焦时朱红描边 + 3px 光晕。
- **弹层**：外层 1px 墨框、内层 5px 处再一道细灰框的「双层纸」，二维码衬白底细框。
- **引导页**：换成左对齐的报章构成（不是居中的标题+副标题+按钮三件套），
  三步做成带行号的表格行，记忆点是一枚歪着的朱红「传」字印压在一张纸条上。
  完整窗口里版心再往右让 9vw，形成偏心。
- **动效**：一次编排好的入场（32–42ms 递进、共 5 组），全部包在
  `prefers-reduced-motion` 降级里。
- **手机网页**（`page.html`）同步换肤：44px 触摸目标、输入框 16px（避免 iOS 自动放大）、
  底部 safe-area。
- 全站 emoji 状态前缀清掉（`🟢 已连接` → `已连接`），状态语义交给方块颜色 + 文字。

### 5. 实测

| 检查项 | 结果 |
|---|---|
| 正文对比度 | 墨/纸 14.6:1，弱化文字 5.1:1，朱红/纸 5.1:1 |
| 400px 弹窗引导页 | 内容 424px < 可视 434px，不出现滚动条 |
| 1280px 完整窗口 | 留白 45px、正文行宽 680px 封顶、纸条右缘 1235px 与输入区对齐 |
| 390px 手机 | 纸条最宽 86%，长句换行正常，无横向溢出 |
| 降级动效 | `prefers-reduced-motion` 下动画与过渡全部关闭，布局无位移 |

### 6. 你要做的一步

`chrome://extensions` → 点「重新加载」（版本会变成 **1.0.20**）。
手机端刷新一下页面即可（服务已重启，历史消息还在）。

## v1.0.19 · 2026-12-13

### 一句话

安装命令里不再带本机绝对路径；完整窗口的消息区改成随窗口尺寸重排，不再锁死在中间一条窄列。

### 1. 命令不再暴露本机路径

以前引导页会显示并复制 `node "/Users/你/server-projects/text-transfer/setup.js"`。
插件是给别人也能用的，这行字既对别人无效（他机器上没这个目录），又把你的目录结构
白白泄露出去。现在统一是：

```
node setup.js
```

配合提示语「在项目根目录（有 setup.js 的文件夹）打开终端」，谁都能对号入座。

顺带把泄露面收干净：

| 位置 | 改动 |
|---|---|
| `popup.js`、`fullpage.js` | 删掉 `installDir` 变量与 `chrome.storage` 读写，命令固定 `node setup.js` |
| `background.js` | `probeStatus()` 不再保存 `st.dir`；`onInstalled` 顺手清掉老版本存过的 `installDir` |
| `host.js` | `/api/status` 不再返回 `dir` —— 服务监听 `0.0.0.0`，同一 WiFi 下任何人都能请求，把 `/Users/xxx/...` 暴露给整个局域网毫无必要 |
| `setup.js` | `status` 里的「项目目录」改用脚本自己的 `__dirname`，不再依赖接口返回 |

### 2. 完整窗口自适应

以前 `fullpage.html` 里一条：

```css
#messages { padding: 16px max(14px, calc(50% - 350px)) 12px; }
```

等于把消息锁死在中间 700px 的一条窄列里 —— 最大化、拖动窗口、分屏时消息区一动不动，
左右大片空白，而顶部状态条和底部输入框却是整宽的，看着像两块拼在一起。

改成一套跟随视口的流体布局（`ui.css` 里抽出 `--gutter / --bubble-max / --img-max` 三个变量，
弹窗保持原样，完整窗口覆盖成流体值）：

| 元素 | 弹窗（400px） | 完整窗口 |
|---|---|---|
| 左右留白 `--gutter` | 14px | `clamp(16px, 3.5vw, 72px)` |
| 气泡最宽 `--bubble-max` | 560px | 860px（超宽屏也读得动） |
| 图片最大边长 `--img-max` | 240px | 420px（且不超过 60vh） |

- 顶部栏、状态条、设备条、消息区、输入框现在共用同一个 `--gutter`，任何宽度下都对齐
- `fullpage.js` / `popup.js` 加了 `resize` 监听：原本贴着底部的继续贴底（不会被顶出可视区），
  输入框高度按新宽度重新量一次

### 升级步骤

`chrome://extensions` → 点「重新加载」（版本变为 **1.0.19**）。
服务端为了不再输出路径也需要重启一次：

```bash
node setup.js start     # 或 launchctl kickstart -k gui/$(id -u)/com.lantransfer.host
```

---

## v1.0.18 · 2026-12-13

### 一句话

修掉「点图标打开 → 关掉 → 再打开 → 跳到引导页」：根因不在前端，而在
**开机自启的常驻服务其实早就死了**，真正提供服务的是 Chrome 拉起的那个进程，
它跟界面同生共死。现在服务是真正常驻的，关面板不再影响它。

### 原因（一条 5 环的连锁）

1. `host-wrapper.sh` 启动时发现 8765 已被占用（被更早的 Chrome 实例占着），
   打印「本进程不重复启动」后 **exit 0**。
2. plist 里是 `KeepAlive{SuccessfulExit:false}` —— 正常退出等于告诉 launchd
   「这个任务干完了」，于是 **launchd 再也不会把常驻服务拉起来**
   （`launchctl print` 实为 `state = not running`、`last exit code = 0`）。
   从这一刻起，「服务」只剩 Chrome 通过 Native Messaging 拉起的那个进程。
3. 那个进程的 stdin 是 Chrome 的管道：SW 被回收、或界面全关超过 90 秒宽限期，
   它就自己退出了。所以「关掉插件一会儿再打开」= 服务真没了。
4. 更糟的是后台 `getState` 里调了 `nativeHostState()`，而它会 `ensureNativeHost()`
   —— **每读一次状态就 spawn 一个 Native Host 进程**。端口被占时这份进程 400ms 后
   自我退出，Chrome 立刻收到 `disconnect`，后台把它判成「未安装」→ 弹引导页。
   打开面板本来就会读状态，于是这条 bug 会自己喂自己。
5. `getState` 还会把 `currentServer` 清空并落盘，前端又没有地址缓存，
   探测一碰上「服务正在被拉起」的空窗就掉到引导页。

### 改了什么

| 位置 | 改动 |
|---|---|
| `host-wrapper.sh` | 常驻模式（`CHROME_NATIVE_HOST=0`）下端口被同一份服务占用时**不再 exit 0**，改为原地等（每 3s 探测）到端口释放再接管 —— 进程不退，launchd 任务就一直活着 |
| `background.js` | `nativeHostState()` 去掉 `ensureNativeHost()`：读状态不再拉起进程 |
| 同上 | Native Messaging `disconnect` 不再直接判「未安装」：先探 `/api/status`，服务还活着就当它一直活着（重复实例自退、SW 回收都会断管道） |
| 同上 | 最后一个界面关闭时不再 `nativeHostConn.disconnect()` —— 关面板不停服务 |
| 同上 | `getState` / `connectNow` 不再把 `currentServer` 清空落盘；保活闹钟只探活、不再 spawn |
| `host.js` | 设备断开后先留 60 秒（`LANTANSFER_LEAVE_GRACE_MS`）：关面板再打开不再刷「加入/离开」，`selfId` 也保持稳定 |
| `popup.js`、`fullpage.js` | 记住上次连上的地址（`chrome.storage.local.lanServer`）：再打开直接连，省掉探测 |
| 同上 | 探测失败先重试 3 轮（约 2 秒）才回落后台拉起，仍失败才显示引导页 |
| 同上 | 已连上过的页面**永不退回引导页**；只有状态文字变成「🟡 正在重试…」并继续退避重连 |
| 同上 | 断线横幅延迟 1.5s 才出现，握手那几十毫秒不再闪「连接已断开」 |
| 同上 | `refreshState()` 在已连上过时不再用后台空缓存重画消息列表 |

### 升级步骤

```bash
# 1. 重装/刷新常驻服务（关键：以前 launchd 任务已经「完成」了，必须重新 kickstart）
node setup.js install

# 2. 回 chrome://extensions 点一次「重新加载」（版本变为 1.0.18）

# 3. 打开插件 → 关掉 → 再打开，应始终显示「🟢 已连接」
```

判断常驻服务是否真的活着：

```bash
launchctl print gui/501/com.lantransfer.host | grep -E "state|pid"
curl -s http://127.0.0.1:8765/api/status     # pid 应长期不变
```

---

## v1.0.17 · 2026-12-13

### 一句话

修掉「服务明明在跑，页面却一直显示『连接已断开，正在重连…』」——
连接状态以前是拿后台 Service Worker 的判断画的，而后台根本没有这条连接。

### 原因

横幅和绿点由 `refreshState()` / `statusChanged` 通知驱动，判断依据是后台
`getState` 返回的 `connected`。这个字段来自 background 里自己的 `ws` ——
但 WS 连接早就改成在页面内建立了（SW 里连 localhost 会被拦、SW 还会被回收），
后台那个 `ws` 长期是 `null`，于是：

- 页面 WS 实际已 `OPEN` → 收到 history、能收发消息
- 紧接着 `refreshState()` 拿到 `connected: false` → 把横幅打开、绿点熄灭
- `notify("statusChanged", { connected: false })` 也会再来补一刀

顺带两个连带问题：状态文字被改成「⚪ 本地服务未启动」；
`refreshState()` 还用后台的 `messages` 缓存重画列表，SW 刚重启时缓存为空，
**刷新页面会把已渲染的历史清空**。

### 改了什么

| 位置 | 改动 |
|---|---|
| `popup.js`、`fullpage.js` | 新增 `updateConnUi()`：横幅与绿点**只**看页面自己的 `ws.readyState` |
| 同上 | 横幅只在「曾经连上过、后来断了」时出现（`hadOpen && !OPEN`），刷新时的握手瞬间不再闪 |
| 同上 | `refreshState()` 不再用后台状态改横幅/绿点；页面已连接时直接以服务端推下来的数据为准并跳过后续覆盖（历史不再被空缓存清掉） |
| 同上 | `statusChanged` 通知在页面已连接时忽略；连接中显示「🟡 正在连接本机服务…」而不是「未启动」 |

### 升级步骤

`chrome://extensions` → 点「重新加载」（版本变为 **1.0.17**）。服务端不用重启。

---

## v1.0.16 · 2026-12-13

### 一句话

修掉「装好了、点『我已装好，重试』却毫无反应」：服务不再被插件自己的清理逻辑反复杀掉，
探测也从后台 Service Worker 挪到了页面内直接连本机。

### 到底出了什么问题

日志（`native-host/data/host-launch.log`）里同一秒连着两条 `launch`，第一条紧接着
`Native Host 收到 stdin close，退出并释放端口 8765`：

1. **MV3 的 Service Worker 空闲 30 秒就被 Chrome 回收**，回收时 Chrome 会断开
   Native Messaging 端口，服务端看到 stdin 关闭，按「浏览器不要我了」的逻辑**立即 `exit(0)`**。
   于是：插件刚被拉起 → 服务消失 → 页面探测落空 → 又画一遍同样的引导页 → 看着像「点了没反应」。
2. 后台的 `fetch` / WebSocket 也活在同一个 SW 里，回收瞬间一起失效。
   popup 拿到 `startService` 的结果时，那个地址可能已经死了。
3. 两份崩溃日志还牵出两个独立的稳定性问题：
   - `write EPIPE`：Chrome 断开后继续往 stdout 写原生消息帧，`error` 事件无人接管，**进程直接崩**；
   - `execution attempt 不存在或已关闭`：从 IDE 内置终端启动服务时，进程继承了 `NODE_OPTIONS`
     （含沙箱的 `fs` 代理），服务一读文件（`/files/*.jpeg`）就抛错崩掉。

### 改了什么

| 位置 | 改动 |
|---|---|
| `host.js` | `stdout` 挂 `error` 监听，EPIPE 只关掉原生通道、不再崩进程 |
| `host.js` | Chrome 断开改为**宽限期 90 秒**：期间有界面连上就继续服务；界面全关后才释放端口。SW 回收不再等于「服务该死了」 |
| `host.js` | 新增 `data/access.log`：记录每次 WS 连接/断开的设备名，排查「点了没反应」时能直接看出那一刻有没有界面连上来 |
| `host-wrapper.sh`、`setup.js` | 启动前清掉 `NODE_OPTIONS` / `NODE_PATH` / `CODEBUDDY_*` / `WORKBUDDY_*` 等变量，杜绝沙箱 `fs` 代理被带进服务 |
| `popup.js`、`fullpage.js` | 新增 `probeDirect()`：页面**自己**直接 `fetch 127.0.0.1:8765~8770` 的 `/api/status`，不再依赖后台 SW；失败才回落后台，彻底失败时给出明确提示而不是静默重画引导页 |
| `popup.js`、`fullpage.js` | 「启动服务」「我已装好，重试」统一走 `startOrRetry()`：按钮必有反馈（启动中…/重试中…），失败有 toast 和状态行说明 |

### 现在的启动顺序

```
点插件
 └─ 页面直连探测 127.0.0.1:8765/api/status
     ├─ 命中 → 直接进聊天页（0 后台参与，最快）
     └─ 未命中 → 后台 startService（复用 / Native Host 拉起 / 端口扫描）
                 └─ 仍未命中 → 显示引导页 + 明确原因
```

### 升级步骤

1. `chrome://extensions` → 点「重新加载」（版本号变为 **1.0.16**）
2. 关掉服务再起一次，让新代码生效：`node setup.js stop && node setup.js start`
3. 打开插件，此时应直接进入聊天页；仍停在引导页就点一次「我已装好，重试」

---

## v1.0.15 · 2026-12-13

### 一句话

安装从「复制 90 行 shell 脚本 + 手抄 32 位扩展 ID」变成**双击一下或一行命令**；
本地服务改为**常驻运行**，插件不再依赖浏览器在启动时读清单才能工作。

---

## 1. 安装：从「粘贴一大坨脚本」到「一行命令」

### 之前的问题

| 问题 | 表现 |
|---|---|
| 命令太长 | 引导页「复制安装命令」复制的是 `native-host/install.sh` **全文 90 行**，粘贴到终端像在灌代码 |
| 要手抄扩展 ID | 用户得去 `chrome://extensions` 找到 32 位 ID，再拼进命令参数，抄错一位就失败 |
| 三代安装器并存 | `installer/install-macos.sh`、`installer/windows/install-windows.ps1`、`native-host/install.sh` 各写一套，行为不一致 |
| 装完还得重启浏览器 | Chrome 只在启动时扫描 `NativeMessagingHosts`，装完必须 ⌘Q 一次，否则插件报 `ERR_CONNECTION_REFUSED` |

### 现在的做法

新增**项目根目录的 `setup.js`**（零依赖，只用 Node 内置模块，macOS / Windows / Linux 同一份代码）：

```bash
node setup.js
```

它一次做完：

1. **自动识别扩展 ID** —— 读各浏览器 profile 的 `Preferences` / `Secure Preferences`，
   找 `extensions.settings[*].path` 等于本项目 `chrome-extension` 目录的那一条，取出 ID。**不用问用户**
2. **写本机服务清单** —— 检测已安装的 Chrome / Chrome Beta / Chrome Dev / Chromium / Edge / Brave，
   逐个写 `NativeMessagingHosts`（Windows 同时写注册表 `HKCU\Software\<Vendor>\NativeMessagingHosts`）
3. **注册开机自启** —— macOS 写 LaunchAgent；Windows 写 `HKCU\...\CurrentVersion\Run` + 隐藏窗口 vbs
4. **立刻启动** —— 拉起服务、等健康检查通过、打印局域网地址

也支持双击，完全不碰终端：

- macOS：`安装并启动.command`
- Windows：`setup.bat`

### 命令表

| 命令 | 作用 |
|---|---|
| `node setup.js` | 安装并启动（装过就直接启动） |
| `node setup.js start` | 只启动服务 |
| `node setup.js stop` | 停止服务（含注销开机自启） |
| `node setup.js status` | 状态、端口、局域网地址、自启是否真的生效 |
| `node setup.js uninstall` | 卸载清单 / 自启 / 进程 |

选项：`--port <n>`、`--id <扩展ID>`（跳过自动探测）、`--no-autostart`、`--no-native`。

---

## 2. 服务：从「浏览器拉进程」到「常驻 + 插件只探测」

### 架构对比

| | 之前 | 现在 |
|---|---|---|
| 服务谁来启动 | 打开插件 → `connectNative` → Chrome 拉起 `host.js` | 登录系统时 launchd 自动启动，一直在跑 |
| 插件做什么 | 负责拉起进程，拉起失败就报连接错误 | 只诊断 `127.0.0.1:8765/api/status` 并连 WS |
| 改了代码怎么生效 | 得重启 Chrome | `node setup.js start`，不用碰浏览器 |
| 装完要不要重启浏览器 | 必须 | 不需要（清单只在兜底路径用到） |

Native Messaging 保留为**兜底**：插件发现端口上没服务时才 `connectNative`。两条路都好用，但主路径不再依赖浏览器读清单这个易碎环节。

### 顺带解决的运行时问题

- **单实例**：`host.js` 端口被占时先查 `/api/status`，确认是同一份服务就直接复用并退出，
  不再起第二个实例（之前两个实例会各持一份内存历史、共写同一个 `history.json`，消息互相覆盖）
- **端口让位**：占位的若是别的程序，自动顺延 8766/8767…
- **无孤儿进程**：`host-wrapper.sh` 用 `exec` 替换 bash 自身，杀父进程等于杀 node；
  `host.js` 监听 stdin `end/close/error` 主动退出；常驻模式下用 `CHROME_NATIVE_HOST=0` 显式关闭该逻辑，
  避免「一起来就自杀」
- **node 路径不写死**：LaunchAgent 的 `ProgramArguments` 指向 `host-wrapper.sh`，
  由它在每次启动时现场找 node（Homebrew → PATH → nvm 最新版）。换 node 版本 / 删旧版本都不会把服务弄坏
  （之前硬编码 `~/.nvm/versions/node/v22.21.1/bin/node`，那条路径一消失插件就再也起不来）

---

## 3. 插件界面

- 引导页的安装区改成**一行代码块 + 「复制命令」**，复制内容是 `node "<项目目录>/setup.js"`，
  不再是整份脚本
- 项目目录来源：`host.js` 的 `/api/status` 新增返回 `dir` / `pid` / `port`，
  插件探测成功后写进 `chrome.storage.local.installDir`，下次直接给出完整路径
- 安装态新增 `body.installing` 紧凑布局（隐藏宣传文案、缩小图标、压缩内边距），
  **400×520 的弹窗里一屏放得下**，不用滚动
- 文案改为「装一次就行，以后开机自动启动」，并给出「不想敲命令就双击 `安装并启动.command`」的备选

---

## 4. 修复清单

| 问题 | 处理 |
|---|---|
| 插件报 `ws://127.0.0.1:8765/ws ... ERR_CONNECTION_REFUSED` | 根因是清单改名后没重启浏览器、`connectNative` 找不到 host。改为常驻服务后主路径不再经过这里 |
| 引导页高度撑不开，只能看到一小条 | `#welcome` 由 `position: fixed` 改为正常流里的 flex 子项，并给 `body.welcoming` 一个 520px 起始高度 |
| 重连每 2 秒硬撞死端口 | 改成 1s → 2s → 4s → … → 10s 退避 |
| 服务没起时先刷一条 refused 日志 | `startService` 顺序改为「本会话已跑则复用 → 先 `connectNative` → 再扫端口」 |
| `.gitignore` 漏了运行时目录 | 补 `data/`、`uploads/`、日志 |

---

## 5. 文件变更

**新增**

```
setup.js                       一件式安装/启动脚本（跨平台，零依赖）
安装并启动.command             macOS 双击入口（等价于 node setup.js）
setup.bat                      Windows 双击入口
开机自启.command               macOS 单独注册开机自启（只加不删，带诊断）
chrome-extension/native-host/host-launcher.cmd   Windows 版清单入口
CHANGELOG.md                   本文件
```

**修改**

```
chrome-extension/manifest.json          版本 1.0.14 → 1.0.15
chrome-extension/native-host/host.js    /api/status 返回 dir/port/pid；单实例与退出清理
chrome-extension/native-host/host-wrapper.sh   node 解析顺序 + exec + 日志截断
chrome-extension/native-host/install.sh        改为兼容入口，转给 setup.js
chrome-extension/background.js          启动顺序、installDir 学习、探测逻辑
chrome-extension/popup.js / fullpage.js 安装引导、退避重连、诊断信息
chrome-extension/popup.html / fullpage.html / ui.css  安装区结构、命令块、紧凑布局
README.md / chrome-extension/README.md / chrome-extension/native-host/README.md  安装说明重写
```

**移除 / 停维护**

```
移除（本次会话中产生、已被 setup.js 取代的临时脚手架）：
  native-host/install-service.sh
  native-host/uninstall-service.sh
  native-host/安装常驻服务.command

标注停维护（保留作历史参考）：
  installer/                    旧版三件套安装器
```

---

## 6. 升级步骤

```bash
# 1. 在项目根目录
node setup.js

# 2. 回 chrome://extensions 点一次「重新加载」（插件文件有更新）

# 3. 打开插件，正常应直接进聊天页
```

如果第 1 步提示开机自启没注册到 launchd，双击 `开机自启.command` 再跑一次（它会在「终端」App 里执行，属于图形登录会话）。

从旧版升级的话，`setup.js` 会自动停用 `com.lantransfer.host.json` 等旧清单，
并清理 `~/Library/Application Support/LanTransfer` 里的旧版运行目录。

---

## 7. 已知限制

- **开机自启必须在图形登录会话里注册**。从 IDE 内置终端、SSH、CI 之类的地方跑
  `launchctl bootstrap` 会返回 `Input/output error` —— 这是 macOS 的限制，不是脚本问题。
  用 `开机自启.command` 双击（走「终端」App）可以绕开。脚本会如实报告 `launchd 已接管 / 未接管`，
  不会假装成功
- **Windows 分支未在真机验证**。清单 + 注册表 + Run 键的逻辑已按官方规范实现，
  但 `host-launcher.cmd` 能否被 Chrome 直接 exec 尚未实测；若不行，把清单 `path` 指向 `node.exe` 的包装方案需要再调整
- **端口固定 8765**（被占时自动顺延），暂不支持在插件里指定端口

---

## 8. 回滚

```bash
node setup.js uninstall          # 撤清单 / 自启 / 进程
# 然后用旧的 installer/ 里的脚本重装，或直接 python3 server.py
```
