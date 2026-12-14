// ─── 局域网传输 · Native Host ─────────────────────────────────────────────
// Chrome 通过 Native Messaging 拉起本进程（插件即 PC 端，不依赖外部服务端）。
// 本机监听 http://0.0.0.0:PORT，提供和 Python 版完全相同的协议：
//   - WS /ws        双向消息（文本/presence/history）
//   - POST /upload  上传文件（multipart）
//   - GET  /files/* 下载文件
//   - GET  /qr      二维码图片
//   - GET  /api/status
//   - POST /clear   清空历史
//   - GET  /        手机端网页（内嵌与 Python 版一致）
// 并通过 stdout 的 Native Messaging 帧（4 字节小端长度 + JSON）
// 把「服务已启动 / 地址 / 状态变化」通知插件后台。
//
// 运行方式：通常由 Chrome 的 chrome.runtime.connectNative("lan_transfer")
// 自动拉起。也可以直接 `node host.js --port 8765` 独立调试。
//
// 依赖：仅 Node 内置模块（http / ws 用纯 JS 实现，qrcode / multipart 自行实现）。

"use strict";

const http = require("http");
const fs = require("fs");
const path = require("path");
const os = require("os");
const net = require("net");
const crypto = require("crypto");

// ─── 参数 ────────────────────────────────────────────────────────────────
function parseArgs() {
  const a = process.argv.slice(2);
  let port = 8765;
  for (let i = 0; i < a.length; i++) {
    if (a[i] === "--port" && a[i + 1]) port = parseInt(a[++i], 10);
  }
  return { port };
}
const { port: BASE_PORT } = parseArgs();
let PORT = BASE_PORT;

// ─── 路径 ────────────────────────────────────────────────────────────────
const BASE_DIR = path.dirname(__filename);
const UPLOAD_DIR = path.join(BASE_DIR, "uploads");
const DATA_DIR = path.join(BASE_DIR, "data");
const HISTORY_FILE = path.join(DATA_DIR, "history.json");
fs.mkdirSync(UPLOAD_DIR, { recursive: true });
fs.mkdirSync(DATA_DIR, { recursive: true });

const MAX_FILE_SIZE = 100 * 1024 * 1024;
const MAX_TEXT_LEN = 5000;
const MAX_HISTORY = 500;

// ─── 访问口令（2.0）──────────────────────────────────────────────────────
// 服务监听 0.0.0.0：1.x 时代同一个 WiFi 下任何人敲开 8765 就能读聊天记录、
// 下载 uploads/ 里的文件，2.0 的屏幕共享更等于把桌面直播出去。这里给局域网侧
// 加一道口令 —— 扫码链接里带 ?k=<token>，页面收下后落 cookie，随后 /ws、
// /upload、/files/* 自动携带，日常仍然零摩擦。
//
// 本机（回环）请求放行：插件自己的页面和 Service Worker 都在本机，而 native
// messaging 在常驻模式下连不到「正在服务」的那个进程，让插件去取 token 会绕成
// 死结。回环上额外的护栏是 Origin：网页发起的 fetch 一定带 http(s):// 源，拒掉；
// 扩展页面（chrome-extension://）与无 Origin 的本机请求放行。
const TOKEN_FILE = path.join(DATA_DIR, "token");

function readTokenFile() {
  try {
    const t = fs.readFileSync(TOKEN_FILE, "utf8").trim();
    if (/^[a-f0-9]{32}$/.test(t)) return t;
  } catch {}
  return "";
}
function writeTokenFile(t) {
  try { fs.writeFileSync(TOKEN_FILE, t, { mode: 0o600 }); } catch {}
  return t;
}
let TOKEN = readTokenFile() || writeTokenFile(crypto.randomBytes(16).toString("hex"));

function rotateToken() {
  const t = crypto.randomBytes(16).toString("hex");
  TOKEN = writeTokenFile(t);
  return TOKEN;
}
function cookieToken(req) {
  const m = (req.headers.cookie || "").match(/(?:^|;\s*)lt=([a-f0-9]{32})/);
  return m ? m[1] : "";
}
function reqToken(req, u) {
  return (u && u.searchParams.get("k")) || req.headers["x-lan-token"] || cookieToken(req) || "";
}
function isLoopback(req) {
  const a = req.socket.remoteAddress || "";
  return a === "::1" || a === "127.0.0.1" || a === "::ffff:127.0.0.1";
}
function isLocalTrusted(req) {
  if (!isLoopback(req)) return false;
  const o = req.headers.origin || "";
  return !o || o.startsWith("chrome-extension://");
}
function authorized(req, u) {
  if (reqToken(req, u) === TOKEN) return true;
  return isLocalTrusted(req);
}
const SET_TOKEN_COOKIE = () => `lt=${TOKEN}; Path=/; Max-Age=31536000; SameSite=Lax; HttpOnly`;

const denyHtml = () => `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>需要访问口令</title>
<style>
  :root{color-scheme:light}
  body{margin:0;min-height:100vh;display:grid;place-items:center;padding:28px;
       background:#f2ebdc;color:#1c1913;
       font:16px/1.75 -apple-system,"PingFang SC",system-ui,sans-serif}
  .box{max-width:30em}
  h1{margin:0 0 12px;font:600 19px/1.4 "Songti SC","Source Han Serif SC",serif}
  .rule{height:1px;background:#d2c6ac;margin:14px 0 18px}
  p{margin:0 0 10px;color:#443c2f}
  b{color:#b03a2a}
  code{font:13px/1.6 ui-monospace,Menlo,monospace;background:#e8dfca;padding:1px 5px;border-radius:2px}
</style></head><body><div class="box">
<h1>这个地址需要一个访问口令</h1>
<div class="rule"></div>
<p>Paperwire 的服务只接受<b>扫码带来</b>的链接。请在电脑上点开插件，按「扫码」，
用手机相机扫一次即可。</p>
<p>如果你是从收藏夹直接打开这个地址，口令已经失效——重新扫一次就好。</p>
<p style="color:#6b6150;font-size:13.5px">服务地址：<code>${lanUrl(PORT)}</code></p>
</div></body></html>`;

// ─── 工具 ────────────────────────────────────────────────────────────────
function getLocalIp() {
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const netInfo of nets[name]) {
      if (netInfo.family === "IPv4" && !netInfo.internal) return netInfo.address;
    }
  }
  return "127.0.0.1";
}
function prettySize(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}
function deviceName(ua) {
  const low = (ua || "").toLowerCase();
  if (low.includes("iphone") || low.includes("ipad")) return "iPhone";
  if (low.includes("android")) return "Android";
  if (low.includes("windows")) return "Windows PC";
  if (low.includes("macintosh") || low.includes("mac os")) return "Mac";
  if (low.includes("linux")) return "Linux";
  return "设备";
}
function isMobile(ua) {
  const low = (ua || "").toLowerCase();
  return low.includes("iphone") || low.includes("ipad") || low.includes("android") || low.includes("mobile") || low.includes("ipod");
}
// 同一台机器可能同时开着弹窗、侧栏、全屏窗口，甚至手机上开两个标签页 ——
// 它们是同一个"设备"的多条连接，不能各算一台。用「来源地址 + 是否移动端」做身份。
function deviceKey(remoteAddress, mobile) {
  let ip = (remoteAddress || "").replace(/^::ffff:/, "");
  if (ip === "::1") ip = "127.0.0.1"; // 同一条回环，IPv4/IPv6 别算成两台
  // 本机有两条路可走：插件探测走 127.0.0.1，有时又按缓存的 lanUrl 走 192.168.x.x。
  // 两条来源地址不同，同一台机器就在设备列表里变成两台（都是「Mac」）。
  // 把本机地址统一归一成 self。
  if (ip === "127.0.0.1" || ip === getLocalIp()) ip = "self";
  return `${mobile ? "m" : "p"}:${ip}`;
}
function nowTs() { return Date.now() / 1000; }
function genId(n = 8) {
  const c = "0123456789abcdef";
  let s = "";
  for (let i = 0; i < n; i++) s += c[Math.floor(Math.random() * c.length)];
  return s;
}
function lanUrl(port) { return `http://${getLocalIp()}:${port}/`; }

// ─── 历史存储 ──────────────────────────────────────────────────────────
class HistoryStore {
  constructor() { this.items = []; this.load(); }
  load() {
    try {
      if (fs.existsSync(HISTORY_FILE)) {
        const data = JSON.parse(fs.readFileSync(HISTORY_FILE, "utf8"));
        this.items = Array.isArray(data) ? data.slice(-MAX_HISTORY) : [];
      }
    } catch {}
  }
  save() { try { fs.writeFileSync(HISTORY_FILE, JSON.stringify(this.items, null, 1), "utf8"); } catch {} }
  add(msg) { this.items.push(msg); if (this.items.length > MAX_HISTORY) this.items.shift(); this.save(); }
  all() { return this.items.slice(); }
  clear() { this.items = []; this.save(); }
  get length() { return this.items.length; }
}
const history = new HistoryStore();

// ─── 连接管理 ──────────────────────────────────────────────────────────
const wsClients = new Set();
// 轻量访问日志：插件"点了没反应"这类问题，光看服务是否活着判断不了，
// 需要知道那一刻究竟有没有界面连上来。只记连接建立/断开，不记内容。
const ACCESS_LOG = path.join(DATA_DIR, "access.log");
function accessLog(msg) {
  try {
    if (fs.existsSync(ACCESS_LOG) && fs.statSync(ACCESS_LOG).size > 128 * 1024) fs.unlinkSync(ACCESS_LOG);
    const d = new Date(), p2 = (n) => String(n).padStart(2, "0");
    const ts = `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`;
    fs.appendFileSync(ACCESS_LOG, `[${ts}] ${msg}\n`);
  } catch {}
}
// 一台设备可能有多个页面连着（弹窗 + 全屏 + 侧栏）。按设备聚合，
// 设备列表里只出现一次；id/名字/是否移动端在设备内共享。
// pages 记录当前有几条页面连接，最后一个断开才算设备离开。
// 断开后先留 60 秒（LEAVE_GRACE_MS）：关掉插件面板再打开是常态，
// 每次都在聊天里刷一条「加入/离开」既吵，也会让设备 id 一直变。
const LEAVE_GRACE_MS = Number(process.env.LANTANSFER_LEAVE_GRACE_MS || 60_000);
const deviceRegistry = new Map(); // deviceKey -> { id, name, mobile, pages, _leaveTimer }
function devicesList() {
  return [...deviceRegistry.values()]
    .filter((d) => d.pages > 0)
    .map((d) => ({ id: d.id, name: d.name, mobile: d.mobile }));
}
function broadcast(obj, exclude) {
  const text = JSON.stringify(obj);
  for (const ws of wsClients) {
    if (ws === exclude) continue;
    wsSend(ws, text);
  }
}
function wsSend(ws, data) {
  if (ws.readyState !== 1) return;
  try {
    ws._socket.write(encodeFrame(typeof data === "string" ? Buffer.from(data, "utf8") : data));
  } catch {}
}

// ─── WebSocket 协议（纯 JS 零依赖实现）────────────────────────────────
const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
function acceptKey(key) {
  return crypto.createHash("sha1").update(key + WS_GUID).digest("base64");
}
function encodeFrame(payload) {
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  header[0] = 0x81; // FIN + text
  return Buffer.concat([header, payload]);
}
function encodeClose() {
  return Buffer.from([0x88, 0x00]);
}
function decodeFrames(buffer) {
  // 返回 [{fin, opcode, payload}], 剩余未解析 Buffer
  const frames = [];
  let buf = buffer;
  while (true) {
    if (buf.length < 2) break;
    const b0 = buf[0], b1 = buf[1];
    const fin = (b0 & 0x80) !== 0;
    const opcode = b0 & 0x0f;
    const masked = (b1 & 0x80) !== 0;
    let len = b1 & 0x7f;
    let offset = 2;
    if (len === 126) {
      if (buf.length < 4) break;
      len = buf.readUInt16BE(2);
      offset = 4;
    } else if (len === 127) {
      if (buf.length < 10) break;
      len = Number(buf.readBigUInt64BE(2));
      offset = 10;
    }
    let maskKey = null;
    if (masked) {
      if (buf.length < offset + 4) break;
      maskKey = buf.slice(offset, offset + 4);
      offset += 4;
    }
    if (buf.length < offset + len) break;
    let payload = buf.slice(offset, offset + len);
    buf = buf.slice(offset + len);
    if (masked) {
      const unmasked = Buffer.alloc(payload.length);
      for (let i = 0; i < payload.length; i++) unmasked[i] = payload[i] ^ maskKey[i % 4];
      payload = unmasked;
    }
    frames.push({ fin, opcode, payload });
  }
  return { frames, rest: buf };
}

// ─── Native Messaging 桥 ───────────────────────────────────────────────
// 只有「stdin 是一条管道」（Chrome 用 pipe 调起）时才启用；
// 用 isFIFO 判断而不是 !isTTY —— launchd / nohup 下 stdin 是 /dev/null（字符设备，
// 不是 TTY 但不是管道），否则常驻模式下会误以为自己在跟 Chrome 说话、并因 stdin
// 立即 EOF 而自杀。独立调试时走 stderr 日志、stdout 保持干净。
function detectNativeHost() {
  if (process.env.CHROME_NATIVE_HOST === "0") return false;
  try {
    const fd = fs.fstatSync(0);
    return fd.isFIFO() || fd.isSocket();
  } catch {
    return false;
  }
}
const IS_NATIVE_HOST = detectNativeHost();
let nativeBuffer = Buffer.alloc(0);
// Chrome 关掉管道后继续往 stdout 写会触发 EPIPE。这是异步 'error' 事件，
// try/catch 抓不到，会直接把整个进程崩掉（现象：服务刚被拉起就消失）。
// 用一个标志位彻底关掉这条通道，服务本体继续跑。
let chromeBroken = false;
process.stdout.on("error", () => { chromeBroken = true; });
function sendToChrome(obj) {
  if (!IS_NATIVE_HOST || chromeBroken) return;
  const json = Buffer.from(JSON.stringify(obj), "utf8");
  const header = Buffer.alloc(4);
  header.writeUInt32LE(json.length, 0);
  try { process.stdout.write(Buffer.concat([header, json])); } catch { chromeBroken = true; }
}
process.stdin.on("data", (chunk) => {
  nativeBuffer = Buffer.concat([nativeBuffer, chunk]);
  while (true) {
    if (nativeBuffer.length < 4) break;
    const len = nativeBuffer.readUInt32LE(0);
    if (nativeBuffer.length < 4 + len) break;
    const msg = nativeBuffer.slice(4, 4 + len);
    nativeBuffer = nativeBuffer.slice(4 + len);
    try { handleNativeMessage(JSON.parse(msg.toString("utf8"))); } catch {}
  }
});
// Chrome 关掉管道不必然意味着"用户不要这个服务了"：
// MV3 的 Service Worker 空闲 30 秒就会被回收，回收时 Chrome 会断开 Native Messaging
// 端口 —— 但插件界面还开着、用户还在用。以前这里立刻 exit(0)，
// 服务就被自身的"清理逻辑"反复杀掉（日志里 01:01:20 连着两次 launch→退出 就是这个）。
// 现在改成宽限期：期间只要有界面连上 WS 就继续服务，确实没人用了才释放端口。
const GRACE_MS = Number(process.env.LANTANSFER_GRACE_MS || 90_000);
let graceTimer = null;
let chromeGone = false;
// 排一次"无人使用就退出"的检查。所有可能让 wsClients 归零的地方都要调它，
// 否则会出现「界面关掉后服务一直留着」的另一种极端。
function scheduleExit() {
  if (!IS_NATIVE_HOST || !chromeGone) return;
  if (wsClients.size > 0 || graceTimer) return;
  graceTimer = setTimeout(() => {
    graceTimer = null;
    if (wsClients.size > 0) return; // 宽限期内又连上了，继续跑
    console.error(`  Native Host: 宽限期结束，无人使用，退出并释放端口 ${PORT}`);
    process.exit(0);
  }, GRACE_MS);
  graceTimer.unref?.();
}
function shutdownFromChrome(reason) {
  if (!IS_NATIVE_HOST || chromeGone) return;
  chromeGone = true;
  if (wsClients.size > 0) {
    // SW 被回收，但界面还在用 → 服务留着，等界面断开后再排退出
    console.error(`  Native Host: Chrome 断开（${reason}），但仍有 ${wsClients.size} 个界面在用，继续服务`);
    return;
  }
  console.error(`  Native Host: Chrome 断开（${reason}），${GRACE_MS / 1000}s 内无界面连接则退出`);
  scheduleExit();
}
process.stdin.on("end", () => shutdownFromChrome("stdin close"));
process.stdin.on("close", () => shutdownFromChrome("stdin close"));
process.stdin.on("error", () => shutdownFromChrome("stdin error"));
function handleNativeMessage(data) {
  if (data.type === "ping") {
    sendToChrome({ type: "pong", ts: nowTs(), lanUrl: lanUrl(PORT), port: PORT, devices: devicesList(), messages: history.length });
  } else if (data.type === "clear") {
    history.clear();
    broadcast({ type: "cleared" });
    sendToChrome({ type: "cleared" });
  }
}

// ─── 页面（与 Python 版一致）───────────────────────────────────────────
function loadPageHtml() {
  const p = path.join(BASE_DIR, "page.html");
  if (fs.existsSync(p)) return fs.readFileSync(p, "utf8");
  return `<!doctype html><meta charset=utf-8><title>局域网传输</title><h1>局域网传输</h1><p>Native Host 模式已启动，请在插件面板操作。</p>`;
}
const PAGE_HTML = loadPageHtml();

// ─── QR 生成（byte 模式，纠错 M，版本自适应）────────────────────────────
// 基于 QR 规范 (ISO/IEC 18004) 的正确实现。PNG 编码用 Node 内置 zlib。
const { deflateSync } = require("zlib");

function generateQrPng(url) {
  try {
    return buildQrPng(url);
  } catch {
    return Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=", "base64");
  }
}

const GF_EXP = new Array(512).fill(0), GF_LOG = new Array(256).fill(0);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x; GF_LOG[x] = i;
    x <<= 1; if (x & 0x100) x ^= 0x11D;
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255];
})();
const gfMul = (a, b) => (!a || !b) ? 0 : GF_EXP[GF_LOG[a] + GF_LOG[b]];

// Reed-Solomon 余式（n 个 ECC 码字）
function rsRemainder(data, n) {
  const gen = [1];
  for (let i = 0; i < n; i++) {
    const ng = new Array(gen.length + 1).fill(0);
    for (let j = 0; j < gen.length; j++) {
      ng[j] ^= gfMul(gen[j], GF_EXP[i]); // gfPow(2, i) = GF_EXP[i]
      ng[j + 1] ^= gen[j];
    }
    for (let j = 0; j < ng.length; j++) gen[j] = ng[j];
  }
  const rem = new Array(n).fill(0);
  for (const b of data) {
    const factor = b ^ rem.shift();
    rem.push(0);
    for (let i = 0; i < n; i++) rem[i] ^= gfMul(gen[i + 1], factor);
  }
  return rem;
}

// ECC 码字数表（纠错级别 M），index = version
const ECC_PER_BLOCK_M = [0, 10, 16, 26, 18, 24, 16, 18, 18, 26, 24, 18, 22, 22, 26, 30, 22, 22, 24, 24, 24];
const DATA_CODEWORDS_M = [0, 16, 28, 44, 64, 86, 108, 124, 154, 182, 216, 254, 290, 334, 365, 415, 453, 485, 485, 485, 485];
const CAL_EC = [0, 10, 16, 26, 18, 24, 16, 18, 18, 26, 24, 18, 22, 22, 26, 30, 22, 22, 24, 24, 24];

function encodeDataBits(dataBytes, version) {
  const bits = [];
  const push = (val, n) => { for (let i = n - 1; i >= 0; i--) bits.push((val >> i) & 1); };
  push(0b0100, 4); // byte mode
  push(dataBytes.length, version <= 9 ? 8 : 16);
  for (const b of dataBytes) push(b, 8);
  const capBits = DATA_CODEWORDS_M[version] * 8;
  const term = Math.min(4, capBits - bits.length);
  for (let i = 0; i < term; i++) bits.push(0);
  while (bits.length % 8) bits.push(0);
  const pad = [0xEC, 0x11];
  let pi = 0;
  while (bits.length < capBits) { push(pad[pi++ % 2], 8); }
  const codewords = [];
  for (let i = 0; i < bits.length; i += 8) {
    let b = 0; for (let j = 0; j < 8; j++) b = (b << 1) | bits[i + j];
    codewords.push(b);
  }
  return codewords;
}

function qrEncode(text) {
  const dataBytes = Buffer.from(text, "utf8");
  let version = 1;
  for (let v = 1; v <= 20; v++) {
    const lenBits = v <= 9 ? 8 : 16;
    const need = 4 + lenBits + dataBytes.length * 8;
    if (need + 4 <= DATA_CODEWORDS_M[v] * 8) { version = v; break; }
    if (v === 20) throw new Error("data too long");
  }
  const size = 17 + version * 4;
  const modules = Array.from({ length: size }, () => Array(size).fill(null));
  const set = (x, y, v) => { if (x >= 0 && x < size && y >= 0 && y < size) modules[y][x] = v; };

  // ── 功能图形 ──────────────────────────────────────────────────────
  const finder = (cx, cy) => {
    for (let dy = 0; dy < 7; dy++) for (let dx = 0; dx < 7; dx++) {
      const d = Math.max(Math.abs(dx - 3), Math.abs(dy - 3));
      modules[cy + dy][cx + dx] = (d !== 2);
    }
    // 分隔带（白）
    for (let i = 0; i < 8; i++) {
      set(cx - 1 + i, cy - 1, false); set(cx - 1, cy - 1 + i, false);
      set(cx + 7, cy - 1 + i, false); set(cx - 1 + i, cy + 7, false);
    }
  };
  finder(0, 0); finder(size - 7, 0); finder(0, size - 7);
  for (let i = 8; i < size - 8; i++) {
    const v = i % 2 === 0;
    modules[6][i] = v; modules[i][6] = v;
  }
  // 对齐图形
  const aligns = {
    2:[6,18],3:[6,22],4:[6,26],5:[6,30],6:[6,34],7:[6,22,38],8:[6,24,42],9:[6,26,46],10:[6,28,50],
    11:[6,30,54],12:[6,32,58],13:[6,34,62],14:[6,26,46,66],15:[6,26,48,70],16:[6,26,50,74],17:[6,30,54,78],18:[6,30,56,86],19:[6,30,58,86],20:[6,34,62,90]
  }[version] || [];
  for (const y of aligns) for (const x of aligns) {
    if ((x === 6 && y === 6) || (x === 6 && y === size - 7) || (x === size - 7 && y === 6)) continue;
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
      set(x + dx, y + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
    }
  }
  // 预留 format 区（先标记非 null）
  for (let i = 0; i <= 8; i++) { if (modules[8][i] === null) modules[8][i] = false; if (modules[i][8] === null) modules[i][8] = false; }
  for (let i = 0; i < 8; i++) { if (modules[8][size - 1 - i] === null) modules[8][size - 1 - i] = false; if (modules[size - 1 - i][8] === null) modules[size - 1 - i][8] = false; }
  // 预留 version 区（>=7）
  if (version >= 7) {
    for (let i = 0; i < 6; i++) for (let j = 0; j < 3; j++) {
      set(size - 11 + j, i, false); set(i, size - 11 + j, false);
    }
  }

  // ── 数据 ──────────────────────────────────────────────────────────
  const dataCw = encodeDataBits(dataBytes, version);
  const ecc = rsRemainder(dataCw, ECC_PER_BLOCK_M[version]);
  const all = dataCw.concat(ecc);
  let bitIdx = 0;
  let upward = true;
  for (let col = size - 1; col > 0; col -= 2) {
    if (col === 6) col--;
    for (let i = 0; i < size; i++) {
      const row = upward ? size - 1 - i : i;
      for (const c of [col, col - 1]) {
        if (modules[row][c] !== null) continue;
        const bit = bitIdx < all.length * 8 ? ((all[bitIdx >> 3] >> (7 - (bitIdx & 7))) & 1) : 0;
        modules[row][c] = !!bit;
        bitIdx++;
      }
    }
    upward = !upward;
  }

  // ── mask 0（优化选择可后续扩展，固定 mask 0 即可扫码）──────────────
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    // 只对数据区（非功能区）翻转；用调用前 null 的地方判断
    // 功能区在放置数据时已标记非 null 但包含功能格 —— 这里按"是否在功能区"判断
    if (!isFunctionCell(x, y, size, version)) {
      if ((x + y) % 2 === 0) modules[y][x] = !modules[y][x];
    }
  }

  // ── format info（M + mask 0）────────────────────────────────────
  // BCH(15,5): data5 = EC(00) + mask(000) = 0 -> format = 101010000010010
  drawFormatInfo(modules, size, version);

  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) if (modules[y][x] === null) modules[y][x] = false;
  return modules;
}

function isFunctionCell(x, y, size, version) {
  // 判定是否为功能图形区（用于 mask 跳过）
  // finder + separator: 左上 8x8(+1), 右上, 左下
  if (x < 8 && y < 8) return true;
  if (x >= size - 8 && y < 8) return true;
  if (x < 8 && y >= size - 8) return true;
  if (x === 6 || y === 6) return true;
  if ((x === 8 && y < 9) || (y === 8 && x < 9)) return true;
  if ((y === 8 && x >= size - 8) || (x === 8 && y >= size - 8)) return true;
  if (version >= 7) {
    if (x >= size - 11 && y < 6) return true;
    if (y >= size - 11 && x < 6) return true;
  }
  return false;
}

function drawFormatInfo(m, size, version) {
  const bits = 0b101010000010010; // M + mask 0
  const getBit = (i) => ((bits >> i) & 1) === 1;
  const pos = [[8,0],[8,1],[8,2],[8,3],[8,4],[8,5],[8,7],[8,8],[7,8],[5,8],[4,8],[3,8],[2,8],[1,8],[0,8]];
  for (let i = 0; i < 15; i++) {
    const [x, y] = pos[i];
    m[y][x] = getBit(14 - i);
  }
  for (let i = 0; i < 8; i++) m[8][size - 1 - i] = getBit(14 - i);
  for (let i = 8; i < 15; i++) m[size - 15 + i][8] = getBit(14 - i);
  m[size - 8][8] = true; // dark module: (x=8, y=size-8)
  if (version >= 7) {
    // version info (18 bits): BCH(18,6) of version
    const vbits = versionInfoBits(version);
    for (let i = 0; i < 18; i++) {
      const v = ((vbits >> i) & 1) === 1;
      const a = 6; // size-11 offset calc below
      m[size - 11 + (i % 3)][(i / 3) | 0] = v;
      m[(i / 3) | 0][size - 11 + (i % 3)] = v;
    }
  }
}
function versionInfoBits(version) {
  const gen = 0b1111100100101; // 0x1F25
  let v = version << 12;
  for (let i = 17; i >= 12; i--) {
    if ((v >> i) & 1) v ^= gen << (i - 12);
  }
  return (version << 12) | v;
}

// ── PNG 编码（zlib deflate）───────────────────────────────────────────
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}
function encodePng(rgb, w, h) {
  const stride = w * 3 + 1;
  const rawData = Buffer.alloc(stride * h);
  for (let y = 0; y < h; y++) {
    rawData[y * stride] = 0;
    rgb.copy(rawData, y * stride + 1, y * w * 3, (y + 1) * w * 3);
  }
  const comp = deflateSync(rawData, { level: 9 });
  function chunk(type, data) {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const typeBuf = Buffer.from(type, "ascii");
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])) >>> 0);
    return Buffer.concat([len, typeBuf, data, crc]);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", comp),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}
function buildQrPng(url) {
  const modules = qrEncode(url);
  const n = modules.length;
  const scale = Math.max(1, Math.floor(220 / (n + 8)));
  const pngSize = (n + 8) * scale;
  const rgb = Buffer.alloc(pngSize * pngSize * 3, 255);
  const quiet = 4;
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      if (!modules[y][x]) continue;
      const px = (x + quiet) * scale, py = (y + quiet) * scale;
      for (let dy = 0; dy < scale; dy++) for (let dx = 0; dx < scale; dx++) {
        const idx = ((py + dy) * pngSize + (px + dx)) * 3;
        rgb[idx] = rgb[idx + 1] = rgb[idx + 2] = 0;
      }
    }
  }
  return encodePng(rgb, pngSize, pngSize);
}


// ─── 屏幕共享（2.0）────────────────────────────────────────────────────
// 信令走这条 WS，媒体走 WebRTC 直连（同一个局域网里 host candidate 就够，
// 不需要 STUN/TURN）。服务端只做三件事：单路仲裁（同一时刻只有一个共享者）、
// 把 offer/answer/ice 定向转发给对端、在起停时广播状态。
// 它不解析 SDP、不经手媒体，也不把共享状态写进历史（"三小时前有人共享过"
// 对重放毫无意义）。
const MAX_RTC_BYTES = 64 * 1024;
let shareState = null; // { id, sharerId, sharerName, since, sharerWs }

function sharePublic() {
  if (!shareState) return null;
  const { id, sharerId, sharerName, since } = shareState;
  return { id, sharerId, sharerName, since };
}
function relayToDevice(devId, obj, exclude) {
  const text = JSON.stringify(obj);
  for (const c of wsClients) {
    if (c === exclude || c._id !== devId) continue;
    wsSend(c, text);
  }
}
function stopShare(reason) {
  if (!shareState) return;
  const s = sharePublic();
  shareState = null;
  broadcast({ type: "share", action: "stop", share: s, reason });
  sendToChrome({ type: "share", action: "stop", share: s, reason });
  accessLog(`share stop: ${s.sharerName} (${reason})`);
}
function handleShareMsg(ws, data) {
  if (data.type === "share:start") {
    // 单路：别人正在共享就明确拒绝，不做"顶掉"（那在投屏场景里等于事故）
    if (shareState && shareState.sharerId !== ws._id) {
      wsSend(ws, JSON.stringify({ type: "share:reject", reason: "busy", sharerName: shareState.sharerName }));
      return;
    }
    if (!shareState) {
      shareState = { id: genId(6), sharerId: ws._id, sharerName: ws._name, since: nowTs(), sharerWs: ws };
      accessLog(`share start: ${ws._name}`);
      broadcast({ type: "share", action: "start", share: sharePublic() });
      sendToChrome({ type: "share", action: "start", share: sharePublic() });
    } else {
      // 同一设备的另一个页面接手（例如关了共享页又重开）：把归属挪到这条新连接上
      shareState.sharerWs = ws;
      shareState.sharerName = ws._name;
    }
    wsSend(ws, JSON.stringify({ type: "share:ok", share: sharePublic() }));
  } else if (data.type === "share:stop") {
    if (shareState && (shareState.sharerWs === ws || shareState.sharerId === ws._id)) stopShare("manual");
  }
}
const RTC_TYPES = new Set(["rtc:offer", "rtc:answer", "rtc:ice", "rtc:bye"]);
function handleRtcMsg(ws, data, bytes) {
  if (bytes > MAX_RTC_BYTES || !shareState) return;
  if (data.type === "rtc:want") {
    // 观看者说"我要看"：转给共享者，由它发 offer（谁发 offer 谁持有媒体）
    relayToDevice(shareState.sharerId, { type: "rtc:want", from: ws._id, fromName: ws._name }, ws);
    return;
  }
  if (!RTC_TYPES.has(data.type)) return;
  const to = String(data.to || "");
  if (!to) return;
  const fromSharer = ws === shareState.sharerWs;
  // 只允许「共享者 ↔ 观看者」这一对之间转发，避免把服务端当任意消息中转站
  if (!fromSharer && to !== shareState.sharerId) return;
  const out = { type: data.type, from: ws._id, to };
  // 注意：JSON.stringify(RTCSessionDescription) 出来的是 {type,sdp} 对象，不是字符串。
  // 早先只认 string，导致 offer/answer 的 SDP 在服务端被整段丢掉，手机永远停在黑屏。
  if (typeof data.sdp === "string") out.sdp = { type: data.type === "rtc:answer" ? "answer" : "offer", sdp: data.sdp };
  else if (data.sdp && typeof data.sdp === "object" && typeof data.sdp.sdp === "string") {
    out.sdp = { type: data.sdp.type === "answer" ? "answer" : "offer", sdp: data.sdp.sdp };
  }
  // ICE 候选同理：候选本身是对象，只挑标准字段转发
  if (typeof data.c === "string") out.c = { candidate: data.c };
  else if (data.c && typeof data.c === "object" && typeof data.c.candidate === "string") {
    out.c = { candidate: data.c.candidate };
    if (typeof data.c.sdpMid === "string") out.c.sdpMid = data.c.sdpMid;
    if (typeof data.c.sdpMLineIndex === "number") out.c.sdpMLineIndex = data.c.sdpMLineIndex;
    if (typeof data.c.usernameFragment === "string") out.c.usernameFragment = data.c.usernameFragment;
  }
  if ((data.type === "rtc:offer" || data.type === "rtc:answer") && !out.sdp) return;
  if (data.type === "rtc:ice" && !out.c) return;
  relayToDevice(to, out, ws);
}

// 标记（观看端在画面上圈重点，同步给共享者）：坐标一律归一化到 0..1，
// 服务端只做范围裁剪 + 限流 + 定向转发，不存任何笔画。
const MAX_INK_BYTES = 8 * 1024;
function handleInkMsg(ws, data, bytes) {
  if (bytes > MAX_INK_BYTES || !shareState || !shareState.sharerWs) return;
  if (ws === shareState.sharerWs) return; // 只接受观看端画的
  const now = Date.now();
  const rl = ws._inkRate || (ws._inkRate = { t: now, n: 0 });
  if (now - rl.t > 1000) { rl.t = now; rl.n = 0; }
  if (++rl.n > 80) return; // 每秒最多 80 条，正常手写远低于此
  const to = shareState.sharerWs;
  if (data.type === "ink:clear") { wsSend(to, JSON.stringify({ type: "ink:clear", from: ws._id })); return; }
  if (data.type === "ink:undo") {
    wsSend(to, JSON.stringify({ type: "ink:undo", from: ws._id, sid: String(data.sid || "").slice(0, 24) }));
    return;
  }
  if (data.type !== "ink:stroke") return;
  const pts = [];
  if (Array.isArray(data.pts)) {
    for (const p of data.pts.slice(0, 64)) {
      if (!Array.isArray(p) || p.length < 2) continue;
      const x = Number(p[0]), y = Number(p[1]);
      if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
      pts.push([Math.min(1, Math.max(0, x)), Math.min(1, Math.max(0, y))]);
    }
  }
  if (!pts.length) return;
  const color = /^#[0-9a-f]{6}$/i.test(String(data.color || "")) ? data.color : "#e8443a";
  const w = Math.min(0.02, Math.max(0.002, Number(data.w) || 0.005));
  wsSend(to, JSON.stringify({
    type: "ink:stroke", from: ws._id, sid: String(data.sid || "").slice(0, 24), pts, color, w,
  }));
}

// ─── HTTP ───────────────────────────────────────────────────────────────
function mimeOf(name) {
  const ext = path.extname(name).toLowerCase();
  const map = { ".jpg":"image/jpeg",".jpeg":"image/jpeg",".png":"image/png",".gif":"image/gif",".webp":"image/webp",".svg":"image/svg+xml",".pdf":"application/pdf",".txt":"text/plain",".json":"application/json",".html":"text/html",".zip":"application/zip",".mp4":"video/mp4",".mp3":"audio/mpeg",".wav":"audio/wav",".heic":"image/heic",".heif":"image/heif",".bmp":"image/bmp" };
  return map[ext] || "application/octet-stream";
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  const pathname = u.pathname;
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "*");
  res.setHeader("Access-Control-Allow-Headers", "*");
  if (req.method === "OPTIONS") { res.writeHead(204); return res.end(); }

  // 口令闸门：局域网来的请求必须带 token；本机扩展页面与无 Origin 的本机请求放行。
  if (!authorized(req, u)) {
    if (pathname === "/" && req.method === "GET") {
      res.writeHead(403, { "Content-Type": "text/html; charset=utf-8" });
      return res.end(denyHtml());
    }
    // 探活仍要能"看见有服务"，但不给任何内容 —— 否则端口扫描就能读出设备与消息数。
    if (pathname === "/api/status") {
      res.writeHead(401, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ app: "lan-transfer", needToken: true }));
    }
    res.writeHead(401, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ error: "need token" }));
  }

  if (pathname === "/" && req.method === "GET") {
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Set-Cookie": SET_TOKEN_COOKIE(),
      "Cache-Control": "no-store",
    });
    return res.end(PAGE_HTML);
  }
  if (pathname === "/api/status" && req.method === "GET") {
    res.writeHead(200, { "Content-Type": "application/json" });
    // app 标记用于单实例判断：端口上占位的是不是同一份服务。
    // 注意：这里不返回本机目录。服务是监听 0.0.0.0 的，同一个 WiFi 下任何人都能
    // 请求 /api/status —— 把 /Users/xxx/... 暴露给整个局域网毫无必要。
    return res.end(JSON.stringify({
      app: "lan-transfer",
      ip: getLocalIp(),
      port: PORT,
      pid: process.pid,
      devices: devicesList(),
      messages: history.length,
    }));
  }
  if (pathname === "/clear" && req.method === "POST") {
    history.clear();
    broadcast({ type: "cleared" });
    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ ok: true }));
  }
  // 轮换口令：旧二维码立即作废，所有已连设备断开，需重新扫码。
  // 这是口令泄漏时唯一的自救手段，所以必须有一条能真正走到的路径 ——
  // 不能走 native messaging（常驻模式下消息到不了正在服务的进程），只走 HTTP。
  if (pathname === "/rotate" && req.method === "POST") {
    rotateToken();
    for (const client of [...wsClients]) {
      try { wsSend(client, JSON.stringify({ type: "tokenRotated" })); } catch {}
      try { client._socket.destroy(); } catch {}
      wsClients.delete(client);
    }
    accessLog("token rotated: 所有连接已断开");
    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ ok: true }));
  }
  if (pathname.startsWith("/files/") && req.method === "GET") {
    const name = path.basename(decodeURIComponent(pathname.slice("/files/".length)));
    const fp = path.join(UPLOAD_DIR, name);
    if (!fs.existsSync(fp)) { res.writeHead(404); return res.end("not found"); }
    res.writeHead(200, { "Content-Type": mimeOf(name) });
    return fs.createReadStream(fp).pipe(res);
  }
  if (pathname === "/qr" && req.method === "GET") {
    // 二维码就是口令的载体：只在服务端生成、固定拼上 ?k=，不再接受外部 url 参数
    // （旧版允许 ?url= 任意链接，等于给局域网开了个"帮你生成二维码"的免费接口）。
    const target = `${lanUrl(PORT)}?k=${TOKEN}`;
    try {
      const QRCode = require("qrcode");
      const png = await QRCode.toBuffer(target, { type: "png", width: 300, margin: 2, errorCorrectionLevel: "M" });
      res.writeHead(200, { "Content-Type": "image/png" });
      return res.end(png);
    } catch {
      // Fallback to PNG placeholder if qrcode lib missing
      res.writeHead(200, { "Content-Type": "image/png" });
      const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=", "base64");
      return res.end(png);
    }
  }
  if (pathname === "/upload" && req.method === "POST") {
    return handleUpload(req, res);
  }
  res.writeHead(404); res.end("not found");
});

// ─── multipart 解析（零依赖）────────────────────────────────────────────
function handleUpload(req, res) {
  const ct = req.headers["content-type"] || "";
  const m = ct.match(/boundary=(?:(?:"([^"]+)")|([^;]+))/);
  if (!m) { res.writeHead(400); return res.end("no boundary"); }
  const boundary = m[1] || m[2];
  const chunks = [];
  let total = 0;
  req.on("data", (c) => {
    total += c.length;
    if (total > MAX_FILE_SIZE + 1024 * 1024) { req.destroy(); }
    chunks.push(c);
  });
  req.on("end", () => {
    try {
      const body = Buffer.concat(chunks);
      const parts = splitByBoundary(body, boundary);
      let filePart = null;
      let senderNameField = "";
      let senderIdField = "";
      for (const part of parts) {
        const headersStr = part.headers.toString("utf8");
        const nameMatch = headersStr.match(/name="([^"]+)"/);
        const filenameMatch = headersStr.match(/filename="([^"]*)"/);
        const ctMatch = headersStr.match(/Content-Type:\s*([^\r\n]+)/i);
        if (filenameMatch && filenameMatch[1]) {
          filePart = { filename: filenameMatch[1], contentType: ctMatch ? ctMatch[1].trim() : "application/octet-stream", data: part.data };
        } else if (nameMatch && nameMatch[1] === "senderName") {
          senderNameField = part.data.toString("utf8").trim();
        } else if (nameMatch && nameMatch[1] === "senderId") {
          senderIdField = part.data.toString("utf8").trim();
        }
      }
      if (!filePart) { res.writeHead(400); return res.end("no file"); }
      if (filePart.data.length > MAX_FILE_SIZE) { res.writeHead(413); return res.end("file too large"); }
      const filename = path.basename(filePart.filename);
      const ext = path.extname(filename).toLowerCase();
      const stored = genId(8) + ext;
      const dest = path.join(UPLOAD_DIR, stored);
      fs.writeFileSync(dest, filePart.data);
      const isImage = (filePart.contentType || "").toLowerCase().startsWith("image/") || [".jpg",".jpeg",".png",".gif",".webp",".bmp",".svg",".heic",".heif"].includes(ext);
      // 发送者识别：优先用表单字段，其次用 User-Agent 匹配 WS 客户端，最后回退第一个
      let senderName = senderNameField || "", senderId = senderIdField || "";
      if (!senderName) {
        const ua = req.headers["user-agent"] || "";
        const guessed = deviceName(ua);
        for (const ws of wsClients) {
          if (ws._name === guessed) { senderName = ws._name; senderId = ws._id; break; }
        }
        if (!senderName) {
          for (const ws of wsClients) { senderName = ws._name; senderId = ws._id; break; }
        }
        if (!senderName) senderName = "设备";
      }
      if (!senderId) senderId = genId(6);
      const msg = { id: genId(8), kind: "file", isImage, filename, url: `/files/${stored}`, size: filePart.data.length, sizeText: prettySize(filePart.data.length), senderId, senderName, ts: nowTs() };
      history.add(msg);
      broadcast({ type: "msg", message: msg });
      sendToChrome({ type: "newMessage", message: msg });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, message: msg }));
    } catch (e) {
      res.writeHead(500); res.end(String(e));
    }
  });
}
function splitByBoundary(buf, boundary) {
  const sep = Buffer.from("--" + boundary);
  const parts = [];
  let start = 0;
  while (true) {
    const idx = buf.indexOf(sep, start);
    if (idx === -1) break;
    const afterSep = idx + sep.length;
    let partStart = afterSep;
    // 跳过 \r\n
    if (buf[partStart] === 13 && buf[partStart + 1] === 10) partStart += 2;
    else if (buf[partStart] === 10) partStart += 1;
    // 找下一个 boundary
    const nextIdx = buf.indexOf(sep, partStart);
    if (nextIdx === -1) break;
    let partEnd = nextIdx;
    // 去掉尾部 \r\n
    if (buf[partEnd - 2] === 13 && buf[partEnd - 1] === 10) partEnd -= 2;
    else if (buf[partEnd - 1] === 10) partEnd -= 1;
    const partBuf = buf.slice(partStart, partEnd);
    const headerEnd = partBuf.indexOf("\r\n\r\n");
    let headers, data;
    if (headerEnd !== -1) {
      headers = partBuf.slice(0, headerEnd);
      data = partBuf.slice(headerEnd + 4);
    } else {
      const he2 = partBuf.indexOf("\n\n");
      headers = partBuf.slice(0, he2);
      data = partBuf.slice(he2 + 2);
    }
    parts.push({ headers, data });
    start = nextIdx;
  }
  return parts;
}

// ─── 升级 WebSocket ──────────────────────────────────────────────────────
server.on("upgrade", (req, socket, head) => {
  const u = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  if (u.pathname !== "/ws") { socket.destroy(); return; }
  if (!authorized(req, u)) {
    socket.write("HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
    socket.destroy();
    return;
  }
  const key = req.headers["sec-websocket-key"];
  if (!key) { socket.destroy(); return; }
  const accept = acceptKey(key);
  socket.write(
    "HTTP/1.1 101 Switching Protocols\r\n" +
    "Upgrade: websocket\r\nConnection: Upgrade\r\n" +
    `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
  );
  // 同一台机器开多个页面时，复用同一个设备身份（selfId 一致，
  // 两边发的消息都会被认为是"我"发的，设备列表也只显示一台）
  const ua = req.headers["user-agent"] || "";
  const mobile = isMobile(ua);
  const devKey = deviceKey(req.socket.remoteAddress, mobile);
  let dev = deviceRegistry.get(devKey);
  const isFirstPage = !dev;
  if (!dev) {
    dev = { id: genId(6), name: deviceName(ua), mobile, pages: 0, _leaveTimer: null };
    deviceRegistry.set(devKey, dev);
  }
  // 上一轮"离开"还在宽限期里 → 撤掉，这次重连就当同一台设备继续用（不播报加入）
  if (dev._leaveTimer) { clearTimeout(dev._leaveTimer); dev._leaveTimer = null; }
  dev.pages += 1;

  // 创建伪 WS 对象
  const ws = {
    readyState: 1,
    _socket: socket,
    _buffer: Buffer.alloc(0),
    _id: dev.id,
    _name: dev.name,
    _mobile: dev.mobile,
    _devKey: devKey,
    _closed: false,
    _aliveAt: Date.now(),
  };
  wsClients.add(ws);
  // 有界面连上来了 → 之前因为 Chrome 断开而排的"退出"计划作废
  if (graceTimer) {
    clearTimeout(graceTimer); graceTimer = null;
    console.error("  Native Host: 界面重新连上，继续提供服务");
  }
  accessLog(`ws open ${ws._name}${ws._mobile ? " (mobile)" : ""} pages=${dev.pages}`);

  const host = req.headers.host || "";
  const port = host.includes(":") ? host.split(":").pop() : String(PORT);
  const url = `http://${getLocalIp()}:${port}/`;
  wsSend(ws, JSON.stringify({ type: "history", messages: history.all(), devices: devicesList(), selfId: ws._id, selfName: ws._name, isMobile: ws._mobile, lanUrl: url, share: sharePublic() }));
  // 只有这台设备的第一个页面才算"加入"；后续再开窗口不重复播报
  if (isFirstPage) {
    broadcast({ type: "presence", event: "join", device: { id: ws._id, name: ws._name, mobile: ws._mobile }, devices: devicesList() }, ws);
    sendToChrome({ type: "presence", event: "join", device: { id: ws._id, name: ws._name, mobile: ws._mobile }, devices: devicesList() });
  }

  socket.on("data", (chunk) => {
    ws._aliveAt = Date.now();
    ws._buffer = Buffer.concat([ws._buffer, chunk]);
    const { frames, rest } = decodeFrames(ws._buffer);
    ws._buffer = rest;
    for (const f of frames) {
      if (f.opcode === 0x8) { // close
        socket.write(encodeClose()); socket.end(); return;
      }
      if (f.opcode === 0x9) { // ping -> pong（必须回显 payload）
        const pong = Buffer.alloc(2 + f.payload.length);
        pong[0] = 0x8A; pong[1] = f.payload.length;
        f.payload.copy(pong, 2);
        try { socket.write(pong); } catch {}
        continue;
      }
      if (f.opcode === 0xA) { ws._aliveAt = Date.now(); continue; } // pong：心跳存活标记
      if (f.opcode === 0x1) { // text
        let data;
        try { data = JSON.parse(f.payload.toString("utf8")); } catch { continue; }
        if (data.type === "ping") { wsSend(ws, JSON.stringify({ type: "pong", ts: nowTs() })); continue; }
        if (data.type === "share:start" || data.type === "share:stop") { handleShareMsg(ws, data); continue; }
        if (data.type.startsWith("rtc:")) { handleRtcMsg(ws, data, f.payload.length); continue; }
        if (data.type.startsWith("ink:")) { handleInkMsg(ws, data, f.payload.length); continue; }
        if (data.type !== "text") continue;
        const text = String(data.text || "").slice(0, MAX_TEXT_LEN).trim();
        if (!text) continue;
        const msg = { id: genId(8), kind: "text", text, senderId: ws._id, senderName: ws._name, ts: nowTs() };
        history.add(msg);
        broadcast({ type: "msg", message: msg });
        sendToChrome({ type: "newMessage", message: msg });
      }
    }
  });
  const cleanup = () => {
    if (ws._closed) return; ws._closed = true;
    wsClients.delete(ws);
    // 只有这台设备的最后一个页面关掉，才算设备离开
    const dev = deviceRegistry.get(ws._devKey);
    if (dev && dev.pages > 0) dev.pages -= 1;
    // 共享者的那条连接关掉 = 共享结束（媒体流随页面一起没了，状态不能留在别人屏幕上）。
    // 必须按「持有共享的那条 socket」判定，不能按设备页数：插件后台常驻一条 WS，
    // 共享页关掉后设备 pages 仍 > 0，按设备判会让状态永远挂着，别人再发就永远是 busy。
    if (shareState && shareState.sharerWs === ws) stopShare("sharer-gone");
    accessLog(`ws close ${ws._name} pages=${dev ? Math.max(dev.pages, 0) : 0}`);
    if (!dev || dev.pages > 0) { scheduleExit(); return; }
    // 关掉面板再打开是常态：先挂起"离开"，宽限期内重连就当作一直在线
    if (dev._leaveTimer) clearTimeout(dev._leaveTimer);
    dev._leaveTimer = setTimeout(() => {
      dev._leaveTimer = null;
      const d = deviceRegistry.get(ws._devKey);
      if (!d || d.pages > 0) return;
      deviceRegistry.delete(ws._devKey);
      broadcast({ type: "presence", event: "leave", device: { id: ws._id, name: ws._name, mobile: ws._mobile }, devices: devicesList() });
      sendToChrome({ type: "presence", event: "leave", device: { id: ws._id, name: ws._name, mobile: ws._mobile }, devices: devicesList() });
    }, LEAVE_GRACE_MS);
    dev._leaveTimer.unref?.();
    // Chrome 早已断开、这是最后一个界面 → 现在才该释放端口
    scheduleExit();
  };
  socket.on("close", cleanup);
  socket.on("end", cleanup);
  socket.on("error", cleanup);
  ws._cleanup = cleanup; // 心跳兜底时要能主动收尾（见 startHeartbeat）
});

// ─── 启动（端口占用自动往后找，避免与 Python server.py 8765 冲突）────
let bindAttempts = 0;
let startedSent = false;
function onStarted() {
  if (startedSent) return;
  startedSent = true;
  const url = lanUrl(PORT);
  console.error(`  局域网传输 · Native Host 已启动 http://localhost:${PORT}  ${url}`);
  sendToChrome({ type: "started", port: PORT, lanUrl: url, ip: getLocalIp() });
}
// 看端口上占位的服务是不是「同一份」（返回状态对象则说明是）
async function isSelfOnPort(port) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/api/status`, { signal: AbortSignal.timeout(700) });
    if (!r.ok) return null;
    const st = await r.json();
    return st && st.app === "lan-transfer" ? st : null;
  } catch {
    return null;
  }
}

server.on("error", async (err) => {
  if (err.code !== "EADDRINUSE" || startedSent) {
    console.error(`  Native Host 启动失败: ${err.message}`);
    sendToChrome({ type: "error", message: err.message });
    return;
  }
  // 端口被占：先确认占位的是不是同一份服务（常驻实例 / 上次残留），是就不再起第二份，
  // 否则两个实例会各持一份内存历史、共写同一个 history.json，消息会互相覆盖。
  const self = await isSelfOnPort(PORT);
  if (self) {
    console.error(`  端口 ${PORT} 上已有同一服务在跑，本进程不重复启动（单实例）`);
    sendToChrome({
      type: "started",
      port: PORT,
      lanUrl: `http://${self.ip || getLocalIp()}:${PORT}/`,
      ip: self.ip || getLocalIp(),
      reused: true,
    });
    setTimeout(() => process.exit(0), 400);
    return;
  }
  // 占位者是别的程序 → 顺延端口
  if (bindAttempts < 20) {
    bindAttempts++;
    PORT++;
    console.error(`  端口 ${PORT - 1} 已被其它程序占用，改用 ${PORT}`);
    server.listen(PORT, "0.0.0.0", onStarted);
  } else {
    console.error("  连续 20 个端口都被占用，放弃启动");
    sendToChrome({ type: "error", message: "no free port" });
  }
});
server.listen(PORT, "0.0.0.0", onStarted);

// ─── 心跳 ────────────────────────────────────────────────────────────────
// 手机锁屏、切后台、Wi-Fi 掉线时，TCP 可能既不 FIN 也不 RST：'close' 永远不来，
// 于是 wsClients 里留一条僵尸连接、设备页计数不减。1.x 只影响设备列表好不好看；
// 2.0 会要命 —— 共享者的僵尸连接让「共享中」永远停不下来，观看者的僵尸连接
// 让共享者一直以为还有人在看。这里每 25s 发一次 ping，两轮半没有 pong 就主动收尾。
const HEARTBEAT_MS = 25000;
const heartbeat = setInterval(() => {
  const now = Date.now();
  for (const c of [...wsClients]) {
    if (now - (c._aliveAt || 0) > HEARTBEAT_MS * 2.5) {
      try { c._socket.destroy(); } catch {}
      if (typeof c._cleanup === "function") c._cleanup();
      continue;
    }
    try { c._socket.write(Buffer.from([0x89, 0x00])); } catch {} // ping，浏览器会自动回 pong
  }
}, HEARTBEAT_MS);
heartbeat.unref?.();

// 常驻实例被意外 SIGTERM 时要「非 0 退出」：plist 是 KeepAlive{SuccessfulExit:false}，
// exit 0 会被 launchd 当作「任务正常完成」，不再拉起 —— 服务就永久消失了。
// （`setup.js stop` 会先 bootout 注销任务，所以那里不受影响。）
process.on("SIGTERM", () => process.exit(IS_NATIVE_HOST ? 0 : 1));
process.on("SIGINT", () => process.exit(IS_NATIVE_HOST ? 0 : 1));
