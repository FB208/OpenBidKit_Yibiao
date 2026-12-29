const { spawn, execFile } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const mime = require('mime-types');
const { compactLogError, createDeveloperLogger } = require('../utils/developerLog.cjs');
const { removeTemporaryDir } = require('../utils/forceRemove.cjs');
const {
  getOpenXmlHelperDebugExecutablePath,
  getOpenXmlHelperProjectPath,
  getOpenXmlJobDir,
  getOpenXmlJobsDir,
  getBundledOpenXmlHelperPath,
  getWorkspaceDir,
} = require('../utils/paths.cjs');
const { buildChromeAssets, pruneChromeAssets } = require('./chromeAssetService.cjs');

const SIGNAL_VERSION = 1;
const PING_TIMEOUT_MS = 15000;
const JOB_ID_PATTERN = /^[A-Za-z0-9._-]+$/;
const TEMPLATE_PREVIEW_FILE = 'preview.docx';
const TEMPLATE_PREVIEW_TIMEOUT_MS = 120000;
const TEMPLATE_PREVIEW_ASSET_ROOT = 'preview-assets';
const TEMPLATE_PREVIEW_CACHE_SIZE = 5;
const OPENXML_ENVIRONMENT_ERROR_CODE = 'OPENXML_ENVIRONMENT';
const BLIND_CHECK_TIMEOUT_MS = 10 * 60 * 1000;
// 修复要改写、校验并复查副本，比单纯检查多一倍以上耗时。
const BLIND_CHECK_FIX_TIMEOUT_MS = 15 * 60 * 1000;
const BLIND_CHECK_PROGRESS_INTERVAL_MS = 300;

/** 生成任务编号：时间戳加短随机串。 */
function createJobId() {
  const stamp = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14);
  return `${stamp}-${crypto.randomBytes(2).toString('hex')}`;
}

/** 保留上游取消原因，并为无原因取消补充稳定错误码。 */
function getAbortError(signal) {
  if (signal?.reason instanceof Error) return signal.reason;
  const error = new Error('Open XML 任务已取消');
  error.code = 'TASK_CANCELLED';
  return error;
}

/**
 * 一个独立的助手进程及其任务队列。
 * 超时和取消都要终止整个助手，所以互不相干的用途必须各自持有一个，
 * 否则模板预览超时会连带杀掉正在跑的导出任务。
 */
function createHelperRunner({ app, writeLog, ensureExecutable, name }) {
  let child = null;
  let stdoutBuffer = '';
  let queue = Promise.resolve();
  let terminationPromise = null;
  const pending = new Map();

  function log(event, payload = {}) {
    writeLog(event, { helper: name, ...payload });
  }

  function rejectPending(error) {
    for (const [jobId, waiter] of pending.entries()) {
      waiter.cleanup?.();
      waiter.reject(error);
      pending.delete(jobId);
    }
  }

  function handleStdoutChunk(chunk) {
    stdoutBuffer += String(chunk || '');
    let newline = stdoutBuffer.indexOf('\n');
    while (newline >= 0) {
      const line = stdoutBuffer.slice(0, newline).replace(/\r$/, '');
      stdoutBuffer = stdoutBuffer.slice(newline + 1);
      if (line.trim()) {
        handleSignalLine(line);
      }
      newline = stdoutBuffer.indexOf('\n');
    }
  }

  function handleSignalLine(line) {
    let signal;
    try {
      signal = JSON.parse(line);
    } catch (error) {
      log('openxml.signal.parse_error', { line, error: compactLogError(error) });
      return;
    }

    if (signal?.v !== SIGNAL_VERSION || signal?.type !== 'done') {
      log('openxml.signal.ignored', { line });
      return;
    }

    const jobId = String(signal.job || '').trim();
    const waiter = pending.get(jobId);
    if (!waiter) {
      log('openxml.signal.unmatched', { job: jobId });
      return;
    }

    waiter.cleanup?.();
    pending.delete(jobId);
    waiter.resolve({ ok: signal.ok === true });
  }

  /** 拉起已编译或已打包的助手进程。 */
  function spawnHelper() {
    const workspace = getWorkspaceDir(app);
    fs.mkdirSync(getOpenXmlJobsDir(app), { recursive: true });

    const command = app.isPackaged
      ? getBundledOpenXmlHelperPath(app)
      : getOpenXmlHelperDebugExecutablePath();
    const args = ['--workspace', workspace];

    if (!fs.existsSync(command)) {
      throw new Error(`找不到 Open XML 助手：${command}`);
    }

    const next = spawn(command, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      shell: false,
      env: {
        ...process.env,
        DOTNET_NOLOGO: '1',
      },
    });

    let recentStderr = '';
    let exitedUnexpectedly = false;
    next.stdout.setEncoding('utf8');
    next.stderr.setEncoding('utf8');
    next.stdout.on('data', handleStdoutChunk);
    next.stderr.on('data', (chunk) => {
      const text = String(chunk || '').trim();
      if (text) {
        // 仅保留末尾一小段标准错误输出，供异常退出时附带在报错中定位根因。
        recentStderr = `${recentStderr}\n${text}`.trim().slice(-500);
      }
      log('openxml.helper.stderr', { message: text });
    });
    next.on('error', (error) => {
      log('openxml.helper.spawn_error', { error: compactLogError(error) });
      if (child === next) {
        child = null;
        stdoutBuffer = '';
        rejectPending(error);
      }
    });
    next.on('exit', (code, signal) => {
      log('openxml.helper.exit', { code, signal });
      if (child === next) {
        child = null;
        stdoutBuffer = '';
        exitedUnexpectedly = true;
      }
    });
    // 等待 stdio 排空后再拒绝待处理任务，确保启动瞬间崩溃的 stderr 内容已收集完整。
    next.on('close', () => {
      if (!exitedUnexpectedly) return;
      exitedUnexpectedly = false;
      const detail = recentStderr.replace(/\s+/g, ' ').trim();
      rejectPending(new Error(detail ? `Open XML 助手已退出：${detail}` : 'Open XML 助手已退出'));
    });

    child = next;
    log('openxml.helper.started', { command, packaged: Boolean(app.isPackaged) });
  }

  async function ensureStarted() {
    if (child && !child.killed) {
      return;
    }
    await ensureExecutable();
    if (child && !child.killed) return;
    spawnHelper();
  }

  /** 终止当前助手并等待进程退出；下一次任务会重新拉起。 */
  async function terminateHelper() {
    if (terminationPromise) return terminationPromise;
    const current = child;
    child = null;
    stdoutBuffer = '';
    if (!current) return;

    terminationPromise = new Promise((resolve) => {
      let settled = false;
      const timers = [];
      const finish = () => {
        if (settled) return;
        settled = true;
        for (const timer of timers) clearTimeout(timer);
        resolve();
      };
      if (current.exitCode !== null || current.signalCode !== null) {
        finish();
        return;
      }
      current.once('exit', finish);
      current.once('error', finish);
      // 2 秒未退出补发强杀,但必须继续等真实退出:提前放行会让删除流程撞上仍被持有的文件句柄
      timers.push(setTimeout(() => {
        try { current.kill('SIGKILL'); } catch {}
      }, 2000));
      // 进程僵死无法回收时的最终兜底,残留句柄交由删除侧的占用进程强杀处理
      timers.push(setTimeout(finish, 15000));
      try {
        current.stdin?.end();
      } catch {}
      try {
        current.kill();
      } catch {
        finish();
      }
    });
    try {
      await terminationPromise;
    } finally {
      terminationPromise = null;
    }
  }

  function sendRun(jobId) {
    if (!child?.stdin || child.stdin.destroyed) {
      throw new Error('Open XML 助手尚未就绪');
    }
    child.stdin.write(`${JSON.stringify({ v: SIGNAL_VERSION, type: 'run', job: jobId })}\n`, 'utf8');
  }

  function readResult(jobId) {
    const resultPath = path.join(getOpenXmlJobDir(app, jobId), 'result.json');
    const raw = fs.readFileSync(resultPath, 'utf8');
    return JSON.parse(raw);
  }

  function enqueue(work, signal) {
    let started = false;
    const execute = async () => {
      started = true;
      if (signal?.aborted) throw getAbortError(signal);
      return work();
    };
    const run = queue.then(execute, execute);
    queue = run.then(() => undefined, () => undefined);
    if (!signal) return run;

    return new Promise((resolve, reject) => {
      let settled = false;
      const cleanup = () => signal.removeEventListener('abort', onAbort);
      const settle = (handler, value) => {
        if (settled) return;
        settled = true;
        cleanup();
        handler(value);
      };
      const onAbort = () => {
        if (!started) settle(reject, getAbortError(signal));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) onAbort();
      run.then(
        (value) => settle(resolve, value),
        (error) => settle(reject, error),
      );
    });
  }

  /** 写入任务目录、发送 run，并等待 done；取消或超时时终止当前助手。 */
  async function runJob({ action, request = {}, prepare, timeoutMs = PING_TIMEOUT_MS, signal } = {}) {
    const jobAction = String(action || '').trim();
    if (!jobAction) {
      throw new Error('缺少 action');
    }
    if (signal?.aborted) throw getAbortError(signal);

    return enqueue(async () => {
      const jobId = createJobId();
      if (!JOB_ID_PATTERN.test(jobId)) {
        throw new Error(`任务编号不合法：${jobId}`);
      }

      const jobDir = getOpenXmlJobDir(app, jobId);
      try {
      fs.mkdirSync(jobDir, { recursive: true });
      fs.writeFileSync(path.join(jobDir, 'request.json'), `${JSON.stringify({ ...request, action: jobAction }, null, 2)}\n`, 'utf8');
      if (typeof prepare === 'function') {
        await prepare(jobDir);
      }
      if (signal?.aborted) throw getAbortError(signal);

      await ensureStarted();
      if (signal?.aborted) {
        await terminateHelper();
        throw getAbortError(signal);
      }

      const completionSignal = await new Promise((resolve, reject) => {
        let timer;
        const cleanup = () => {
          clearTimeout(timer);
          signal?.removeEventListener?.('abort', onAbort);
        };
        const stopAndReject = (error, event) => {
          if (!pending.has(jobId)) return;
          pending.delete(jobId);
          cleanup();
          log(event, { job: jobId, action: jobAction });
          void terminateHelper().then(
            () => reject(error),
            () => reject(error),
          );
        };
        const onAbort = () => stopAndReject(getAbortError(signal), 'openxml.job.cancelled');
        timer = setTimeout(() => {
          stopAndReject(new Error('Open XML 助手等待完成超时'), 'openxml.job.timeout');
        }, timeoutMs);
        pending.set(jobId, { resolve, reject, cleanup });
        signal?.addEventListener?.('abort', onAbort, { once: true });
        if (signal?.aborted) {
          onAbort();
          return;
        }
        try {
          sendRun(jobId);
        } catch (error) {
          cleanup();
          pending.delete(jobId);
          reject(error);
        }
      });

      let result;
      try {
        result = readResult(jobId);
      } catch (error) {
        if (!completionSignal.ok) {
          throw new Error('Open XML 助手执行失败，且没有 result.json');
        }
        throw error;
      }

      if (!result?.ok) {
        const error = new Error(String(result?.error || 'Open XML 助手执行失败'));
        // 文件被占用、无权限等环境问题无法靠调整参数解决，由调用方决定是否直接终止。
        if (result?.errorKind === 'environment') error.code = OPENXML_ENVIRONMENT_ERROR_CODE;
        throw error;
      }

      return { ...result, jobDir };
      } catch (error) {
        error.openxml = { action: jobAction, jobId, jobDir,
          requestPath: path.join(jobDir, 'request.json'), resultPath: path.join(jobDir, 'result.json') };
        throw error;
      }
    }, signal);
  }

  /** 结束助手进程并拒绝未完成任务。 */
  async function close() {
    const waiters = [...pending.values()];
    pending.clear();
    for (const waiter of waiters) waiter.cleanup?.();
    await terminateHelper();
    for (const waiter of waiters) waiter.reject(new Error('Open XML 助手已关闭'));
  }

  return { runJob, close };
}

/** 拉起 Open XML 助手，按任务目录提交动作并等待完成信号。 */
function createOpenXmlHelperService({ app } = {}) {
  let debugBuildPromise = null;
  let previewAssetPromise = null;
  let previewActive = null;
  let previewPending = null;
  // 正在使用任务目录的调用数，存储清理据此跳过运行中的助手任务。
  let activeJobCount = 0;
  // 模板预览会在几份配置之间来回切换，留一小段最近结果就能把重复生成挡在链路之外。
  const previewCache = new Map();
  const logger = createDeveloperLogger({
    app,
    moduleName: 'openxml-helper',
    name: 'openxml-helper',
    daily: true,
  });

  function writeLog(event, payload = {}) {
    logger.write(event, payload);
  }

  /** 删除 root 下的任务目录或中转目录；结果已读入内存，删不掉只记日志，残留交给存储空间清理。 */
  function removeHelperDir(target, root) {
    const resolved = path.resolve(target);
    if (path.dirname(resolved) !== path.resolve(root)) return Promise.resolve();
    return removeTemporaryDir(resolved, (error) => {
      writeLog('openxml.job.cleanup_failed', { target: path.basename(resolved), error: compactLogError(error) });
    });
  }

  /** 开发态异步编译助手，避免首次预览同步阻塞 Main 进程。 */
  function buildDebugHelper() {
    if (debugBuildPromise) return debugBuildPromise;
    const projectPath = getOpenXmlHelperProjectPath();
    if (!fs.existsSync(projectPath)) {
      return Promise.reject(new Error(`找不到 Open XML 助手工程：${projectPath}`));
    }

    debugBuildPromise = new Promise((resolve, reject) => {
      execFile('dotnet', ['build', projectPath, '-nologo', '-v', 'q'], {
        encoding: 'utf8',
        windowsHide: true,
        shell: false,
        timeout: 180000,
        env: {
          ...process.env,
          DOTNET_NOLOGO: '1',
        },
      }, (error) => {
        if (error) {
          debugBuildPromise = null;
          reject(error);
          return;
        }
        resolve();
      });
    });
    return debugBuildPromise;
  }

  async function ensureExecutable() {
    if (!app.isPackaged) await buildDebugHelper();
  }

  const runner = createHelperRunner({ app, writeLog, ensureExecutable, name: 'main' });
  const previewRunner = createHelperRunner({ app, writeLog, ensureExecutable, name: 'preview' });
  // 暗标检查大文档会占用较多内存且可能被取消，用独立进程，不影响导出和预览队列。
  const blindCheckRunner = createHelperRunner({ app, writeLog, ensureExecutable, name: 'blind-check' });

  function ping() {
    return runner.runJob({ action: 'ping', timeoutMs: PING_TIMEOUT_MS });
  }

  /** Agent 工具直接提交的任务，调用方读完任务目录前都计为运行中。 */
  async function runTrackedJob(request) {
    activeJobCount += 1;
    try {
      return await runner.runJob(request);
    } finally {
      activeJobCount -= 1;
    }
  }

  /**
   * 把样张配图同步到工作区内的共享目录。
   * 配图在多次预览之间不变，逐个任务复制只会白白写盘，这里只在源文件变化时更新。
   */
  function syncPreviewAssets() {
    if (previewAssetPromise) return previewAssetPromise;
    previewAssetPromise = (async () => {
      const sourceDir = path.join(app.getAppPath(), 'assets', 'content-template-preview');
      const targetDir = path.join(getWorkspaceDir(app), TEMPLATE_PREVIEW_ASSET_ROOT, 'assets');
      fs.mkdirSync(targetDir, { recursive: true });

      const sources = fs.readdirSync(sourceDir).filter((item) => item.toLowerCase().endsWith('.webp'));
      for (const name of sources) {
        const source = path.join(sourceDir, name);
        const target = path.join(targetDir, name);
        const sourceStat = fs.statSync(source);
        const targetStat = fs.existsSync(target) ? fs.statSync(target) : null;
        if (targetStat && targetStat.size === sourceStat.size && targetStat.mtimeMs >= sourceStat.mtimeMs) {
          continue;
        }
        fs.copyFileSync(source, target);
      }

      const known = new Set(sources);
      for (const name of fs.readdirSync(targetDir)) {
        if (!known.has(name)) fs.rmSync(path.join(targetDir, name), { force: true });
      }
      return TEMPLATE_PREVIEW_ASSET_ROOT;
    })().catch((error) => {
      previewAssetPromise = null;
      throw error;
    });
    return previewAssetPromise;
  }

  function readPreviewCache(key) {
    if (!previewCache.has(key)) return null;
    const entry = previewCache.get(key);
    previewCache.delete(key);
    previewCache.set(key, entry);
    return entry;
  }

  function writePreviewCache(key, entry) {
    previewCache.set(key, entry);
    while (previewCache.size > TEMPLATE_PREVIEW_CACHE_SIZE) {
      previewCache.delete(previewCache.keys().next().value);
    }
  }

  /**
   * 将模板样张交给 OpenXmlHelper 生成 DOCX。
   * 返回值带上内容指纹和段落角色表：前者让调用方判断样张是否真的变了
   * （字节相同却换了一份新数组，会让编辑器白白重开一次文档），
   * 后者让预览侧能按角色定位段落，对部分改动走增量而不是重新生成整篇。
   */
  function renderRestrictedHtmlDocx(html, exportFormat, options = {}) {
    // assetRoot 让调用方指定自己的配图目录（开发者版面测试用真实生成的图，
    // 不能混进模板样张那份会被同步清理的目录）；不传就走模板样张资源。
    const assetRoot = typeof options.assetRoot === 'string' ? options.assetRoot.trim() : '';
    const key = crypto.createHash('sha256')
      .update(html).update('\0').update(JSON.stringify(exportFormat)).update('\0').update(assetRoot)
      .digest('hex');
    const cached = readPreviewCache(key);
    if (cached) {
      settleSupersededPreview({ key, ...cached });
      return Promise.resolve({ key, ...cached });
    }
    if (previewActive?.key === key) {
      settleSupersededPreview(previewActive.promise);
      return previewActive.promise;
    }
    if (previewPending?.key === key) {
      return previewPending.promise;
    }

    const request = { key, html, exportFormat, assetRoot };
    if (!previewActive) {
      return startPreview(request);
    }

    const next = createPendingPreview(request);
    if (previewPending) previewPending.resolve(next.promise);
    previewPending = next;
    return next.promise;
  }

  /** 创建尚未进入 Open XML 队列的最后一次预览请求。 */
  function createPendingPreview(request) {
    let resolve;
    let reject;
    const promise = new Promise((resolvePromise, rejectPromise) => {
      resolve = resolvePromise;
      reject = rejectPromise;
    });
    return { ...request, promise, resolve, reject };
  }

  /** 当前配置已有结果时，让被覆盖的等待调用跟随该结果正常结束。 */
  function settleSupersededPreview(result) {
    if (!previewPending) return;
    const superseded = previewPending;
    previewPending = null;
    superseded.resolve(result);
  }

  /** 启动一个预览；结束后只把最后一次等待配置送入队列。 */
  function startPreview(request) {
    const promise = createRestrictedHtmlDocx(request.html, request.exportFormat, { assetRoot: request.assetRoot })
      .then((rendered) => ({ key: request.key, ...rendered }));
    const task = { key: request.key, promise };
    previewActive = task;
    promise.then(
      (result) => {
        writePreviewCache(task.key, { bytes: result.bytes, roles: result.roles });
        finishPreview(task);
      },
      () => finishPreview(task),
    );
    return promise;
  }

  /** 完成运行中的预览，并提升唯一保留的等待请求。 */
  function finishPreview(task) {
    if (previewActive !== task) return;
    previewActive = null;
    const next = previewPending;
    previewPending = null;
    if (!next) return;
    startPreview(next).then(next.resolve, next.reject);
  }

  /**
   * 生成 Word；外部工作区图片按需中转到助手工作区，原始图片不改动。
   * 中转的图片按扩展名声明图片类型，助手仅在文件头无法识别时据此原样嵌入；无法导出的图片在 imageWarnings 中返回。
   */
  async function createRestrictedHtmlDocx(html, exportFormat, options = {}) {
    let assetRoot = options.assetRoot?.trim() || (options.copyAssets ? getWorkspaceDir(app) : await syncPreviewAssets());
    let temporaryAssets;
    let result;
    const assetTypes = {};
    activeJobCount += 1;
    try {
      if (options.copyAssets) {
        const workspace = getWorkspaceDir(app);
        fs.mkdirSync(workspace, { recursive: true });
        temporaryAssets = fs.mkdtempSync(path.join(workspace, 'restricted-html-assets-'));
        const $ = require('cheerio').load(html, null, false);
        const references = new Set($('img').toArray().map(element => $(element).attr('data-yb-asset-ref')));
        for (const reference of references) {
          if (!reference || reference.includes('\\') || path.isAbsolute(reference) || reference.includes(':') || reference.split('/').includes('..')) {
            throw new Error(`Word 配图引用必须是图片根目录内的相对路径，当前为：${reference || '（空）'}`);
          }
          const target = path.join(temporaryAssets, reference);
          fs.mkdirSync(path.dirname(target), { recursive: true });
          const bytes = options.assets?.get(reference);
          if (bytes) fs.writeFileSync(target, bytes);
          else fs.copyFileSync(path.join(assetRoot, reference), target);
          const type = mime.lookup(reference);
          if (type && type.startsWith('image/')) assetTypes[reference] = type;
        }
        assetRoot = path.basename(temporaryAssets);
      }
      // 页眉页脚装饰：SVG 栅格化成 PNG 落工作区，C# 侧嵌成锚定浮动图。
      // 整本导出同时构建反方向装饰资产，供横纵混排分节匹配对应尺寸与页脚坐标。
      const toChromeAssetsPayload = (item) => ({
        root: item.assetRoot,
        header: item.header,
        footer: item.footer,
        header_height_cm: item.layout.headerHeightCm,
        footer_height_cm: item.layout.footerHeightCm,
        footer_top_cm: item.layout.footerTopCm,
        footer_distance_cm: item.layout.footerDistanceCm,
        header_distance_cm: item.layout.headerDistanceCm,
        margin_top_cm: item.layout.marginTopCm,
        margin_bottom_cm: item.layout.marginBottomCm,
        text_layout: item.textLayout,
      });
      const pageConfig = exportFormat?.page || {};
      const chrome = await buildChromeAssets(app, pageConfig);
      const altChrome = options.wholeDocument
        ? await buildChromeAssets(app, {
            ...pageConfig,
            orientation: pageConfig.orientation === 'landscape' ? 'portrait' : 'landscape',
          })
        : null;
      pruneChromeAssets(app, [chrome.header, chrome.footer, altChrome?.header, altChrome?.footer]);
      result = await (options.wholeDocument ? runner : previewRunner).runJob({
        action: 'render-restricted-html-docx',
        request: {
          html,
          whole_document: Boolean(options.wholeDocument),
          export_format: exportFormat,
          asset_root: assetRoot,
          asset_types: assetTypes,
          chrome_assets: toChromeAssetsPayload(chrome),
          ...(altChrome ? { alt_chrome_assets: toChromeAssetsPayload(altChrome) } : {}),
          // 整本导出并入的已填商务模版（工作区相对路径）及各章节块号。
          ...(options.businessTemplate ? { business_template: options.businessTemplate } : {}),
          // 整本导出原样并入的外部单文件 Word 章节（如用户上传的已标价工程量清单 docx）。
          ...(options.externalChapters?.length ? { external_chapters: options.externalChapters } : {}),
          // 有目录时另存只含目录页的小文档，供复测目录页数。
          ...(options.tocMeasure ? { toc_measure: true } : {}),
        },
        // 整本转换使用正式任务队列，避免占用样张预览队列及其两分钟时限。
        timeoutMs: options.wholeDocument ? 30 * 60 * 1000 : TEMPLATE_PREVIEW_TIMEOUT_MS,
        signal: options.signal,
      });

      return {
        bytes: new Uint8Array(fs.readFileSync(path.join(result.jobDir, TEMPLATE_PREVIEW_FILE))),
        roles: Array.isArray(result.paragraphRoles) ? result.paragraphRoles : [],
        imageWarnings: result.imageWarnings,
        businessFieldIds: result.businessFieldIds || [],
        businessWarnings: result.businessWarnings || [],
        pendingMarkCount: result.pendingMarkCount || 0,
        toc: result.toc || null,
        tocOnlyBytes: result.toc?.tocOnly ? new Uint8Array(fs.readFileSync(path.join(result.jobDir, result.toc.tocOnly))) : null,
        pageRefs: result.pageRefs || null,
      };
    } catch (error) {
      options.onFailure?.(error, { temporaryAssets });
      throw error;
    } finally {
      // 清理不抛错；计数在清理后归还，存储清理不会与之并发。
      if (result) await removeHelperDir(result.jobDir, getOpenXmlJobsDir(app));
      if (temporaryAssets) await removeHelperDir(temporaryAssets, getWorkspaceDir(app));
      activeJobCount -= 1;
    }
  }

  /**
   * 把测量得到的页码写入整本导出目录和页码引用的域缓存值；完整文档和只含目录的小文档共用。
   * pageNumbers / pageRefs 为 null 时不回填对应部分，返回新文档和未写入页码的目录条数、页码引用数。
   */
  async function fillTocPageNumbers(bytes, pageNumbers, pageRefs = null, { signal } = {}) {
    let result;
    activeJobCount += 1;
    try {
      result = await runner.runJob({
        action: 'fill-toc-page-numbers',
        request: {
          input: 'input.docx',
          output: 'output.docx',
          ...(pageNumbers ? { page_numbers: pageNumbers } : {}),
          ...(pageRefs ? { page_refs: pageRefs } : {}),
        },
        prepare: (jobDir) => fs.writeFileSync(path.join(jobDir, 'input.docx'), bytes),
        timeoutMs: 10 * 60 * 1000,
        signal,
      });
      return {
        bytes: new Uint8Array(fs.readFileSync(path.join(result.jobDir, 'output.docx'))),
        missingCount: result.toc?.missingCount || 0,
        refMissingCount: result.pageRefs?.missingCount || 0,
      };
    } finally {
      if (result) await removeHelperDir(result.jobDir, getOpenXmlJobsDir(app));
      activeJobCount -= 1;
    }
  }

  /** 按块号从商务模版截出单章 Word 供正文页只读预览；走预览进程，不排在整本导出和回填之后。 */
  async function createTemplateChapterDocx({ input, startBlock, endBlock }) {
    let result;
    activeJobCount += 1;
    try {
      result = await previewRunner.runJob({
        action: 'slice-template-chapter',
        request: { input, start_block: startBlock, end_block: endBlock },
        timeoutMs: TEMPLATE_PREVIEW_TIMEOUT_MS,
      });
      return new Uint8Array(fs.readFileSync(path.join(result.jobDir, 'chapter.docx')));
    } finally {
      if (result) await removeHelperDir(result.jobDir, getOpenXmlJobsDir(app));
      activeJobCount -= 1;
    }
  }

  /**
   * 暗标合规检查与修复共用的执行方式。助手把进度写在任务目录的 progress.json，这里轮询后回调；
   * 每次结束都结束该进程，避免空闲进程继续占着处理大文档时的内存。
   */
  async function runBlindCheckJob({ action, request, outputName, timeoutMs }, { signal, onProgress } = {}) {
    let jobDir = '';
    let timer = null;
    let lastProgress = '';
    const pollProgress = () => {
      try {
        const raw = fs.readFileSync(path.join(jobDir, 'progress.json'), 'utf8');
        if (raw === lastProgress) return;
        lastProgress = raw;
        const progress = JSON.parse(raw);
        onProgress?.({ frac: Number(progress.frac) || 0, label: String(progress.label || '') });
      } catch {
        // 助手替换进度文件的瞬间可能读不到，下一轮再读。
      }
    };
    activeJobCount += 1;
    try {
      const result = await blindCheckRunner.runJob({
        action,
        request,
        prepare: (dir) => {
          jobDir = dir;
          timer = setInterval(pollProgress, BLIND_CHECK_PROGRESS_INTERVAL_MS);
        },
        timeoutMs,
        signal,
      });
      return JSON.parse(fs.readFileSync(path.join(result.jobDir, String(result.output || outputName)), 'utf8'));
    } finally {
      if (timer) clearInterval(timer);
      await blindCheckRunner.close().catch(() => undefined);
      if (jobDir) await removeHelperDir(jobDir, getOpenXmlJobsDir(app));
      activeJobCount -= 1;
    }
  }

  function runBlindCheck(request, options) {
    return runBlindCheckJob({ action: 'blind-check-inspect', request, outputName: 'blind-check-result.json', timeoutMs: BLIND_CHECK_TIMEOUT_MS }, options);
  }

  /** 暗标自动修复：在工作区写出修复副本并复查，原文件不改动。 */
  function runBlindCheckFix(request, options) {
    return runBlindCheckJob({ action: 'blind-check-fix', request, outputName: 'blind-check-fix-result.json', timeoutMs: BLIND_CHECK_FIX_TIMEOUT_MS }, options);
  }

  /** 暗标 AI 复核：按段落编号导出标书结构（正文、页眉页脚、分节页码、图片清单）。 */
  function runBlindCheckDump(request, options) {
    return runBlindCheckJob({ action: 'blind-check-dump', request, outputName: 'blind-check-dump.json', timeoutMs: BLIND_CHECK_TIMEOUT_MS }, options);
  }

  /** 暗标 AI 复核：在修复副本上执行 Agent 提交的文字级修改，校验后覆盖副本并返回新的标书结构。 */
  function runBlindCheckEdit(request, options) {
    return runBlindCheckJob({ action: 'blind-check-edit', request, outputName: 'blind-check-edit-result.json', timeoutMs: BLIND_CHECK_FIX_TIMEOUT_MS }, options);
  }

  /** 结束暗标检查助手进程；应用退出时调用。 */
  function closeBlindCheck() {
    return blindCheckRunner.close();
  }

  /** 结束助手进程并拒绝未完成任务。 */
  async function close() {
    const queuedPreview = previewPending;
    previewPending = null;
    previewActive = null;
    previewCache.clear();
    queuedPreview?.reject(new Error('Open XML 助手已关闭'));
    await Promise.all([runner.close(), previewRunner.close()]);
  }

  if (!app.isPackaged) {
    void buildDebugHelper().catch((error) => {
      writeLog('openxml.helper.build_error', { error: compactLogError(error) });
    });
  }

  return {
    ping,
    runJob: runTrackedJob,
    hasActiveJobs: () => activeJobCount > 0,
    renderRestrictedHtmlDocx,
    createRestrictedHtmlDocx,
    fillTocPageNumbers,
    createTemplateChapterDocx,
    runBlindCheck,
    runBlindCheckFix,
    runBlindCheckDump,
    runBlindCheckEdit,
    closeBlindCheck,
    close,
  };
}

module.exports = {
  OPENXML_ENVIRONMENT_ERROR_CODE,
  createOpenXmlHelperService,
};
