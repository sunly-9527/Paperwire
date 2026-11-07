// ─── 局域网传输 · Popup ──────────────────────────────────────────────────
const $ = (id) => document.getElementById(id);
const msgs = $("messages"), input = $("text"), sendBtn = $("send");
let selfId = null;
let devices = [];
let lanUrl = "";
let historyMsgs = [];
let currentServer = ""; // 如 http://127.0.0.1:8765，用于拼绝对 URL（图片/二维码）

// 把相对路径转为绝对 URL（扩展上下文里相对路径会解析为 chrome-extension://，必须手动拼）
function absUrl(path) {
  if (!path || path.startsWith("http")) return path;
  if (currentServer) return currentServer + path;
  if (lanUrl) return lanUrl.replace(/\/$/, "") + path;
  return path;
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
  $("device-count").textContent = `📱 ${devices.length} 台`;
  const bar = $("device-bar");
  bar.innerHTML = "";
  devices.forEach((d) => {
    const c = document.createElement("span");
    c.className = "chip" + (d.id === selfId ? " me" : "");
    c.textContent = (d.id === selfId ? "● " : "") + d.name + (d.id === selfId ? "（我）" : "");
    bar.appendChild(c);
  });
  $("dev-list").innerHTML = devices.length
    ? devices.map((d) => `🟢 ${d.name} <span style="color:#888">(${d.id})</span>${d.id === selfId ? " ← 你" : ""}`).join("<br>")
    : "暂无设备接入";
}

function renderMsg(m) {
  if (m.kind === "file") {
    const div = document.createElement("div");
    div.className = "msg " + (m.senderId === selfId ? "sent" : "recv");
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
    div.className = "msg " + (m.senderId === selfId ? "sent" : "recv");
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
  if (m.kind === "text") add("📋 复制", () => copyText(m.text));
  else if (m.isImage) {
    add("🖼️ 查看原图", () => {
      $("img-overlay-img").src = absUrl(m.url);
      $("img-overlay").classList.add("show");
    });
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

// ─── 发送 ──────────────────────────────────────────────────────────────
async function sendText() {
  const v = input.value.trim();
  if (!v) return;
  const r = await sendToBg("sendText", { text: v });
  if (!r?.ok) { toast("未连接，请先连接服务端"); return; }
  input.value = "";
  input.style.height = "auto";
  input.focus();
}
sendBtn.onclick = sendText;
input.onkeydown = (e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); sendText(); } };
input.oninput = () => { input.style.height = "auto"; input.style.height = Math.min(input.scrollHeight, 80) + "px"; };

// 文件
const fileInput = $("file-input");
$("file-btn").onclick = () => fileInput.click();
fileInput.onchange = async () => {
  for (const f of fileInput.files) await uploadFile(f);
  fileInput.value = "";
};
async function uploadFile(file) {
  if (file.size > 100 * 1024 * 1024) { toast("文件超过 100MB"); return; }
  sendBtn.disabled = true;
  toast(`上传中：${file.name}`);
  const dataUrl = await new Promise((res) => {
    const fr = new FileReader();
    fr.onload = () => res(fr.result);
    fr.readAsDataURL(file);
  });
  const r = await sendToBg("uploadFile", { data: dataUrl, filename: file.name });
  toast(r?.ok ? "已发送" : "上传失败");
  sendBtn.disabled = false;
}

// ─── 服务端连接 ───────────────────────────────────────────────────────
// 本地服务自动发现（无手动填地址）

async function refreshState() {
  const s = await sendToBg("getState");
  if (!s) return;
  $("dot").classList.toggle("on", s.connected);
  $("conn-banner").classList.toggle("show", !s.connected && !!s.server);
  const ns = $("native-status");
  if (s.connected) {
    ns.textContent = `🟢 已连接 · ${s.lanUrl || s.nativeHost?.lanUrl || ""}`;
  } else if (s.nativeHost?.running) {
    ns.textContent = `🟢 本地服务已发现 · ${s.nativeHost.lanUrl || ""}（连接中…）`;
  } else {
    ns.textContent = "⚪ 本地服务未启动，请先在终端运行：cd chrome-extension/native-host && node host.js";
  }
  devices = s.devices || [];
  if (s.selfInfo) { selfId = s.selfInfo.id; }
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
  const r = await sendToBg("getQrUrl");
  $("qr-img").src = r?.url || "";
  $("qr-url").textContent = lanUrl;
  $("qr-modal").classList.add("show");
};
$("qr-copy").onclick = () => copyText($("qr-url").textContent);
document.querySelectorAll("[data-close]").forEach((b) => (b.onclick = () => $(b.dataset.close).classList.remove("show")));

// ─── 设备 / 清空 ─────────────────────────────────────────────────────
$("device-count").onclick = () => $("dev-modal").classList.add("show");
$("open-full").onclick = () => sendToBg("openFullPage");
// 清空
$("clear-btn").onclick = async () => {
  if (!confirm("确定清空所有人的聊天记录吗？")) return;
  await sendToBg("clearHistory");
};

// ─── 后台消息 ─────────────────────────────────────────────────────────
chrome.runtime.onMessage.addListener((msg) => {
  if (msg.type === "historyLoaded") {
    selfId = msg.selfInfo?.id;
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
    if (ns) ns.textContent = `🟢 已连接 · ${lanUrl || ""}`;
  } else if (msg.type === "newMessage") {
    renderMsg(msg.message);
    historyMsgs.push(msg.message);
  } else if (msg.type === "presenceChanged") {
    devices = msg.devices;
    renderDevices();
    renderSys(msg.event === "join" ? `🟢 ${msg.device.name} 加入（共 ${devices.length} 台）` : `🔴 ${msg.device.name} 离开（共 ${devices.length} 台）`);
  } else if (msg.type === "cleared") {
    msgs.innerHTML = "";
    historyMsgs = [];
    renderSys("聊天记录已清空");
  } else if (msg.type === "statusChanged") {
    $("dot").classList.toggle("on", msg.connected);
    $("conn-banner").classList.toggle("show", !msg.connected);
    const ns = $("native-status");
    if (msg.connected) {
      ns.textContent = `🟢 已连接 · ${lanUrl || ""}`;
    } else if (msg.discovering) {
      ns.textContent = "🟡 正在发现本地服务（扫描 8765-8775）…";
    } else {
      ns.textContent = "⚪ 本地服务未启动，请先在终端运行：cd chrome-extension/native-host && node host.js";
    }
    refreshState();
  }
});

// ─── 初始化（引导页 → 点击启动服务后进入聊天页）──────────────────────
// 初始状态：显示引导页（position:fixed 全屏覆盖），聊天 UI 在下方保持原布局
$("welcome-start").onclick = async () => {
  const btn = $("welcome-start");
  btn.disabled = true;
  btn.textContent = "启动中…";
  await sendToBg("connectNow");
  // 隐藏引导页，露出原聊天布局（状态由后台的 statusChanged / historyLoaded 实时更新）
  $("welcome").style.display = "none";
  refreshState();
};
refreshState();
