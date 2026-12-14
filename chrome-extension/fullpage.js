// ─── 完整窗口（与 popup 共用同一套逻辑，区别只在尺寸/CSS）──────────────
const $ = (id) => document.getElementById(id);
const msgs = $("messages"), input = $("text"), sendBtn = $("send");
let selfId = null, selfName = "", devices = [], lanUrl = "", historyMsgs = [], currentServer = "";
let ws = null, reconnectTimer = null, reconnectDelay = 1000;
// 引导页显隐：引导态收起聊天区与输入区，让 #welcome 独占剩余高度并可滚动
let hadOpen = false; // 本页是否成功连上过服务：连上之后永不退回引导页
function setWelcome(on) {
  document.body.classList.remove("booting");
  if (on && hadOpen) return;
  $("welcome").style.display = on ? "" : "none";
  document.body.classList.toggle("welcoming", !!on);
  if (!on) document.body.classList.remove("installing");
}
// 开屏先不表态：连上还是没装，等第一次探测回来再落定，别先画一页再翻过去
document.body.classList.add("booting");
function absUrl(path) { if (!path || path.startsWith("http")) return path; if (currentServer) return currentServer + path; if (lanUrl) return lanUrl.replace(/\/$/, "") + path; return path; }

// 页面保活端口：background 据此判断还有没有界面开着（全部关闭则停掉本地服务）
(function keepAlivePort() {
  try {
    const p = chrome.runtime.connect({ name: "page-alive" });
    p.onDisconnect.addListener(() => setTimeout(keepAlivePort, 1000));
  } catch {}
})();

// ─── WS 连接（与 popup 相同的本地服务直连）──────────────────────────
// 扫描与启动统一交给 background 的 startService：
// 页面自己扫一排端口，每个关着的端口都会在控制台刷一条 refused。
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
  // 只有"连上过、后来断了"才提示重连；刚打开页面还在握手的那几十毫秒不该闪横幅
  if (!hadOpen) return;
  bannerTimer = setTimeout(() => {
    if (ws && ws.readyState === WebSocket.OPEN) return;
    $("conn-banner").classList.add("show");
  }, 1500);
}

// 上次连上的地址存起来：再打开直接连，不必重新发现（发现碰上空窗就会掉到引导页）
function cacheServer(server, url) {
  currentServer = server || currentServer;
  if (url) lanUrl = url;
  chrome.storage.local.set({ lanServer: currentServer, lanUrl: lanUrl || "" }).catch(() => {});
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function ensureServer() {
  if (currentServer) return { ok: true };
  for (let i = 0; i < 3; i++) {
    const hit = await probeDirect(700);
    if (hit) { cacheServer(hit.server, hit.lanUrl); return { ok: true }; }
    if (i < 2) await sleep(350);
  }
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
        $("native-status").textContent = "与本地服务的连接中断，正在重试…";
      } else {
        $("native-status").textContent = r.state === "timeout"
          ? "本地服务启动超时 — 重新打开此窗口重试"
          : "本地服务未安装 — 回到弹窗按引导页装一次";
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
  ws.onopen = () => {
    opened = true;
    hadOpen = true;
    reconnectDelay = 1000;
    cacheServer(currentServer, lanUrl);
    setWelcome(false);
    updateConnUi();
    $("native-status").textContent = `已连接 · ${lanUrl || ""}`;
    ws.send(JSON.stringify({ type: "hello", role: "pc", isMobile: false, name: "Chrome 插件（PC）", ua: navigator.userAgent }));
    // 从弹窗「共享」跳过来时给个指引：采集必须由用户亲手点，不能自动触发
    if (location.search.includes("share=1")) {
      toast("点右上角「共享」，选一个窗口或整屏开始投");
    }
  };
  ws.onmessage = (e) => {
    let data;
    try { data = JSON.parse(e.data); } catch { return; }
    if (data.type === "history") {
      selfId = data.selfId; selfName = data.selfName || selfName; devices = data.devices; historyMsgs = data.messages; lanUrl = data.lanUrl || lanUrl;
      msgs.innerHTML = ""; historyMsgs.forEach(renderMsg); renderDevices();
      renderSys(`已连接 · 共 ${historyMsgs.length} 条历史`);
      sendToBg("syncState", { messages: historyMsgs, devices, selfInfo: { id: selfId, name: data.selfName, isMobile: data.isMobile, lanUrl } });
      // 重连后按服务端状态还原舞台（共享状态不落在历史里）
      if (data.share && data.share.sharerId !== selfId) joinShare(data.share);
      else if (!data.share) { if (shareRole === "viewer") teardownViewer(); }
      else if (data.share.sharerId === selfId && shareRole !== "sharer") teardownSharer();
    } else if (data.type === "share:ok") {
      share = data.share; shareRole = "sharer";
      stageVideo.srcObject = localStream;
      stageVideo.muted = true;
      stageVideo.play().catch(() => {});
      stageShow({ role: "sharer", title: "正在共享你的屏幕", meta: "0 人在看", hasAudio: false });
      updateStageMeta();
      devices.filter((d) => d.id !== selfId).slice(0, MAX_VIEWERS).forEach((d) => offerTo(d.id));
    } else if (data.type === "share:reject") {
      toast(`${data.sharerName || "对方"} 正在共享，先请对方停止`);
      teardownSharer();
    } else if (data.type === "share") {
      if (data.action === "start" && data.share && data.share.sharerId !== selfId) {
        joinShare(data.share);
        renderSys(`${data.share.sharerName} 开始共享屏幕`);
      } else if (data.action === "stop") {
        if (shareRole === "viewer") { teardownViewer(); renderSys("屏幕共享已结束"); }
        else if (shareRole === "sharer") teardownSharer();
      }
    } else if (data.type === "rtc:want") {
      if (shareRole === "sharer") {
        if (peers.size < MAX_VIEWERS) offerTo(data.from);
        else wsSendObj({ type: "rtc:bye", to: data.from });
      }
    } else if (data.type === "rtc:offer") {
      const pc = viewerPcEnsure();
      if (share) share.sharerId = data.from || share.sharerId;
      if (pc.signalingState !== "stable") return; // 重复 offer，忽略
      (async () => {
        try {
          await pc.setRemoteDescription(data.sdp);
          flushIce(pc);
          const answer = await pc.createAnswer();
          await pc.setLocalDescription(answer);
          wsSendObj({ type: "rtc:answer", to: data.from, sdp: pc.localDescription });
        } catch {}
      })();
    } else if (data.type === "rtc:answer") {
      const pc = peers.get(data.from);
      if (pc) pc.setRemoteDescription(data.sdp).then(() => flushIce(pc)).catch(() => {});
    } else if (data.type === "rtc:ice") {
      if (!data.c) return;
      const spc = peers.get(data.from);
      if (spc) addIceSafe(spc, data.c);
      else if (viewerPc && share && data.from === share.sharerId) addIceSafe(viewerPc, data.c);
    } else if (data.type === "rtc:bye") {
      const pc = peers.get(data.from);
      if (pc) { try { pc.close(); } catch {} peers.delete(data.from); updateStageMeta(); }
      // 没人看了就把别人留下的标记擦掉，否则会一直挂在自己的预览上
      if (shareRole === "sharer" && peers.size === 0) { inkStrokes = []; inkRender(); }
    } else if (data.type === "msg") {
      renderMsg(data.message); historyMsgs.push(data.message);
      sendToBg("syncMessage", { message: data.message });
    } else if (data.type === "ink:stroke") {
      inkReceive(data);
    } else if (data.type === "ink:clear") {
      inkStrokes = []; inkRender();
    } else if (data.type === "ink:undo") {
      inkStrokes = inkStrokes.filter((s) => s.sid !== data.sid); inkRender();
    } else if (data.type === "presence") {
      devices = data.devices; renderDevices();
      // 共享中有人新接进来 → 立刻补一条连接，不用等对方喊 want
      if (data.event === "join" && shareRole === "sharer" && peers.size < MAX_VIEWERS) offerTo(data.device.id);
      renderSys(data.event === "join" ? `设备加入 · ${data.device.name}（共 ${devices.length} 台）` : `设备离开 · ${data.device.name}（共 ${devices.length} 台）`);
      sendToBg("syncDevices", { devices });
    } else if (data.type === "cleared") {
      msgs.innerHTML = ""; historyMsgs = []; renderSys("聊天记录已清空");
    }
  };
  ws.onclose = () => {
    updateConnUi();
    // 从没打开过 = 地址已过期（服务被杀/换了端口）：丢掉缓存重新发现
    if (!opened && /127\.0\.0\.1|localhost/.test(currentServer)) {
      currentServer = "";
      lanUrl = "";
      chrome.storage.local.set({ lanServer: "", lanUrl: "" }).catch(() => {});
    }
    clearTimeout(reconnectTimer);
    const delay = reconnectDelay;
    reconnectDelay = Math.min(10000, reconnectDelay * 2);
    reconnectTimer = setTimeout(popupConnect, delay);
  };
  ws.onerror = () => { try { ws.close(); } catch {} };
}

// ─── 屏幕共享 ────────────────────────────────────────────────────────────
// getDisplayMedia 要求瞬时用户激活，所以只能由用户在这个页面上亲自点一下 ——
// 弹窗里"点图标就自动弹选择器"那条路走不通（chrome.tabs.create 之后手势已过期）。
// 采集到之后：本地预览立刻出画，同时给每台已连接设备建一条 P2P。
// 同一个局域网内 host candidate 就够，不配 STUN/TURN。
const MAX_VIEWERS = 4;
let share = null;          // 当前共享状态（服务端下发）
let shareRole = null;      // "sharer" | "viewer" | null
let localStream = null;    // 共享者的采集流
const peers = new Map();   // devId -> RTCPeerConnection（共享者侧）
let viewerPc = null;       // 观看者侧（PC 看别人投屏）
let viewerStream = null;

const stage = $("stage"), stageVideo = $("stage-video");

function wsSendObj(o) {
  if (ws && ws.readyState === WebSocket.OPEN) { ws.send(JSON.stringify(o)); return true; }
  return false;
}
function stageShow(opts) {
  stage.classList.add("show");
  $("stage-title").textContent = opts.title;
  $("stage-meta").textContent = opts.meta || "";
  $("stage-stop").hidden = opts.role !== "sharer";
  $("stage-exit").hidden = opts.role !== "viewer";
  $("stage-sound").hidden = opts.role !== "viewer" || !opts.hasAudio;
  $("stage-sound").textContent = "声音：关";
  stageVideo.muted = true;
}
function stageHide() {
  stage.classList.remove("show", "full");
  stageVideo.srcObject = null;
}

async function startShare() {
  if (shareRole === "sharer") { stopShare(); return; }
  if (share) { toast(`${share.sharerName} 正在共享屏幕`); return; }
  if (!ws || ws.readyState !== WebSocket.OPEN) { toast("还没连上本地服务"); return; }
  let stream;
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: { ideal: 15, max: 30 } },
      audio: true, // 拿得到就拿（标签页音频稳、整屏系统声音看系统），拿不到静默降级
    });
  } catch (err) {
    if (err && err.name === "NotAllowedError") return; // 用户自己取消的，不提示
    toast("无法采集屏幕" + (err && err.message ? "：" + err.message : ""));
    return;
  }
  const vt = stream.getVideoTracks()[0];
  if (vt) {
    try { vt.contentHint = "detail"; } catch {}
    vt.onended = () => stopShare(); // Chrome 顶部那条"停止共享"也走这里
  }
  localStream = stream;
  // 先问服务端：单路共享，别人在投的话这里会被拒，不白采一次屏
  wsSendObj({ type: "share:start" });
}

function stopShare() {
  if (shareRole !== "sharer") return;
  wsSendObj({ type: "share:stop" });
  teardownSharer();
}

function teardownSharer() {
  for (const [, pc] of peers) { try { pc.close(); } catch {} }
  peers.clear();
  if (localStream) {
    localStream.getTracks().forEach((t) => { try { t.stop(); } catch {} });
    localStream = null;
  }
  share = null; shareRole = null;
  stageHide();
  inkStrokes = []; inkRender();
}

function peerFor(devId) {
  let pc = peers.get(devId);
  if (pc) return pc;
  pc = new RTCPeerConnection({ iceServers: [] });
  pc.onicecandidate = (e) => {
    if (e.candidate) wsSendObj({ type: "rtc:ice", to: devId, c: e.candidate.toJSON() });
  };
  pc.onconnectionstatechange = () => {
    updateStageMeta();
    if (pc.connectionState === "failed" || pc.connectionState === "closed") {
      peers.delete(devId);
      try { pc.close(); } catch {}
    }
  };
  if (localStream) localStream.getTracks().forEach((t) => pc.addTrack(t, localStream));
  peers.set(devId, pc);
  return pc;
}

// ICE 可能先于 remoteDescription 到达（trickle 是异步的），直接 addIceCandidate 会抛
// InvalidStateError 并丢掉这条候选 —— 黑屏的另一种常见成因。先存后冲。
const pendingIce = new WeakMap();
function addIceSafe(pc, c) {
  if (!pc || !c) return;
  if (!pc.remoteDescription) {
    const q = pendingIce.get(pc) || [];
    q.push(c);
    pendingIce.set(pc, q);
    return;
  }
  pc.addIceCandidate(c).catch(() => {});
}
function flushIce(pc) {
  const q = pendingIce.get(pc);
  if (!q || !q.length) return;
  pendingIce.delete(pc);
  q.forEach((c) => pc.addIceCandidate(c).catch(() => {}));
}

async function offerTo(devId) {
  if (!localStream) return;
  const pc = peerFor(devId);
  // presence 的 join 和对方的 rtc:want 会几乎同时来，容易对同一条连接发两次 offer。
  // 第二次 setLocalDescription 在 have-local-offer 状态下会直接抛错，所以重发已生成的那份。
  if (pc.signalingState !== "stable") {
    if (pc.localDescription) wsSendObj({ type: "rtc:offer", to: devId, sdp: pc.localDescription });
    return;
  }
  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);
  // 4 Mbps 封顶：看代码要清晰，但没必要为了投屏把整个 WiFi 吃掉
  try {
    const sender = pc.getSenders().find((s) => s.track && s.track.kind === "video");
    if (sender) {
      const p = sender.getParameters();
      if (!p.encodings || !p.encodings.length) p.encodings = [{}];
      p.encodings[0].maxBitrate = 4000000;
      p.encodings[0].maxFramerate = 30;
      await sender.setParameters(p);
    }
  } catch {}
  wsSendObj({ type: "rtc:offer", to: devId, sdp: pc.localDescription });
}

function updateStageMeta() {
  if (shareRole !== "sharer") return;
  const n = [...peers.values()].filter((p) => p.connectionState === "connected").length;
  $("stage-meta").textContent = `${n} 人在看`;
}

function joinShare(s) {
  share = s; shareRole = "viewer";
  stageShow({ role: "viewer", title: `${s.sharerName} 的屏幕`, meta: "正在连接…", hasAudio: false });
  viewerPcEnsure();
  wsSendObj({ type: "rtc:want" });
}
function viewerPcEnsure() {
  if (viewerPc) return viewerPc;
  const pc = new RTCPeerConnection({ iceServers: [] });
  pc.ontrack = (e) => {
    viewerStream = e.streams[0] || new MediaStream([e.track]);
    stageVideo.srcObject = viewerStream;
    stageVideo.play().catch(() => {});
    $("stage-meta").textContent = "";
    $("stage-sound").hidden = !viewerStream.getAudioTracks().length;
  };
  pc.onicecandidate = (e) => {
    if (e.candidate && share) wsSendObj({ type: "rtc:ice", to: share.sharerId, c: e.candidate.toJSON() });
  };
  viewerPc = pc;
  return pc;
}
function teardownViewer() {
  if (viewerPc) { try { viewerPc.close(); } catch {} viewerPc = null; }
  viewerStream = null;
  share = null; shareRole = null;
  stageHide();
  inkStrokes = []; inkRender();
}

const shareBtn = $("share-btn");
if (shareBtn) shareBtn.onclick = startShare;
$("stage-stop").onclick = stopShare;
$("stage-exit").onclick = () => {
  if (share) wsSendObj({ type: "rtc:bye", to: share.sharerId });
  teardownViewer();
};
$("stage-expand").onclick = () => stage.classList.toggle("full");
$("stage-sound").onclick = () => {
  stageVideo.muted = !stageVideo.muted;
  $("stage-sound").textContent = "声音：" + (stageVideo.muted ? "关" : "开");
  if (!stageVideo.muted) stageVideo.play().catch(() => {});
};
window.addEventListener("pagehide", () => { if (shareRole === "sharer") wsSendObj({ type: "share:stop" }); });

// ─── 标记层（PC 端渲染手机画过来的笔画）─────────────────────────────────
// 坐标是归一化到「视频内容区」的，不是元素框 —— 预览用 object-fit: contain，
// 直接按元素算会整体偏移一个黑边宽。
const inkCanvas = $("ink-layer");
let inkStrokes = [];
function inkRect() {
  const cw = inkCanvas.clientWidth || 1, ch = inkCanvas.clientHeight || 1;
  const vw = stageVideo.videoWidth || 16, vh = stageVideo.videoHeight || 9;
  const s = Math.min(cw / vw, ch / vh);
  const w = vw * s, h = vh * s;
  return { x: (cw - w) / 2, y: (ch - h) / 2, w, h, cw, ch };
}
function inkPath(ctx, s, r) {
  if (!s.pts.length) return;
  ctx.strokeStyle = s.color || "#ff4a38";
  ctx.lineWidth = Math.max(1.5, (s.w || 0.006) * r.w);
  ctx.beginPath();
  for (let i = 0; i < s.pts.length; i++) {
    const px = r.x + s.pts[i][0] * r.w, py = r.y + s.pts[i][1] * r.h;
    if (i) ctx.lineTo(px, py); else ctx.moveTo(px, py);
  }
  if (s.pts.length === 1) { const p = s.pts[0]; ctx.lineTo(r.x + p[0] * r.w + 0.1, r.y + p[1] * r.h); }
  ctx.stroke();
}
function inkRender() {
  if (!inkCanvas || !inkCanvas.clientWidth) return;
  const ctx = inkCanvas.getContext("2d"), r = inkRect();
  ctx.clearRect(0, 0, r.cw, r.ch);
  ctx.lineCap = "round"; ctx.lineJoin = "round";
  inkStrokes.forEach((s) => inkPath(ctx, s, r));
}
function inkResize() {
  if (!inkCanvas || !inkCanvas.clientWidth) return;
  const r = inkRect(), dpr = Math.min(window.devicePixelRatio || 1, 3);
  const w = Math.round(r.cw * dpr), h = Math.round(r.ch * dpr);
  if (inkCanvas.width !== w || inkCanvas.height !== h) { inkCanvas.width = w; inkCanvas.height = h; }
  inkCanvas.getContext("2d").setTransform(dpr, 0, 0, dpr, 0, 0);
  inkRender();
}
function inkReceive(data) {
  if (!Array.isArray(data.pts) || !data.pts.length) return;
  let s = inkStrokes.find((x) => x.sid === data.sid);
  if (!s) {
    s = { sid: data.sid || "?", pts: [], color: data.color, w: data.w };
    inkStrokes.push(s);
    if (inkStrokes.length > 200) inkStrokes.shift();
  }
  for (const p of data.pts) {
    if (!Array.isArray(p) || p.length < 2) continue;
    const x = Number(p[0]), y = Number(p[1]);
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    s.pts.push([Math.min(1, Math.max(0, x)), Math.min(1, Math.max(0, y))]);
  }
  inkRender();
}
if (inkCanvas) {
  new ResizeObserver(() => inkResize()).observe(document.querySelector(".stage-body"));
  stageVideo.addEventListener("loadedmetadata", () => inkResize());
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
  if (m.kind === "text") add("复制", () => copyText(m.text));
  else if (m.isImage) {
    add("查看原图", () => { $("img-overlay-img").src = absUrl(m.url); $("img-overlay").classList.add("show"); });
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

// 窗口拖窄时同 popup：提示语折行会在输入框里带出一条滚动条，窄了就换短提示。
function fitComposer() {
  if (!input || !input.clientWidth) return;
  const want = input.clientWidth >= 190 ? "输入消息，Enter 发送" : "输入消息…";
  if (input.placeholder !== want) {
    input.placeholder = want;
    input.style.height = "auto";
    input.style.height = Math.min(input.scrollHeight, 100) + "px";
  }
}
if (window.ResizeObserver) new ResizeObserver(fitComposer).observe(input);
fitComposer();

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
  // 不要用后台状态改横幅/绿点：后台没有这条 WS 连接，它永远报 false
  updateConnUi();
  const ns = $("native-status");
  const pageOpen = !!(ws && ws.readyState === WebSocket.OPEN);
  if (pageOpen) { if (ns) ns.textContent = `已连接 · ${lanUrl || s.lanUrl || ""}`; return; }
  if (ws && ws.readyState === WebSocket.CONNECTING) { if (ns) ns.textContent = "正在连接本机服务…"; return; }
  if (ns) {
    if (s.nativeHost?.running) ns.textContent = `本地服务运行中 · ${s.nativeHost.lanUrl || s.lanUrl || ""}`;
    else if (s.nativeHost?.installed) ns.textContent = "本地服务启动中…";
    else if (hadOpen) ns.textContent = "正在重连本地服务…";
    else ns.textContent = "本地服务未启动 — 重新打开扩展，按引导安装/启动";
  }
  // 连上过就不再拿后台缓存重画聊天记录（SW 刚重启时那份是空的，会把记录清掉）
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
    const res = await fetch(`${currentServer || lanUrl}/qr`);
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
    const ns = $("native-status"); if (ns) ns.textContent = `已连接 · ${lanUrl || ""}`;
  } else if (msg.type === "newMessage") {
    renderMsg(msg.message);
    historyMsgs.push(msg.message);
  } else if (msg.type === "presenceChanged") {
    devices = msg.devices;
    renderDevices();
    renderSys(msg.event === "join" ? `设备加入 · ${msg.device.name}（共 ${devices.length} 台）` : `设备离开 · ${msg.device.name}（共 ${devices.length} 台）`);
  } else if (msg.type === "cleared") {
    msgs.innerHTML = ""; historyMsgs = []; renderSys("聊天记录已清空");
  } else if (msg.type === "statusChanged") {
    updateConnUi();
    // 页面自己已经连上了：后台这份"没连上"的通知是过时的，不要采纳
    if (ws && ws.readyState === WebSocket.OPEN) return;
  }
});

// ─── 初始化（引导页 → 启动服务 → 进入聊天页）──────────────────────────
async function enterChat(res) {
  if (res?.server) currentServer = res.server;
  if (res?.lanUrl) lanUrl = res.lanUrl;
  if (currentServer) cacheServer(currentServer, lanUrl);
  setWelcome(false);
  await popupConnect();
  refreshState();
}
// ── 安装命令：一行 node 脚本，取代以前"复制整份 shell"──
// 不带本机路径：插件可能被别人拿去用，绝对路径对别人没意义、还泄露隐私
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
      // 不再保存 /api/status 里的项目路径（只有「是不是我们的服务」有用）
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

// 窗口尺寸变化（最大化 / 拖边 / 分屏）后跟着重排：
// 原本贴着底部的继续贴底，别让消息被顶到看不见；输入框高度重新量一次。
addEventListener("resize", () => {
  if (msgs.scrollHeight - msgs.scrollTop - msgs.clientHeight < 80) {
    msgs.scrollTop = msgs.scrollHeight;
  }
  input.style.height = "auto";
  input.style.height = Math.min(input.scrollHeight, 80) + "px";
});
// 打开就自动连：优先用上次的地址，连上立刻收掉开屏态
(async () => {
  const s = await chrome.storage.local.get(["lanServer", "lanUrl"]);
  if (s.lanUrl) lanUrl = s.lanUrl;
  if (s.lanServer) {
    const hit = await probeDirect(300);
    if (hit) { currentServer = hit.server; lanUrl = hit.lanUrl || lanUrl; }
    else chrome.storage.local.set({ lanServer: "", lanUrl: "" }).catch(() => {});
  }
  await popupConnect();
})();
refreshState();
