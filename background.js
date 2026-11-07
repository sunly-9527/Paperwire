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
    nativeHostConn = chrome.runtime.connectNative("lan_transfer");
    nativeHostConn.onMessage.addListener((msg) => {
      if (!msg) return;
      console.log("[LAN] nativeHost msg:", msg.type, msg);
      if (msg.type === "started" && msg.port) {
        nativeHostPort = msg.port;
        nativeStatus.running = true;
        nativeStatus.port = msg.port;
        nativeStatus.lanUrl = msg.lanUrl;
        nativeStatus.ip = msg.ip;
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
    nativeHostConn.onDisconnect.addListener(() => {
      console.log("[LAN] nativeHost disconnected:", chrome.runtime.lastError?.message);
      nativeHostConn = null;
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
  ensureNativeHost();
  return nativeStatus;
}

// ─── WebSocket 管理（自动发现本地服务）────────────────────────────────
const DISCOVER_PORTS = [8765, 8766, 8767, 8768, 8769, 8770, 8771, 8772, 8773, 8774, 8775];
// 先 HTTP 快速探活（拿到 LAN IP），再用 WS 正式连接
async function discoverLocalServer() {
  // 1) WS 探活为主（避免 fetch 被 PNA 拦截）
  for (const port of DISCOVER_PORTS) {
    try {
      const ok = await new Promise((resolve) => {
        const probe = new WebSocket(`ws://127.0.0.1:${port}/ws`);
        const timer = setTimeout(() => { try { probe.close(); } catch {} resolve(false); }, 800);
        probe.onopen = () => { clearTimeout(timer); try { probe.close(); } catch {} resolve(true); };
        probe.onerror = () => { clearTimeout(timer); resolve(false); };
        probe.onclose = () => { clearTimeout(timer); resolve(false); };
      });
      if (ok) {
        // 顺手拿 LAN IP（非关键，失败则回退用 127.0.0.1 拼扫码地址）
        let ip = "127.0.0.1";
        try {
          const r = await fetch(`http://127.0.0.1:${port}/api/status`, { signal: AbortSignal.timeout(800) });
          if (r.ok) { const st = await r.json().catch(() => ({})); if (st.ip) ip = st.ip; }
        } catch {}
        nativeStatus.lanUrl = `http://${ip}:${port}/`;
        nativeStatus.ip = ip;
        nativeStatus.running = true;
        nativeStatus.port = port;
        nativeStatus.installed = true;
        nativeHostPort = port;
        console.log(`[LAN] discovered local service on 127.0.0.1:${port} ip=${ip} (via WS probe)`);
        return `http://127.0.0.1:${port}`;
      }
    } catch (e) { console.log(`[LAN] probe 127.0.0.1:${port} WS failed:`, e.message); }
  }
  // 2) HTTP 探活兜底
  for (const port of DISCOVER_PORTS) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/api/status`, { signal: AbortSignal.timeout(800) });
      if (r.ok) {
        const st = await r.json().catch(() => ({}));
        const ip = st.ip || "127.0.0.1";
        nativeStatus.lanUrl = `http://${ip}:${port}/`;
        nativeStatus.ip = ip;
        nativeStatus.running = true;
        nativeStatus.port = port;
        nativeStatus.installed = true;
        nativeHostPort = port;
        console.log(`[LAN] discovered local service on 127.0.0.1:${port} ip=${ip} (via HTTP)`);
        return `http://127.0.0.1:${port}`;
      }
    } catch {}
  }
  console.log("[LAN] discover: no local service found on ports", DISCOVER_PORTS.join(","));
  return null;
}
async function connect() {
  await loadState();
  // 本地服务模式：自动发现本机 host.js 监听的端口（不依赖手动填地址）
  if (!currentServer) {
    const found = await discoverLocalServer();
    if (found) {
      await saveServer(found);
    } else {
      nativeStatus.running = false;
      nativeStatus.installed = false;
      setBadge("");
      notify("statusChanged", { connected: false, server: "", discovering: true });
      return;
    }
  }
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;

  setBadge("…");
  notify("statusChanged", { connected: false, server: currentServer, connecting: true });
  ws = new WebSocket(wsUrlFor(currentServer));

  ws.onopen = () => {
    setBadge("●", "#4ade80");
    notify("statusChanged", { connected: true, server: currentServer });
    startHeartbeat();
    // 上报插件的设备身份：插件 = PC 端
    try {
      ws.send(JSON.stringify({
        type: "hello",
        role: "pc",
        isMobile: false,
        name: "Chrome 插件（PC）",
        ua: navigator.userAgent,
      }));
    } catch {}
  };

  ws.onmessage = (e) => {
    let data;
    try { data = JSON.parse(e.data); } catch { return; }
    if (data.type === "history") {
      selfInfo = { id: data.selfId, name: data.selfName, isMobile: data.isMobile, lanUrl: data.lanUrl };
      devices = data.devices || devices;
      historyMsgs = data.messages || [];
      saveHistory(); saveDevices();
      setBadge(String(devices.length));
      notify("historyLoaded", { messages: historyMsgs, devices, selfInfo });
    } else if (data.type === "msg") {
      historyMsgs.push(data.message);
      saveHistory();
      notify("newMessage", { message: data.message });
    } else if (data.type === "presence") {
      devices = data.devices;
      saveDevices();
      setBadge(String(devices.length));
      notify("presenceChanged", { event: data.event, device: data.device, devices });
    } else if (data.type === "cleared") {
      historyMsgs = [];
      saveHistory();
      notify("cleared");
    }
  };

  ws.onclose = () => {
    setBadge("✕", "#f87171");
    stopHeartbeat();
    // WS 关闭时清掉 currentServer，下次 connect() 会重新发现本地服务
    const wasLocal = currentServer?.includes("127.0.0.1") || currentServer?.includes("localhost");
    if (wasLocal) {
      currentServer = "";
      chrome.storage.local.set({ server: "" }).catch(() => {});
    }
    notify("statusChanged", { connected: false, server: currentServer });
    scheduleReconnect();
  };
  ws.onerror = () => { try { ws.close(); } catch {} };

  // 等待 WS 真正打开（或失败/超时）再返回，避免 SW 浮动承诺被挂起
  await new Promise((resolve) => {
    const timer = setTimeout(resolve, 5000);
    const w = ws;
    const onOpen = () => { clearTimeout(timer); resolve(); };
    const onError = () => { clearTimeout(timer); resolve(); };
    w.addEventListener("open", onOpen);
    w.addEventListener("error", onError);
  });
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
        // SW 被唤醒时（popup 打开）若未连接，重新触发连接
        if (!ws || ws.readyState !== WebSocket.OPEN) {
          connect(); // 不 await，后台继续发现并连接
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
        // 兼容旧版 popup：忽略手动地址，触发重新发现本地服务
        disconnect();
        currentServer = "";
        await saveServer("");
        await connect();
        sendResponse({ ok: true });
        return true;
      }
      case "connectNow": {
        // 关键：必须 await 整个连接过程（发现服务 + WS 打开），
        // 否则 MV3 SW 在 handler 返回后会立即挂起，浮动的 discover/WS 承诺被杀掉，
        // 表现为「点了启动没反应，点了清空才变绿」
        if (!ws || ws.readyState !== WebSocket.OPEN) {
          currentServer = "";
          await saveServer("");
          await connect();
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

// ─── 保活 ──────────────────────────────────────────────────────────────
chrome.alarms.create("keepalive", { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener((a) => {
  if (a.name === "keepalive") { ensureNativeHost(); connect(); }
});
chrome.runtime.onStartup.addListener(() => { ensureNativeHost(); connect(); });
chrome.runtime.onInstalled.addListener(() => { ensureNativeHost(); connect(); });
ensureNativeHost();
connect();

// 兜底：SW 被回收后唤醒时重新连接（MV3 SW 无活动会被回收）
chrome.alarms.create("reconnect", { periodInMinutes: 1 });
chrome.alarms.onAlarm.addListener((a) => {
  if (a.name === "reconnect" && (!ws || ws.readyState !== WebSocket.OPEN)) {
    console.log("[LAN] alarm reconnect, currentServer:", currentServer);
    connect();
  }
  if (a.name === "keepalive") { ensureNativeHost(); connect(); }
});

// 关键点：Service Worker 每次被唤醒（包括 popup 打开、消息到达等）都会重跑顶层代码，
// 因此顶层 connect() 会自动执行；这里额外确保 alarms 已创建。
chrome.runtime.onStartup.addListener(() => { ensureNativeHost(); connect(); });
chrome.runtime.onInstalled.addListener(() => { ensureNativeHost(); connect(); });
