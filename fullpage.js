// ─── 完整窗口（与 popup 共用同一套逻辑，区别只在尺寸/CSS）──────────────
const $ = (id) => document.getElementById(id);
const msgs = $("messages"), input = $("text"), sendBtn = $("send");
let selfId = null, selfName = "", devices = [], lanUrl = "", historyMsgs = [], currentServer = "";
let ws = null, reconnectTimer = null;
function absUrl(path) { if (!path || path.startsWith("http")) return path; if (currentServer) return currentServer + path; if (lanUrl) return lanUrl.replace(/\/$/, "") + path; return path; }

// ─── WS 连接（与 popup 相同的本地服务直连）──────────────────────────
const DISCOVER_PORTS = [8765, 8766, 8767, 8768, 8769, 8770, 8771, 8772, 8773, 8774, 8775];
async function discoverLocalServer() {
  for (const port of DISCOVER_PORTS) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/api/status`, { signal: AbortSignal.timeout(800) });
      if (r.ok) {
        const st = await r.json().catch(() => ({}));
        const ip = st.ip || "127.0.0.1";
        lanUrl = `http://${ip}:${port}/`;
        currentServer = `http://127.0.0.1:${port}`;
        await sendToBg("setServer", { server: currentServer, lanUrl });
        return currentServer;
      }
    } catch {}
  }
  return null;
}
async function popupConnect() {
  if (!currentServer) {
    const found = await discoverLocalServer();
    if (!found) {
      $("native-status").textContent = "⚪ 本地服务未启动，请先在终端运行：cd chrome-extension/native-host && node host.js";
      return;
    }
  }
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
  const u = new URL(currentServer);
  const wsUrl = (u.protocol === "https:" ? "wss://" : "ws://") + u.host + "/ws";
  ws = new WebSocket(wsUrl);
  ws.onopen = () => {
    $("dot").classList.add("on");
    $("conn-banner").classList.remove("show");
    $("native-status").textContent = `🟢 已连接 · ${lanUrl || ""}`;
    ws.send(JSON.stringify({ type: "hello", role: "pc", isMobile: false, name: "Chrome 插件（PC）", ua: navigator.userAgent }));
  };
  ws.onmessage = (e) => {
    let data;
    try { data = JSON.parse(e.data); } catch { return; }
    if (data.type === "history") {
      selfId = data.selfId; selfName = data.selfName || selfName; devices = data.devices; historyMsgs = data.messages; lanUrl = data.lanUrl || lanUrl;
      msgs.innerHTML = ""; historyMsgs.forEach(renderMsg); renderDevices();
      renderSys(`已连接 · 共 ${historyMsgs.length} 条历史`);
      sendToBg("syncState", { messages: historyMsgs, devices, selfInfo: { id: selfId, name: data.selfName, isMobile: data.isMobile, lanUrl } });
    } else if (data.type === "msg") {
      renderMsg(data.message); historyMsgs.push(data.message);
      sendToBg("syncMessage", { message: data.message });
    } else if (data.type === "presence") {
      devices = data.devices; renderDevices();
      renderSys(data.event === "join" ? `🟢 ${data.device.name} 加入（共 ${devices.length} 台）` : `🔴 ${data.device.name} 离开（共 ${devices.length} 台）`);
      sendToBg("syncDevices", { devices });
    } else if (data.type === "cleared") {
      msgs.innerHTML = ""; historyMsgs = []; renderSys("聊天记录已清空");
    }
  };
  ws.onclose = () => {
    $("dot").classList.remove("on");
    $("conn-banner").classList.add("show");
    clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(popupConnect, 2000);
  };
  ws.onerror = () => { try { ws.close(); } catch {} };
}

function toast(t) {
  const el = $("toast");
  el.textContent = t; el.style.display = "block";
  clearTimeout(el._t); el._t = setTimeout(() => el.style.display = "none", 1800);
}
function fmtTime(ts) {
  return new Date(ts * 1000).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
}
async function sendToBg(type, payload = {}) {
  return chrome.runtime.sendMessage({ type, ...payload });
}

function renderDevices() {
  $("device-count").textContent = `📱 ${devices.length} 台`;
  const bar = $("device-bar");
  bar.innerHTML = "";
  devices.forEach((d) => {
    const c = document.createElement("span");
    c.className = "chip" + (d.name === selfName ? " me" : "");
    c.textContent = (d.name === selfName ? "● " : "") + d.name + (d.name === selfName ? "（我）" : "");
    bar.appendChild(c);
  });
  $("dev-list").innerHTML = devices.length
    ? devices.map((d) => `🟢 ${d.name} <span style="color:#888">(${d.id})</span>${d.name === selfName ? " ← 你" : ""}`).join("<br>")
    : "暂无设备接入";
}

function renderMsg(m) {
  if (m.kind === "file") {
    const div = document.createElement("div");
    div.className = "msg " + (m.senderName === selfName ? "sent" : "recv");
    if (m.isImage) {
      div.innerHTML = `<span class="who">${m.senderName} · ${fmtTime(m.ts)}</span><img class="img-preview" src="${absUrl(m.url)}" alt="图片">`;
      const img = div.querySelector(".img-preview");
      img.onclick = () => { $("img-overlay-img").src = img.src; $("img-overlay").classList.add("show"); };
    } else {
      div.innerHTML = `<span class="who">${m.senderName} · ${fmtTime(m.ts)}</span>
        <div class="file-box"><span class="file-icon">📄</span>
          <div><div class="file-name"></div><div class="file-size">${m.sizeText}</div></div>
          <button class="dl-btn">下载</button>
        </div>`;
      div.querySelector(".file-name").textContent = m.filename;
      div.querySelector(".dl-btn").onclick = () => sendToBg("download", { url: m.url, filename: m.filename });
    }
    attachCtxMenu(div, m);
    msgs.appendChild(div);
  } else {
    const div = document.createElement("div");
    div.className = "msg " + (m.senderName === selfName ? "sent" : "recv");
    div.innerHTML = `<span class="who">${m.senderName} · ${fmtTime(m.ts)}</span><span class="txt"></span><span class="meta">${fmtTime(m.ts)}</span>`;
    div.querySelector(".txt").textContent = m.text;
    attachCtxMenu(div, m);
    msgs.appendChild(div);
  }
  msgs.scrollTop = msgs.scrollHeight;
}

function renderSys(text) {
  const div = document.createElement("div");
  div.className = "sys";
  div.textContent = text;
  msgs.appendChild(div);
  msgs.scrollTop = msgs.scrollHeight;
}

const ctxMenu = $("ctx-menu");
function attachCtxMenu(el, m) {
  el.addEventListener("contextmenu", (e) => { e.preventDefault(); showCtxMenu(e.clientX, e.clientY, m); });
}
async function copyText(text) {
  try { await navigator.clipboard.writeText(text); toast("已复制"); }
  catch { await sendToBg("copyText", { text }); toast("已复制"); }
}
function showCtxMenu(x, y, m) {
  ctxMenu.innerHTML = "";
  const add = (label, fn, cls) => {
    const b = document.createElement("button");
    if (cls) b.className = cls;
    b.textContent = label;
    b.onclick = () => { hideCtxMenu(); fn(); };
    ctxMenu.appendChild(b);
  };
  if (m.kind === "text") add("📋 复制", () => copyText(m.text));
  else if (m.isImage) {
    add("🖼️ 查看原图", () => { $("img-overlay-img").src = absUrl(m.url); $("img-overlay").classList.add("show"); });
    add("⬇️ 保存图片", () => sendToBg("download", { url: m.url, filename: m.filename }));
  } else {
    add("⬇️ 下载文件", () => sendToBg("download", { url: m.url, filename: m.filename }));
  }
  add("🔗 复制链接", () => copyText(absUrl(m.url)));
  add("✕ 关闭", () => {}, "danger");
  ctxMenu.classList.add("show");
  const r = ctxMenu.getBoundingClientRect();
  let left = x, top = y;
  if (left + r.width > innerWidth - 8) left = innerWidth - r.width - 8;
  if (top + r.height > innerHeight - 8) top = innerHeight - r.height - 8;
  ctxMenu.style.left = Math.max(8, left) + "px";
  ctxMenu.style.top = Math.max(8, top) + "px";
}
function hideCtxMenu() { ctxMenu.classList.remove("show"); }
document.addEventListener("click", (e) => { if (!ctxMenu.contains(e.target)) hideCtxMenu(); });
$("img-overlay").onclick = () => $("img-overlay").classList.remove("show");

async function sendText() {
  const v = input.value.trim();
  if (!v) return;
  if (!ws || ws.readyState !== WebSocket.OPEN) { toast("未连接，请先连接服务端"); return; }
  ws.send(JSON.stringify({ type: "text", text: v }));
  input.value = ""; input.style.height = "auto"; input.focus();
}
sendBtn.onclick = sendText;
input.onkeydown = (e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); sendText(); } };
input.oninput = () => { input.style.height = "auto"; input.style.height = Math.min(input.scrollHeight, 100) + "px"; };

const fileInput = $("file-input");
$("file-btn").onclick = () => fileInput.click();
fileInput.onchange = async () => { for (const f of fileInput.files) await uploadFile(f); fileInput.value = ""; };
async function uploadFile(file) {
  if (!currentServer) { toast("未连接"); return; }
  if (file.size > 100 * 1024 * 1024) { toast("文件超过 100MB"); return; }
  sendBtn.disabled = true;
  toast(`上传中：${file.name}`);
  try {
    const fd = new FormData();
    fd.append("file", file, file.name);
    if (selfName) fd.append("senderName", selfName);
    if (selfId) fd.append("senderId", selfId);
    const r = await fetch(`${currentServer}/upload`, { method: "POST", body: fd });
    if (!r.ok) throw new Error(await r.text() || `HTTP ${r.status}`);
    const data = await r.json();
    // host 会通过 WS 广播回显，这里不本地渲染（避免重复）
    toast("已发送");
  } catch (e) { toast("上传失败：" + e.message); }
  sendBtn.disabled = false;
}

// 自动发现本地服务

async function refreshState() {
  const s = await sendToBg("getState");
  if (!s) return;
  $("dot").classList.toggle("on", s.connected);
  const ns = $("native-status");
  if (ns) { if (s.nativeHost?.running) ns.textContent = `🟢 本地服务运行中 · ${s.nativeHost.lanUrl || s.lanUrl || ""}`; else if (s.nativeHost?.installed) ns.textContent = "🟡 本地服务启动中…"; else ns.textContent = "⚪ 本地服务未安装（已回退为手动连接模式）"; }
  $("conn-banner").classList.toggle("show", !s.connected && !!s.server);
  devices = s.devices || [];
  if (s.selfInfo) { selfId = s.selfInfo.id; selfName = s.selfInfo.name || selfName; }
  lanUrl = s.selfInfo?.lanUrl || s.lanUrl || s.nativeHost?.lanUrl || lanUrl || "";
  currentServer = s.server || currentServer;
  historyMsgs = s.messages || [];
  msgs.innerHTML = "";
  historyMsgs.forEach(renderMsg);
  renderDevices();
}

// BroadcastChannel 与 popup/sidepanel 共享状态（插件内多页面同步）
const bc = new BroadcastChannel("lan-transfer");
bc.onmessage = (e) => {
  if (e.data.type === "history") {
    historyMsgs = e.data.messages;
    msgs.innerHTML = "";
    historyMsgs.forEach(renderMsg);
  }
};

$("qr-btn").onclick = async () => {
  if (!lanUrl) await refreshState();
  if (!lanUrl) { toast("未连接（服务还在启动中，请稍后再试）"); return; }
  try {
    const res = await fetch(`${currentServer || lanUrl}/qr?url=${encodeURIComponent(lanUrl)}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const blob = await res.blob();
    $("qr-img").src = URL.createObjectURL(blob);
    $("qr-url").textContent = lanUrl;
    $("qr-modal").classList.add("show");
  } catch (e) { toast("二维码加载失败：" + e.message); }
};
$("qr-copy").onclick = () => copyText($("qr-url").textContent);
document.querySelectorAll("[data-close]").forEach((b) => (b.onclick = () => $(b.dataset.close).classList.remove("show")));
$("device-count").onclick = () => $("dev-modal").classList.add("show");
$("clear-btn").onclick = async () => {
  if (!confirm("确定清空所有人的聊天记录吗？")) return;
  await sendToBg("clearHistory");
};

chrome.runtime.onMessage.addListener((msg) => {
  if (msg.type === "historyLoaded") {
    selfId = msg.selfInfo?.id; selfName = msg.selfInfo?.name || selfName;
    devices = msg.devices;
    lanUrl = msg.selfInfo?.lanUrl || lanUrl;
    msgs.innerHTML = "";
    msg.messages.forEach(renderMsg);
    historyMsgs = msg.messages;
    renderDevices();
    renderSys(`已连接 · 共 ${msg.messages.length} 条历史`);
    $("dot").classList.add("on");
    $("conn-banner").classList.remove("show");
    const ns = $("native-status"); if (ns) ns.textContent = `🟢 已连接 · ${lanUrl || ""}`;
  } else if (msg.type === "newMessage") {
    renderMsg(msg.message);
    historyMsgs.push(msg.message);
  } else if (msg.type === "presenceChanged") {
    devices = msg.devices;
    renderDevices();
    renderSys(msg.event === "join" ? `🟢 ${msg.device.name} 加入（共 ${devices.length} 台）` : `🔴 ${msg.device.name} 离开（共 ${devices.length} 台）`);
  } else if (msg.type === "cleared") {
    msgs.innerHTML = ""; historyMsgs = []; renderSys("聊天记录已清空");
  } else if (msg.type === "statusChanged") {
    $("dot").classList.toggle("on", msg.connected);
    $("conn-banner").classList.toggle("show", !msg.connected);
  }
});

// ─── 初始化（引导页 → 点击启动服务后进入聊天页）──────────────────────
(async () => { const s = await chrome.storage.local.get(["welcomed"]); if (s.welcomed) { $("welcome").style.display = "none"; await popupConnect(); } })();
$("welcome-start").onclick = async () => {
  const btn = $("welcome-start");
  btn.disabled = true;
  btn.textContent = "启动中…";
  await popupConnect();
  $("welcome").style.display = "none";
  chrome.storage.local.set({ welcomed: true }).catch(() => {});
  refreshState();
};
refreshState();
