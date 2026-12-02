/**
 * PDF & TIFF Hover Preview - Content Script
 * 鼠标悬停 PDF / TIFF 链接时弹出预览窗口
 * v1.3.9 - 复制链接按钮移到面板头部最左侧，方便点击
 */

(function () {
  'use strict';

  // ============ 配置 ============
  const CONFIG = {
    POPUP_WIDTH: 720,
    POPUP_HEIGHT: 900,
    HOVER_DELAY: 200,
    CLOSE_DELAY: 500,
    FILE_REGEX: /\.(pdf|tiff?)(\?|#|$)/i,
    PDF_TYPE_REGEX: /\.pdf(\?|#|$)/i,
    TIFF_TYPE_REGEX: /\.tiff?(\?|#|$)/i,
    MAX_IFRAME_LOAD_TIME: 8000,
    TIFF_FETCH_TIMEOUT: 30000,
  };

  const TAG = '[PHPv1.3]';

  // 检测当前是否运行在 iframe 里（跨域也能检测到）
  const IS_IFRAME = (function () {
    try { return window.self !== window.top; } catch { return true; }
  })();

  // ============ 状态 ============
  let enabled = true;
  let popupEl = null;
  let currentPreviewUrl = null;
  let hoverTimer = null;
  let closeTimer = null;
  let lastHoveredLink = null;

  // ============ 初始化 ============
  function init() {
    const frameInfo = IS_IFRAME ? '[iframe]' : '[top]';
    console.log(TAG, frameInfo, '启动, location=', location.href);

    // iframe 场景：有些框架（如 X-Frame-Options）会让 document.documentElement 访问异常
    // 这里只做最基础的能力探测
    if (typeof chrome === 'undefined') {
      console.warn(TAG, frameInfo, 'chrome 对象不存在, 扩展环境异常');
      return;
    }

    enabled = true;

    try {
      if (chrome.storage && chrome.storage.sync) {
        chrome.storage.sync.get({ enabled: true }, (result) => {
          if (chrome.runtime && chrome.runtime.lastError) {
            // iframe 里读 storage 偶发权限限制，降级用默认值
            doAttach();
          } else {
            enabled = result.enabled !== false;
            doAttach();
          }
        });

        chrome.storage.onChanged.addListener((changes, area) => {
          if (area === 'sync' && changes.enabled) {
            enabled = changes.enabled.newValue !== false;
            if (enabled) doAttach(); else doDetach();
          }
        });
      } else {
        doAttach();
      }
    } catch (e) {
      console.warn(TAG, frameInfo, 'storage 初始化异常:', e);
      doAttach();
    }
  }

  function doAttach() {
    attachGlobalListeners();
    const n = scanExistingLinks();
    observeDomChanges();
    console.log(TAG, '已扫描', n, '个 PDF/TIFF 链接, 开始监听');
  }

  function doDetach() {
    detachAll();
    closePopup();
    console.log(TAG, '已禁用, 监听已移除');
  }

  // ============ 事件监听 ============
  function attachGlobalListeners() {
    try {
      document.addEventListener('mouseover', handleMouseOver, true);
      document.addEventListener('keydown', handleKeyDown, true);
      window.addEventListener('scroll', handleScroll, true);
      window.addEventListener('resize', handleResize, true);

      // 只有 TOP frame 需要监听 background 转发的 iframe 请求
      if (!IS_IFRAME && chrome && chrome.runtime && chrome.runtime.onMessage) {
        chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
          if (!msg || !msg.type) return;

          if (msg.type === 'PHP_TOP_CREATE_PANEL') {
            // background 从 iframe 转发来的创建面板请求，带链接坐标
            if (enabled) {
              showPopupTop(msg.url, msg.fileType, msg.anchorRect);
            }
            sendResponse({ ok: true });
          } else if (msg.type === 'PHP_TOP_SCHEDULE_CLOSE') {
            // iframe 说准备关面板了，给 800ms 宽限期——如果鼠标已到面板上会取消
            if (!graceClosePending) {
              graceClosePending = setTimeout(() => {
                closePopup();
                lastHoveredLink = null;
                graceClosePending = null;
              }, 800);
            }
            sendResponse({ ok: true });
          } else if (msg.type === 'PHP_TOP_CANCEL_CLOSE') {
            // 面板被鼠标接管了，取消关闭
            if (graceClosePending) {
              clearTimeout(graceClosePending);
              graceClosePending = null;
              console.log(TAG, '[top] 取消关闭, 鼠标已到面板');
            }
            sendResponse({ ok: true });
          }
          return true;
        });
      }
    } catch (e) {
      console.warn(TAG, '添加监听异常:', e);
    }
  }

  function detachAll() {
    try {
      document.removeEventListener('mouseover', handleMouseOver, true);
      document.removeEventListener('keydown', handleKeyDown, true);
      window.removeEventListener('scroll', handleScroll, true);
      window.removeEventListener('resize', handleResize, true);
    } catch (_) { /* ignore */ }
    if (observer) observer.disconnect();
  }

  let observer = null;

  function observeDomChanges() {
    if (observer) return;
    try {
      observer = new MutationObserver((mutations) => {
        for (const mutation of mutations) {
          mutation.addedNodes.forEach((node) => {
            if (node.nodeType === Node.ELEMENT_NODE) {
              const links = node.matches?.('a[href]') ? [node] :
                node.querySelectorAll?.('a[href]') || [];
              links.forEach(wrapPreviewableLink);
            }
          });
        }
      });
      observer.observe(document.documentElement, { childList: true, subtree: true });
    } catch (e) {
      console.warn(TAG, 'MutationObserver 启动失败:', e);
    }
  }

  function scanExistingLinks() {
    try {
      const links = document.querySelectorAll('a[href]');
      let count = 0;
      links.forEach((a) => { if (wrapPreviewableLink(a)) count++; });
      return count;
    } catch (e) {
      console.warn(TAG, 'scanExistingLinks 出错:', e);
      return 0;
    }
  }

  // ============ 文件类型识别 ============
  function getFileType(a) {
    if (!a || !a.href) return null;
    const href = a.href;
    // 跳过 javascript:, #, mailto:, tel:
    if (!/^https?:|^ftp:|^file:|^blob:|^data:/i.test(href)) {
      // 但允许 data:application/pdf
      if (!/^data:application\/pdf/i.test(href)) return null;
    }
    if (CONFIG.PDF_TYPE_REGEX.test(href)) return 'pdf';
    if (CONFIG.TIFF_TYPE_REGEX.test(href)) return 'tiff';
    return null;
  }

  const wrappedLinks = new WeakSet();

  function wrapPreviewableLink(a) {
    if (!a || wrappedLinks.has(a)) return false;
    const type = getFileType(a);
    if (!type) return false;
    wrappedLinks.add(a);
    a.setAttribute('data-php-preview', type);
    return true;
  }

  // ============ TOP frame 面板管理（供消息调用） ============
  let graceClosePending = null; // 宽限期定时器

  function showPopupTop(url, fileType, anchorRect) {
    // 收到 iframe 的 anchorRect → 传给 showPopup 让它挨着链接定位
    showPopup(url, null, fileType, { anchorRect });
  }

  // ============ iframe → TOP frame 通讯 ============
  // iframe 里 hover PDF 时，把链接坐标一起传过去，让面板挨着链接显示
  // 关键：必须把 iframe 视口坐标转换成浏览器绝对视口坐标！
  function getAbsoluteViewportRect(el) {
    const r = el.getBoundingClientRect();
    let ox = 0, oy = 0;
    try {
      let win = window;
      // 向上逐层累加每一级 iframe 在父窗口里的偏移
      while (win && win !== win.parent) {
        const fe = win.frameElement;
        if (!fe) break;
        const fr = fe.getBoundingClientRect();
        ox += fr.left;
        oy += fr.top;
        win = win.parent;
      }
    } catch (_) { /* 跨域 iframe 可能访问 frameElement 抛错 */ }
    return {
      top: Math.round(r.top + oy),
      left: Math.round(r.left + ox),
      right: Math.round(r.right + ox),
      bottom: Math.round(r.bottom + oy),
      width: Math.round(r.width),
      height: Math.round(r.height),
    };
  }

  function notifyTopCreatePanel(url, fileType, anchorEl) {
    if (!chrome || !chrome.runtime || !chrome.runtime.sendMessage) return;
    const absRect = getAbsoluteViewportRect(anchorEl);
    console.log(TAG, '[iframe] 发送绝对坐标:', absRect, 'iframe viewport:', window.innerWidth, 'x', window.innerHeight);
    chrome.runtime.sendMessage({
      type: 'PHP_IFRAME_HOVER',
      url, fileType,
      anchorRect: absRect,
    }, (res) => {
      if (chrome.runtime.lastError) {
        console.warn(TAG, '通知 TOP frame 失败:', chrome.runtime.lastError.message);
      }
    });
  }
  // iframe 不立刻关面板，发一个"计划关闭"——TOP frame 如果面板刚被鼠标接管会取消
  let ifrClosePending = null;
  function notifyTopScheduleClose() {
    if (!chrome || !chrome.runtime || !chrome.runtime.sendMessage) return;
    chrome.runtime.sendMessage({ type: 'PHP_IFRAME_SCHEDULE_CLOSE' });
  }
  function notifyTopCancelClose() {
    if (!chrome || !chrome.runtime || !chrome.runtime.sendMessage) return;
    chrome.runtime.sendMessage({ type: 'PHP_IFRAME_CANCEL_CLOSE' });
  }

  // ============ 鼠标事件处理 ============
  function handleMouseOver(e) {
    if (!enabled) return;
    try {
      const a = e.target.closest('a[href]');
      if (!a) return;
      const fileType = getFileType(a);
      if (!fileType) return;

      if (lastHoveredLink === a) return;
      if (popupEl && popupEl.contains(e.target)) return;

      lastHoveredLink = a;
      const url = a.href;

      if (hoverTimer) clearTimeout(hoverTimer);
      if (closeTimer) clearTimeout(closeTimer);
      // 每次 hover 新链接：先取消之前可能挂起的 scheduleClose 定时器
      // 防止快速 hover A→离开→hover B 时 A 的定时器把 B 的面板也关了
      if (IS_IFRAME) notifyTopCancelClose();

      // PDF 预 fetch：hover 时后台偷偷让 background 下载
      // 面板弹出来时数据可能已经在路上了
      if (fileType === 'pdf') prefetchPdf(url);

      hoverTimer = setTimeout(() => {
        if (IS_IFRAME) {
          // iframe 里：带坐标通知 TOP frame 建面板
          notifyTopCreatePanel(url, fileType, a);
        } else {
          showPopup(url, a, fileType);
        }
      }, CONFIG.HOVER_DELAY);

      const onLeave = () => {
        a.removeEventListener('mouseleave', onLeave);
        if (hoverTimer) {
          clearTimeout(hoverTimer);
          hoverTimer = null;
        }
        lastHoveredLink = null;
        if (IS_IFRAME) {
          // 不立刻关！发"计划关闭"，TOP frame 如果面板刚被鼠标接管会取消
          notifyTopScheduleClose();
        } else {
          scheduleClose();
        }
      };
      a.addEventListener('mouseleave', onLeave);
    } catch (err) {
      console.warn(TAG, 'handleMouseOver 异常:', err);
    }
  }

  function scheduleClose() {
    if (closeTimer) clearTimeout(closeTimer);
    closeTimer = setTimeout(() => {
      closePopup();
    }, CONFIG.CLOSE_DELAY);
  }

  function handleKeyDown(e) {
    if (e.key === 'Escape' && popupEl) {
      closePopup();
      lastHoveredLink = null;
    }
  }

  function handleScroll() { if (popupEl) closePopup(); }
  function handleResize() { if (popupEl) closePopup(); }

  // ============ 预览面板 ============
  function showPopup(url, anchorEl, fileType, options) {
    options = options || {};
    const centered = !!options.centered;
    // 关键：每次新建面板都要清掉之前可能挂起的宽限期定时器！
    // 否则快速 hover A→离开→hover B，A 的定时器会把 B 的新面板也关了
    if (graceClosePending) {
      clearTimeout(graceClosePending);
      graceClosePending = null;
    }
    if (popupEl && currentPreviewUrl === url) return;
    closePopup();
    currentPreviewUrl = url;

    console.log(TAG, '打开预览:', fileType, url, centered ? '(TOP frame 居中)' : '');

    const panel = document.createElement('div');
    panel.className = 'php-panel';
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-label', fileType.toUpperCase() + ' 预览');
    panel.dataset.phpType = fileType;

    // 头部
    const header = document.createElement('div');
    header.className = 'php-header';

    // 左侧操作区：复制链接放最左边，鼠标一进来就能点到
    const leftActions = document.createElement('div');
    leftActions.className = 'php-actions php-actions-left';
    header.appendChild(leftActions);

    const title = document.createElement('div');
    title.className = 'php-title';
    title.textContent = extractFileName(url);
    title.title = url;
    header.appendChild(title);

    const typeBadge = document.createElement('span');
    typeBadge.className = 'php-type-badge php-type-' + fileType;
    typeBadge.textContent = fileType.toUpperCase();
    header.appendChild(typeBadge);

    const actions = document.createElement('div');
    actions.className = 'php-actions';

    const copyBtn = document.createElement('button');
    copyBtn.className = 'php-btn php-btn-copy';
    copyBtn.innerHTML = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg><span>复制链接</span>';
    copyBtn.title = '复制文件链接';
    copyBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      copyToClipboard(url, copyBtn);
    });
    leftActions.appendChild(copyBtn);

    const openBtn = document.createElement('button');
    openBtn.className = 'php-btn php-btn-open';
    openBtn.innerHTML = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/></svg>';
    openBtn.title = '在新标签页打开';
    openBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      window.open(url, '_blank', 'noopener');
    });
    actions.appendChild(openBtn);

    const closeBtn = document.createElement('button');
    closeBtn.className = 'php-btn php-btn-close';
    closeBtn.innerHTML = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>';
    closeBtn.title = '关闭 (Esc)';
    closeBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      closePopup();
      lastHoveredLink = null;
    });
    actions.appendChild(closeBtn);

    header.appendChild(actions);
    panel.appendChild(header);

    const body = document.createElement('div');
    body.className = 'php-body';
    panel.appendChild(body);

    const footer = document.createElement('div');
    footer.className = 'php-footer';
    footer.textContent = url;
    panel.appendChild(footer);

    panel.addEventListener('mouseenter', () => {
      if (closeTimer) { clearTimeout(closeTimer); closeTimer = null; }
      // 面板被鼠标接管：取消 TOP frame 的 grace close 定时器
      if (graceClosePending) {
        clearTimeout(graceClosePending);
        graceClosePending = null;
      }
    });
    panel.addEventListener('mouseleave', () => {
      // 面板被鼠标离：如果是 iframe 请求来的，让 iframe 再决定要不要关
      // 如果是 TOP frame 自己的，按原来的 scheduleClose
      scheduleClose();
    });

    positionPanel(panel, anchorEl, options);

    // 检查权限：有些页面 chrome:// / edge:// / about:blank 不允许注入 DOM
    try {
      document.documentElement.appendChild(panel);
      popupEl = panel;
    } catch (err) {
      console.warn(TAG, '挂载面板失败:', err);
      try { panel.remove(); } catch (_) {}
      return;
    }

    // 内容分发
    try {
      if (fileType === 'pdf') {
        renderPdf(body, url);
      } else if (fileType === 'tiff') {
        renderTiff(body, url);
      }
    } catch (err) {
      console.warn(TAG, '渲染异常:', err);
      body.innerHTML = errorHtml('渲染失败: ' + err.message, url);
    }
  }

  function extractFileName(url) {
    try {
      const cleanPath = url.split('?')[0].split('#')[0];
      const name = decodeURIComponent(cleanPath.split('/').pop() || 'document');
      return name;
    } catch {
      return 'document';
    }
  }

  // ============ 智能 fetch：直接 fetch 失败时自动走 background 代理 ============
  // 背景 service worker 不受页面 CORS 限制
  async function smartFetch(url) {
    // 第一次：直接 fetch（同域页面零延迟）
    try {
      const res = await fetch(url);
      if (!res.ok) {
        // HTTP 错误也降级到代理试试
        console.log(TAG, '直接 fetch HTTP ' + res.status + ', 降级到 background 代理');
      } else {
        return { ok: true, buffer: await res.arrayBuffer(), source: 'direct' };
      }
    } catch (err) {
      // 大概率是 CORS 错误
      console.log(TAG, '直接 fetch 被 CORS 拦截, 走 background 代理:', err.message);
    }

    // 降级：通过 background service worker 代理
    // 注意：chrome.runtime.sendMessage 用 JSON 序列化，ArrayBuffer 传过来会变成空对象！
    // 所以必须让 background 返回 base64 字符串，这里再还原成字节
    try {
      const resp = await new Promise((resolve, reject) => {
        if (!chrome || !chrome.runtime || !chrome.runtime.sendMessage) {
          reject(new Error('chrome.runtime 不可用'));
          return;
        }
        chrome.runtime.sendMessage({ type: 'PHP_FETCH_BASE64', url }, (res) => {
          if (chrome.runtime.lastError) {
            reject(new Error(chrome.runtime.lastError.message));
          } else {
            resolve(res);
          }
        });
      });

      if (resp && resp.ok && resp.base64) {
        const bytes = b64ToUint8Array(resp.base64);
        console.log(TAG, 'background 代理 fetch 成功, size=', bytes.length, 'B, type=', resp.contentType);
        return { ok: true, buffer: bytes, source: 'background', contentType: resp.contentType };
      } else {
        throw new Error(resp && resp.error ? resp.error : 'background fetch 失败');
      }
    } catch (err2) {
      console.warn(TAG, 'background 代理也失败:', err2.message);
      throw err2;
    }
  }

  // ============ PDF：智能降级 + 域名缓存 + 预加载 ============
  // 已知被 X-Frame-Options 拦的域名 → 直接走 Blob URL（零等待）
  // 未知 → 先试 800ms direct iframe（比之前 3s 快 4 倍），超时立刻降级
  // hover 时后台偷偷预 fetch（数据先跑起来）
  let currentBlobUrl = null;

  // 内存缓存：已知被拦的域名（从 background 查一次就自己记着）
  const knownBlockedHosts = new Set();

  function getHost(url) {
    try { return new URL(url).host; } catch { return ''; }
  }

  function b64ToUint8Array(b64) {
    const binary = atob(b64);
    const len = binary.length;
    const bytes = new Uint8Array(len);
    for (let i = 0; i < len; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }

  // 预 fetch：hover 事件触发时（面板还没弹）就偷偷让 background 去下载
  // background 自己有 HTTP 缓存，真正 fetch 时会很快甚至命中缓存
  let prefetchTimer = null;
  function prefetchPdf(url) {
    if (!url) return;
    if (!chrome || !chrome.runtime || !chrome.runtime.sendMessage) return;
    if (prefetchTimer) { clearTimeout(prefetchTimer); prefetchTimer = null; }
    // 等 HOVER_DELAY 过一点才预 fetch，避免用户快速扫过所有链接都触发
    prefetchTimer = setTimeout(() => {
      chrome.runtime.sendMessage({ type: 'PHP_FETCH_BASE64', url }, () => {
        // background 负责缓存 response，我们这里不关心结果
        prefetchTimer = null;
      });
    }, 50); // hover 50ms 后预 fetch
  }

  // 本地快速查：这个 host 会不会被 iframe 拦？
  async function isHostBlockedCached(url) {
    const host = getHost(url);
    if (!host) return false;
    if (knownBlockedHosts.has(host)) return true;
    // 第一次问 background
    try {
      const res = await new Promise((resolve) => {
        chrome.runtime.sendMessage({ type: 'PHP_IS_BLOCKED', host }, (r) => resolve(r));
      });
      if (res && res.blocked) {
        knownBlockedHosts.add(host);
        return true;
      }
    } catch (_) {}
    return false;
  }

  function renderPdf(body, url) {
    const loading = document.createElement('div');
    loading.className = 'php-loading';
    loading.innerHTML = '<div class="php-spinner"></div><div>加载 PDF 中...</div>';
    body.appendChild(loading);

    const host = getHost(url);
    const alreadyKnownBlocked = knownBlockedHosts.has(host);

    // 如果已知会被拦，直接走 Blob URL——零等待！
    if (alreadyKnownBlocked) {
      console.log(TAG, '已知被拦域名, 直接走 Blob URL:', host);
      loading.innerHTML = '<div class="php-spinner"></div><div>加载 PDF 中 (Blobl)...</div>';
      doBlobPdf(url, body, loading);
      return;
    }

    // 未知域名：先问 background（极快，内存查询），同时启动 direct iframe
    // 如果 background 说会被拦 → 直接跳过 direct，走 Blob
    const hostCheckPromise = isHostBlockedCached(url);

    const iframe = document.createElement('iframe');
    iframe.className = 'php-iframe';
    iframe.setAttribute('loading', 'lazy');
    iframe.style.display = 'none';

    let settled = false;
    let directTimer = null;

    const onDirectSuccess = () => {
      if (settled) return;
      settled = true;
      if (directTimer) { clearTimeout(directTimer); directTimer = null; }
      loading.remove();
      iframe.style.display = 'block';
      console.log(TAG, 'PDF 原生渲染成功 (直接 iframe)');
    };

    const doDirect = () => {
      iframe.addEventListener('load', onDirectSuccess);
      // 比之前 3000ms 短多了：800ms 足够正常服务器返回 load
      // 如果 800ms 没 load → 大概率是被拦了，立刻降级
      directTimer = setTimeout(() => {
        if (settled) return;
        settled = true;
        if (directTimer) { clearTimeout(directTimer); directTimer = null; }
        iframe.remove();
        loading.innerHTML = '<div class="php-spinner"></div><div>加载 PDF 中 (Blob)...</div>';
        doBlobPdf(url, body, loading);
      }, 800);
      iframe.src = url;
      body.appendChild(iframe);
    };

    // 先等 background 的查询结果（1ms 级别），同时并发发起 direct iframe
    // 如果 background 说会被拦 → 直接跳过 direct，走 Blob
    Promise.race([
      hostCheckPromise.then((blocked) => blocked ? { blocked: true } : null),
      new Promise((r) => setTimeout(() => r({ blocked: false }), 300)), // 最多等 300ms
    ]).then((decision) => {
      if (settled) return;
      if (decision && decision.blocked) {
        console.log(TAG, 'background 提示域名会被拦, 直接走 Blob URL:', host);
        iframe.remove();
        loading.innerHTML = '<div class="php-spinner"></div><div>加载 PDF 中 (Blob)...</div>';
        doBlobPdf(url, body, loading);
      } else {
        doDirect();
      }
    });
  }

  // 核心：background fetch → base64 → Blob → iframe
  async function doBlobPdf(url, body, loadingEl) {
    if (!chrome || !chrome.runtime || !chrome.runtime.sendMessage) {
      loadingEl.innerHTML = errorHtml('chrome.runtime 不可用', url);
      return;
    }

    try {
      const res = await new Promise((resolve, reject) => {
        chrome.runtime.sendMessage({ type: 'PHP_FETCH_BASE64', url }, (r) => {
          if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
          else if (r && r.ok) resolve(r);
          else reject(new Error(r && r.error ? r.error : 'fetch 失败'));
        });
      });

      console.log(TAG, 'Blob fetch 成功, size=', res.size, 'B');

      // 记住这个 host，下次不用等了
      const host = getHost(url);
      if (host) knownBlockedHosts.add(host);

      const bytes = b64ToUint8Array(res.base64);
      const blob = new Blob([bytes], { type: res.contentType || 'application/pdf' });
      const blobUrl = URL.createObjectURL(blob);
      if (currentBlobUrl) { try { URL.revokeObjectURL(currentBlobUrl); } catch (_) {} }
      currentBlobUrl = blobUrl;

      const iframe2 = document.createElement('iframe');
      iframe2.className = 'php-iframe';
      iframe2.style.display = 'none';
      iframe2.src = blobUrl;

      iframe2.addEventListener('load', () => {
        loadingEl.remove();
        iframe2.style.display = 'block';
        console.log(TAG, 'PDF 原生渲染成功 (Blob URL)');
      });

      // Blob URL 不会被拦，60 秒够用
      const t = setTimeout(() => {
        if (iframe2.style.display !== 'block') {
          loadingEl.innerHTML = errorHtml('PDF 加载超时', url);
          iframe2.remove();
        }
      }, 60000);

      body.appendChild(iframe2);
    } catch (err) {
      console.warn(TAG, 'Blob 加载也失败:', err);
      loadingEl.innerHTML = errorHtml('PDF 加载失败：' + (err.message || '未知错误'), url);
    }
  }

  // ============ TIFF ============
  // 检查文件头，识别真实内容类型
  // （服务器有时会把 .tif 请求返回成网页/PNG/JPEG，或返回登录页）
  function sniffKind(bytes) {
    if (!bytes || bytes.length < 4) return 'empty';
    const b = bytes;
    if (b[0] === 0x49 && b[1] === 0x49 && b[2] === 0x2A && b[3] === 0x00) return 'tiff';      // II*\0
    if (b[0] === 0x4D && b[1] === 0x4D && b[2] === 0x00 && b[3] === 0x2A) return 'tiff';      // MM\0*
    if (b[0] === 0x49 && b[1] === 0x49 && b[2] === 0x2B && b[3] === 0x00) return 'bigtiff';   // BigTIFF LE
    if (b[0] === 0x4D && b[1] === 0x4D && b[2] === 0x00 && b[3] === 0x2B) return 'bigtiff';   // BigTIFF BE
    if (b[0] === 0x25 && b[1] === 0x50 && b[2] === 0x44 && b[3] === 0x46) return 'pdf';       // %PDF
    if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4E && b[3] === 0x47) return 'png';
    if (b[0] === 0xFF && b[1] === 0xD8 && b[2] === 0xFF) return 'jpeg';
    if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return 'gif';
    if (b[0] === 0x42 && b[1] === 0x4D) return 'bmp';
    if (b[0] === 0x3C) return 'html';
    return 'unknown';
  }

  function hexHead(bytes, n) {
    n = n || 8;
    let s = '';
    for (let i = 0; i < Math.min(n, bytes.length); i++) {
      s += bytes[i].toString(16).padStart(2, '0') + ' ';
    }
    return s.trim();
  }

  // 后端返回的其实是浏览器能直接显示的图片（PNG/JPEG/GIF/BMP）→ 直接画出来
  function showBlobImage(body, loadingEl, bytes, kind) {
    const mimeMap = { png: 'image/png', jpeg: 'image/jpeg', gif: 'image/gif', bmp: 'image/bmp' };
    const blobUrl = URL.createObjectURL(new Blob([bytes], { type: mimeMap[kind] || 'application/octet-stream' }));
    const wrap = document.createElement('div');
    wrap.className = 'php-tiff-stage';
    wrap.style.padding = '10px';
    wrap.style.boxSizing = 'border-box';
    const img = document.createElement('img');
    img.className = 'php-tiff-img';
    img.src = blobUrl;
    img.style.display = 'none';
    img.onload = () => {
      loadingEl.remove();
      img.style.display = 'block';
    };
    wrap.appendChild(img);
    body.appendChild(wrap);
  }

  function renderTiff(body, url) {
    const loading = document.createElement('div');
    loading.className = 'php-loading';
    loading.innerHTML = '<div class="php-spinner"></div><div>加载 TIFF 图像中...</div>';
    body.appendChild(loading);

    const container = document.createElement('div');
    container.className = 'php-tiff-container';
    container.style.display = 'none';
    body.appendChild(container);

    if (typeof window.Tiff !== 'function') {
      loading.innerHTML = errorHtml('TIFF 解码器未加载，请刷新页面重试', url);
      return;
    }

    let fetchTimeout = null;
    let settled = false;

    const onSettled = () => {
      settled = true;
      if (fetchTimeout) { clearTimeout(fetchTimeout); fetchTimeout = null; }
    };

    fetchTimeout = setTimeout(() => {
      if (!settled) {
        onSettled();
        loading.innerHTML = errorHtml('TIFF 文件加载超时（跨域或过大）', url);
      }
    }, CONFIG.TIFF_FETCH_TIMEOUT);

    smartFetch(url)
      .then(({ buffer }) => {
        if (settled) return;
        onSettled();

        const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);

        // 下载到的其实不是 TIFF 时，先把真实内容识别出来，别直接报解码失败
        const kind = sniffKind(bytes);
        console.log(TAG, 'TIFF 链接实际内容类型:', kind, 'size=', bytes.length, 'B, head=', hexHead(bytes));

        if (kind === 'png' || kind === 'jpeg' || kind === 'gif' || kind === 'bmp') {
          container.remove();
          showBlobImage(body, loading, bytes, kind);
          return;
        }
        if (kind === 'pdf') {
          container.remove();
          const blobUrl = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }));
          const ifr = document.createElement('iframe');
          ifr.className = 'php-iframe';
          ifr.src = blobUrl;
          loading.remove();
          body.appendChild(ifr);
          return;
        }
        if (kind === 'html') {
          container.remove();
          loading.innerHTML = errorHtml('服务器返回的是网页而不是图片（可能需要先登录该文件服务器）', url);
          return;
        }
        if (kind !== 'tiff' && kind !== 'bigtiff') {
          container.remove();
          loading.innerHTML = errorHtml(
            '文件不是 TIFF（大小 ' + bytes.length + ' 字节，前 8 字节: ' + hexHead(bytes) + '）', url
          );
          return;
        }

        let tiff = null;
        try {
          tiff = new window.Tiff({ buffer: bytes });
          const count = tiff.countDirectory || 1;

          const canvasHost = document.createElement('div');
          canvasHost.className = 'php-tiff-stage';

          let pageIndex = 0;
          const MAX_W = CONFIG.POPUP_WIDTH - 24;
          const MAX_H = CONFIG.POPUP_HEIGHT - 140;

          const renderPage = (idx) => {
            canvasHost.innerHTML = '';
            tiff.setDirectory(idx);
            const page = tiff.toCanvas();
            if (!page) throw new Error('无法解码 TIFF 第 ' + (idx + 1) + ' 页');

            const pw = page.width || tiff.width();
            const ph = page.height || tiff.height();

            let w = pw;
            let h = ph;
            const ratio = Math.min(MAX_W / w, MAX_H / h, 1);
            w = Math.round(w * ratio);
            h = Math.round(h * ratio);

            const scaled = document.createElement('canvas');
            scaled.width = w;
            scaled.height = h;
            scaled.style.display = 'block';
            scaled.style.margin = 'auto';
            scaled.getContext('2d').drawImage(page, 0, 0, w, h);
            canvasHost.appendChild(scaled);
          };

          loading.style.display = 'none';
          container.style.display = 'flex';
          container.style.flexDirection = 'column';
          container.style.gap = '6px';
          container.appendChild(canvasHost);
          renderPage(0);

          if (count > 1) {
            const nav = document.createElement('div');
            nav.className = 'php-tiff-nav';
            nav.innerHTML = `
              <button class="php-tiff-btn php-tiff-prev" title="上一页">
                <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 18 9 12 15 6"/></svg>
              </button>
              <span class="php-tiff-page">1 / ${count}</span>
              <button class="php-tiff-btn php-tiff-next" title="下一页">
                <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"/></svg>
              </button>
            `;
            container.appendChild(nav);

            const pageLabel = nav.querySelector('.php-tiff-page');
            const prevBtn = nav.querySelector('.php-tiff-prev');
            const nextBtn = nav.querySelector('.php-tiff-next');
            prevBtn.disabled = true;

            prevBtn.addEventListener('click', (e) => {
              e.stopPropagation();
              if (pageIndex <= 0) return;
              pageIndex--;
              renderPage(pageIndex);
              pageLabel.textContent = `${pageIndex + 1} / ${count}`;
              prevBtn.disabled = pageIndex === 0;
              nextBtn.disabled = pageIndex === count - 1;
            });
            nextBtn.addEventListener('click', (e) => {
              e.stopPropagation();
              if (pageIndex >= count - 1) return;
              pageIndex++;
              renderPage(pageIndex);
              pageLabel.textContent = `${pageIndex + 1} / ${count}`;
              prevBtn.disabled = pageIndex === 0;
              nextBtn.disabled = pageIndex === count - 1;
            });
          }
        } catch (err) {
          console.warn(TAG, 'TIFF decode failed:', err);
          let msg = err && err.message ? err.message : '未知错误';
          if (msg.indexOf('TIFFOpen') !== -1) {
            msg = '文件头无法识别（可能采用了不支持的压缩方式，或文件被截断/损坏）';
          }
          loading.innerHTML = errorHtml('TIFF 解码失败：' + msg, url);
        }
      })
      .catch((err) => {
        if (settled) return;
        onSettled();
        console.warn(TAG, 'TIFF fetch failed:', err);
        loading.innerHTML = errorHtml('TIFF 加载失败：' + (err.message || '跨域或网络错误'), url);
      });
  }

  function errorHtml(message, url) {
    return `
      <div class="php-error">
        <svg viewBox="0 0 24 24" width="32" height="32" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>
        <div>${message}</div>
        <a href="${url}" target="_blank" rel="noopener" class="php-btn php-btn-primary" style="margin-top:12px;">在新标签页打开</a>
      </div>`;
  }

  // ============ 定位 ============
  function positionPanel(panel, anchorEl, options) {
    options = options || {};
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const W = CONFIG.POPUP_WIDTH;
    const H = CONFIG.POPUP_HEIGHT;
    const GAP = 24;        // 面板与视口边缘的最小距离
    const ANCHOR_GAP = 56; // 面板与链接之间的水平距离（离远点，避免遮住下一个链接）

    panel.style.width = W + 'px';
    panel.style.height = H + 'px';

    // anchorEl 为 null → 从 iframe 请求，有 anchorRect 就挨着链接定位
    if (!anchorEl) {
      // 优先用 iframe 传来的 anchorRect（面板挨着链接！）
      const ar = options && options.anchorRect;
      if (ar && typeof ar.left === 'number' && ar.right !== undefined) {
        // 尝试放在链接右侧（右边有空间就右边，没空间就左边）
        let left = ar.right + ANCHOR_GAP;
        let top = ar.top;
        // 右边空间不够？放左边
        if (left + W > vw - GAP) {
          left = ar.left - W - ANCHOR_GAP;
          if (left < GAP) left = GAP;
        }
        // 垂直边界保护
        top = Math.max(GAP, Math.min(top, vh - H - GAP));
        panel.style.left = left + 'px';
        panel.style.top = top + 'px';
        return;
      }
      // 没有坐标 → 靠右显示（兜底）
      panel.style.left = Math.max(GAP, vw - W - 20) + 'px';
      panel.style.top = Math.max(GAP, (vh - H) / 2) + 'px';
      return;
    }

    const rect = anchorEl.getBoundingClientRect();
    let left = rect.right + ANCHOR_GAP;
    let top = rect.top;

    if (left + W > vw - GAP) {
      left = rect.left - W - ANCHOR_GAP;
      if (left < GAP) {
        left = Math.max(GAP, vw - W - GAP);
      }
    }
    if (top + H > vh - GAP) {
      top = vh - H - GAP;
    }
    if (top < GAP) {
      top = GAP;
    }

    panel.style.left = left + 'px';
    panel.style.top = top + 'px';
  }

  function closePopup() {
    if (hoverTimer) { clearTimeout(hoverTimer); hoverTimer = null; }
    if (closeTimer) { clearTimeout(closeTimer); closeTimer = null; }
    if (popupEl && popupEl.parentNode) {
      popupEl.classList.add('php-fade-out');
      const el = popupEl;
      setTimeout(() => { if (el.parentNode) el.parentNode.removeChild(el); }, 150);
    }
    // 释放 Blob URL（如果用了的话）
    if (currentBlobUrl) {
      try { URL.revokeObjectURL(currentBlobUrl); } catch (_) {}
      currentBlobUrl = null;
    }
    popupEl = null;
    currentPreviewUrl = null;
  }

  // ============ 复制 ============
  function copyToClipboard(text, btn) {
    const originalHTML = btn.innerHTML;
    const setBtnState = (html) => {
      btn.innerHTML = html;
      setTimeout(() => { btn.innerHTML = originalHTML; }, 1800);
    };

    const successHtml = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg><span>已复制</span>';
    const failHtml = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg><span>复制失败</span>';

    if (navigator.clipboard && window.isSecureContext) {
      navigator.clipboard.writeText(text).then(
        () => setBtnState(successHtml),
        () => fallbackCopy(text, btn, successHtml, failHtml)
      );
    } else {
      fallbackCopy(text, btn, successHtml, failHtml);
    }
  }

  function fallbackCopy(text, btn, successHtml, failHtml) {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.left = '-9999px';
      ta.style.top = '0';
      document.body.appendChild(ta);
      ta.select();
      ta.setSelectionRange(0, text.length);
      const ok = document.execCommand('copy');
      document.body.removeChild(ta);
      btn.innerHTML = ok ? successHtml : failHtml;
    } catch {
      btn.innerHTML = failHtml;
    }
    setTimeout(() => { /* 按钮恢复 */ }, 0);
  }

  // ============ 启动 ============
  try {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', init, { once: true });
    } else {
      init();
    }
  } catch (e) {
    console.warn(TAG, '启动顶层异常:', e);
  }

  window.addEventListener('pagehide', () => {
    detachAll();
    closePopup();
  });
})();
