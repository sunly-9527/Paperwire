// ─── 局域网传输 · 后台 Service Worker ──────────────────────────────────────
// 插件即 PC 端（本地服务模式）。
//
// 架构：
//   - 插件本身是 PC 端聊天界面（popup / sidepanel / fullpage）。
//   - 手机端通过扫码打开「插件本机服务地址」：
//       插件通过 Native Messaging 拉起本机的 Node 进程（host.js）提供服务，
//       插件自动连上它（http://LAN_IP:8765），手机扫码连同一个进程。
//     —— 无需独立运行 Python 服务；装上插件、点开它，服务就起来了。
//   - 兜底：若 Native Host 未安装/未启动，插件退化为「手动填服务端地址」模式
//     （可连 server.py 或其它 LAN 上的服务），并在 UI 上给出提示。
//
// 详细安装见 native-host/README.md。

const MAX_HISTORY = 500;

let historyMsgs = [];       // 本地消息记录（chrome.storage 持久化）
let devices = [];           // 本地维护的设备列表（PC 自己 + 已知手机）
let ws = null;
let reconnectTimer = null;
let pingTimer = null;
let heartbeatTimer = null;
let currentServer = "";     // 如 http://192.168.1.8:8765
let selfInfo = null;        // { id, name, isMobile, lanUrl }
let uploading = false;
let nativePort = null;      // Native Host 桥接的端口（后台常连用）
let nativeStatus = { installed: false, running: false, port: 8765, lanUrl: "" };

// ─── 工具 ────────────────────────────────────────────────────────────────
function wsUrlFor(server) {
  const u = new URL(server);
  return (u.protocol === "https:" ? "wss://" : "ws://") + u.host + "/ws";
}
function apiUrl(server, path) {
  return new URL(path, server).toString();
}

// ─── 存储 ────────────────────────────────────────────────────────────────
async function loadState() {
  const s = await chrome.storage.local.get(["server", "history", "devices"]);
  currentServer = s.server || "";
  historyMsgs = s.history || [];
  devices = s.devices || [];
}
async function saveServer(v) {
  currentServer = v;
  await chrome.storage.local.set({ server: v });
}
async function saveHistory() {
  await chrome.storage.local.set({ history: historyMsgs.slice(-MAX_HISTORY) });
  // 跨页面广播：popup / sidepanel / 标签页收到后即时刷新
  const bc = new BroadcastChannel("lan-transfer");
  bc.postMessage({ type: "history", messages: historyMsgs });
  bc.close();
  notify("historyLoaded", { messages: historyMsgs, devices, selfInfo });
}
async function saveDevices() {
  await chrome.storage.local.set({ devices });
}

// ─── 通知 ───────────────────────────────────────────────────────────────
function notify(type, payload = {}) {
  chrome.runtime.sendMessage({ type, ...payload }).catch(() => {});
}

// ─── Native Host 桥接 ──────────────────────────────────────────────────
let nativeHostPort = null;
let nativeHostConn = null;
function ensureNativeHost() {
  if (nativeHostConn) return true;
  // 部分 Chrome 版本/环境中 connectNative 不可用时直接回退
  if (typeof chrome.runtime.connectNative !== "function") {
    console.log("[LAN] connectNative not available in this Chrome; will use automatic local discovery");
    nativeStatus.installed = false;
    nativeStatus.running = false;
    nativeStatus.error = "connectNative not available";
    return false;
  }
  try {
    console.log("[LAN] ensureNativeHost: connectNative('lan_transfer')");
    nativeHostConn = chrome.runtime.connectNative("lan_transfer");    nativeHostConn.onMessage.addListener((msg) => {
      if (!msg) return;
      console.log("[LAN] nativeHost msg:", msg.type, msg);
      if (msg.type === "started" && msg.port) {
        nativeHostPort = msg.port;
        nativeStatus.running = true;
        nativeStatus.port = msg.port;
        nativeStatus.lanUrl = msg.lanUrl;
        nativeStatus.ip = msg.ip;
        // 「启动服务」状态机：有人正在等 started 就放行
        if (pendingStart) pendingStart({ state: "started", port: msg.port, lanUrl: msg.lanUrl });
        // 自动把 currentServer 设为本机服务地址并连接
        const url = `http://127.0.0.1:${msg.port}`;
        saveServer(url).then(() => connect());
        notify("nativeHostStarted", { port: msg.port, lanUrl: msg.lanUrl, ip: msg.ip });
      } else if (msg.type === "pong") {
        nativeStatus.running = true;
        if (msg.lanUrl) nativeStatus.lanUrl = msg.lanUrl;
        if (msg.port) nativeStatus.port = msg.port;
      } else if (msg.type === "newMessage") {
        // Native Host 侧已经通过 WS 广播，这里只做兜底同步
      } else if (msg.type === "pong") {
        nativeStatus.running = true;
      } else if (msg.type === "presence" || msg.type === "statusChanged") {
        notify(msg.type, msg);
      }
    });
    nativeHostConn.onDisconnect.addListener(async () => {
      const err = chrome.runtime.lastError?.message || "";
      console.log("[LAN] nativeHost disconnected:", err, "(pendingStart:", !!pendingStart, ")");
      // 把真实原因落盘，引导页可以显示出来，不用让用户去翻控制台
      nativeStatus.error = err;
      chrome.storage.local.set({ nativeDiag: { err, at: Date.now() } }).catch(() => {});
      nativeHostConn = null;
      // 「管道断了」不等于「服务没了」。两种情况都会断：
      //   ① 端口已被常驻实例占着 → Chrome 拉起的这份会立刻自我退出（单实例保护）；
      //   ② SW 被回收 → Chrome 顺手断开 Native Messaging 管道。
      // 以前这里无条件判成 uninstalled，于是每次打开面板都可能在憋一个引导页。
      // 先探一下端口：服务还活着就当它一直活着。
      const st = await probeStatus(nativeHostPort || 8765);
      if (st) {
        nativeHostPort = st.port || nativeHostPort || 8765;
        nativeStatus.running = true;
        nativeStatus.installed = true;
        nativeStatus.port = nativeHostPort;
        nativeStatus.ip = st.ip || nativeStatus.ip;
        nativeStatus.lanUrl = `http://${st.ip || nativeStatus.ip || "127.0.0.1"}:${nativeHostPort}/`;
        nativeStatus.error = "";
        const server = `http://127.0.0.1:${nativeHostPort}`;
        if (pendingStart) pendingStart({ state: "connected", server, lanUrl: nativeStatus.lanUrl });
        notify("nativeHostAlive", { port: nativeHostPort, lanUrl: nativeStatus.lanUrl });
        return;
      }
      if (pendingStart) pendingStart({ state: "uninstalled", error: err });
      nativeStatus.running = false;
      nativeStatus.installed = false;
      notify("nativeHostDisconnected", {});
    });
    nativeHostConn.postMessage({ type: "ping" });
    nativeStatus.installed = true;
    return true;
  } catch (e) {
    console.log("[LAN] ensureNativeHost failed:", e);
    nativeStatus.installed = false;
    nativeStatus.running = false;
    nativeStatus.error = String(e);
    return false;
  }
}
function nativeHostState() {
  // 纯只读：由调用方（getState）负责探活并刷新 nativeStatus。
  // 这里绝不能 ensureNativeHost() —— getState 每次打开面板都会调用，那等于
  // 「每刷新一次状态就 spawn 一个 Native Host 进程」：端口被常驻实例占着的那份会在
  // 400ms 后自我退出，Chrome 收到 disconnect 又把状态判成「未安装」，形成一条自我复制的 bug 链。
  return nativeStatus;
}

// ─── 「启动服务」状态机（引导页 / 页面打开时调用）───────────────────────
// started / uninstalled（connectNative 立即断开 = 未注册）/ timeout（5 秒无回音）
let pendingStart = null;
function startNativeHost() {
  // 只有真的握着一条活的 Native Messaging 端口才认为服务在跑；
  // nativeStatus 可能是上次会话留下的过期标记，不能只信它
  if (nativeHostConn && nativeStatus.running && nativeHostPort) {
    return Promise.resolve({ state: "started", port: nativeHostPort, lanUrl: nativeStatus.lanUrl });
  }
  return new Promise((resolve) => {
    const finish = (result) => { clearTimeout(timer); pendingStart = null; resolve(result); };
    const timer = setTimeout(() => finish({ state: "timeout" }), 5000);
    pendingStart = finish;
    if (!ensureNativeHost()) finish({ state: "uninstalled" });
  });
}

// ─── 页面保活：只用来知道有没有界面开着，不用来决定服务生死 ──────────────
// 需求是「只要没杀掉服务进程，就一直已连接」：关掉弹窗不该停服务。
// 以前最后一个界面关闭会 disconnect() 掉 Native Messaging 端口，Chrome 随之终止
// 它拉起的那个 host 进程 → 再点图标就是「未启动 / 引导页」。现在这条路径取消了，
// 进程的生死只交给进度本身：launchd 常驻实例一直活着，Chrome 拉起的那份在
// stdin 关闭后由 host.js 的宽限期决定。
const alivePages = new Set();
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "page-alive") return;
  alivePages.add(port);
  port.onDisconnect.addListener(() => {
    alivePages.delete(port);
    // 不在这里断开本地服务。
  });
});

// ─── WebSocket 管理（自动发现本地服务）────────────────────────────────
const DISCOVER_PORTS = [8765, 8766, 8767, 8768, 8769, 8770, 8771, 8772, 8773, 8774, 8775];
// 常规只探 8765（我们的 host 几乎总在默认端口；上一个会话记忆的端口优先）。
// 只有 8765 有响应但拿不到服务状态时，才扫 8766-8775（host 启动时被别的应用占位让位的情况）。
// 这样服务未启动时，控制台里每轮扫描最多只剩 1-2 条 refused 探测日志。
async function probePortWS(port) {
  try {
    const ok = await new Promise((resolve) => {
      const probe = new WebSocket(`ws://127.0.0.1:${port}/ws`);
      const timer = setTimeout(() => { try { probe.close(); } catch {} resolve(false); }, 800);
      probe.onopen = () => { clearTimeout(timer); try { probe.close(); } catch {} resolve(true); };
      probe.onerror = () => { clearTimeout(timer); resolve(false); };
      probe.onclose = () => { clearTimeout(timer); resolve(false); };
    });
    if (!ok) return null;
    let ip = "127.0.0.1";
    try {
      const r = await fetch(`http://127.0.0.1:${port}/api/status`, { signal: AbortSignal.timeout(800) });
      if (r.ok) { const st = await r.json().catch(() => ({})); if (st.ip) ip = st.ip; }
    } catch {}
    return { port, ip };
  } catch { return null; }
}
// 用 /api/status 判断端口上跑的是不是我们的服务（比 WS 探测轻，且能拿到 LAN IP）
async function probeStatus(port) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/api/status`, { signal: AbortSignal.timeout(700) });
    if (!r.ok) return null;
    const st = await r.json().catch(() => null);
    if (!st || st.app !== "lan-transfer") return null;
    // 注意：不要保存 st.dir（本机项目路径）。插件是要给别人用的，
    // 绝对路径对别人没意义还泄露隐私，引导页统一只说「在项目根目录跑 node setup.js」。
    return st;
  } catch {
    return null;
  }
}
function markDiscovered(port, ip) {
  nativeStatus.lanUrl = `http://${ip}:${port}/`;
  nativeStatus.ip = ip;
  nativeStatus.running = true;
  nativeStatus.port = port;
  nativeStatus.installed = true;
  nativeHostPort = port;
  console.log(`[LAN] discovered local service on 127.0.0.1:${port} ip=${ip}`);
  return `http://127.0.0.1:${port}`;
}
async function discoverLocalServer() {  const candidates = [];
  if (nativeStatus.port && nativeStatus.port !== 8765) candidates.push(nativeStatus.port);
  candidates.push(8765);
  for (const port of candidates) {
    const hit = await probePortWS(port);
    if (hit) return markDiscovered(hit.port, hit.ip);
  }
  // 8765 有服务在听但不是我们的（fetch 拿不到状态）→ host 可能被挤到高位端口，扫一遍
  let foreignOn8765 = false;
  try {
    const r = await fetch("http://127.0.0.1:8765/api/status", { signal: AbortSignal.timeout(800) });
    if (r.ok) foreignOn8765 = !(await r.json().catch(() => ({})))?.port;
  } catch { foreignOn8765 = true; } // 拿不到（可能被 PNA 拦）按不确定处理，不值得扫
  if (!foreignOn8765) {
    for (const port of DISCOVER_PORTS.slice(1)) {
      const hit = await probePortWS(port);
      if (hit) return markDiscovered(hit.port, hit.ip);
    }
  }
  console.log("[LAN] discover: no local service found on", candidates.join(","));
  return null;
}
async function connect() {
  // 注意：SW 内不再直连 WS（会被 PNA 拦截），连接由 popup/fullpage 页面直接发起。
  // 这里保留空实现以兼容旧调用方（connectNow 等已改为由 popup 调 popupConnect）。
  console.log("[LAN] background connect() is no-op (popup manages WS directly)");
  return;
}

function scheduleReconnect() {
  clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(connect, 2000);
}
function disconnect() {
  clearTimeout(reconnectTimer);
  stopHeartbeat();
  if (ws) { try { ws.close(); } catch {} ws = null; }
  setBadge("");
  notify("statusChanged", { connected: false });
}
function startHeartbeat() {
  stopHeartbeat();
  pingTimer = setInterval(() => {
    if (ws && ws.readyState === WebSocket.OPEN) {
      try { ws.send(JSON.stringify({ type: "ping" })); } catch {}
    }
  }, 25000);
  heartbeatTimer = setInterval(() => {
    if (ws && ws.readyState !== WebSocket.OPEN) connect();
  }, 30000);
}
function stopHeartbeat() {
  clearInterval(pingTimer); clearInterval(heartbeatTimer);
  pingTimer = heartbeatTimer = null;
}
function sendText(text) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return false;
  ws.send(JSON.stringify({ type: "text", text }));
  return true;
}

// ─── 徽章 ───────────────────────────────────────────────────────────────
function setBadge(text, color) {
  chrome.action.setBadgeText({ text: text || "" }).catch(() => {});
  chrome.action.setBadgeBackgroundColor({ color: color || "#3b82f6" }).catch(() => {});
}

// ─── 上传文件 ──────────────────────────────────────────────────────────
async function uploadBlob(blob, filename) {
  if (!currentServer || uploading) return { ok: false, error: "正在上传或未连接" };
  uploading = true;
  try {
    const fd = new FormData();
    fd.append("file", blob, filename);
    const r = await fetch(apiUrl(currentServer, "/upload"), { method: "POST", body: fd });
    if (!r.ok) throw new Error(await r.text() || `HTTP ${r.status}`);
    return await r.json();
  } finally {
    uploading = false;
  }
}

// ─── 右键菜单 ──────────────────────────────────────────────────────────
chrome.runtime.onInstalled.addListener(() => {
  // 老版本会把本机项目路径存进 storage 再显示到引导页；现在组件不再需要它，顺手清掉
  chrome.storage.local.remove("installDir").catch(() => {});
  chrome.contextMenus.create({
    id: "lan-transfer-send",
    title: "发送到手机（局域网传输）",
    contexts: ["selection", "page"],
  });
  chrome.contextMenus.create({
    id: "lan-transfer-open",
    title: "打开局域网传输面板",
    contexts: ["page"],
  });
});
chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId === "lan-transfer-send") {
    const text = info.selectionText || info.pageUrl || "";
    if (text) {
      const ok = sendText(text);
      if (!ok) chrome.tabs.sendMessage(tab.id, { type: "toast", text: "发送失败（未连接）" }).catch(() => {});
    }
  } else if (info.menuItemId === "lan-transfer-open") {
    chrome.action.openPopup().catch(() => {
      // openPopup 需要用户手势时失败则回退到 sidePanel
      chrome.sidePanel.open({}).catch(() => {});
    });
  }
});

// ─── 消息路由 ──────────────────────────────────────────────────────────
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    switch (msg.type) {
      case "getState": {
        await loadState();
        // SW 被唤醒时（popup 打开）若未连接，必须 await 整个连接过程，
        // 否则浮动承诺会被 SW 挂起杀掉（表现为打开插件显示未启动）
        if (!ws || ws.readyState !== WebSocket.OPEN) {
          // SW 里本来就没有 WS（连接由页面直连），以前这里会把 currentServer 清空并
          // 覆盖保存 —— 等于每次打开面板都擦掉刚存好的服务地址，之后清空历史/下载/
          // 二维码都找不到服务器。地址只是缓存，连不连得上由页面自己探测。
          await connect(); // 兼容保留：SW 内的 connect() 是空实现
        }
        // 从服务器查询真实 LAN IP（兜底：nativeStatus.lanUrl 还没到时也能扫码）
        let lanFromApi = "";
        if (!selfInfo?.lanUrl && !nativeStatus.lanUrl && currentServer) {
          try {
            const r = await fetch(apiUrl(currentServer, "/api/status"), { signal: AbortSignal.timeout(2000) });
            if (r.ok) {
              const st = await r.json();
              if (st.ip) {
                const port = new URL(currentServer).port || "8765";
                lanFromApi = `http://${st.ip}:${port}/`;
                nativeStatus.ip = st.ip;
                nativeStatus.lanUrl = lanFromApi;
              }
            }
          } catch {}
        }
        // 从 currentServer 派生 lanUrl 兜底
        let fallbackLan = nativeStatus.lanUrl || lanFromApi || "";
        if (!fallbackLan && currentServer) {
          try {
            const u = new URL(currentServer);
            const port = u.port || "8765";
            fallbackLan = `http://${nativeStatus.ip || "192.168.0.1"}:${port}/`;
            if (!nativeStatus.ip && !currentServer.includes("127.0.0.1") && !currentServer.includes("localhost")) {
              fallbackLan = currentServer + "/";
            }
          } catch {}
        }
        // 状态如实：SW 刚重启时没有 Native Messaging 管道，但常驻服务可能好好地在跑。
        // 直接探一下端口，别把「服务在跑」报成「未启动」，顺手补回 currentServer
        // （清空历史 / 下载 / 二维码都靠它拼地址）。
        if (!nativeHostConn) {
          const st = await probeStatus(nativeHostPort || nativeStatus.port || 8765);
          if (st) {
            nativeHostPort = st.port || nativeHostPort || 8765;
            nativeStatus.running = true;
            nativeStatus.installed = true;
            nativeStatus.port = nativeHostPort;
            nativeStatus.ip = st.ip || nativeStatus.ip;
            nativeStatus.lanUrl = `http://${st.ip || nativeStatus.ip || "127.0.0.1"}:${nativeHostPort}/`;
            if (!currentServer) currentServer = `http://127.0.0.1:${nativeHostPort}`;
          } else if (!nativeHostConn) {
            // 探不到就是真没在跑，别留着上次会话的 running 标记骗人
            nativeStatus.running = false;
          }
        }
        sendResponse({
          connected: !!(ws && ws.readyState === WebSocket.OPEN),
          server: currentServer,
          lanUrl: selfInfo?.lanUrl || nativeStatus.lanUrl || lanFromApi || fallbackLan || currentServer || "",
          isMobile: selfInfo?.isMobile ?? false,
          selfInfo,
          devices,
          messages: historyMsgs,
          nativeHost: nativeHostState(),
        });
        return true;
      }
      case "setServer": {
        // popup 直连模式：只保存地址，不在 SW 里连 WS（SW 内连本机会被 PNA 拦截）
        await saveServer(msg.server);
        if (msg.lanUrl) nativeStatus.lanUrl = msg.lanUrl;
        if (msg.lanUrl) {
          // 从 lanUrl 提取 IP
          try { nativeStatus.ip = new URL(msg.lanUrl).hostname; } catch {}
        }
        nativeStatus.running = true;
        nativeStatus.installed = true;
        sendResponse({ ok: true });
        return true;
      }
      case "syncState": {
        // popup 同步历史/设备状态给 background（用于 sidepanel/fullpage）
        // 只写 chrome.storage，不走 notify，避免 historyLoaded 回环导致重复渲染
        historyMsgs = msg.messages || historyMsgs;
        devices = msg.devices || devices;
        selfInfo = msg.selfInfo || selfInfo;
        chrome.storage.local.set({ history: historyMsgs.slice(-MAX_HISTORY) }).catch(() => {});
        chrome.storage.local.set({ devices }).catch(() => {});
        sendResponse({ ok: true });
        return true;
      }
      case "syncMessage": {
        if (msg.message) historyMsgs.push(msg.message);
        // 只写存储，不 notify：popup 已经渲染过这条消息
        chrome.storage.local.set({ history: historyMsgs.slice(-MAX_HISTORY) }).catch(() => {});
        sendResponse({ ok: true });
        return true;
      }
      case "syncDevices": {
        devices = msg.devices || devices;
        saveDevices();
        sendResponse({ ok: true });
        return true;
      }
      case "startService": {
        console.log("[LAN] startService: begin");
        // 0) 最快路径：本机 8765 已经有服务在听（常驻 LaunchAgent 实例 / 上次会话残留），
        //    直接复用，不折腾 Native Messaging，也不对空端口发起 WS 连接刷 refused
        for (const port of [nativeStatus.port || 8765, 8765]) {
          const st = await probeStatus(port);
          if (st) {
            const server = markDiscovered(port, st.ip);
            console.log("[LAN] startService: reuse service", server);
            sendResponse({ state: "connected", server, lanUrl: nativeStatus.lanUrl });
            return true;
          }
        }
        // 1) 本会话里服务已经在跑（或已发现）→ 直接复用地址，不做端口探测，
        //    避免对没人监听的空端口发起 WS 连接、在控制台刷 ERR_CONNECTION_REFUSED
        if (nativeHostPort && nativeStatus.running) {
          const server = `http://127.0.0.1:${nativeHostPort}`;
          console.log("[LAN] startService: reuse running service", server);
          sendResponse({ state: "connected", server, lanUrl: nativeStatus.lanUrl });
          return true;
        }
        // 2) 正常形态：先拉 Native Host（插件自带本机服务）。
        //    先探测端口只在 host 未安装时才有意义，顺序反了就会先刷一条 refused。
        const res = await startNativeHost();
        console.log("[LAN] startService: startNativeHost →", res.state, res.error || "");
        if (res.state === "started") {
          sendResponse({ state: "started", server: `http://127.0.0.1:${res.port}`, lanUrl: res.lanUrl || nativeStatus.lanUrl });
          return true;
        }
        // 3) Native Host 不可用（未安装 / 启动超时）→ 退化为发现已有服务（server.py 等）
        const found = await discoverLocalServer();
        if (found) {
          console.log("[LAN] startService: discovered", found);
          sendResponse({ state: "connected", server: found, lanUrl: nativeStatus.lanUrl });
          return true;
        }
        sendResponse(res);
        return true;
      }
      case "connectNow": {
        // 关键：必须 await 整个连接过程（发现服务 + WS 打开），
        // 否则 MV3 SW 在 handler 返回后会立即挂起，浮动的 discover/WS 承诺被杀掉，
        // 表现为「点了启动没反应，点了清空才变绿」
        if (!ws || ws.readyState !== WebSocket.OPEN) {
          // SW 里本来就没有 WS（连接由页面直连），以前这里会把 currentServer 清空并
          // 覆盖保存 —— 等于每次打开面板都擦掉刚存好的服务地址，之后清空历史/下载/
          // 二维码都找不到服务器。地址只是缓存，连不连得上由页面自己探测。
          await connect(); // 兼容保留：SW 内的 connect() 是空实现
        }
        // 关键：连接成功后把历史完整同步出去（等价于 clearHistory 的 saveHistory 触发）
        // 不等这一步，popup 永远收不到 historyLoaded，状态文字不会更新
        if (ws && ws.readyState === WebSocket.OPEN) {
          await saveHistory();
          notify("historyLoaded", { messages: historyMsgs, devices, selfInfo });
        }
        sendResponse({ ok: true, connected: !!(ws && ws.readyState === WebSocket.OPEN) });
        return true;
      }
      case "disconnectNow": {
        disconnect();
        sendResponse({ ok: true });
        return true;
      }
      case "sendText": {
        const ok = sendText(msg.text);
        if (!ok) sendResponse({ ok: false, error: "not connected" });
        else sendResponse({ ok: true });
        return true;
      }
      case "uploadFile": {
        const blob = await (await fetch(msg.data)).blob();
        const res = await uploadBlob(blob, msg.filename);
        sendResponse(res);
        return true;
      }
      case "clearHistory": {
        if (currentServer) {
          await fetch(apiUrl(currentServer, "/clear"), { method: "POST" }).catch(() => {});
        }
        historyMsgs = [];
        await saveHistory();
        sendResponse({ ok: true });
        return true;
      }
      case "download": {
        const url = apiUrl(currentServer, msg.url);
        chrome.downloads.download({ url, filename: msg.filename }, () => {});
        sendResponse({ ok: true });
        return true;
      }
      case "copyText": {
        try { await navigator.clipboard.writeText(msg.text); sendResponse({ ok: true }); }
        catch { sendResponse({ ok: false }); }
        return true;
      }
      case "getQrUrl": {
        const qrTarget = selfInfo?.lanUrl || nativeStatus.lanUrl || currentServer || "";
        sendResponse({ url: apiUrl(currentServer || "/", "/qr?url=" + encodeURIComponent(qrTarget)) });
        return true;
      }
      case "openFullPage": {
        // 在新标签页打开完整聊天页（插件本身的页面）
        const url = chrome.runtime.getURL("fullpage.html");
        chrome.tabs.create({ url }, () => {});
        sendResponse({ ok: true });
        return true;
      }
    }
    sendResponse({ ok: false, error: "unknown" });
    return true;
  })();
});

// ─── 保活 ─────────────────────────────────────────────────────────────
// 闹钟的唯一作用是让 SW 别在「用户正开着面板」时被回收，避免消息回调丢一半。
// 不要在这里 ensureNativeHost()：那会在服务已经常驻的情况下每 30 秒拉起一份重复进程，
// 每份都要走一遍「端口被占 → 自我退出 → Chrome 报 disconnect」的假故障。
chrome.alarms.create("keepalive", { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener((a) => {
  if (a.name === "keepalive" && alivePages.size > 0) {
    // 只探一下常驻实例还在不在，不拉起新进程
    probeStatus(nativeHostPort || 8765).then((st) => {
      if (st) { nativeStatus.running = true; nativeStatus.installed = true; }
    }).catch(() => {});
  }
});
