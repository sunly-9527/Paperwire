// ─── 局域网传输 · Popup ──────────────────────────────────────────────────
const $ = (id) => document.getElementById(id);

// 窗口形态：弹窗保持固定 400×520；侧栏里铺满整栏（ui.css 的 as-fluid）
try {
  chrome.windows.getCurrent((w) => {
    if (w && w.type !== "popup") document.body.classList.add("as-fluid");
  });
} catch {}

// 页面保活端口：background 据此判断还有没有界面开着（全部关闭则停掉本地服务）
(function keepAlivePort() {
  try {
    const p = chrome.runtime.connect({ name: "page-alive" });
    p.onDisconnect.addListener(() => setTimeout(keepAlivePort, 1000));
  } catch {}
})();
const msgs = $("messages"), input = $("text"), sendBtn = $("send");
// 引导页显隐：同时切换 body.welcoming —— 引导态要把聊天区和输入区收起来，
// 否则 #welcome 参与布局后会和它们抢高度
let hadOpen = false; // 本页是否成功连上过服务：连上之后永不退回引导页
function setWelcome(on) {
  // 一落定（进聊天页 or 进引导页）就结束开屏态
  document.body.classList.remove("booting");
  if (on && hadOpen) return; // 服务还在跑，只是页面刚打开——别把用户赶回引导页
  $("welcome").style.display = on ? "" : "none";
  document.body.classList.toggle("welcoming", !!on);
  if (!on) document.body.classList.remove("installing");
}
// 开屏先不表态：服务是在跑、还是根本没装，要等第一次探测回来才知道。
// 以前这里直接 setWelcome(true)（服务好好的也得先闪一下引导页），
// 而「以前连上过」的标记又让另一种情况反过来——先给聊天页，1 秒后再翻回引导页。
// 两种翻转都是抢答导致的：没结论之前，两个页面都不该出现。
document.body.classList.add("booting");
let selfId = null;
let selfName = ""; // 稳定的设备名（跨 popup/fullpage 一致）
let devices = [];
let lanUrl = "";
let historyMsgs = [];
let currentServer = ""; // 如 http://127.0.0.1:8765，用于拼绝对 URL（图片/二维码）
let ws = null; // WS 由 popup 直接管理（SW 内连 localhost 会被 PNA 拦截）
let reconnectTimer = null;
let reconnectDelay = 1000; // 重连退避：1s → 2s → 4s … 上限 10s，避免死端口刷屏

// 把相对路径转为绝对 URL（扩展上下文里相对路径会解析为 chrome-extension://，必须手动拼）
function absUrl(path) {
  if (!path || path.startsWith("http")) return path;
  if (currentServer) return currentServer + path;
  if (lanUrl) return lanUrl.replace(/\/$/, "") + path;
  return path;
}

// ─── WS 连接（popup 直连本机服务）─────────────────────────────────────
// 扫描与启动统一交给 background 的 startService：
// popup 自己扫一排端口，每个关着的端口都会在控制台刷一条 refused。
// ─── 连接状态只由页面自己的 WS 决定 ────────────────────────────────────
// 后台 Service Worker 里并没有这条连接（WS 在页面内建，SW 里连 localhost 会被拦，
// 且 SW 本身会被回收）。以前用后台的 connected 来画横幅/绿点，
// 结果就是「明明已连接，却一直显示连接已断开，正在重连…」。
let bannerTimer = null;
function updateConnUi() {
  const on = !!(ws && ws.readyState === WebSocket.OPEN);
  $("dot").classList.toggle("on", on);
  clearTimeout(bannerTimer);
  if (on) { $("conn-banner").classList.remove("show"); return; }
  // 只有"连上过、后来断了"才提示重连。关掉面板再打开时这是一条全新的连接，
  // 握手本来就要几十毫秒，所以再等一会才认作真断了，别一闪而过地吓人。
  if (!hadOpen) return;
  bannerTimer = setTimeout(() => {
    if (ws && ws.readyState === WebSocket.OPEN) return;
    $("conn-banner").classList.add("show");
  }, 1500);
}

// ─── 找到本机服务（页面自己来，最快路径优先）────────────────────────────
// 记住上次连上的地址：再打开面板直接连，省掉一轮端口探测。
// 端口探测在「服务刚被拉起 / launchd 正在重启」那一下会探空，以前探空就直接掉到
// 引导页 —— 明明服务在跑，用户却被告知没装。
function cacheServer(server, url) {
  currentServer = server || currentServer;
  if (url) lanUrl = url;
  chrome.storage.local.set({ lanServer: currentServer, lanUrl: lanUrl || "" }).catch(() => {});
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function ensureServer() {
  if (currentServer) return { ok: true };
  // ① 直连探测，多试几轮（每轮 700ms）：服务可能正在被 launchd 拉起的过程中
  for (let i = 0; i < 3; i++) {
    const hit = await probeDirect(700);
    if (hit) { cacheServer(hit.server, hit.lanUrl); return { ok: true }; }
    if (i < 2) await sleep(350);
  }
  // ② 才让后台去拉起 / 复用
  const res = await withTimeout(sendToBg("startService"), 7000);
  if (res && (res.state === "connected" || res.state === "started")) {
    cacheServer(res.server, res.lanUrl);
    return { ok: true };
  }
  return { ok: false, state: res?.state || "timeout" };
}

async function popupConnect() {
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
  if (!currentServer) {
    const r = await ensureServer();
    if (!r.ok) {
      if (hadOpen) {
        // 连上过：只提示正在重试，继续退避重连，绝不退回引导页
        $("native-status").textContent = "与本地服务的连接中断，正在重试…";
      } else {
        $("native-status").textContent = r.state === "timeout"
          ? "本地服务启动超时 — 重新打开扩展重试"
          : "本地服务未安装 — 重新打开扩展，按引导页装一次";
        // 连不上时把安装/重试引导页放出来，别只留一行小字让用户干等
        setWelcome(true);
        showInstall(r.state);
      }
      clearTimeout(reconnectTimer);
      reconnectTimer = setTimeout(popupConnect, 3000);
      return;
    }
  }
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
  const u = new URL(currentServer);
  const wsUrl = (u.protocol === "https:" ? "wss://" : "ws://") + u.host + "/ws";
  ws = new WebSocket(wsUrl);
  let opened = false;
  $("dot").classList.add("on");
  ws.onopen = () => {
    opened = true;
    hadOpen = true;
    reconnectDelay = 1000;
    cacheServer(currentServer, lanUrl);
    setWelcome(false); // 连上就进聊天页（首次装完服务、第一次打开面板也走这条）
    updateConnUi();
    $("native-status").textContent = `已连接 · ${lanUrl || ""}`;
    ws.send(JSON.stringify({ type: "hello", role: "pc", isMobile: false, name: "Chrome 插件（PC）", ua: navigator.userAgent }));
  };
  ws.onmessage = (e) => {
    let data;
    try { data = JSON.parse(e.data); } catch { return; }
    if (data.type === "history") {
      selfId = data.selfId;
      selfName = data.selfName || selfName;
      devices = data.devices;
      historyMsgs = data.messages;
      lanUrl = data.lanUrl || lanUrl;
      msgs.innerHTML = "";
      historyMsgs.forEach(renderMsg);
      renderDevices();
      renderSys(`已连接 · 共 ${historyMsgs.length} 条历史`);
      sendToBg("syncState", { messages: historyMsgs, devices, selfInfo: { id: selfId, name: data.selfName, isMobile: data.isMobile, lanUrl } });
    } else if (data.type === "msg") {
      renderMsg(data.message);
      historyMsgs.push(data.message);
      sendToBg("syncMessage", { message: data.message });
    } else if (data.type === "presence") {
      devices = data.devices;
      renderDevices();
      renderSys(data.event === "join" ? `设备加入 · ${data.device.name}（共 ${devices.length} 台）` : `设备离开 · ${data.device.name}（共 ${devices.length} 台）`);
      sendToBg("syncDevices", { devices });
    } else if (data.type === "cleared") {
      msgs.innerHTML = "";
      historyMsgs = [];
      renderSys("聊天记录已清空");
    }
  };
  ws.onclose = () => {
    updateConnUi();
    // 从没打开过 = 这个地址已经没人听了（服务被杀/换成别的端口）：
    // 丢掉缓存重新发现，别对着死端口一遍遍硬撞
    if (!opened && /127\.0\.0\.1|localhost/.test(currentServer)) {
      currentServer = "";
      lanUrl = "";
      chrome.storage.local.set({ lanServer: "", lanUrl: "" }).catch(() => {});
    }
    clearTimeout(reconnectTimer);
    // 退避重连：服务被回收/换端口时不再每 2 秒硬撞一次死端口
    const delay = reconnectDelay;
    reconnectDelay = Math.min(10000, reconnectDelay * 2);
    reconnectTimer = setTimeout(popupConnect, delay);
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

// ─── 渲染 ──────────────────────────────────────────────────────────────
function renderDevices() {
  $("device-count").textContent = `${devices.length} 台`;
  const bar = $("device-bar");
  bar.innerHTML = "";
  devices.forEach((d) => {
    const c = document.createElement("span");
    c.className = "chip" + (d.name === selfName ? " me" : "");
    c.textContent = (d.name === selfName ? "● " : "") + d.name + (d.name === selfName ? "（我）" : "");
    bar.appendChild(c);
  });
  $("dev-list").innerHTML = devices.length
    ? devices.map((d) => `● ${d.name} <span style="color:var(--ink-4)">(${d.id})</span>${d.name === selfName ? " ← 你" : ""}`).join("<br>")
    : "暂无设备接入";
}

function renderMsg(m) {
  if (m.kind === "file") {
    const div = document.createElement("div");
    div.className = "msg " + (m.senderName === selfName ? "sent" : "recv");
    if (m.isImage) {
      div.innerHTML = `<span class="who">${m.senderName} · ${fmtTime(m.ts)}</span>
        <img class="img-preview" src="${absUrl(m.url)}" alt="图片">`;
      const img = div.querySelector(".img-preview");
      img.onclick = () => {
        $("img-overlay-img").src = img.src;
        $("img-overlay").classList.add("show");
      };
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
    div.innerHTML = `<span class="who">${m.senderName} · ${fmtTime(m.ts)}</span><span class="txt"></span>`;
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

// ─── 长按/右键菜单（微信风格）──────────────────────────────────────────
const ctxMenu = $("ctx-menu");
function attachCtxMenu(el, m) {
  el.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    showCtxMenu(e.clientX, e.clientY, m);
  });
}
async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    toast("已复制");
  } catch {
    await sendToBg("copyText", { text });
    toast("已复制");
  }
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
  if (m.kind === "text") add("复制", () => copyText(m.text));
  else if (m.isImage) {
    add("查看原图", () => {
      $("img-overlay-img").src = absUrl(m.url);
      $("img-overlay").classList.add("show");
    });
    add("保存图片", () => sendToBg("download", { url: m.url, filename: m.filename }));
  } else {
    add("下载文件", () => sendToBg("download", { url: m.url, filename: m.filename }));
  }
  add("复制链接", () => copyText(absUrl(m.url)));
  add("关闭", () => {}, "danger");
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

// ─── 发送 ──────────────────────────────────────────────────────────────
async function sendText() {
  const v = input.value.trim();
  if (!v) return;
  if (!ws || ws.readyState !== WebSocket.OPEN) { toast("未连接，请先连接服务端"); return; }
  ws.send(JSON.stringify({ type: "text", text: v }));
  input.value = "";
  input.style.height = "auto";
  input.focus();
}
sendBtn.onclick = sendText;
input.onkeydown = (e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); sendText(); } };
input.oninput = () => { input.style.height = "auto"; input.style.height = Math.min(input.scrollHeight, 80) + "px"; };

// 侧栏可以拖到 300px 以下，那时「输入消息，Enter 发送」这句提示会折成两行，
// 输入框里还会冒出一条滚动条。窄了就把提示换短，并重量一次高度。
function fitComposer() {
  if (!input || !input.clientWidth) return;
  const want = input.clientWidth >= 190 ? "输入消息，Enter 发送" : "输入消息…";
  if (input.placeholder !== want) {
    input.placeholder = want;
    input.style.height = "auto";
    input.style.height = Math.min(input.scrollHeight, 80) + "px";
  }
}
if (window.ResizeObserver) new ResizeObserver(fitComposer).observe(input);
fitComposer();

// 文件
const fileInput = $("file-input");
$("file-btn").onclick = () => fileInput.click();
fileInput.onchange = async () => {
  for (const f of fileInput.files) await uploadFile(f);
  fileInput.value = "";
};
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
  } catch (e) {
    toast("上传失败：" + e.message);
  }
  sendBtn.disabled = false;
}

// ─── 服务端连接 ───────────────────────────────────────────────────────
// 本地服务自动发现（无手动填地址）

async function refreshState() {
  const s = await sendToBg("getState");
  if (!s) return;
  // 注意：不要在这里根据后台状态改横幅和绿点 —— 后台没有这条 WS 连接，
  // 它报的 connected 永远是 false，会把页面已经连上的状态覆盖掉。
  updateConnUi();
  const ns = $("native-status");
  const pageOpen = !!(ws && ws.readyState === WebSocket.OPEN);
  if (pageOpen) {
    // 页面自己已经连上了：横幅、状态、消息都以服务端推下来的为准。
    // 后台缓存可能是空的（SW 刚重启过），拿它重画会把聊天记录清空。
    ns.textContent = `已连接 · ${lanUrl || s.lanUrl || ""}`;
    return;
  }
  if (ws && ws.readyState === WebSocket.CONNECTING) {
    // 刷新页面后这一刻正在握手，别把后台的"未启动"贴上来闪一下
    ns.textContent = "正在连接本机服务…";
    return;
  }
  if (s.connected) {
    ns.textContent = `已连接 · ${s.lanUrl || s.nativeHost?.lanUrl || ""}`;
  } else if (s.nativeHost?.running) {
    ns.textContent = `本地服务已发现 · ${s.nativeHost.lanUrl || ""}（连接中…）`;
  } else if (hadOpen || (ws && ws.readyState === WebSocket.CLOSED && currentServer)) {
    // 页面上这条连接刚断、正在退避重连：别说"未启动"，后台那份状态可能是 SW 刚重启的空账本
    ns.textContent = "正在重连本地服务…";
  } else {
    ns.textContent = "本地服务未启动 — 重新打开扩展，按引导安装/启动";
  }
  // 已经连上过：消息、设备都以服务端推下来的为准，不要拿后台缓存重画（会清空聊天记录）
  if (hadOpen) return;
  devices = s.devices || [];
  if (s.selfInfo) { selfId = s.selfInfo.id; selfName = s.selfInfo.name || selfName; }
  lanUrl = s.selfInfo?.lanUrl || s.lanUrl || s.nativeHost?.lanUrl || lanUrl || "";
  currentServer = s.server || currentServer;
  historyMsgs = s.messages || [];
  msgs.innerHTML = "";
  historyMsgs.forEach(renderMsg);
  renderDevices();
}

// ─── 二维码 ────────────────────────────────────────────────────────────
$("qr-btn").onclick = async () => {
  if (!lanUrl) {
    // 刷新一次状态再试（WS 刚连上时 history 还没到）
    await refreshState();
  }
  if (!lanUrl) { toast("未连接（服务还在启动中，请稍后再试）"); return; }
  // 直接从 popup 页面取 QR，不经过后台（后台的 getQrUrl 可能 currentServer 为空）
  try {
    const res = await fetch(`${currentServer || lanUrl}/qr`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const blob = await res.blob();
    // 用 blob URL 显示（避免 iframe/CSP 问题）
    const blobUrl = URL.createObjectURL(blob);
    $("qr-img").src = blobUrl;
    $("qr-url").textContent = lanUrl;
    $("qr-modal").classList.add("show");
  } catch (e) {
    toast("二维码加载失败：" + e.message);
  }
};
$("qr-copy").onclick = () => copyText($("qr-url").textContent);
document.querySelectorAll("[data-close]").forEach((b) => (b.onclick = () => $(b.dataset.close).classList.remove("show")));

// ─── 设备 / 清空 ─────────────────────────────────────────────────────
$("device-count").onclick = () => $("dev-modal").classList.add("show");
$("open-full").onclick = () => sendToBg("openFullPage");
// 屏幕共享：采集需要瞬时用户激活，弹窗里点了也保不住手势（弹窗还会失焦关闭），
// 所以这里只负责把完整窗口打开并带上 ?share=1，由用户在那里亲手点「共享」。
$("share-btn").onclick = () => {
  chrome.tabs.create({ url: chrome.runtime.getURL("fullpage.html?share=1") });
  window.close();
};
// 清空
$("clear-btn").onclick = async () => {
  if (!confirm("确定清空所有人的聊天记录吗？")) return;
  await sendToBg("clearHistory");
};

// ─── 后台消息 ─────────────────────────────────────────────────────────
chrome.runtime.onMessage.addListener((msg) => {
  if (msg.type === "historyLoaded") {
    selfId = msg.selfInfo?.id;
    selfName = msg.selfInfo?.name || selfName;
    devices = msg.devices;
    lanUrl = msg.selfInfo?.lanUrl || lanUrl;
    msgs.innerHTML = "";
    msg.messages.forEach(renderMsg);
    historyMsgs = msg.messages;
    renderDevices();
    renderSys(`已连接 · 共 ${msg.messages.length} 条历史`);
    $("dot").classList.add("on");
    $("conn-banner").classList.remove("show");
    const ns = $("native-status");
    if (ns) ns.textContent = `已连接 · ${lanUrl || ""}`;
  } else if (msg.type === "newMessage") {
    renderMsg(msg.message);
    historyMsgs.push(msg.message);
  } else if (msg.type === "presenceChanged") {
    devices = msg.devices;
    renderDevices();
    renderSys(msg.event === "join" ? `设备加入 · ${msg.device.name}（共 ${devices.length} 台）` : `设备离开 · ${msg.device.name}（共 ${devices.length} 台）`);
  } else if (msg.type === "cleared") {
    msgs.innerHTML = "";
    historyMsgs = [];
    renderSys("聊天记录已清空");
  } else if (msg.type === "statusChanged") {
    updateConnUi();
    // 页面自己已经连上了：后台这份"没连上"的通知是过时的，不要采纳
    if (ws && ws.readyState === WebSocket.OPEN) return;
    const ns = $("native-status");
    if (msg.connected) {
      ns.textContent = `已连接 · ${lanUrl || ""}`;
    } else if (msg.discovering) {
      ns.textContent = "正在发现本地服务（扫描 8765-8775）…";
    } else {
      ns.textContent = "本地服务未启动 — 重新打开扩展，按引导安装/启动";
    }
    refreshState();
  }
});

// ─── 初始化（引导页 → 启动服务 → 进入聊天页）──────────────────────────
// 启动状态机：已连接 / 已启动 / 未安装（切安装态）/ 超时（可重试）
async function enterChat(res) {
  if (res?.server) currentServer = res.server;
  if (res?.lanUrl) lanUrl = res.lanUrl;
  if (currentServer) cacheServer(currentServer, lanUrl);
  setWelcome(false);
  await popupConnect();
  refreshState();
}
// ── 安装命令：一行 node 脚本，取代以前"复制整份 shell"──
// 命令里绝不带本机路径：这个插件是可以被任何人拿去用的，把某个人的
// /Users/xxx/server-projects/... 显示并复制出去既没意义（别人机器上没有这个目录），
// 也白白泄露隐私。统一写成「在项目根目录执行 node setup.js」，靠提示语说明在哪执行。
const INSTALL_CMD = "node setup.js";
function installCommand() { return INSTALL_CMD; }
function renderInstallCmd() {
  const el = $("install-cmd");
  if (el) el.textContent = INSTALL_CMD;
}

// ─── 本机服务探测（页面直连，不经后台）────────────────────────────────
// 为什么不在后台探测：MV3 的 Service Worker 空闲 30 秒就被回收，回收瞬间它持有的
// fetch、WebSocket、Native Messaging 端口同时失效。用户点「我已装好，重试」时如果
// 正好撞上这个时机，后台的探测全部落空 → 页面又画一遍同样的引导页 → 看着像"没反应"。
// 扩展页面本身带 host_permissions，直接连 127.0.0.1 既快又不受 SW 生命周期影响。
const PROBE_PORTS = [8765, 8766, 8767, 8768, 8769, 8770];
function withTimeout(p, ms) {
  return Promise.race([
    Promise.resolve(p).catch(() => null),
    new Promise((r) => setTimeout(() => r(null), ms)),
  ]);
}
async function probeDirect(timeout = 800) {
  for (const port of PROBE_PORTS) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/api/status`, { signal: AbortSignal.timeout(timeout) });
      if (!r.ok) continue;
      const st = await r.json().catch(() => null);
      if (!st || st.app !== "lan-transfer") continue;
      // 不再把 /api/status 里的项目路径（st.dir）存下来或显示出来：只有「是不是我们的服务」有用
      return { server: `http://127.0.0.1:${port}`, lanUrl: `http://${st.ip}:${port}/` };
    } catch {}
  }
  return null;
}
// 「启动服务」与「我已装好，重试」共用：先直连探测，再回落后台，最后给出明确反馈
async function startOrRetry(btn, label) {
  const old = btn.textContent;
  btn.disabled = true;
  btn.textContent = label;
  try {
    const hit = await probeDirect(900);
    if (hit) { await enterChat(hit); return; }
    const res = await withTimeout(sendToBg("startService"), 7000);
    if (res && (res.state === "connected" || res.state === "started")) { await enterChat(res); return; }
    showInstall(res?.state);
    $("native-status").textContent = "还没连上 127.0.0.1:8765 — 确认安装命令已执行完、没有报错";
    toast(res?.state === "timeout"
      ? "服务启动超时：再点一次；还不行就完全退出 Chrome（⌘Q）后重新打开插件"
      : "连不上本机服务：确认 node setup.js 已跑完");
  } catch (e) {
    showInstall();
    toast("连接出错：" + (e && e.message ? e.message : e));
  } finally {
    btn.disabled = false;
    btn.textContent = old;
  }
}

function showInstall(state) {
  const steps = $("welcome-steps"); if (steps) steps.style.display = "none";
  $("welcome-start").style.display = "none";
  $("install-box").style.display = "";
  document.body.classList.add("installing");
  const isWin = /Win/i.test(navigator.platform || "");
  $("install-hint").textContent = isWin
    ? "在项目根目录（有 setup.js 的文件夹）打开 PowerShell，粘贴下面一行回车。只需一次，以后开机自动启动。"
    : "在项目根目录（有 setup.js 的文件夹）打开「终端」，粘贴下面一行回车。只需一次，以后开机自动启动。";
  renderInstallCmd();
  $("welcome-tip").textContent = state === "timeout"
    ? "刚才启动超时。装好后点「我已装好，重试」；一直失败就把终端最后一行报错发过来。"
    : "不想敲命令：直接双击项目根目录里的「安装并启动.command」（Windows 双击 setup.bat）。";
  // 上次 connectNative 失败的真实原因，附在提示末尾（便于远程排查）
  chrome.storage.local.get(["nativeDiag"]).then((s) => {
    const e = s && s.nativeDiag && s.nativeDiag.err;
    if (e) $("welcome-tip").textContent += ` · 诊断：${e}`;
  }).catch(() => {});
}
$("welcome-start").onclick = () => startOrRetry($("welcome-start"), "启动中…");
$("install-copy").onclick = async () => {
  const btn = $("install-copy");
  const text = installCommand();
  try {
    try { await navigator.clipboard.writeText(text); }
    catch { await sendToBg("copyText", { text }); }
    btn.textContent = "已复制";
    setTimeout(() => (btn.textContent = "复制命令"), 1500);
  } catch (e) {
    toast("复制失败，手动选中命令框里的那一行");
  }
};
$("install-retry").onclick = () => startOrRetry($("install-retry"), "重试中…");

// 侧栏/窗口尺寸变化后跟着重排：原本贴着底部的继续贴底，输入框高度重新量一次
addEventListener("resize", () => {
  if (msgs.scrollHeight - msgs.scrollTop - msgs.clientHeight < 80) {
    msgs.scrollTop = msgs.scrollHeight;
  }
  input.style.height = "auto";
  input.style.height = Math.min(input.scrollHeight, 80) + "px";
});
// 打开面板就自动连：优先用上次的地址（几十毫秒），连上立刻收掉开屏态。
// 只有「探测不到 + 后台也拉不起来」才停在引导页 —— 在此之前不画任何页面。
(async () => {
  const s = await chrome.storage.local.get(["lanServer", "lanUrl"]);
  if (s.lanUrl) lanUrl = s.lanUrl;
  // 缓存地址先快探一次（几十毫秒）：服务还在就直接连 —— 开屏态一闪而过；
  // 不在了就当场丢掉，别拿着死地址走一轮 1 秒退避，那 1 秒里开屏态只能干等。
  if (s.lanServer) {
    const hit = await probeDirect(300);
    if (hit) { currentServer = hit.server; lanUrl = hit.lanUrl || lanUrl; }
    else chrome.storage.local.set({ lanServer: "", lanUrl: "" }).catch(() => {});
  }
  await popupConnect();
  refreshState();
})();
