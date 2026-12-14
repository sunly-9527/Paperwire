// ─── 内容脚本：在任意页面注入发送到手机的入口 ──────────────────────────
// 右键选中文本 → 发送到手机；或在页面上右键 → 打开传输面板
// 同时拦截图片右键 → 发送图片（可选，按需开启拦截）

(function () {
  if (window.__lanTransferInjected) return;
  window.__lanTransferInjected = true;

  const style = document.createElement("style");
  style.textContent = `
    .lan-transfer-toast {
      position: fixed !important; bottom: 20px !important; left: 50% !important; transform: translateX(-50%) !important;
      background: #333 !important; color: #fff !important; padding: 10px 18px !important; border-radius: 10px !important;
      font-size: 13px !important; z-index: 2147483647 !important; pointer-events: none !important;
      font-family: -apple-system, "PingFang SC", sans-serif !important; box-shadow: 0 4px 20px rgba(0,0,0,.3) !important;
      transition: opacity .3s !important;
    }
  `;
  document.documentElement.appendChild(style);

  function toast(msg) {
    const el = document.createElement("div");
    el.className = "lan-transfer-toast";
    el.textContent = msg;
    document.body.appendChild(el);
    setTimeout(() => { el.style.opacity = "0"; setTimeout(() => el.remove(), 300); }, 2000);
  }

  // 接收后台 contextMenus 回调
  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg.type === "contextMenuSend") {
      const text = msg.selectionText || msg.pageUrl || "";
      if (text) {
        chrome.runtime.sendMessage({ type: "sendText", text }).then((r) => {
          toast(r?.ok ? "已发送到手机 ✓" : "发送失败（未连接）");
        });
      }
    }
    sendResponse({ ok: true });
    return true;
  });

  // 图片右键拦截：Alt + 右键图片 → 发送图片到手机
  document.addEventListener("contextmenu", async (e) => {
    if (!e.altKey) return;
    const t = e.target;
    if (t && t.tagName === "IMG" && t.src) {
      e.preventDefault();
      try {
        const resp = await fetch(t.src);
        const blob = await resp.blob();
        const name = t.alt || t.src.split("/").pop().split("?")[0] || "image.png";
        const dataUrl = await new Promise((res) => {
          const fr = new FileReader();
          fr.onload = () => res(fr.result);
          fr.readAsDataURL(blob);
        });
        const r = await chrome.runtime.sendMessage({ type: "uploadFile", data: dataUrl, filename: name });
        toast(r?.ok ? "图片已发送到手机 ✓" : "发送失败");
      } catch {
        toast("发送失败");
      }
    }
  });
})();
