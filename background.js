/**
 * PDF & TIFF Hover Preview - Service Worker (MV3)
 * v1.3.2 - X-Frame-Options 域名缓存 + 更快降级
 */

// ============ X-Frame-Options 域名缓存 ============
// 某些服务器（如 file.eamc.com.tw）返回 X-Frame-Options: DENY，iframe 加载永远被拦
// 我们缓存下这些 host，下次直接走 Blob URL，省掉 3 秒等待
const BLOCKED_HOSTS_KEY = 'php_blocked_hosts';
let blockedHosts = new Set();

chrome.storage.local.get([BLOCKED_HOSTS_KEY], (res) => {
  if (res[BLOCKED_HOSTS_KEY]) blockedHosts = new Set(res[BLOCKED_HOSTS_KEY]);
});

function saveBlockedHosts() {
  chrome.storage.local.set({ [BLOCKED_HOSTS_KEY]: [...blockedHosts] });
}

function extractHost(url) {
  try { return new URL(url).host; } catch { return ''; }
}

function isHostBlocked(host) { return blockedHosts.has(host); }

function checkAndCacheXFrame(host, headers) {
  if (!headers) return;
  const xfo = headers['x-frame-options'] || headers['X-Frame-Options'];
  const csp = headers['content-security-policy'] || headers['Content-Security-Policy'] || '';
  if ((xfo && xfo.toLowerCase() !== 'allowall') || csp.toLowerCase().includes('frame-ancestors')) {
    if (!blockedHosts.has(host)) {
      blockedHosts.add(host);
      saveBlockedHosts();
      console.log('[PHP-bg] 缓存被拦域名:', host, '(X-Frame-Options 或 CSP frame-ancestors)');
    }
  }
}

// 安装时写入默认值
chrome.runtime.onInstalled.addListener((details) => {
  if (details.reason === 'install') {
    chrome.storage.sync.set({ enabled: true });
  }
});

// 扩展图标点击：切换启用/禁用
chrome.action.onClicked.addListener(async (tab) => {
  const result = await chrome.storage.sync.get({ enabled: true });
  const newState = !result.enabled;
  await chrome.storage.sync.set({ enabled: newState });
  if (tab.id) {
    chrome.tabs.reload(tab.id, { bypassCache: false });
  }
});

// ============ 工具：ArrayBuffer → Base64 ============
// MV3 service worker 里 btoa 只能处理字符串，二进制要手动转
function abToBase64(buf) {
  const bytes = new Uint8Array(buf);
  let binary = '';
  const CHUNK = 0x8000; // 32KB chunk，避免栈溢出
  for (let i = 0; i < bytes.length; i += CHUNK) {
    const chunk = bytes.subarray(i, i + CHUNK);
    binary += String.fromCharCode.apply(null, chunk);
  }
  return btoa(binary);
}

// ============ 消息路由器 ============
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || !message.type) return;

  // --- iframe → TOP frame 面板转发 ---
  // iframe 里 hover PDF 链接 → 让 TOP frame 在浏览器最顶层创建面板（带坐标！）
  if (message.type === 'PHP_IFRAME_HOVER') {
    const tabId = sender && sender.tab && sender.tab.id;
    if (!tabId) { sendResponse({ ok: false, error: 'no tab' }); return; }
    chrome.tabs.sendMessage(tabId, {
      type: 'PHP_TOP_CREATE_PANEL',
      url: message.url,
      fileType: message.fileType,
      anchorRect: message.anchorRect, // 转发链接坐标
    }, (resp) => {
      if (chrome.runtime.lastError) {
        sendResponse({ ok: false, error: chrome.runtime.lastError.message });
      } else {
        sendResponse(resp || { ok: true });
      }
    });
    return true;
  }

  // iframe 里 mouseleave → 让 TOP frame 启动 800ms 宽限期（不立刻关！）
  if (message.type === 'PHP_IFRAME_SCHEDULE_CLOSE') {
    const tabId = sender && sender.tab && sender.tab.id;
    if (!tabId) { sendResponse({ ok: false, error: 'no tab' }); return; }
    chrome.tabs.sendMessage(tabId, { type: 'PHP_TOP_SCHEDULE_CLOSE' }, (resp) => {
      if (chrome.runtime.lastError) { sendResponse({ ok: false }); }
      else sendResponse(resp || { ok: true });
    });
    return true;
  }

  // iframe 里又 hover 了同一链接（取消之前的 schedule）
  if (message.type === 'PHP_IFRAME_CANCEL_CLOSE') {
    const tabId = sender && sender.tab && sender.tab.id;
    if (!tabId) { sendResponse({ ok: false, error: 'no tab' }); return; }
    chrome.tabs.sendMessage(tabId, { type: 'PHP_TOP_CANCEL_CLOSE' }, (resp) => {
      if (chrome.runtime.lastError) { sendResponse({ ok: false }); }
      else sendResponse(resp || { ok: true });
    });
    return true;
  }

  // --- 查询某 host 是否被 iframe 拦截 ---
  if (message.type === 'PHP_IS_BLOCKED') {
    const host = message.host;
    if (!host) { sendResponse({ ok: false, error: 'missing host' }); return; }
    sendResponse({ ok: true, blocked: isHostBlocked(host) });
    return true;
  }

  // --- 跨域 fetch + Base64（最安全，100% 能过 MV3 消息传递）---
  // 用于 PDF 生成 Blob URL，绕开 X-Frame-Options: DENY
  if (message.type === 'PHP_FETCH_BASE64') {
    const url = message.url;
    if (!url) { sendResponse({ ok: false, error: 'missing url' }); return; }
    (async () => {
      try {
        const res = await fetch(url, { credentials: 'omit' });
        if (!res.ok) { sendResponse({ ok: false, error: 'HTTP ' + res.status }); return; }

        // 检查并缓存 X-Frame-Options
        const headersObj = {};
        for (const [k, v] of res.headers.entries()) headersObj[k] = v;
        const host = extractHost(url);
        if (host) checkAndCacheXFrame(host, headersObj);

        const buf = await res.arrayBuffer();
        const base64 = abToBase64(buf);
        const contentType = headersObj['content-type'] || 'application/octet-stream';
        sendResponse({ ok: true, base64, contentType, size: buf.byteLength });
      } catch (err) {
        sendResponse({ ok: false, error: err.message || String(err) });
      }
    })();
    return true;
  }

  // --- 跨域 fetch 代理（返回 ArrayBuffer，供 TIFF 使用） ---
  if (message.type === 'PHP_FETCH') {
    const url = message.url;
    if (!url) { sendResponse({ ok: false, error: 'missing url' }); return; }
    (async () => {
      try {
        const res = await fetch(url, { credentials: 'omit' });
        if (!res.ok) { sendResponse({ ok: false, error: 'HTTP ' + res.status }); return; }

        const headersObj = {};
        for (const [k, v] of res.headers.entries()) headersObj[k] = v;
        const host = extractHost(url);
        if (host) checkAndCacheXFrame(host, headersObj);

        const buf = await res.arrayBuffer();
        sendResponse({ ok: true, arrayBuffer: buf, headers: headersObj, status: res.status });
      } catch (err) {
        sendResponse({ ok: false, error: err.message || String(err) });
      }
    })();
    return true;
  }
});
