const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { pathToFileURL } = require('node:url');
const { BrowserWindow, nativeImage } = require('electron');
const { INFOGRAPHIC_ICONS, ICON_ALIASES, FALLBACK_ICON_SVG } = require('../resources/coding-render/infographicIcons.cjs');

const DEFAULT_COMPONENT_CONCURRENCY = 5;
const MIN_COMPONENT_CONCURRENCY = 1;
const MAX_COMPONENT_CONCURRENCY = 20;
/** HTML 与 SVG 配图统一设计宽度，与生成 Prompt 一致；导出 Word 时再等比缩小 */
const HTML_DESIGN_WIDTH = 1240;
/** HTML 与 SVG 画布沿用正文画框比例，尺寸包含安全边距 */
const CODING_FRAME_HEIGHTS = { square: 1240, wide: 827, tall: 1653, panorama: 698 };
const HTML_CANVAS_PADDING = 40;
/** HTML 与 SVG 使用 2 倍像素输出，兼顾清晰度和长图内存占用 */
const HTML_CAPTURE_SCALE = 2;
/** HTML 中可见文字的最小设计字号，缩入 Word 后仍保持可读 */
const HTML_MIN_TEXT_FONT_SIZE = 24;
/** SVG 中可见文字经缩放折算后的最小显示字号 */
const SVG_MIN_TEXT_FONT_SIZE = 20;
/** HTML 高度超过该值后会在 Word 中触发二次缩小 */
const HTML_MAX_DESIGN_HEIGHT = 1800;
const CODING_RENDER_TIMEOUT_MS = 120000;
const ISO_SCRIPT_TIMEOUT_MS = 1500;
const INFOGRAPHIC_RENDER_WAIT_MS = 12000;
const ISO_KIT_PATH = path.join(__dirname, '../resources/coding-render/iso-kit.mjs');
const MAX_CAPTURE_SEGMENT_HEIGHT = 8192;
const LAYOUT_SETTLE_MS = 120;
const PAUSE_POLL_MS = 100;
const RENDER_WINDOW_IDLE_TTL_MS = 180000;

let serviceInstance = null;
let cachedInfographicBundle = null;
let cachedBidIsoKitPromise = null;

// 若调用方已请求暂停则立即抛出。
function throwIfPaused(options, fallbackMessage = '转图已暂停') {
  if (options?.isPauseRequested?.()) {
    throw options.createPauseError?.() || new Error(fallbackMessage);
  }
}

// 限制组件并发量到合法区间。
function clampConcurrency(value, fallback = DEFAULT_COMPONENT_CONCURRENCY) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(MAX_COMPONENT_CONCURRENCY, Math.max(MIN_COMPONENT_CONCURRENCY, Math.round(number)));
}

// 等待指定毫秒。
function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// 创建隐藏渲染窗口。
function createRenderWindow(width, height) {
  const win = new BrowserWindow({
    width: Math.max(1, Math.round(width)),
    height: Math.max(1, Math.round(height)),
    show: false,
    frame: false,
    transparent: false,
    backgroundColor: '#ffffff',
    webPreferences: {
      offscreen: true,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: false,
      backgroundThrottling: false,
    },
  });
  win.setMenuBarVisibility(false);
  return win;
}

// 监听窗口关闭与渲染进程崩溃，避免隐藏窗口销毁后 loadURL / executeJavaScript 一直挂起。
function untilWindowGone(win, run) {
  return new Promise((resolve, reject) => {
    if (win.isDestroyed() || win.webContents.isDestroyed()) {
      reject(new Error('渲染窗口已关闭'));
      return;
    }
    const { webContents } = win;
    const onGone = () => reject(new Error('渲染窗口已关闭'));
    win.once('closed', onGone);
    webContents.once('destroyed', onGone);
    webContents.once('render-process-gone', onGone);
    Promise.resolve()
      .then(run)
      .then(resolve, reject)
      .finally(() => {
        if (!win.isDestroyed()) {
          win.removeListener('closed', onGone);
        }
        if (!webContents.isDestroyed()) {
          webContents.removeListener('destroyed', onGone);
          webContents.removeListener('render-process-gone', onGone);
        }
      });
  });
}

// 创建支持并发上限、同页面形态优先复用、空闲 180 秒自动回收及脏窗口淘汰的隐藏窗口池。
function createRenderWindowPool(getLimit, idleTtlMs = RENDER_WINDOW_IDLE_TTL_MS) {
  const idleEntries = [];
  const activeEntries = new Set();
  const queue = [];

  function clearIdleTimer(entry) {
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
  }

  function disposeEntry(entry) {
    clearIdleTimer(entry);
    const index = idleEntries.indexOf(entry);
    if (index !== -1) idleEntries.splice(index, 1);
    activeEntries.delete(entry);
    entry.reusable = false;
    entry.infographicReady = false;
    destroyWindow(entry.win);
  }

  function createEntry(width, height) {
    const win = createRenderWindow(width, height);
    const entry = {
      win,
      mode: 'empty',
      infographicReady: false,
      reusable: false,
      idleTimer: null,
    };
    const onBroken = () => {
      entry.reusable = false;
      if (!activeEntries.has(entry)) {
        disposeEntry(entry);
      }
    };
    win.once('closed', onBroken);
    win.webContents.once('destroyed', onBroken);
    win.webContents.once('render-process-gone', onBroken);
    return entry;
  }

  function acquireEntry(preferredMode, width, height, limit) {
    for (let i = idleEntries.length - 1; i >= 0; i -= 1) {
      if (idleEntries[i].win.isDestroyed() || idleEntries[i].win.webContents.isDestroyed()) {
        disposeEntry(idleEntries[i]);
      }
    }
    // 优先从尾部取最近归还的同形态热窗口，让低并发下多余窗口自然冷却到期回收。
    for (let i = idleEntries.length - 1; i >= 0; i -= 1) {
      if (idleEntries[i].mode === preferredMode) {
        const [entry] = idleEntries.splice(i, 1);
        clearIdleTimer(entry);
        return entry;
      }
    }
    if (activeEntries.size + idleEntries.length < limit) {
      return createEntry(width, height);
    }
    const entry = idleEntries.shift();
    clearIdleTimer(entry);
    return entry;
  }

  function releaseEntry(entry) {
    activeEntries.delete(entry);
    const limit = Math.max(1, Number(getLimit()) || DEFAULT_COMPONENT_CONCURRENCY);
    const canKeep = entry.reusable
      && !entry.win.isDestroyed()
      && !entry.win.webContents.isDestroyed()
      && (activeEntries.size + idleEntries.length) < limit;
    if (!canKeep) {
      disposeEntry(entry);
      return;
    }
    clearIdleTimer(entry);
    entry.idleTimer = setTimeout(() => {
      disposeEntry(entry);
    }, idleTtlMs);
    entry.idleTimer.unref?.();
    idleEntries.push(entry);
  }

  function pump() {
    const limit = Math.max(1, Number(getLimit()) || DEFAULT_COMPONENT_CONCURRENCY);
    while (activeEntries.size < limit && queue.length > 0) {
      const job = queue.shift();
      const entry = acquireEntry(job.preferredMode, job.width, job.height, limit);
      entry.reusable = false;
      activeEntries.add(entry);
      untilWindowGone(entry.win, () => job.task(entry))
        .then(job.resolve, job.reject)
        .finally(() => {
          releaseEntry(entry);
          pump();
        });
    }
  }

  function withWindow(preferredMode, width, height, task) {
    return new Promise((resolve, reject) => {
      queue.push({ preferredMode, width, height, task, resolve, reject });
      pump();
    });
  }

  function close() {
    while (queue.length > 0) {
      const job = queue.shift();
      job.reject(new Error('本地转图服务已关闭'));
    }
    for (const entry of [...idleEntries]) {
      disposeEntry(entry);
    }
    for (const entry of [...activeEntries]) {
      disposeEntry(entry);
    }
  }

  return { withWindow, close };
}

// 确保页面调试器已附着。
async function ensureDebugger(webContents) {
  if (!webContents.debugger.isAttached()) {
    webContents.debugger.attach('1.3');
  }
}

// 设置设备视口尺寸。
async function setDeviceMetrics(webContents, width, height, deviceScaleFactor = 1) {
  await ensureDebugger(webContents);
  await webContents.debugger.sendCommand('Emulation.setDeviceMetricsOverride', {
    width: Math.max(1, Math.round(width)),
    height: Math.max(1, Math.round(height)),
    deviceScaleFactor: Math.max(1, Number(deviceScaleFactor) || 1),
    mobile: false,
  });
}

// 截取指定矩形区域 PNG。
async function captureClip(webContents, clip) {
  await ensureDebugger(webContents);
  const result = await webContents.debugger.sendCommand('Page.captureScreenshot', {
    format: 'png',
    fromSurface: true,
    captureBeyondViewport: true,
    clip: {
      x: clip.x,
      y: clip.y,
      width: clip.width,
      height: clip.height,
      scale: 1,
    },
  });
  if (!result?.data) throw new Error('页面截图失败：未返回图像数据');
  return Buffer.from(result.data, 'base64');
}

// 返回 PNG 的实际像素尺寸。
function getPngResult(buffer, fallbackWidth, fallbackHeight) {
  const image = nativeImage.createFromBuffer(buffer);
  const size = image.isEmpty() ? {} : image.getSize();
  return {
    buffer,
    width: Math.max(1, Number(size.width) || fallbackWidth),
    height: Math.max(1, Number(size.height) || fallbackHeight),
  };
}

// 用 nativeImage 纵向无缝拼接多段 PNG，尺寸以截图的实际像素为准。
function stitchPngVertically(buffers) {
  const images = buffers.map((buffer) => {
    const image = nativeImage.createFromBuffer(buffer);
    return { image, size: image.getSize() };
  });
  const totalWidth = Math.max(1, ...images.map(({ size }) => size.width));
  const totalHeight = Math.max(1, images.reduce((sum, { size }) => sum + size.height, 0));
  const canvas = Buffer.alloc(totalWidth * totalHeight * 4, 255);
  let offsetY = 0;
  for (const { image, size } of images) {
    const bitmap = image.toBitmap();
    const rowBytes = size.width * 4;
    for (let y = 0; y < size.height; y += 1) {
      const srcStart = y * rowBytes;
      const destStart = ((offsetY + y) * totalWidth) * 4;
      bitmap.copy(canvas, destStart, srcStart, srcStart + rowBytes);
    }
    offsetY += size.height;
  }
  const stitched = nativeImage.createFromBitmap(canvas, { width: totalWidth, height: totalHeight });
  const png = stitched.toPNG();
  if (!png?.length) throw new Error('拼接截图失败');
  return { buffer: png, width: totalWidth, height: totalHeight };
}

// 按内容高度完整截图，必要时分段后无缝拼接。
async function captureFullContent(webContents, width, height, options = {}) {
  throwIfPaused(options);
  const safeWidth = Math.max(1, Math.round(width));
  const safeHeight = Math.max(1, Math.round(height));
  const captureScale = Math.max(1, Math.round(Number(options.captureScale) || 1));
  const maxSegmentHeight = Math.max(1, Math.floor(MAX_CAPTURE_SEGMENT_HEIGHT / captureScale));
  if (safeHeight <= maxSegmentHeight) {
    await setDeviceMetrics(webContents, safeWidth, safeHeight, captureScale);
    throwIfPaused(options);
    const buffer = await captureClip(webContents, {
      x: 0,
      y: 0,
      width: safeWidth,
      height: safeHeight,
    });
    return getPngResult(buffer, safeWidth * captureScale, safeHeight * captureScale);
  }

  const segments = [];
  let y = 0;
  while (y < safeHeight) {
    throwIfPaused(options);
    const segmentHeight = Math.min(maxSegmentHeight, safeHeight - y);
    await setDeviceMetrics(webContents, safeWidth, segmentHeight, captureScale);
    const buffer = await captureClip(webContents, {
      x: 0,
      y,
      width: safeWidth,
      height: segmentHeight,
    });
    segments.push(buffer);
    y += segmentHeight;
  }
  return stitchPngVertically(segments);
}

// 轮询页面资源与布局状态（单次不阻塞，便于主进程响应暂停）。
async function probeLayoutMetrics(webContents, minWidth) {
  const floorWidth = Math.max(1, Math.round(Number(minWidth) || 1));
  return webContents.executeJavaScript(`(() => {
    const root = document.documentElement;
    const body = document.body;
    const target = document.getElementById('yibiao-capture-root') || body || root;
    if (!target) return { ready: false, width: 0, height: 0 };
    const images = Array.from(document.images || []);
    const imagesReady = images.every((img) => img.complete);
    const fontsReady = !document.fonts || document.fonts.status === 'loaded' || document.fonts.status === 'idle';
    const rect = target.getBoundingClientRect();
    const width = Math.ceil(Math.max(
      rect.width,
      target.scrollWidth || 0,
      body?.scrollWidth || 0,
      root?.scrollWidth || 0,
      ${floorWidth},
    ));
    const height = Math.ceil(Math.max(
      rect.height,
      target.scrollHeight || 0,
      body?.scrollHeight || 0,
      root?.scrollHeight || 0,
      1,
    ));
    return { ready: imagesReady && fontsReady && width > 0 && height > 0, width, height };
  })()`, true);
}

// 在最终截图前，用浏览器实际排版结果检查模型生成 HTML 中可客观识别的文字和画布问题。
// 只检查文字的 transform；writing-mode 不在检查范围内，竖排文字保持允许。
function buildHtmlLayoutProbeScript() {
  return `(() => {
    const root=document.body;
    if(!root)return ['未找到截图画布'];
    const issues=[];
    const add=(value)=>{if(value&&!issues.includes(value)&&issues.length<12)issues.push(value)};
    const visible=(element)=>{const style=getComputedStyle(element);return style.display!=='none'&&style.visibility!=='hidden'&&Number(style.opacity||1)>0};
    const label=(element)=>{const tag=(element.tagName||'元素').toLowerCase();const className=String(element.className||'').trim().split(/\\s+/).filter(Boolean).slice(0,2).join('.');return className?tag+'.'+className:tag};
    const related=(left,right)=>left===right||left.contains(right)||right.contains(left);
    const canvasRect=root.getBoundingClientRect();
    const padding=getComputedStyle(root);
    const rootRect={left:canvasRect.left+parseFloat(padding.paddingLeft),right:canvasRect.right-parseFloat(padding.paddingRight),top:canvasRect.top+parseFloat(padding.paddingTop),bottom:canvasRect.bottom-parseFloat(padding.paddingBottom)};
    const minFontSize=${HTML_MIN_TEXT_FONT_SIZE};
    const textEntries=[];
    const walker=document.createTreeWalker(root,NodeFilter.SHOW_TEXT);
    let node;
    while((node=walker.nextNode())){
      if(!node.nodeValue||!node.nodeValue.trim())continue;
      const element=node.parentElement;
      if(!element||!visible(element)||['script','style','noscript'].includes(element.tagName.toLowerCase()))continue;
      const range=document.createRange();range.selectNodeContents(node);
      const rects=Array.from(range.getClientRects()).filter((rect)=>rect.width>0&&rect.height>0);
      if(rects.length)textEntries.push({element,rects});
    }
    const hasInvalidTransform=(transform)=>{
      if(!transform||transform==='none')return false;
      const match=transform.match(/^matrix\\(([^)]+)\\)$/);
      if(match){const values=match[1].split(',').map(Number);return values.length!==6||Math.abs(values[1])>.01||Math.abs(values[2])>.01||values[0]<0||values[3]<0||Math.abs(Math.abs(values[0])-1)>.01||Math.abs(Math.abs(values[3])-1)>.01}
      const matrix3d=transform.match(/^matrix3d\\(([^)]+)\\)$/);
      if(matrix3d){const values=matrix3d[1].split(',').map(Number);return values.length!==16||Math.abs(values[1])>.01||Math.abs(values[4])>.01||Math.abs(values[0]-1)>.01||Math.abs(values[5]-1)>.01||values[0]<0||values[5]<0}
      return true;
    };
    for(const entry of textEntries){
      for(let element=entry.element;element&&element!==root.parentElement;element=element.parentElement){
        const style=getComputedStyle(element);
        if(hasInvalidTransform(style.transform)){add('文字存在旋转、倒置、镜像或缩放变形：'+label(element));break}
        if(style.position==='fixed'||style.position==='sticky'){add('文字使用固定或粘性定位，截图布局不稳定：'+label(element));break}
      }
      const fontSize=parseFloat(getComputedStyle(entry.element).fontSize||'0');
      if(fontSize>0&&fontSize<minFontSize)add('文字字号过小：'+label(entry.element)+' 为 '+fontSize+'px，至少需要 '+minFontSize+'px');
      for(const rect of entry.rects){
        if(rect.left<rootRect.left-1||rect.right>rootRect.right+1||rect.top<rootRect.top-1||rect.bottom>rootRect.bottom+1){add('文字超出截图画布：'+label(entry.element));break}
        for(let element=entry.element;element&&element!==root.parentElement;element=element.parentElement){
          const style=getComputedStyle(element);
          const clipsX=['hidden','clip','scroll','auto'].includes(style.overflowX);
          const clipsY=['hidden','clip','scroll','auto'].includes(style.overflowY);
          const box=element.getBoundingClientRect();
          if((clipsX&&(rect.left<box.left-1||rect.right>box.right+1))||(clipsY&&(rect.top<box.top-1||rect.bottom>box.bottom+1))){add('文字被容器裁切：'+label(element));break}
          if(style.textOverflow==='ellipsis'&&element.scrollWidth>element.clientWidth+1){add('文字被省略截断：'+label(element));break}
        }
      }
    }
    for(let index=0;index<textEntries.length;index+=1){
      for(let next=index+1;next<textEntries.length;next+=1){
        const left=textEntries[index];const right=textEntries[next];
        if(related(left.element,right.element)||left.element===right.element)continue;
        const overlaps=left.rects.some((a)=>right.rects.some((b)=>{
          const width=Math.max(0,Math.min(a.right,b.right)-Math.max(a.left,b.left));
          const height=Math.max(0,Math.min(a.bottom,b.bottom)-Math.max(a.top,b.top));
          return width*height>=Math.max(8,Math.min(a.width*a.height,b.width*b.height)*.2);
        }));
        if(overlaps)add('文字内容发生重叠：'+label(left.element)+' 与 '+label(right.element));
      }
    }
    for(const entry of textEntries){
      const rect=entry.rects[0];
      const points=[[rect.left+rect.width/2,rect.top+rect.height/2],[rect.left+Math.min(3,rect.width/2),rect.top+rect.height/2]];
      for(const [x,y] of points){
        if(x<rootRect.left||x>rootRect.right||y<rootRect.top||y>rootRect.bottom)continue;
        const top=document.elementsFromPoint(x,y).find((element)=>element!==document.documentElement&&element!==document.body);
        if(!top||related(top,entry.element)||!visible(top))continue;
        const style=getComputedStyle(top);
        const background=style.backgroundImage!=='none'||!/^rgba?\\([^)]*,\\s*0\\)$/.test(style.backgroundColor)||['img','svg','canvas','video'].includes(top.tagName.toLowerCase());
        if(background){add('文字被前景元素遮挡：'+label(entry.element)+' 被 '+label(top)+' 覆盖');break}
      }
    }
    for(const element of root.querySelectorAll('*')){
      if(!visible(element))continue;
      const rect=element.getBoundingClientRect();
      if(rect.width>0&&rect.height>0&&(rect.left<rootRect.left-1||rect.right>rootRect.right+1||rect.top<rootRect.top-1||rect.bottom>rootRect.bottom+1)){add('元素超出画布内容区域：'+label(element));}
    }
    if(!textEntries.length&&!root.querySelector('img,svg,canvas,video'))add('截图画布没有可见内容');
    return issues;
  })()`;
}

async function probeHtmlLayoutIssues(webContents) {
  const result = await webContents.executeJavaScript(buildHtmlLayoutProbeScript(), true);
  return Array.isArray(result) ? result.map((issue) => String(issue || '').trim()).filter(Boolean) : [];
}

// 在最终截图前，检查 SVG 渲染结果中的字号、越界、文字重叠和画布留白问题。
function buildSvgLayoutProbeScript(width, height) {
  return `(() => {
    const svg = document.querySelector('#yibiao-capture-root svg');
    if (!svg) return ['未找到可渲染的根 <svg> 元素'];
    const issues = [];
    const add = (value) => { if (value && !issues.includes(value) && issues.length < 12) issues.push(value); };
    const canvasW = ${Math.max(1, Math.round(width))};
    const canvasH = ${Math.max(1, Math.round(height))};
    const minFontSize = ${SVG_MIN_TEXT_FONT_SIZE};
    const inDefs = (el) => Boolean(el.closest && el.closest('defs, clipPath, mask, pattern, marker, symbol'));
    const isVisible = (el) => {
      if (!el || inDefs(el)) return false;
      const style = getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity || 1) <= 0) return false;
      return true;
    };
    const textLabel = (el) => {
      const content = String(el.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 12);
      return content ? '“' + content + '”' : '文字元素';
    };
    const textEntries = [];
    const pushTextEntry = (el) => {
      if (!isVisible(el) || !String(el.textContent || '').trim()) return;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const style = getComputedStyle(el);
      const fontSize = parseFloat(style.fontSize || '0');
      const ctm = typeof el.getScreenCTM === 'function' ? el.getScreenCTM() : null;
      const scale = ctm ? Math.hypot(ctm.a, ctm.b) || 1 : 1;
      const effectiveFontSize = Math.round(fontSize * scale * 10) / 10;
      if (effectiveFontSize > 0 && effectiveFontSize < minFontSize) {
        add('文字字号过小：' + textLabel(el) + ' 显示约 ' + effectiveFontSize + 'px，至少需要 ' + minFontSize + 'px');
      }
      if (rect.left < -2 || rect.right > canvasW + 2 || rect.top < -2 || rect.bottom > canvasH + 2) {
        add('文字超出 SVG 画布边界：' + textLabel(el));
      }
      textEntries.push({ el, rect });
    };
    for (const el of svg.querySelectorAll('text')) {
      if (!isVisible(el) || !String(el.textContent || '').trim()) continue;
      // 含 <tspan> 时按最内层 <tspan> 逐段收集，覆盖同一 <text> 内多行重叠的场景。
      const leafSpans = Array.from(el.querySelectorAll('tspan')).filter((span) => !span.querySelector('tspan') && String(span.textContent || '').trim());
      if (leafSpans.length) {
        for (const span of leafSpans) pushTextEntry(span);
      } else {
        pushTextEntry(el);
      }
    }
    for (let i = 0; i < textEntries.length; i += 1) {
      for (let j = i + 1; j < textEntries.length; j += 1) {
        const a = textEntries[i].rect;
        const b = textEntries[j].rect;
        const overlapW = Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left));
        const overlapH = Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
        const overlapArea = overlapW * overlapH;
        const minArea = Math.min(a.width * a.height, b.width * b.height);
        if (overlapArea >= Math.max(8, minArea * 0.2)) {
          add('文字内容发生重叠：' + textLabel(textEntries[i].el) + ' 与 ' + textLabel(textEntries[j].el));
        }
      }
    }
    const shapeTags = new Set(['path', 'line', 'polyline', 'polygon', 'rect', 'circle', 'ellipse']);
    const isSolidFill = (style) => style.fill && style.fill !== 'none' && style.fill !== 'transparent' && Number(style.fillOpacity || 1) >= 0.75 && Number(style.opacity || 1) >= 0.75;
    const isVisibleStroke = (style) => style.stroke && style.stroke !== 'none' && parseFloat(style.strokeWidth || '0') > 0 && Number(style.strokeOpacity || 1) >= 0.35 && Number(style.opacity || 1) >= 0.35;
    const isVisiblePaint = (style) => (style.fill && style.fill !== 'none' && style.fill !== 'transparent' && Number(style.fillOpacity || 1) >= 0.15 && Number(style.opacity || 1) >= 0.35) || isVisibleStroke(style);
    for (const entry of textEntries) {
      const { el, rect } = entry;
      const textRoot = el.tagName.toLowerCase() === 'tspan' ? el.closest('text') : el;
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      // 检查 1：文字是否顶破紧邻其下方的所属矩形框容器。
      if (cx >= 0 && cx <= canvasW && cy >= 0 && cy <= canvasH) {
        const centerStack = document.elementsFromPoint(cx, cy);
        const textIdx = centerStack.findIndex((n) => n === el || n === textRoot);
        const belowStart = textIdx >= 0 ? textIdx + 1 : 0;
        for (let k = belowStart; k < centerStack.length; k += 1) {
          const cand = centerStack[k];
          if (!svg.contains(cand) || cand.tagName.toLowerCase() !== 'rect' || !isVisible(cand)) continue;
          const rb = cand.getBoundingClientRect();
          if (rb.width >= canvasW * 0.9 && rb.height >= canvasH * 0.9) continue;
          const cs = getComputedStyle(cand);
          if (!isVisiblePaint(cs)) continue;
          if (rb.height < rect.height * 1.1 || rb.width < Math.min(rect.width * 0.45, 48)) continue;
          if (rect.left < rb.left - 3 || rect.right > rb.right + 3 || rect.top < rb.top - 3 || rect.bottom > rb.bottom + 3) {
            add('文字超出所属矩形框边界：' + textLabel(el));
          }
          break;
        }
      }
      // 检查 2：文字是否被前景图形/线条遮挡，或直接裸压在连线上（缺少白底遮罩）。
      let occluded = false;
      let onLink = false;
      const sampleRatios = [0.1, 0.3, 0.5, 0.7, 0.9];
      for (const ratio of sampleRatios) {
        const px = rect.left + rect.width * ratio;
        const py = rect.top + rect.height / 2;
        if (px < 0 || px > canvasW || py < 0 || py > canvasH) continue;
        const stack = document.elementsFromPoint(px, py);
        const textIdx = stack.findIndex((n) => n === el || n === textRoot);
        if (textIdx > 0) {
          for (let k = 0; k < textIdx; k += 1) {
            const top = stack[k];
            const tag = top.tagName ? top.tagName.toLowerCase() : '';
            if (!svg.contains(top) || !shapeTags.has(tag) || !isVisible(top)) continue;
            if (isVisiblePaint(getComputedStyle(top))) {
              occluded = true;
              break;
            }
          }
        }
        if (occluded) break;
        if (textIdx >= 0 && !onLink) {
          for (let k = textIdx + 1; k < stack.length; k += 1) {
            const under = stack[k];
            const tag = under.tagName ? under.tagName.toLowerCase() : '';
            if (!svg.contains(under) || !shapeTags.has(tag) || !isVisible(under)) continue;
            const us = getComputedStyle(under);
            if (isSolidFill(us)) break;
            if ((tag === 'line' || tag === 'polyline' || (tag === 'path' && (!us.fill || us.fill === 'none'))) && isVisibleStroke(us)) {
              onLink = true;
              break;
            }
          }
        }
      }
      if (occluded) add('文字被线条或前景图形遮挡：' + textLabel(el));
      else if (onLink) add('文字压在连线上（缺少白底遮罩或位置偏移）：' + textLabel(el));
    }
    let minL = Infinity;
    let minT = Infinity;
    let maxR = -Infinity;
    let maxB = -Infinity;
    let foregroundCount = 0;
    for (const el of svg.querySelectorAll('path, rect, circle, ellipse, polygon, polyline, line, text, use, image')) {
      if (!isVisible(el)) continue;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 && rect.height <= 0) continue;
      const tag = el.tagName.toLowerCase();
      // 跳过铺满整张画布的背景底色矩形，只统计有效前景图形的覆盖范围。
      if (tag === 'rect' && rect.width >= canvasW * 0.9 && rect.height >= canvasH * 0.9) continue;
      foregroundCount += 1;
      if (rect.left < -4 || rect.right > canvasW + 4 || rect.top < -4 || rect.bottom > canvasH + 4) {
        add('图形元素超出 SVG 画布边界：' + tag);
      }
      minL = Math.min(minL, Math.max(0, rect.left));
      minT = Math.min(minT, Math.max(0, rect.top));
      maxR = Math.max(maxR, Math.min(canvasW, rect.right));
      maxB = Math.max(maxB, Math.min(canvasH, rect.bottom));
    }
    if (!foregroundCount) {
      add('SVG 画布没有可见图形或文字内容');
    } else {
      const usedW = Math.max(0, maxR - minL);
      const usedH = Math.max(0, maxB - minT);
      if (usedW < canvasW * 0.45 || usedH < canvasH * 0.45) {
        add('SVG 有效图形仅占画布约 ' + Math.round((usedW / canvasW) * 100) + '%×' + Math.round((usedH / canvasH) * 100) + '%，存在大片留白，请优化构图与比例');
      }
    }
    return issues;
  })()`;
}

async function probeSvgLayoutIssues(webContents, width, height) {
  const result = await webContents.executeJavaScript(buildSvgLayoutProbeScript(width, height), true);
  return Array.isArray(result) ? result.map((issue) => String(issue || '').trim()).filter(Boolean) : [];
}

// 等待页面布局与资源稳定，并返回内容真实宽高；等待期间响应暂停。
async function waitForLayoutReady(webContents, timeoutMs, minWidth = 1, options = {}) {
  const started = Date.now();
  let stableSince = 0;
  let lastKey = '';

  while (Date.now() - started < timeoutMs) {
    throwIfPaused(options);
    try {
      const metrics = await probeLayoutMetrics(webContents, minWidth);
      if (metrics?.ready && metrics.width > 0 && metrics.height > 0) {
        const key = `${metrics.width}x${metrics.height}`;
        if (key !== lastKey) {
          lastKey = key;
          stableSince = Date.now();
        } else if (Date.now() - stableSince >= LAYOUT_SETTLE_MS) {
          return { width: metrics.width, height: metrics.height };
        }
      } else {
        lastKey = '';
        stableSince = 0;
      }
    } catch {
      lastKey = '';
      stableSince = 0;
    }
    await delay(PAUSE_POLL_MS);
  }
  throw new Error('等待页面布局稳定超时');
}

// body 本身作为固定画布，保留生成源码的 Flex/Grid 父子关系。
function buildHtmlDocument(html, height) {
  const source = String(html || '').trim();
  const styleTag = `<style id="yibiao-capture-style">
html, body {
  margin: 0 !important;
  width: ${HTML_DESIGN_WIDTH}px !important;
  min-width: ${HTML_DESIGN_WIDTH}px !important;
  max-width: ${HTML_DESIGN_WIDTH}px !important;
  height: ${height}px !important;
  min-height: ${height}px !important;
  max-height: ${height}px !important;
  overflow: visible !important;
  box-sizing: border-box !important;
}
html { padding: 0 !important; background: #ffffff; }
body { padding: ${HTML_CANVAS_PADDING}px !important; }
*, *::before, *::after { box-sizing: border-box; }
img, svg, canvas, video { max-width: 100%; height: auto; }
</style>`;
  if (/<html[\s>]/i.test(source)) {
    if (/<\/head>/i.test(source)) return source.replace(/<\/head>/i, `<meta charset="utf-8">${styleTag}</head>`);
    return source.replace(/<html([^>]*)>/i, `<html$1><head><meta charset="utf-8">${styleTag}</head>`);
  }
  return `<!DOCTYPE html><html><head><meta charset="utf-8">${styleTag}</head><body>${source}</body></html>`;
}

function buildExactHtmlDocument(html, width, height) {
  const source = String(html || '').trim();
  const safeWidth = Math.max(1, Math.round(width));
  const safeHeight = Math.max(1, Math.round(height));
  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8" />
  <style>
    html, body {
      margin: 0 !important;
      padding: 0 !important;
      width: ${safeWidth}px !important;
      height: ${safeHeight}px !important;
      overflow: hidden !important;
      background: #ffffff !important;
    }
    #yibiao-capture-root {
      width: ${safeWidth}px;
      height: ${safeHeight}px;
      overflow: hidden;
    }
    *, *::before, *::after { box-sizing: border-box; }
  </style>
</head>
<body>
  <div id="yibiao-capture-root">${source}</div>
</body>
</html>`;
}

// 去掉 XML/DOCTYPE 头部声明并包装纯 SVG 到固定尺寸画布中，避免视口塌缩。
function buildSvgDocument(svgSource, width, height) {
  const safeWidth = Math.max(1, Math.round(width));
  const safeHeight = Math.max(1, Math.round(height));
  const cleaned = String(svgSource || '')
    .replace(/^\uFEFF/, '')
    .replace(/<\?xml[\s\S]*?\?>/gi, '')
    .replace(/<!DOCTYPE[\s\S]*?>/gi, '')
    .trim();
  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8" />
  <style>
    html, body {
      margin: 0 !important;
      padding: 0 !important;
      width: ${safeWidth}px !important;
      height: ${safeHeight}px !important;
      overflow: hidden !important;
      background: #ffffff !important;
    }
    #yibiao-capture-root {
      width: ${safeWidth}px;
      height: ${safeHeight}px;
      overflow: hidden;
      background: #ffffff;
    }
    #yibiao-capture-root > svg {
      display: block;
      width: ${safeWidth}px;
      height: ${safeHeight}px;
      max-width: none;
      max-height: none;
    }
  </style>
</head>
<body>
  <div id="yibiao-capture-root">${cleaned}</div>
  <script>
    (() => {
      window.__yibiaoSvgError = '';
      const root = document.getElementById('yibiao-capture-root');
      const svgEl = root ? root.querySelector('svg') : null;
      if (!svgEl) {
        window.__yibiaoSvgError = 'SVG 源码缺少有效的根 <svg> 元素';
        return;
      }
      if (!svgEl.getAttribute('viewBox')) {
        const parseDim = (value) => {
          const n = parseFloat(String(value || '').replace('px', '').trim());
          return Number.isFinite(n) && n > 0 ? n : 0;
        };
        const rawW = parseDim(svgEl.getAttribute('width')) || ${safeWidth};
        const rawH = parseDim(svgEl.getAttribute('height')) || ${safeHeight};
        svgEl.setAttribute('viewBox', '0 0 ' + rawW + ' ' + rawH);
      }
      svgEl.setAttribute('width', '${safeWidth}');
      svgEl.setAttribute('height', '${safeHeight}');
      // 无论是否开启 Coding 绘图优化，空白 SVG 或仅有背景底框的画布都视为转图失败。
      const hasVisible = Array.from(svgEl.querySelectorAll('path, rect, circle, ellipse, polygon, polyline, line, text, use, image')).some((el) => {
        if (el.closest('defs, clipPath, mask, pattern, marker, symbol')) return false;
        const style = getComputedStyle(el);
        if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity || 1) <= 0) return false;
        const rect = el.getBoundingClientRect();
        if (rect.width <= 0 && rect.height <= 0) return false;
        return !(el.tagName.toLowerCase() === 'rect' && rect.width >= ${safeWidth} * 0.9 && rect.height >= ${safeHeight} * 0.9);
      });
      if (!hasVisible) {
        window.__yibiaoSvgError = 'SVG 源码没有可渲染的可见图形内容';
      }
    })();
  </script>
</body>
</html>`;
}

// 缓存读取本地 @antv/infographic UMD 脚本，兼容 dev 与 app.asar 打包态。
function getInfographicBundleSource() {
  if (!cachedInfographicBundle) {
    const entryPath = require.resolve('@antv/infographic');
    const bundlePath = path.resolve(path.dirname(entryPath), '..', 'dist', 'infographic.min.js');
    cachedInfographicBundle = fs.readFileSync(bundlePath, 'utf8');
  }
  return cachedInfographicBundle;
}

// 构造 AntV Infographic 离屏渲染壳页面（尺寸放入独立 style 节点，支持热窗口按画框动态调整）。
function buildInfographicShellDocument(width, height) {
  const safeWidth = Math.max(1, Math.round(width));
  const safeHeight = Math.max(1, Math.round(height));
  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8" />
  <style>
    html, body {
      margin: 0 !important;
      padding: 0 !important;
      overflow: hidden !important;
      background: #ffffff !important;
      font-family: "Microsoft YaHei", "PingFang SC", "Noto Sans SC", sans-serif;
    }
    #yibiao-infographic-root {
      overflow: hidden;
      background: #ffffff;
      display: flex;
      align-items: center;
      justify-content: center;
    }
    #yibiao-infographic-root > svg {
      display: block;
    }
  </style>
  <style id="yibiao-infographic-size">
    html, body { width: ${safeWidth}px !important; height: ${safeHeight}px !important; }
    #yibiao-infographic-root { width: ${safeWidth}px; height: ${safeHeight}px; }
  </style>
</head>
<body>
  <div id="yibiao-infographic-root"></div>
</body>
</html>`;
}

// 在常驻 Infographic 壳页面中一次性完成离线字体接管、本地图标注册，并挂载热复用渲染与清理函数。
function buildInfographicInitScript() {
  const dictPayload = JSON.stringify({
    icons: INFOGRAPHIC_ICONS,
    aliases: ICON_ALIASES,
    fallbackIcon: FALLBACK_ICON_SVG,
  });
  return `(() => {
    const lib = window.AntVInfographic;
    if (!lib || !lib.Infographic) return { error: '本地 AntV Infographic 渲染引擎加载失败' };
    const dict = ${dictPayload};
    // 禁用内置远端字体 CSS，改为本机系统中文字体，保证 100% 离线且无外网等待。
    const cjkFont = 'Microsoft YaHei, PingFang SC, Noto Sans SC, sans-serif';
    for (const font of (lib.getFonts ? lib.getFonts() : [])) {
      const family = String(font.fontFamily || '').replace(/^["']|["']$/g, '');
      if (family) lib.registerFont({ fontFamily: family, name: font.name || family, baseUrl: '', fontWeight: {} });
    }
    if (lib.setDefaultFont) lib.setDefaultFont(cjkFont);

    const iconKeys = Object.keys(dict.icons);
    const resolveOfflineSvg = (raw) => {
      const text = String(raw || '').trim();
      if (!text) return dict.fallbackIcon;
      const lower = text.toLowerCase();
      const stripped = lower.replace(/^(?:local|mdi|lucide|icon|ref:custom):?\\//, '').replace(/^(?:local|mdi|lucide):/, '').trim();
      if (dict.icons[stripped]) return dict.icons[stripped];
      if (dict.aliases[stripped]) return dict.icons[dict.aliases[stripped]];
      for (const [alias, target] of Object.entries(dict.aliases)) {
        if (lower.includes(alias) || text.includes(alias)) return dict.icons[target];
      }
      for (const key of iconKeys) {
        if (stripped.includes(key)) return dict.icons[key];
      }
      return dict.fallbackIcon;
    };
    lib.registerResourceLoader((resourceCfg) => lib.loadSVGResource(resolveOfflineSvg(resourceCfg?.data)));

    // 加宽有向流程图默认层距与时序交互图节点宽度，避免横向连线文字贴箭头或 6 字以上节点孤字拆行。
    for (const key of lib.getTemplates()) {
      const isLr = key.startsWith('relation-dagre-flow-lr-');
      const isTb = !isLr && key.startsWith('relation-dagre-flow-tb-');
      if (isLr || isTb) {
        const tpl = lib.getTemplate(key);
        if (tpl && tpl.design && tpl.design.structure) {
          lib.registerTemplate(key, {
            ...tpl,
            design: {
              ...tpl.design,
              structure: {
                ...tpl.design.structure,
                ranksep: isLr ? 130 : 84,
                nodesep: 56,
              },
            },
          });
        }
        continue;
      }
      if (key.startsWith('sequence-interaction-')) {
        const tpl = lib.getTemplate(key);
        if (tpl && tpl.design && tpl.design.item && !Array.isArray(tpl.design.item)) {
          const isPill = tpl.design.item.type === 'rounded-rect-node';
          lib.registerTemplate(key, {
            ...tpl,
            design: {
              ...tpl.design,
              item: {
                ...tpl.design.item,
                width: isPill ? 220 : Math.max(Number(tpl.design.item.width) || 0, 196),
                ...(isPill ? { height: 54 } : {}),
              },
            },
          });
        }
      }
    }

    window.__yibiaoActiveInfographic = null;
    window.__yibiaoCleanupInfographic = () => {
      if (window.__yibiaoActiveInfographic) {
        try { window.__yibiaoActiveInfographic.destroy(); } catch {}
        window.__yibiaoActiveInfographic = null;
      }
      const container = document.getElementById('yibiao-infographic-root');
      if (container) container.replaceChildren();
    };

    window.__yibiaoRenderInfographic = async (cfg) => {
      window.__yibiaoCleanupInfographic();
      const sizeStyle = document.getElementById('yibiao-infographic-size');
      if (sizeStyle) {
        sizeStyle.textContent = 'html, body { width: ' + cfg.width + 'px !important; height: ' + cfg.height + 'px !important; } #yibiao-infographic-root { width: ' + cfg.width + 'px; height: ' + cfg.height + 'px; }';
      }

      const parsed = lib.parseSyntax(cfg.dsl);
      if (parsed.errors && parsed.errors.length) {
        const detail = parsed.errors.slice(0, 5).map((e) => '第' + (e.line || '?') + '行 ' + (e.message || e.code || '语法错误')).join('；');
        return { error: 'Infographic DSL 语法错误：' + detail };
      }
      const templateName = parsed.options && parsed.options.template;
      if (!templateName || !lib.getTemplate(templateName)) {
        return { error: '未知的 Infographic 模板名：' + (templateName || '空') + '，请从提示词列出的精选模板中选择' };
      }

      const container = document.getElementById('yibiao-infographic-root');
      return await new Promise((resolve) => {
        let settled = false;
        let renderError = '';
        const finish = (result) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (result && result.error) {
            window.__yibiaoCleanupInfographic();
          }
          resolve(result);
        };
        const timer = setTimeout(() => {
          finish({ error: renderError || 'Infographic 渲染超时', timedOut: true });
        }, cfg.waitMs);

        const infographic = new lib.Infographic({
          container,
          padding: 0,
          theme: 'light',
          themeConfig: cfg.monochrome ? {
            colorBg: '#ffffff',
            colorPrimary: '#222222',
            palette: ['#111111', '#2b2b2b', '#444444', '#5e5e5e', '#777777', '#333333'],
            base: { text: { 'font-family': cjkFont } },
          } : {
            colorBg: '#ffffff',
            colorPrimary: '#1d4ed8',
            palette: ['#1d4ed8', '#0284c7', '#0f766e', '#2563eb', '#0d9488', '#334155'],
            base: { text: { 'font-family': cjkFont } },
          },
        });
        window.__yibiaoActiveInfographic = infographic;
        infographic.on('error', (err) => {
          if (Array.isArray(err)) renderError = err.map((e) => e.message || String(e)).join('；');
          else renderError = (err && err.message) || String(err || 'Infographic 渲染失败');
        });
        const verifySvg = () => {
          const svgEl = container && container.querySelector('svg');
          if (!svgEl) return finish({ error: renderError || 'Infographic 未生成有效 <svg>' });
          // 移除隐藏编辑器按钮组与旧视口背景块，使 getBBox() 精确测量真实图形与文字边界。
          svgEl.querySelectorAll('[data-element-type="btns-group"], [data-element-type="background"]').forEach((el) => el.remove());
          const hasVisible = Array.from(svgEl.querySelectorAll('path, rect, circle, ellipse, polygon, polyline, line, text, use')).some((el) => {
            if (el.closest('defs, clipPath, mask, pattern, marker, symbol')) return false;
            const style = getComputedStyle(el);
            if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity || 1) <= 0) return false;
            const rect = el.getBoundingClientRect();
            return rect.width > 0 || rect.height > 0;
          });
          if (!hasVisible) return finish({ error: renderError || 'Infographic 渲染结果为空，请检查 data 字段是否与模板匹配' });
          const bbox = svgEl.getBBox();
          if (!(bbox.width > 0 && bbox.height > 0)) {
            return finish({ error: renderError || 'Infographic 矢量边界尺寸为空' });
          }
          const pad = 32;
          const maxW = Math.max(320, Number(cfg.width) || 1240);
          const maxH = Math.max(200, Number(cfg.maxHeight) || 1800);
          const scale = Math.min(1.6, (maxW - pad * 2) / bbox.width, (maxH - pad * 2) / bbox.height);
          const targetWidth = Math.max(320, Math.round(bbox.width * scale + pad * 2));
          const targetHeight = Math.max(200, Math.round(bbox.height * scale + pad * 2));
          const svgPadX = ((targetWidth - bbox.width * scale) / 2) / scale;
          const svgPadY = ((targetHeight - bbox.height * scale) / 2) / scale;
          svgEl.setAttribute('viewBox', (bbox.x - svgPadX) + ' ' + (bbox.y - svgPadY) + ' ' + (bbox.width + svgPadX * 2) + ' ' + (bbox.height + svgPadY * 2));
          svgEl.setAttribute('preserveAspectRatio', 'xMidYMid meet');
          svgEl.setAttribute('width', String(targetWidth));
          svgEl.setAttribute('height', String(targetHeight));
          svgEl.style.width = targetWidth + 'px';
          svgEl.style.height = targetHeight + 'px';
          svgEl.style.backgroundColor = '#ffffff';
          if (sizeStyle) {
            sizeStyle.textContent = 'html, body { width: ' + targetWidth + 'px !important; height: ' + targetHeight + 'px !important; } #yibiao-infographic-root { width: ' + targetWidth + 'px; height: ' + targetHeight + 'px; }';
          }
          finish({ ok: true, width: targetWidth, height: targetHeight });
        };
        infographic.on('loaded', () => setTimeout(verifySvg, 80));
        try {
          infographic.render(cfg.dsl);
        } catch (err) {
          finish({ error: 'Infographic 渲染异常：' + (err && err.message ? err.message : String(err)) });
        }
      });
    };
    return { ok: true };
  })()`;
}

// 生成在已初始化的 Infographic 壳页面中渲染单张 DSL 的轻量调用脚本（支持暗标纯黑白灰阶主题与最大高度约束）。
function buildInfographicInvokeScript(dsl, width, height, monochrome = false) {
  const payload = JSON.stringify({
    dsl: String(dsl || ''),
    width: Math.max(1, Math.round(width)),
    height: Math.max(1, Math.round(height)),
    maxHeight: HTML_MAX_DESIGN_HEIGHT,
    waitMs: INFOGRAPHIC_RENDER_WAIT_MS,
    monochrome: Boolean(monochrome),
  });
  return `window.__yibiaoRenderInfographic(${payload})`;
}

const ISO_TINT_SWATCHES = {
  blue: '#1d4ed8',
  green: '#0f766e',
  amber: '#d97706',
  red: '#dc2626',
  slate: '#475569',
};

// 面向 1240px 标书高清亮色工程图的 Anatomy 样式扩展（在原版 ISO_CSS 之上增强线宽、中文字体与 5 组克制功能色）。
const BID_ISO_EXTRA_CSS = `
.iso[data-theme="light"]{
  --anatomy-page:#ffffff;--anatomy-card:#ffffff;--anatomy-paper:#ffffff;
  --anatomy-face:#ffffff;--anatomy-top:#f8fafc;
  --anatomy-shade-0:#cbd5e1;--anatomy-shade-1:#d8e1eb;--anatomy-shade-2:#e2e8f0;--anatomy-shade-3:#edf2f7;
  --anatomy-lit-top:#ffffff;--anatomy-lit-shade:#e2e8f0;
  --anatomy-hi:#1e293b;--anatomy-mid:#475569;--anatomy-lo:#94a3b8;--anatomy-faint:#cbd5e1;--anatomy-lit:#0f172a;
  --anatomy-blue:#1d4ed8;--anatomy-green:#0f766e;--anatomy-red:#dc2626;
  --anatomy-weight:1.4px;
  --anatomy-sans:"Microsoft YaHei","PingFang SC","Noto Sans SC",sans-serif;
}
.iso-tint-blue>.iso-top{fill:#eff6ff}.iso-tint-blue>.iso-shade[data-shade="0"]{fill:#93c5fd}.iso-tint-blue>.iso-shade[data-shade="1"]{fill:#bfdbfe}.iso-tint-blue>.iso-shade[data-shade="2"]{fill:#dbeafe}.iso-tint-blue>.iso-shade[data-shade="3"]{fill:#e0f2fe}.iso-tint-blue>.iso-edge{stroke:#1d4ed8}
.iso-tint-green>.iso-top{fill:#ecfdf5}.iso-tint-green>.iso-shade[data-shade="0"]{fill:#6ee7b7}.iso-tint-green>.iso-shade[data-shade="1"]{fill:#a7f3d0}.iso-tint-green>.iso-shade[data-shade="2"]{fill:#d1fae5}.iso-tint-green>.iso-shade[data-shade="3"]{fill:#dcfce7}.iso-tint-green>.iso-edge{stroke:#0f766e}
.iso-tint-amber>.iso-top{fill:#fffbeb}.iso-tint-amber>.iso-shade[data-shade="0"]{fill:#fcd34d}.iso-tint-amber>.iso-shade[data-shade="1"]{fill:#fde68a}.iso-tint-amber>.iso-shade[data-shade="2"]{fill:#fef3c7}.iso-tint-amber>.iso-shade[data-shade="3"]{fill:#fef9c3}.iso-tint-amber>.iso-edge{stroke:#b45309}
.iso-tint-red>.iso-top{fill:#fef2f2}.iso-tint-red>.iso-shade[data-shade="0"]{fill:#fca5a5}.iso-tint-red>.iso-shade[data-shade="1"]{fill:#fecaca}.iso-tint-red>.iso-shade[data-shade="2"]{fill:#fee2e2}.iso-tint-red>.iso-shade[data-shade="3"]{fill:#ffe4e6}.iso-tint-red>.iso-edge{stroke:#b91c1c}
.iso-tint-slate>.iso-top{fill:#f1f5f9}.iso-tint-slate>.iso-shade[data-shade="0"]{fill:#94a3b8}.iso-tint-slate>.iso-shade[data-shade="1"]{fill:#cbd5e1}.iso-tint-slate>.iso-shade[data-shade="2"]{fill:#e2e8f0}.iso-tint-slate>.iso-shade[data-shade="3"]{fill:#f1f5f9}.iso-tint-slate>.iso-edge{stroke:#334155}
.iso-bid-title{font-family:var(--anatomy-sans);font-size:32px;font-weight:700;fill:#0f172a}
.iso-bid-subtitle{font-family:var(--anatomy-sans);font-size:22px;font-weight:400;fill:#475569}
.iso-callout-line{fill:none;stroke:#475569;stroke-width:1.6;stroke-linecap:round;stroke-linejoin:round}
.iso-callout-dot{fill:#1d4ed8;stroke:#ffffff;stroke-width:1.5}
.iso-callout-pill{fill:#ffffff;stroke:#cbd5e1;stroke-width:1.2}
.iso-callout-text{font-family:var(--anatomy-sans);font-size:22px;font-weight:600;fill:#0f172a}
.iso-legend-text{font-family:var(--anatomy-sans);font-size:21px;font-weight:500;fill:#334155}
`;

// XML 文本转义。
function escapeXml(value) {
  return String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// 估算中英文混排显示宽度，用于为引出标注白底胶囊与图例自动留足边距。
function estimateBidTextWidth(text, fontSize) {
  let width = 0;
  for (const ch of String(text || '')) {
    width += /[\u2E80-\u9FFF\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFFEF]/.test(ch) ? fontSize * 1.05 : fontSize * 0.62;
  }
  return width;
}

// 懒加载内置 iso-kit.mjs 并封装标书增强工具（calloutSvg 与 bidFigureSvg）。
async function getBidIsoKit() {
  if (!cachedBidIsoKitPromise) {
    cachedBidIsoKitPromise = import(pathToFileURL(ISO_KIT_PATH).href).then((rawKit) => {
      const fullCss = `${rawKit.ISO_CSS}\n${BID_ISO_EXTRA_CSS}`;

      // 生成带锚点、折引线、自适应白底胶囊与清晰中文文字的 2D 引出标注，确保不压线、不穿框。
      function calloutSvg({ anchor, elbow, labelPos, text, align = 'left', tone = 'blue' }) {
        const [ax, ay] = anchor;
        const [lx, ly] = labelPos;
        const label = String(text || '').trim();
        const fontSize = 22;
        const padX = 14;
        const pillH = 38;
        const pillW = Math.max(72, Math.ceil(estimateBidTextWidth(label, fontSize)) + padX * 2);
        const pillX = align === 'right' ? lx - pillW : align === 'center' ? lx - pillW / 2 : lx;
        const pillY = ly - pillH / 2;
        const textX = align === 'right' ? lx - padX : align === 'center' ? lx : lx + padX;
        const textAnchor = align === 'right' ? 'end' : align === 'center' ? 'middle' : 'start';
        const lineEnd = align === 'right' ? [pillX + pillW, ly] : align === 'center' ? [lx, pillY + pillH] : [pillX, ly];
        const pts = elbow ? [anchor, elbow, lineEnd] : [anchor, lineEnd];
        const d = pts.map(([x, y], idx) => `${idx ? 'L' : 'M'}${Math.round(x * 10) / 10} ${Math.round(y * 10) / 10}`).join('');
        const dotColor = ISO_TINT_SWATCHES[tone] || tone || '#1d4ed8';
        return `<g class="iso-callout">`
          + `<path class="iso-callout-line" d="${d}"/>`
          + `<circle class="iso-callout-dot" cx="${Math.round(ax * 10) / 10}" cy="${Math.round(ay * 10) / 10}" r="4.5" style="fill:${escapeXml(dotColor)}"/>`
          + `<rect class="iso-callout-pill" x="${Math.round(pillX * 10) / 10}" y="${Math.round(pillY * 10) / 10}" width="${pillW}" height="${pillH}" rx="6"/>`
          + `<text class="iso-callout-text" x="${Math.round(textX * 10) / 10}" y="${Math.round(ly * 10) / 10}" text-anchor="${textAnchor}" dominant-baseline="central">${escapeXml(label)}</text>`
          + `</g>`;
      }

      // 输出适配 1240px 标书画布的完整亮色等轴测 <svg>，自动承载标题区、3D 主体、引出标注层与底部图例。
      function bidFigureSvg({ width = HTML_DESIGN_WIDTH, height = 827, title = '', subtitle = '', body = [], overlays = [], legend = [], extraCss = '' } = {}) {
        const w = Math.max(1, Math.round(width));
        const h = Math.max(1, Math.round(height));
        const parts = [
          `<style>${fullCss}${extraCss ? `\n${extraCss}` : ''}</style>`,
          `<rect x="0" y="0" width="${w}" height="${h}" fill="#ffffff"/>`,
        ];
        if (title || subtitle) {
          parts.push('<g id="layer-header">');
          if (title) parts.push(`<text class="iso-bid-title" x="48" y="64">${escapeXml(title)}</text>`);
          if (subtitle) parts.push(`<text class="iso-bid-subtitle" x="48" y="98">${escapeXml(subtitle)}</text>`);
          parts.push('</g>');
        }
        const bodyMarkup = Array.isArray(body) ? body.join('') : String(body || '');
        parts.push(`<g id="layer-iso">${bodyMarkup}</g>`);
        const overlayMarkup = Array.isArray(overlays) ? overlays.join('') : String(overlays || '');
        if (overlayMarkup) parts.push(`<g id="layer-overlays">${overlayMarkup}</g>`);
        if (Array.isArray(legend) && legend.length) {
          const swatchW = 20;
          const gapItem = 32;
          const items = legend.map((item) => {
            const label = String(item?.label || '').trim();
            const color = ISO_TINT_SWATCHES[item?.tint] || item?.color || '#475569';
            const itemW = swatchW + 10 + Math.ceil(estimateBidTextWidth(label, 21));
            return { label, color, itemW };
          }).filter((item) => item.label);
          if (items.length) {
            const maxRowW = w - 96;
            const rows = [];
            let currentRow = [];
            let currentW = 0;
            for (const item of items) {
              const nextW = currentRow.length ? currentW + gapItem + item.itemW : item.itemW;
              if (currentRow.length && nextW > maxRowW) {
                rows.push({ items: currentRow, width: currentW });
                currentRow = [item];
                currentW = item.itemW;
              } else {
                currentRow.push(item);
                currentW = nextW;
              }
            }
            if (currentRow.length) rows.push({ items: currentRow, width: currentW });
            const rowStep = 34;
            const firstRowY = h - 38 - (rows.length - 1) * rowStep;
            const legendParts = [`<line x1="48" y1="${firstRowY - 24}" x2="${w - 48}" y2="${firstRowY - 24}" stroke="#e2e8f0" stroke-width="1"/>`];
            rows.forEach((row, rIdx) => {
              let cursorX = Math.max(48, Math.round((w - row.width) / 2));
              const legendY = firstRowY + rIdx * rowStep;
              for (const item of row.items) {
                legendParts.push(`<rect x="${cursorX}" y="${legendY - 8}" width="${swatchW}" height="16" rx="3" fill="${escapeXml(item.color)}" fill-opacity="0.22" stroke="${escapeXml(item.color)}" stroke-width="1.5"/>`);
                legendParts.push(`<text class="iso-legend-text" x="${cursorX + swatchW + 10}" y="${legendY}" dominant-baseline="central">${escapeXml(item.label)}</text>`);
                cursorX += item.itemW + gapItem;
              }
            });
            parts.push(`<g id="layer-legend">${legendParts.join('')}</g>`);
          }
        }
        return `<svg xmlns="http://www.w3.org/2000/svg" class="iso-svg iso" data-theme="light" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}">${parts.join('')}</svg>`;
      }

      return Object.freeze({ ...rawKit, calloutSvg, bidFigureSvg, ISO_TINT_SWATCHES });
    });
  }
  return cachedBidIsoKitPromise;
}

// 判断整段脚本是否本身就是一个独立函数表达式（而非开头带辅助函数声明的普通函数体）。
function isStandaloneFunctionExpression(source) {
  if (!/^(?:function\b|\([^)]*\)\s*=>|[A-Za-z_$][\w$]*\s*=>)/.test(source)) return false;
  try {
    new vm.Script(`(${source})`);
    return true;
  } catch {
    return false;
  }
}

// 在隔离 VM 上下文中执行 Anatomy iso-kit 构图脚本，编译输出纯静态 <svg> 源码。
async function compileIsoScriptToSvg(scriptSource, width, height) {
  const source = String(scriptSource || '').trim().replace(/;+\s*$/, '');
  if (!source) throw new Error('Anatomy 等轴测脚本不能为空');
  const kit = await getBidIsoKit();
  // 兼容模型直接写函数体（含开头定义辅助函数）或外包 function(kit, width, height){...} / (kit, width, height) => {...}。
  const wrapped = isStandaloneFunctionExpression(source)
    ? `('use strict', (${source}))(kit, width, height)`
    : `(function(kit, width, height) {\n'use strict';\n${source}\n})(kit, width, height)`;
  let output;
  try {
    output = vm.runInNewContext(wrapped, {
      kit,
      width,
      height,
      Math,
      Array,
      Object,
      Number,
      String,
      Boolean,
      JSON,
      Map,
      Set,
    }, {
      timeout: ISO_SCRIPT_TIMEOUT_MS,
      filename: 'anatomy-iso-figure.js',
    });
  } catch (error) {
    throw new Error(`Anatomy 等轴测脚本执行失败：${error.message}`);
  }
  if (typeof output !== 'string' || !/<svg[\s>]/i.test(output) || !/<\/svg>/i.test(output)) {
    throw new Error('Anatomy 等轴测脚本必须返回完整的 <svg>…</svg> 字符串（建议调用 kit.bidFigureSvg(...)）');
  }
  return output;
}

// 写入临时 HTML 文件并加载渲染页面；加载期间响应暂停。
async function loadHtmlDocument(win, html, timeoutMs, options = {}) {
  throwIfPaused(options);
  const tempDir = path.join(os.tmpdir(), 'yibiao-local-image-render');
  fs.mkdirSync(tempDir, { recursive: true });
  const tempFile = path.join(tempDir, `render-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.html`);
  fs.writeFileSync(tempFile, html, 'utf-8');
  const fileUrl = pathToFileURL(tempFile).href;

  try {
    await new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => finish(new Error('加载渲染页面超时')), timeoutMs);
      const pauseWatcher = options.isPauseRequested
        ? setInterval(() => {
          if (options.isPauseRequested?.() && !settled) {
            try {
              win.webContents.stop();
            } catch {
              // ignore
            }
            finish(options.createPauseError?.() || new Error('转图已暂停'));
          }
        }, PAUSE_POLL_MS)
        : null;

      const cleanup = () => {
        clearTimeout(timer);
        if (pauseWatcher) clearInterval(pauseWatcher);
        win.webContents.removeListener('did-finish-load', onLoad);
        win.webContents.removeListener('did-fail-load', onFail);
      };

      const finish = (error) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (error) reject(error);
        else resolve();
      };

      const onLoad = () => finish(null);
      const onFail = (_event, code, description) => {
        if (options.isPauseRequested?.()) {
          finish(options.createPauseError?.() || new Error('转图已暂停'));
          return;
        }
        finish(new Error(`加载渲染页面失败：${description || code}`));
      };

      win.webContents.once('did-finish-load', onLoad);
      win.webContents.once('did-fail-load', onFail);
      win.loadURL(fileUrl).catch((error) => {
        if (options.isPauseRequested?.()) {
          finish(options.createPauseError?.() || new Error('转图已暂停'));
          return;
        }
        finish(error);
      });
    });
  } finally {
    try {
      fs.unlinkSync(tempFile);
    } catch {
      // ignore
    }
  }
}

// 关闭窗口并拆卸调试器。
function destroyWindow(win) {
  if (!win || win.isDestroyed()) return;
  try {
    if (win.webContents?.debugger?.isAttached?.()) {
      win.webContents.debugger.detach();
    }
  } catch {
    // ignore
  }
  win.destroy();
}

// 在超时控制下执行任务。
async function withTimeout(promise, timeoutMs, message) {
  let timer = null;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// 创建本地 Coding 转图服务（HTML 与 SVG 共用隐藏窗口池）。
function createLocalImageRenderService({ configStore, idleTtlMs = RENDER_WINDOW_IDLE_TTL_MS } = {}) {
  const windowPool = createRenderWindowPool(() => clampConcurrency(
    configStore?.load?.()?.components?.coding_image_concurrency_limit,
    DEFAULT_COMPONENT_CONCURRENCY,
  ), idleTtlMs);

  // 在复用窗口中重置 1 倍视口并导航加载新页面，清空上一张图的全局样式与脚本状态。
  async function loadPageIntoEntry(entry, documentHtml, width, height, timeoutMessage, options) {
    entry.mode = 'empty';
    entry.infographicReady = false;
    entry.win.setContentSize(Math.max(1, Math.round(width)), Math.max(1, Math.round(height)));
    // 新窗口首次导航前离屏视图尚未初始化，仅对已挂载过调试器的复用窗口提前重置视口。
    if (entry.win.webContents.debugger.isAttached()) {
      await setDeviceMetrics(entry.win.webContents, width, height, 1);
    }
    await withTimeout(
      loadHtmlDocument(entry.win, documentHtml, CODING_RENDER_TIMEOUT_MS, options),
      CODING_RENDER_TIMEOUT_MS,
      timeoutMessage,
    );
    await setDeviceMetrics(entry.win.webContents, width, height, 1);
    entry.mode = 'page';
  }

  // 确保复用窗口已加载 Infographic 壳页面并一次性注入 878KB 渲染引擎与离线图标字典。
  async function ensureInfographicEntry(entry, width, height, options) {
    entry.win.setContentSize(Math.max(1, Math.round(width)), Math.max(1, Math.round(height)));
    if (entry.mode === 'infographic' && entry.infographicReady) {
      await setDeviceMetrics(entry.win.webContents, width, height, 1);
      return;
    }
    entry.mode = 'empty';
    entry.infographicReady = false;
    if (entry.win.webContents.debugger.isAttached()) {
      await setDeviceMetrics(entry.win.webContents, width, height, 1);
    }
    const shellHtml = buildInfographicShellDocument(width, height);
    await withTimeout(
      loadHtmlDocument(entry.win, shellHtml, CODING_RENDER_TIMEOUT_MS, options),
      CODING_RENDER_TIMEOUT_MS,
      'Infographic 页面加载超时',
    );
    throwIfPaused(options, 'Infographic 转图已暂停');
    await setDeviceMetrics(entry.win.webContents, width, height, 1);
    await entry.win.webContents.executeJavaScript(getInfographicBundleSource(), true);
    const initResult = await entry.win.webContents.executeJavaScript(buildInfographicInitScript(), true);
    if (initResult?.error) throw new Error(initResult.error);
    entry.mode = 'infographic';
    entry.infographicReady = true;
  }

  // 按固定画布渲染 SVG 为 PNG，开启 checkLayout 时执行 Coding 绘图优化体检。
  async function renderSvgToPng(svgSource, options = {}) {
    throwIfPaused(options, 'SVG 转图已暂停');
    const width = HTML_DESIGN_WIDTH;
    const height = CODING_FRAME_HEIGHTS[options.frameSize];
    if (!height) throw new Error(`SVG 配图画框比例无效：${options.frameSize || '空'}`);
    const documentHtml = buildSvgDocument(svgSource, width, height);
    return windowPool.withWindow('page', width, height, async (entry) => {
      throwIfPaused(options, 'SVG 转图已暂停');
      await loadPageIntoEntry(entry, documentHtml, width, height, 'SVG 页面加载超时', options);
      throwIfPaused(options, 'SVG 转图已暂停');
      const svgError = await entry.win.webContents.executeJavaScript('String(window.__yibiaoSvgError || "")', true);
      if (svgError) {
        entry.reusable = true;
        throw new Error(svgError);
      }
      await withTimeout(
        waitForLayoutReady(entry.win.webContents, CODING_RENDER_TIMEOUT_MS, width, options),
        CODING_RENDER_TIMEOUT_MS,
        'SVG 布局等待超时',
      );
      const layoutIssues = options.checkLayout === false ? [] : await probeSvgLayoutIssues(entry.win.webContents, width, height);
      throwIfPaused(options, 'SVG 转图已暂停');
      const captured = await captureFullContent(entry.win.webContents, width, height, {
        ...options,
        captureScale: HTML_CAPTURE_SCALE,
      });
      entry.reusable = true;
      return { ...captured, layout_issues: layoutIssues };
    });
  }

  // 按指定像素尺寸精确渲染 SVG，供开发者版面预算测试使用。
  async function renderExactSvgToPng({ svg, width, height, scale = 2 } = {}, options = {}) {
    throwIfPaused(options, 'SVG 转图已暂停');
    const safeWidth = Math.max(1, Math.round(Number(width) || 1));
    const safeHeight = Math.max(1, Math.round(Number(height) || 1));
    const captureScale = Math.max(1, Math.round(Number(scale) || 2));
    const documentHtml = buildSvgDocument(svg, safeWidth, safeHeight);
    return windowPool.withWindow('page', safeWidth, safeHeight, async (entry) => {
      throwIfPaused(options, 'SVG 转图已暂停');
      await loadPageIntoEntry(entry, documentHtml, safeWidth, safeHeight, 'SVG 页面加载超时', options);
      throwIfPaused(options, 'SVG 转图已暂停');
      await setDeviceMetrics(entry.win.webContents, safeWidth, safeHeight, captureScale);
      const svgError = await entry.win.webContents.executeJavaScript('String(window.__yibiaoSvgError || "")', true);
      if (svgError) {
        entry.reusable = true;
        throw new Error(svgError);
      }
      await delay(LAYOUT_SETTLE_MS);
      throwIfPaused(options, 'SVG 转图已暂停');
      const buffer = await captureClip(entry.win.webContents, {
        x: 0,
        y: 0,
        width: safeWidth,
        height: safeHeight,
      });
      entry.reusable = true;
      return getPngResult(buffer, safeWidth * captureScale, safeHeight * captureScale);
    });
  }

  // 只做 HTML 渲染和布局质检，不生成 PNG
  async function probeHtmlLayoutOnly(html, options = {}) {
    throwIfPaused(options, 'HTML 质检已暂停');
    const width = HTML_DESIGN_WIDTH;
    const height = CODING_FRAME_HEIGHTS[options.frameSize];
    const documentHtml = buildHtmlDocument(html, height);
    return windowPool.withWindow('page', width, height, async (entry) => {
      throwIfPaused(options, 'HTML 质检已暂停');
      await loadPageIntoEntry(entry, documentHtml, width, height, 'HTML 页面加载超时', options);
      throwIfPaused(options, 'HTML 质检已暂停');
      await withTimeout(
        waitForLayoutReady(entry.win.webContents, CODING_RENDER_TIMEOUT_MS, HTML_DESIGN_WIDTH, options),
        CODING_RENDER_TIMEOUT_MS,
        'HTML 布局等待超时',
      );
      const layoutIssues = await probeHtmlLayoutIssues(entry.win.webContents);
      entry.reusable = true;
      return { width, height, layout_issues: layoutIssues };
    });
  }

  // 按固定画布截图，溢出通过 layout_issues 反馈，不扩展截图或缩小内容。
  async function renderHtmlToPng(html, options = {}) {
    throwIfPaused(options, 'HTML 转图已暂停');
    const width = HTML_DESIGN_WIDTH;
    const height = CODING_FRAME_HEIGHTS[options.frameSize];
    const documentHtml = buildHtmlDocument(html, height);
    return windowPool.withWindow('page', width, height, async (entry) => {
      throwIfPaused(options, 'HTML 转图已暂停');
      // 布局和截图使用相同视口，避免百分比或视口单位在截图时发生重排。
      await loadPageIntoEntry(entry, documentHtml, width, height, 'HTML 页面加载超时', options);
      throwIfPaused(options, 'HTML 转图已暂停');
      await withTimeout(
        waitForLayoutReady(entry.win.webContents, CODING_RENDER_TIMEOUT_MS, HTML_DESIGN_WIDTH, options),
        CODING_RENDER_TIMEOUT_MS,
        'HTML 布局等待超时',
      );
      // 正文可关闭二次优化；其他调用默认保留现有布局检测。
      const layoutIssues = options.checkLayout === false ? [] : await probeHtmlLayoutIssues(entry.win.webContents);
      throwIfPaused(options, 'HTML 转图已暂停');
      const captured = await captureFullContent(entry.win.webContents, width, height, {
        ...options,
        captureScale: HTML_CAPTURE_SCALE,
      });
      entry.reusable = true;
      return { ...captured, layout_issues: layoutIssues };
    });
  }

  async function renderExactHtmlToPng({ html, width, height, scale = 2 } = {}, options = {}) {
    throwIfPaused(options, 'HTML 转图已暂停');
    const safeWidth = Math.max(1, Math.round(Number(width) || 1));
    const safeHeight = Math.max(1, Math.round(Number(height) || 1));
    const captureScale = Math.max(1, Math.round(Number(scale) || 2));
    const documentHtml = buildExactHtmlDocument(html, safeWidth, safeHeight);
    return windowPool.withWindow('page', safeWidth, safeHeight, async (entry) => {
      throwIfPaused(options, 'HTML 转图已暂停');
      await loadPageIntoEntry(entry, documentHtml, safeWidth, safeHeight, 'HTML 页面加载超时', options);
      throwIfPaused(options, 'HTML 转图已暂停');
      await setDeviceMetrics(entry.win.webContents, safeWidth, safeHeight, captureScale);
      await delay(LAYOUT_SETTLE_MS);
      throwIfPaused(options, 'HTML 转图已暂停');
      const buffer = await captureClip(entry.win.webContents, {
        x: 0,
        y: 0,
        width: safeWidth,
        height: safeHeight,
      });
      entry.reusable = true;
      return getPngResult(buffer, safeWidth * captureScale, safeHeight * captureScale);
    });
  }

  // 离屏运行 @antv/infographic 引擎渲染信息图 DSL（纯本地字体与图标字典，无外网请求，跨图热复用引擎）。
  async function renderInfographicToPng(dslSource, options = {}) {
    throwIfPaused(options, 'Infographic 转图已暂停');
    const width = HTML_DESIGN_WIDTH;
    const height = CODING_FRAME_HEIGHTS[options.frameSize];
    if (!height) throw new Error(`Infographic 配图画框比例无效：${options.frameSize || '空'}`);
    const dsl = String(dslSource || '').trim();
    if (!dsl) throw new Error('Infographic DSL 源码不能为空');
    if (/\bref:(?:remote|url|search):/i.test(dsl)) {
      throw new Error('Infographic 源码禁止引用外网资源（ref:remote/url/search），请使用内置离线图标名称');
    }
    return windowPool.withWindow('infographic', width, height, async (entry) => {
      throwIfPaused(options, 'Infographic 转图已暂停');
      await ensureInfographicEntry(entry, width, height, options);
      throwIfPaused(options, 'Infographic 转图已暂停');
      const rendered = await withTimeout(
        entry.win.webContents.executeJavaScript(buildInfographicInvokeScript(dsl, width, height, options.monochrome === true), true),
        INFOGRAPHIC_RENDER_WAIT_MS + 5000,
        'Infographic 渲染等待超时',
      );
      if (rendered?.error) {
        if (!rendered.timedOut) {
          entry.reusable = true;
        }
        throw new Error(rendered.error);
      }
      const targetWidth = Math.max(1, Math.round(Number(rendered?.width) || width));
      const targetHeight = Math.max(1, Math.round(Number(rendered?.height) || height));
      entry.win.setContentSize(targetWidth, targetHeight);
      await delay(LAYOUT_SETTLE_MS);
      throwIfPaused(options, 'Infographic 转图已暂停');
      const captured = await captureFullContent(entry.win.webContents, targetWidth, targetHeight, {
        ...options,
        captureScale: HTML_CAPTURE_SCALE,
      });
      await entry.win.webContents.executeJavaScript('window.__yibiaoCleanupInfographic && window.__yibiaoCleanupInfographic()', true);
      entry.reusable = true;
      return { ...captured, layout_issues: [] };
    });
  }

  // 先在本地 VM 编译 Anatomy iso-kit 等轴测脚本为纯 SVG，再复用 SVG 渲染与 Coding 绘图优化体检。
  async function renderIsoScriptToPng(scriptSource, options = {}) {
    throwIfPaused(options, 'Anatomy 转图已暂停');
    const width = HTML_DESIGN_WIDTH;
    const height = CODING_FRAME_HEIGHTS[options.frameSize];
    if (!height) throw new Error(`Anatomy 配图画框比例无效：${options.frameSize || '空'}`);
    const svg = await compileIsoScriptToSvg(scriptSource, width, height);
    return renderSvgToPng(svg, options);
  }

  // 关闭并销毁所有空闲与在用的隐藏渲染窗口，防止阻塞应用退出。
  function close() {
    windowPool.close();
  }

  return {
    renderSvgToPng,
    renderInfographicToPng,
    renderIsoScriptToPng,
    renderExactSvgToPng,
    renderHtmlToPng,
    renderExactHtmlToPng,
    probeHtmlLayoutOnly,
    close,
    htmlDesignWidth: HTML_DESIGN_WIDTH,
  };
}

// 初始化全局本地转图服务。
function initLocalImageRenderService(options = {}) {
  serviceInstance?.close?.();
  serviceInstance = createLocalImageRenderService(options);
  return serviceInstance;
}

// 获取全局本地转图服务。
function getLocalImageRenderService() {
  if (!serviceInstance) {
    serviceInstance = createLocalImageRenderService();
  }
  return serviceInstance;
}

module.exports = {
  CODING_FRAME_HEIGHTS,
  HTML_CAPTURE_SCALE,
  HTML_DESIGN_WIDTH,
  HTML_MAX_DESIGN_HEIGHT,
  RENDER_WINDOW_IDLE_TTL_MS,
  createLocalImageRenderService,
  getLocalImageRenderService,
  initLocalImageRenderService,
  __test__: { buildHtmlLayoutProbeScript, buildSvgLayoutProbeScript, compileIsoScriptToSvg },
};
