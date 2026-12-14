#!/usr/bin/env node
"use strict";
/**
 * 局域网传输 · 一键安装 / 启动（macOS · Windows · Linux 通用）
 *
 *   node setup.js              装好并启动（写浏览器清单 + 开机自启）
 *   node setup.js start        只启动本地服务
 *   node setup.js stop         停止本地服务
 *   node setup.js status       查看状态
 *   node setup.js uninstall    卸载（清单 / 自启 / 运行中的进程）
 *
 * 选项：
 *   --port <n>       端口，默认 8765
 *   --id <扩展ID>     手动指定扩展 ID（默认自动从浏览器配置里探测）
 *   --no-autostart   只装清单 + 启动，不注册开机自启
 *   --no-native      只启动服务，不写浏览器清单
 *
 * 不依赖任何第三方包；幂等 —— 装多少次都只会有同一份服务。
 */

const fs = require("fs");
const path = require("path");
const os = require("os");
const cp = require("child_process");
const crypto = require("crypto");

// ─── 常量 ───────────────────────────────────────────────────────────────
const ROOT = path.resolve(__dirname);
const EXT_DIR = path.join(ROOT, "chrome-extension");
const HOST_DIR = path.join(EXT_DIR, "native-host");
const HOST_JS = path.join(HOST_DIR, "host.js");
const HOST_NAME = "lan_transfer";
const LABEL = "com.lantransfer.host";
const IS_WIN = process.platform === "win32";
const IS_MAC = process.platform === "darwin";
const HOME = os.homedir();
const DATA_DIR = path.join(HOST_DIR, "data");
const LOG_FILE = path.join(DATA_DIR, "service.log");
const SUPPORT_DIR = path.join(HOME, "Library", "Application Support", "LanTransfer"); // 旧版安装器残留

// 各浏览器的清单目录 / 注册表键 / 配置目录
const BROWSERS = [
  { name: "Chrome", mac: "Google/Chrome", linux: "google-chrome", winData: "Google/Chrome/User Data", reg: "Google\\Chrome" },
  { name: "Chrome Beta", mac: "Google/Chrome Beta", linux: "google-chrome-beta", winData: "Google/Chrome Beta/User Data", reg: "Google\\Chrome Beta" },
  { name: "Chrome Dev", mac: "Google/Chrome Dev", linux: "google-chrome-unstable", winData: "Google/Chrome Dev/User Data", reg: "Google\\Chrome Dev" },
  { name: "Chromium", mac: "Chromium", linux: "chromium", winData: "Chromium/User Data", reg: "Chromium" },
  { name: "Edge", mac: "Microsoft Edge", linux: "microsoft-edge", winData: "Microsoft/Edge/User Data", reg: "Microsoft\\Edge" },
  { name: "Brave", mac: "BraveSoftware/Brave-Browser", linux: "BraveSoftware/Brave-Browser", winData: "BraveSoftware/Brave-Browser/User Data", reg: "BraveSoftware\\Brave-Browser" },
];

// ─── 输出 ───────────────────────────────────────────────────────────────
const C = process.stdout.isTTY
  ? { g: "\x1b[32m", y: "\x1b[33m", r: "\x1b[31m", d: "\x1b[2m", b: "\x1b[1m", x: "\x1b[0m" }
  : { g: "", y: "", r: "", d: "", b: "", x: "" };
const ok = (m) => console.log(`${C.g}✓${C.x} ${m}`);
const info = (m) => console.log(`· ${m}`);
const warn = (m) => console.log(`${C.y}!${C.x} ${m}`);
const bad = (m) => console.log(`${C.r}✗${C.x} ${m}`);
const dim = (m) => console.log(`${C.d}${m}${C.x}`);

// ─── 小工具 ─────────────────────────────────────────────────────────────
function exists(p) {
  try {
    fs.accessSync(p);
    return true;
  } catch {
    return false;
  }
}
function mkdirp(p) {
  fs.mkdirSync(p, { recursive: true });
}
function which(bin) {
  const exts = IS_WIN ? (process.env.PATHEXT || ".EXE;.CMD;.BAT").split(";").filter(Boolean) : [""];
  for (const dir of (process.env.PATH || "").split(IS_WIN ? ";" : ":")) {
    if (!dir) continue;
    for (const ext of exts) {
      const p = path.join(dir, bin + ext);
      if (exists(p)) return p;
    }
  }
  return null;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function parseArgs(argv) {
  const opts = { cmd: "install", port: 8765, id: null, autostart: true, native: true };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--port") opts.port = parseInt(argv[++i], 10) || 8765;
    else if (a === "--id") opts.id = argv[++i];
    else if (a === "--no-autostart") opts.autostart = false;
    else if (a === "--no-native") opts.native = false;
    else if (!a.startsWith("-")) opts.cmd = a;
  }
  return opts;
}

// ─── 找 node ────────────────────────────────────────────────────────────
// 优先级：系统级安装 → PATH → nvm 最新版 → IDE 自带。
// 后两者所在目录会被删/升级/迁移，所以再往后是靠 host-wrapper.sh 在每次启动时现场找 node，
// 真正决定服务能不能起来的是那个脚本，这里只负责"现在这一次"能跑起来。
function nvmNewest() {
  const base = path.join(HOME, ".nvm", "versions", "node");
  try {
    const vers = fs
      .readdirSync(base)
      .filter((v) => /^v\d+/.test(v))
      .sort((a, b) => parseInt(b.slice(1), 10) - parseInt(a.slice(1), 10));
    for (const v of vers) {
      if (parseInt(v.slice(1), 10) < 18) continue;
      const p = path.join(base, v, "bin", "node");
      if (exists(p)) return p;
    }
  } catch {}
  return null;
}

function findNode() {
  const system = IS_WIN
    ? [
        "C:\\Program Files\\nodejs\\node.exe",
        process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, "Programs", "nodejs", "node.exe") : "",
      ]
    : ["/opt/homebrew/bin/node", "/usr/local/bin/node", "/usr/bin/node"];

  // PATH 里的 node 如果落在 IDE 自带目录（.workbuddy）里，优先级要降到 nvm 之后：
  // 那是编辑器自己的运行时，卸载/升级 IDE 就没了，不该作为常驻服务的依赖。
  const pathNode = which("node");
  const ideOwned = pathNode && /[\\/]\.workbuddy[\\/]/i.test(pathNode);

  const ranked = [
    ...system.map((p) => [p, 0]),
    [pathNode, ideOwned ? 2.5 : 1],
    [nvmNewest(), 2],
    [process.execPath, 3],
  ].filter(([p]) => p && exists(p));

  if (!ranked.length) return null;
  ranked.sort((a, b) => a[1] - b[1]);
  const chosen = ranked[0][0];
  try {
    return fs.realpathSync(chosen);
  } catch {
    return chosen;
  }
}

// ─── 探测扩展 ID：读浏览器配置里 path == 本项目 chrome-extension 的那一条 ──
function browserDataRoots() {
  const roots = [];
  for (const b of BROWSERS) {
    if (IS_MAC) roots.push(path.join(HOME, "Library", "Application Support", b.mac));
    else if (IS_WIN) {
      if (process.env.LOCALAPPDATA) roots.push(path.join(process.env.LOCALAPPDATA, b.winData));
    } else roots.push(path.join(HOME, ".config", b.linux));
  }
  return roots;
}

function detectExtensionIds() {
  const target = path.resolve(EXT_DIR);
  const ids = [];
  for (const root of browserDataRoots()) {
    if (!exists(root)) continue;
    let profiles;
    try {
      profiles = fs.readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
    } catch {
      continue;
    }
    for (const prof of profiles) {
      for (const fn of ["Preferences", "Secure Preferences"]) {
        const f = path.join(root, prof, fn);
        if (!exists(f)) continue;
        let doc;
        try {
          doc = JSON.parse(fs.readFileSync(f, "utf8"));
        } catch {
          continue;
        }
        const settings = (doc.extensions && doc.extensions.settings) || {};
        for (const [id, v] of Object.entries(settings)) {
          if (!v || typeof v.path !== "string" || !path.isAbsolute(v.path)) continue;
          let resolved;
          try {
            resolved = path.resolve(v.path);
          } catch {
            continue;
          }
          if (resolved === target && !ids.includes(id)) ids.push(id);
        }
      }
    }
  }
  return ids;
}

// ─── Native Messaging 清单 ──────────────────────────────────────────────
// Chrome 的清单 path 不能带命令行参数，所以在外面套一层启动器。
function nativeLauncherPath() {
  if (IS_WIN) return path.join(HOST_DIR, "host-launcher.cmd");
  const sh = path.join(HOST_DIR, "host-wrapper.sh");
  try {
    fs.chmodSync(sh, 0o755);
  } catch {}
  return sh;
}

function manifestDirFor(browser) {
  if (IS_MAC) return path.join(HOME, "Library", "Application Support", browser.mac, "NativeMessagingHosts");
  if (IS_WIN) return path.join(process.env.LOCALAPPDATA || HOME, "LanTransfer", "NativeMessagingHosts");
  return path.join(HOME, ".config", browser.linux, "NativeMessagingHosts");
}

function browserPresent(browser) {
  if (IS_MAC) return exists(path.join(HOME, "Library", "Application Support", browser.mac));
  if (IS_WIN) {
    const p = path.join(process.env.LOCALAPPDATA || HOME, path.dirname(browser.winData));
    return exists(p);
  }
  return exists(path.join(HOME, ".config", browser.linux));
}

function installManifests(ids) {
  const launcher = nativeLauncherPath();
  const manifest = {
    name: HOST_NAME,
    description: "局域网传输 · 本机服务",
    path: launcher,
    type: "stdio",
    allowed_origins: ids.map((id) => `chrome-extension://${id}/`),
  };
  const targets = BROWSERS.filter((b) => browserPresent(b));
  if (!targets.length) {
    warn("没找到任何已安装的 Chromium 系浏览器，只按 Chrome 的目录写入");
    targets.push(BROWSERS[0]);
  }
  for (const b of targets) {
    const dir = manifestDirFor(b);
    try {
      mkdirp(dir);
      const file = path.join(dir, `${HOST_NAME}.json`);
      fs.writeFileSync(file, JSON.stringify(manifest, null, 2) + "\n");
      if (IS_WIN) {
        cp.execFileSync("reg", ["add", `HKCU\\Software\\${b.reg}\\NativeMessagingHosts\\${HOST_NAME}`, "/ve", "/t", "REG_SZ", "/d", file, "/f"], { stdio: "ignore" });
      }
      ok(`${b.name} 清单 → ${file.replace(HOME, "~")}`);
    } catch (e) {
      warn(`${b.name} 清单写入失败：${e.message}`);
    }
  }
  // 清掉改名前的旧清单，避免 connectNative 双份
  for (const legacy of ["com.lantransfer.host.json"]) {
    for (const b of targets) {
      const old = path.join(manifestDirFor(b), legacy);
      if (exists(old)) {
        try {
          fs.unlinkSync(old);
          info(`已移除旧清单 ${legacy}`);
        } catch {}
      }
    }
    if (IS_WIN) {
      for (const b of targets) {
        try {
          cp.execFileSync("reg", ["delete", `HKCU\\Software\\${b.reg}\\NativeMessagingHosts\\${path.basename(legacy, ".json")}`, "/f"], { stdio: "ignore" });
        } catch {}
      }
    }
  }
}

// ─── 开机自启 ───────────────────────────────────────────────────────────
function plistPath() {
  return path.join(HOME, "Library", "LaunchAgents", `${LABEL}.plist`);
}

function writeLaunchAgent(node, port) {
  mkdirp(path.join(HOME, "Library", "LaunchAgents"));
  mkdirp(DATA_DIR);
  // 跑 host-wrapper.sh 而不是写死 node 的绝对路径：
  // 登录时由它现场找 node（Homebrew → PATH → nvm 最新），换 node 版本 / 删旧版本都不会坏。
  const launcher = nativeLauncherPath();
  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${launcher}</string>
    <string>--port</string>
    <string>${port}</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>CHROME_NATIVE_HOST</key><string>0</string>
    <key>PATH</key><string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string>
  </dict>
  <key>WorkingDirectory</key><string>${HOST_DIR}</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key>
  <dict><key>SuccessfulExit</key><false/></dict>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>${path.join(DATA_DIR, "service.out.log")}</string>
  <key>StandardErrorPath</key><string>${path.join(DATA_DIR, "service.err.log")}</string>
</dict>
</plist>
`;
  fs.writeFileSync(plistPath(), plist);
  return plist;
}

function uid() {
  return typeof process.getuid === "function" ? process.getuid() : 0;
}

function launchctl(args) {
  try {
    return cp.execFileSync("launchctl", args, { stdio: "pipe", encoding: "utf8" }).trim();
  } catch (e) {
    return { error: (e.stderr || e.message || "").toString().trim() };
  }
}

// 文件存在 ≠ 已被 launchd 接管。只有 bootstrap 成功过，登录时才会自动跑。
function agentLoaded() {
  const r = launchctl(["print", `gui/${uid()}/${LABEL}`]);
  return !(r && r.error);
}

// 「已注册」和「进程在跑」是两件事。plist 是 KeepAlive{SuccessfulExit:false}，
// 进程一旦 exit 0 就等于告诉 launchd「任务完成」，之后再也不拉起 ——
// 以前常驻实例就是因为「端口被占 → 直接退出」把任务做没了，只剩一个跟 Chrome
// 同生共死的进程。所以这里必须如实区分，别把「注册过」说成「生效」。
function agentRunning() {
  const r = launchctl(["print", `gui/${uid()}/${LABEL}`]);
  if (r && r.error) return false;
  const m = /state = (\w+)/.exec(r);
  return !!(m && m[1] === "running");
}

function startLaunchAgent() {
  launchctl(["bootout", `gui/${uid()}/${LABEL}`]); // 先清掉旧的注册，失败是正常的
  let r = launchctl(["bootstrap", `gui/${uid()}`, plistPath()]);
  if (r && r.error) {
    r = launchctl(["load", "-w", plistPath()]); // 老系统兜底
    if (r && r.error) return r.error;
  }
  launchctl(["kickstart", "-k", `gui/${uid()}/${LABEL}`]);
  // 起完等它 settle 一下再判定，避免「注册好了但进程没起来」被当成成功
  try { cp.execFileSync("/bin/sleep", ["1"], { stdio: "ignore" }); } catch {}
  return agentRunning() ? null : "常驻进程没能进入 running（看 native-host/data/host-launch.log）";
}

function stopLaunchAgent() {
  const r = launchctl(["bootout", `gui/${uid()}/${LABEL}`]);
  if (r && r.error) launchctl(["unload", "-w", plistPath()]);
}

// Windows：HKCU Run 里挂一个隐藏窗口的 vbs
function writeWindowsAutostart(node, port) {
  const dir = path.join(process.env.LOCALAPPDATA || HOME, "LanTransfer");
  mkdirp(dir);
  const vbs = path.join(dir, "start-hidden.vbs");
  const body = `Set sh = CreateObject("WScript.Shell")\r\nsh.CurrentDirectory = "${HOST_DIR}"\r\nsh.Run """${node}"" ""${HOST_JS}"" --port ${port}", 0, False\r\n`;
  fs.writeFileSync(vbs, body);
  cp.execFileSync("reg", ["add", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run", "/v", "LanTransfer", "/t", "REG_SZ", "/d", `wscript.exe "${vbs}"`, "/f"], { stdio: "ignore" });
  return vbs;
}

function removeWindowsAutostart() {
  try {
    cp.execFileSync("reg", ["delete", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run", "/v", "LanTransfer", "/f"], { stdio: "ignore" });
  } catch {}
}

// ─── 服务运行状态 ───────────────────────────────────────────────────────
async function health(port, timeout = 800) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/api/status`, { signal: AbortSignal.timeout(timeout) });
    if (!r.ok) return null;
    const st = await r.json();
    return st && st.app === "lan-transfer" ? st : null;
  } catch {
    return null;
  }
}

async function waitHealthy(port, ms = 6000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const st = await health(port);
    if (st) return st;
    await sleep(250);
  }
  return null;
}

function spawnDetached(node, port) {
  mkdirp(DATA_DIR);
  const out = fs.openSync(LOG_FILE, "a");
  // 只保留干净的环境：从 IDE 内置终端跑安装脚本时，process.env 里带着
  // NODE_OPTIONS（--require 沙箱 fs 代理）和一堆 CODEBUDDY_*，
  // 带进服务会让它一读文件就崩（"execution attempt 不存在或已关闭"）。
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (/^(NODE_OPTIONS|NODE_PATH|ELECTRON_RUN_AS_NODE)$/.test(k)) continue;
    if (/^(CODEBUDDY|WORKBUDDY|SANDBOX|TOYBOX)_/.test(k) || k === "BAGGAGE") continue;
    env[k] = v;
  }
  env.CHROME_NATIVE_HOST = "0";
  const child = cp.spawn(node, [HOST_JS, "--port", String(port)], {
    cwd: HOST_DIR,
    detached: true,
    windowsHide: true,
    stdio: ["ignore", out, out],
    // 明确告诉 host.js「这不是 Chrome 拉起的」：否则它会以为 stdin 是管道，
    // 读到 EOF 就主动退出（常驻模式下会变成一起来就死）
    env,
  });
  child.unref();
  return child.pid;
}

async function findRunningPort(preferred) {
  const ports = [preferred, 8765, 8766, 8767];
  for (const p of [...new Set(ports)]) {
    const st = await health(p, 400);
    if (st) return { port: p, st };
  }
  return null;
}

// ─── 命令实现 ───────────────────────────────────────────────────────────
async function cmdStatus(opts) {
  const hit = await findRunningPort(opts.port);
  if (!hit) {
    warn("本地服务没在运行");
    dim(`启动：node setup.js start`);
    process.exitCode = 1;
    return;
  }
  ok(`服务在跑：http://127.0.0.1:${hit.port}`);
  info(`局域网地址：http://${hit.st.ip || "?"}:${hit.port}/`);
  info(`端口：${hit.port}　设备：${(hit.st.devices || []).length}　消息：${hit.st.messages ?? 0}`);
  dim(`项目目录：${ROOT}`); // 自己就是项目根，不用问服务（/api/status 不再暴露本机路径）
  if (IS_MAC) {
    if (!exists(plistPath())) info("开机自启：未注册（跑一次 node setup.js）");
    else if (!agentLoaded()) warn("开机自启：文件已写，但没被 launchd 接管 —— 在「终端」里跑一次 node setup.js");
    else if (agentRunning()) ok("开机自启：已生效（常驻进程在跑，登录自动运行）");
    else warn("开机自启：已注册但常驻进程没在跑 —— 跑一次 node setup.js start 让它接管");
  }
  if (IS_WIN) info(`开机自启：注册表 HKCU\\...\\CurrentVersion\\Run`);
}

async function cmdStart(opts, node) {
  const already = await findRunningPort(opts.port);
  if (already) {
    ok(`服务已在运行：http://127.0.0.1:${already.port}`);
    info(`手机扫码地址：http://${already.st.ip || "?"}:${already.port}/`);
    return 0;
  }
  if (IS_MAC && opts.autostart && exists(plistPath())) {
    startLaunchAgent();
    const st = await waitHealthy(opts.port, 5000);
    if (st) {
      ok(`服务已启动：http://${st.ip || "127.0.0.1"}:${opts.port}/`);
      return 0;
    }
    warn("开机自启注册没生效，改为直接拉起进程");
  }
  if (!node) die("找不到 node（需要 18+）：https://nodejs.org");
  const pid = spawnDetached(node, opts.port);
  const st = await waitHealthy(opts.port, 6000);
  if (st) {
    ok(`服务已启动：http://${st.ip || "127.0.0.1"}:${st.port || opts.port}/`);
    dim(`进程 ${pid}　日志 ${LOG_FILE.replace(HOME, "~")}`);
    return 0;
  }
  bad(`服务没能启动，看日志：${LOG_FILE.replace(HOME, "~")}`);
  try {
    const tail = fs.readFileSync(LOG_FILE, "utf8").trim().split("\n").slice(-8).join("\n");
    if (tail) console.log(C.d + tail + C.x);
  } catch {}
  return 1;
}

async function cmdStop(opts) {
  let stopped = false;
  if (IS_MAC && exists(plistPath())) {
    stopLaunchAgent();
    info("已注销开机自启的常驻实例");
    stopped = true;
  }
  if (IS_WIN) {
    try {
      cp.execFileSync("taskkill", ["/F", "/IM", "node.exe", "/FI", "WINDOWTITLE eq lan-transfer"], { stdio: "ignore" });
    } catch {}
  }
  const hit = await findRunningPort(opts.port);
  if (hit) {
    // 通过 /api/status 拿不到 pid，只能按端口找进程
    try {
      if (IS_WIN) {
        const out = cp.execFileSync("netstat", ["-ano", "-p", "tcp"], { encoding: "utf8" });
        const line = out.split("\n").find((l) => l.includes(`:${hit.port}`) && l.includes("LISTENING"));
        const pid = line && line.trim().split(/\s+/).pop();
        if (pid) cp.execFileSync("taskkill", ["/F", "/PID", pid], { stdio: "ignore" });
      } else {
        const out = cp.execFileSync("lsof", ["-nP", `-iTCP:${hit.port}`, "-sTCP:LISTEN", "-t"], { encoding: "utf8" });
        for (const pid of out.trim().split("\n").filter(Boolean)) {
          try {
            process.kill(parseInt(pid, 10), "SIGTERM");
          } catch {}
        }
      }
      stopped = true;
    } catch {}
  }
  for (let i = 0; i < 12 && (await findRunningPort(opts.port)); i++) await sleep(250);
  if (stopped) ok("已停止");
  else warn("本来就没在运行");
  return 0;
}

async function cmdInstall(opts, node) {
  console.log(`\n${C.b}局域网传输 · 安装${C.x}\n`);
  if (!exists(HOST_JS)) die(`找不到服务源码：${HOST_JS}`);
  if (!node) die("找不到 node（需要 18+）：https://nodejs.org");

  info(`node：${node}`);
  info(`项目：${ROOT}`);

  if (opts.native) {
    const ids = opts.id ? [opts.id] : detectExtensionIds();
    if (!ids.length) {
      bad("没能自动识别扩展 ID —— 先在 chrome://extensions 里「加载已解压的扩展程序」，再跑一次");
      dim("或者手动指定：node setup.js --id <扩展ID>");
      return 1;
    }
    ok(`扩展 ID：${ids.join(", ")}`);
    installManifests(ids);
  } else {
    info("跳过浏览器清单（--no-native）");
  }

  if (opts.autostart) {
    if (IS_MAC) {
      writeLaunchAgent(node, opts.port);
      const err = startLaunchAgent();
      if (err || !agentLoaded()) {
        warn("开机自启没能注册到 launchd（当前进程不在图形登录会话里）");
        dim("不影响现在使用；要让它在开机/登录时自动跑：在「终端」里执行一次");
        dim(`  node ${path.join(ROOT, "setup.js").replace(HOME, "~")}`);
        dim("（或者直接双击 安装并启动.command，那条路一定在图形会话里）");
      } else ok(`开机自启已生效：${plistPath().replace(HOME, "~")}`);
    } else if (IS_WIN) {
      const vbs = writeWindowsAutostart(node, opts.port);
      ok(`开机自启已注册：${vbs.replace(HOME, "%USERPROFILE%")}`);
    } else {
      warn("Linux 暂不支持自动开机自启，用 node setup.js start 启动");
    }
  }

  const rc = await cmdStart(opts, node);
  if (rc !== 0) return rc;

  const autostartOn = IS_MAC ? agentLoaded() : IS_WIN;
  console.log(`\n${C.g}${C.b}全部就绪${C.x} —— 回到插件，点一下「我已装好」\n`);
  dim(
    autostartOn
      ? "以后登录自动运行，不用再执行任何命令。停止：node setup.js stop"
      : "现在已在运行。要让它以后自动起来，按上面那行在终端跑一次。停止：node setup.js stop"
  );
  return 0;
}

async function cmdUninstall(opts) {
  console.log(`\n${C.b}局域网传输 · 卸载${C.x}\n`);
  if (IS_MAC) {
    if (exists(plistPath())) {
      stopLaunchAgent();
      try {
        fs.unlinkSync(plistPath());
      } catch {}
      ok("已移除开机自启");
    }
    if (exists(SUPPORT_DIR)) {
      try {
        fs.rmSync(SUPPORT_DIR, { recursive: true, force: true });
        ok("已清理旧版安装器的运行目录");
      } catch {}
    }
  }
  if (IS_WIN) {
    removeWindowsAutostart();
    ok("已移除开机自启");
  }
  for (const b of BROWSERS) {
    const f = path.join(manifestDirFor(b), `${HOST_NAME}.json`);
    if (exists(f)) {
      try {
        fs.unlinkSync(f);
      } catch {}
    }
    if (IS_WIN) {
      try {
        cp.execFileSync("reg", ["delete", `HKCU\\Software\\${b.reg}\\NativeMessagingHosts\\${HOST_NAME}`, "/f"], { stdio: "ignore" });
      } catch {}
    }
  }
  ok("已移除浏览器清单");
  await cmdStop(opts);
  console.log(`\n插件本身请在 chrome://extensions 里移除。\n`);
  return 0;
}

// ─── 轮换访问口令 ────────────────────────────────────────────────────────
// 口令写在 data/token，二维码里带的就是它。轮换 = 旧二维码立即作废、
// 所有已连设备断开，手机需要重新扫码。这是口令泄漏时唯一的自救手段。
const TOKEN_FILE = path.join(ROOT, "chrome-extension", "native-host", "data", "token");

async function cmdRotate(opts) {
  const hit = await findRunningPort(opts.port);
  if (hit) {
    try {
      // 本机回环请求，服务端按"本机可信"放行，不需要口令本身
      const r = await fetch(`http://127.0.0.1:${hit.port}/rotate`, { method: "POST" });
      if (!r.ok) throw new Error("HTTP " + r.status);
      ok("口令已轮换：旧二维码作废，已连设备全部断开");
      info("在插件里重新点「扫码」，让手机再扫一次即可");
      return 0;
    } catch (e) {
      warn(`服务在跑但轮换失败（${e.message}），改为直接改文件`);
    }
  }
  fs.mkdirSync(path.dirname(TOKEN_FILE), { recursive: true });
  fs.writeFileSync(TOKEN_FILE, crypto.randomBytes(16).toString("hex"), { mode: 0o600 });
  ok("口令已轮换（服务没在跑，下次启动生效）");
  info("启动后旧二维码即作废，手机需要重新扫码");
  return 0;
}

// ─── 入口 ───────────────────────────────────────────────────────────────
(async () => {
  const opts = parseArgs(process.argv.slice(2));
  const node = findNode();
  let rc = 0;
  switch (opts.cmd) {
    case "install":
      rc = await cmdInstall(opts, node);
      break;
    case "start":
      rc = await cmdStart(opts, node);
      break;
    case "stop":
      rc = await cmdStop(opts);
      break;
    case "status":
      await cmdStatus(opts);
      rc = process.exitCode || 0;
      break;
    case "rotate":
      rc = await cmdRotate(opts);
      break;
    case "uninstall":
      rc = await cmdUninstall(opts);
      break;
    default:
      bad(`未知命令：${opts.cmd}`);
      dim("可用：install（默认）| start | stop | status | rotate | uninstall");
      rc = 1;
  }
  process.exit(rc);
})();
