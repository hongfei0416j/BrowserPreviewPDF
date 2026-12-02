# PDF & TIFF Hover Preview

> Chrome 扩展 · Manifest V3 · 鼠标悬停 PDF/TIFF 链接即弹预览窗口

## ✨ 功能

| 特性 | 说明 |
|------|------|
| **悬停预览** | 鼠标悬停 `.pdf` / `.tif` / `.tiff` 链接 200ms → 自动弹出预览面板 |
| **位置智能** | 面板紧贴链接右侧显示（右边不够自动换左边），24px 间距不挡下一个链接 |
| **极速加载** | Chrome 内置 PDF viewer 原生渲染，比任何 JS 库都快都清晰 |
| **X-Frame-Options 绕过** | 服务器返回 `DENY` / `SAMEORIGIN` 也能预览（Background Service Worker + Blob URL） |
| **跨域支持** | 跨域 PDF 不用服务器改 CORS 头（Service Worker fetch 不受页面 CORS 限制） |
| **域名缓存** | 首次识别被拦域名后，后续所有同域名 PDF 直接走 Blob URL，零降级等待 |
| **预加载** | 鼠标进入链接 50ms 后后台偷偷 fetch，面板弹出来时数据可能已经到了 |
| **iframe 支持** | `all_frames: true` + 多层级坐标换算，iframe 里的 PDF 链接也能精准预览 |
| **复制链接** | 一键复制 PDF 完整地址到剪贴板 |
| **快捷键关闭** | `Esc` 键立即关闭预览面板 |
| **禁用/启用** | 点击工具栏图标一键切换 |
| **TIFF 支持** | tiff.js 解码 → Canvas 渲染，支持多页翻页 |
| **暗色模式** | 跟随系统自动切换 |

## 🚀 安装

### 方式一：加载已解压的扩展（推荐）

1. 打开 Chrome，地址栏输入 `chrome://extensions/`
2. 右上角打开 **开发者模式**
3. 点击 **加载已解压的扩展程序**
4. 选择本项目文件夹 `BrowserPreviewPDF`
5. 工具栏出现红色 PDF 图标 → 安装成功

### 方式二：打包成 .crx

```bash
# 打开 chrome://extensions/ → 开发者模式 → 打包扩展程序
# 选择 BrowserPreviewPDF 目录 → 生成 BrowserPreviewPDF.crx
```

## 🧠 技术亮点

### PDF 渲染三层降级（99% 覆盖）

```
1. 直接 iframe 加载（Chrome 内置 viewer，秒开）
   ├─ 成功 → 原生渲染
   └─ 800ms 没 load（大概率是 X-Frame-Options: DENY）
      ↓
2. 查域名缓存 → 已知被拦直接走 Blob URL（零等待！）
   ↓
3. Background Service Worker fetch（不受页面 CORS 限制）
   → base64 传回 TOP frame → Blob URL → iframe 加载
```

**Blob URL 为什么能绕开 X-Frame-Options？**
- Blob URL 是 `blob:http://origin/uuid` 格式，浏览器当作**页面同源资源**
- 没有 HTTP 响应头 → X-Frame-Options / CORS frame-ancestors 统统不存在
- Chrome 内置 PDF viewer 能直接加载 Blob URL ✅

### iframe → TOP frame 坐标换算

PDF 链接在 iframe 里，但预览面板必须创建在 TOP frame（否则会被 iframe 边界截断）。难点是**两个不同坐标系**！

```javascript
// 向上逐层累加每一级 iframe 在父窗口里的偏移
while (win && win !== win.parent) {
  ox += win.frameElement.getBoundingClientRect().left;
  oy += win.frameElement.getBoundingClientRect().top;
  win = win.parent;
}
// 得到链接在浏览器视口里的真实绝对坐标
```

### 关闭时序安全（竞态防御）

```
鼠标离开 iframe 链接 → 不立刻关！
  发 PHP_IFRAME_SCHEDULE_CLOSE → TOP frame 启动 800ms 宽限期
    ├─ 800ms 内 hover 新链接 → PHP_IFRAME_CANCEL_CLOSE + showPopup 清 graceClosePending
    ├─ 鼠标到面板上 → panel.mouseenter 清 graceClosePending
    └─ 800ms 到点 → closePopup()
```

### Background Service Worker 不受页面 CORS 限制

```
Content Script (iframe 里)              Background Service Worker
    │                                         │
    ├─ fetch(url) 被浏览器 CORS 拦 ❌         │
    │                                         │
    ├─ 发消息 { type: 'PHP_FETCH_BASE64' } ──▶│
    │                                         ├─ fetch(url) ✅（Worker 不受页面 CORS）
    │                                         ├─ 检测 X-Frame-Options → 按域名缓存
    │◀─────────── 传回 ArrayBuffer/base64 ────┤
    ├─ 生成 Blob URL → iframe 加载 ✅          │
```

## 📁 项目结构

```
BrowserPreviewPDF/
├── manifest.json          MV3 清单
├── content.js             核心逻辑：链接检测 + 弹窗 + 复制 + 渲染
├── content.css            面板样式
├── background.js          Service Worker（消息路由 + 跨域 fetch + 域名缓存）
├── popup.html             工具栏图标弹窗（开关）
├── popup.js               开关逻辑
├── icons/                 16/48/128 px 图标
│   ├── icon16.png
│   ├── icon48.png
│   └── icon128.png
└── libs/                  第三方离线库
    ├── tiff.min.js        TIFF 解码（离线打包）
    ├── pdf.min.js         PDF.js（备用，当前用原生 viewer）
    └── pdf.worker.min.js  PDF.js Worker
```

## 🔧 构建

纯静态扩展，**不需要构建**。直接加载文件夹即可。

## 🌐 内网环境

扩展**完全离线可用**（所有库都打包进扩展，无 CDN 依赖）。

| 场景 | 支持 |
|------|------|
| 内网 HTTP 服务器上的 PDF | ✅ |
| file:// 本地路径 | ✅ |
| 跨域 + 无 CORS 头 | ✅（Background Worker 代理 fetch） |
| X-Frame-Options: DENY | ✅（Blob URL 绕过） |

唯一不支持的：服务器返回的 PDF 需要 **HTTP Basic 认证 + 特殊 Cookie**，Background Worker fetch 默认 `credentials: 'omit'`，需要可以改成 `'include'`。

## 🔄 版本历史

### v1.3.9
- **[style]** 「复制链接」按钮移到面板头部最左侧，方便点击

### v1.3.8
- **[style]** 预览面板与链接的水平间距 24px → 56px，避免遮挡下一个链接

### v1.3.7
- **[fix]** TIFF 一直报 `The function TIFFOpen returns NULL`：`chrome.runtime.sendMessage` 用 JSON 序列化，ArrayBuffer 会变成 `{}`，改为 background 返回 base64 再还原字节
- **[feat]** TIFF 链接返回的其实是 PNG/JPEG/GIF/BMP/PDF/网页时自动识别并正确渲染，错误提示可定位原因
- **[feat]** background fetch 改用 `credentials: 'include'`，支持需要登录 Cookie 的内网文件服务器

### v1.3.6
- **[fix]** 竞态条件：快速扫链接不再秒开秒关
- `showPopup` 开头清 `graceClosePending`
- iframe hover 新链接先发 `notifyTopCancelClose()`

### v1.3.5
- **[fix]** iframe 坐标系错位：`getAbsoluteViewportRect()` 向上逐层累加 iframe 偏移

### v1.3.4
- **[feat]** 面板挨着链接定位（用绝对坐标）
- **[feat]** 800ms 宽限期 + 面板 mouseenter 接管关闭
- 鼠标轻轻一挪就能到面板上

### v1.3.3
- **[feat]** 面板尺寸 520×660 → 720×900（面积翻倍）

### v1.3.2
- **[perf]** X-Frame-Options 域名缓存 → 已知被拦域名零降级等待
- **[perf]** 预 fetch → hover 时后台偷偷下载
- **[perf]** 800ms 快速降级（从 3000ms）

### v1.3.1
- **[feat]** Blob URL 绕过 X-Frame-Options: DENY
- Background Worker `PHP_FETCH_BASE64` 端点

### v1.3.0
- **[feat]** 支持 TIFF 预览（tiff.js + Canvas）
- **[feat]** iframe 内链接支持（`all_frames: true`）
- PDF 渲染链路：iframe（快速）→ Background fetch + Blob URL（绕限制）

### v1.2.0
- 支持 iframe 内 PDF 链接

### v1.1.0
- 支持 TIFF 预览

### v1.0.0
- 初始版本：悬停预览 + 复制链接 + 新标签页打开

## 📄 License

MIT
