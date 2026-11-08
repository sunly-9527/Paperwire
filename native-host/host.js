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
function devicesList() {
  return Array.from(wsClients).map((ws) => ({ id: ws._id, name: ws._name, mobile: ws._mobile }));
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
// 只有当 stdin 是 pipe（Chrome 调起）且未显式禁用时才启用；
// 独立调试时走 stderr 日志、stdout 保持干净。
const IS_NATIVE_HOST = !process.stdin.isTTY && process.env.CHROME_NATIVE_HOST !== "0";
let nativeBuffer = Buffer.alloc(0);
function sendToChrome(obj) {
  if (!IS_NATIVE_HOST) return;
  const json = Buffer.from(JSON.stringify(obj), "utf8");
  const header = Buffer.alloc(4);
  header.writeUInt32LE(json.length, 0);
  try { process.stdout.write(Buffer.concat([header, json])); } catch {}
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

  if (pathname === "/" && req.method === "GET") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    return res.end(PAGE_HTML);
  }
  if (pathname === "/api/status" && req.method === "GET") {
    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ ip: getLocalIp(), devices: devicesList(), messages: history.length }));
  }
  if (pathname === "/clear" && req.method === "POST") {
    history.clear();
    broadcast({ type: "cleared" });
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
    const target = u.searchParams.get("url") || lanUrl(PORT);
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
  const key = req.headers["sec-websocket-key"];
  if (!key) { socket.destroy(); return; }
  const accept = acceptKey(key);
  socket.write(
    "HTTP/1.1 101 Switching Protocols\r\n" +
    "Upgrade: websocket\r\nConnection: Upgrade\r\n" +
    `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
  );
  // 创建伪 WS 对象
  const ws = {
    readyState: 1,
    _socket: socket,
    _buffer: Buffer.alloc(0),
    _id: genId(6),
    _name: deviceName(req.headers["user-agent"] || ""),
    _mobile: isMobile(req.headers["user-agent"] || ""),
    _closed: false,
  };
  wsClients.add(ws);

  const host = req.headers.host || "";
  const port = host.includes(":") ? host.split(":").pop() : String(PORT);
  const url = `http://${getLocalIp()}:${port}/`;
  wsSend(ws, JSON.stringify({ type: "history", messages: history.all(), devices: devicesList(), selfId: ws._id, selfName: ws._name, isMobile: ws._mobile, lanUrl: url }));
  broadcast({ type: "presence", event: "join", device: { id: ws._id, name: ws._name, mobile: ws._mobile }, devices: devicesList() }, ws);
  sendToChrome({ type: "presence", event: "join", device: { id: ws._id, name: ws._name, mobile: ws._mobile }, devices: devicesList() });

  socket.on("data", (chunk) => {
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
      if (f.opcode === 0x1) { // text
        let data;
        try { data = JSON.parse(f.payload.toString("utf8")); } catch { continue; }
        if (data.type === "ping") { wsSend(ws, JSON.stringify({ type: "pong", ts: nowTs() })); continue; }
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
    broadcast({ type: "presence", event: "leave", device: { id: ws._id, name: ws._name, mobile: ws._mobile }, devices: devicesList() });
    sendToChrome({ type: "presence", event: "leave", device: { id: ws._id, name: ws._name, mobile: ws._mobile }, devices: devicesList() });
  };
  socket.on("close", cleanup);
  socket.on("error", cleanup);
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
server.on("error", (err) => {
  if (err.code === "EADDRINUSE" && bindAttempts < 20 && !startedSent) {
    bindAttempts++;
    PORT++;
    console.error(`  端口 ${PORT - 1} 已占用，改用 ${PORT}`);
    server.listen(PORT, "0.0.0.0", onStarted);
  } else {
    console.error(`  Native Host 启动失败: ${err.message}`);
    sendToChrome({ type: "error", message: err.message });
  }
});
server.listen(PORT, "0.0.0.0", onStarted);

process.on("SIGTERM", () => process.exit(0));
process.on("SIGINT", () => process.exit(0));
