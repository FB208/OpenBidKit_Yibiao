const path = require('node:path');
const crypto = require('node:crypto');
const { fork, spawn } = require('node:child_process');

const WORKER_SCRIPT_PATH = path.join(__dirname, 'duplicateCheckWorker.cjs');

function now() {
  return new Date().toISOString();
}

function getTenderFilesFromPayload(payload = {}) {
  return Array.isArray(payload.tenderFiles) ? payload.tenderFiles : [payload.tenderFile].filter(Boolean);
}

function createSignature(payload = {}) {
  const files = [...getTenderFilesFromPayload(payload), ...(Array.isArray(payload.bidFiles) ? payload.bidFiles : [])]
    .filter(Boolean)
    .map((file) => `${file.file_path}|${file.size}|${file.modified_at}`);
  return crypto.createHash('sha1').update(files.join('\n')).digest('hex');
}

function createInitialAnalysis(signature, bidFiles) {
  const total = bidFiles.length;
  return {
    status: 'running',
    progress: 0,
    message: '正在启动元数据分析',
    signature,
    started_at: now(),
    updated_at: now(),
    contentExtraction: { status: 'running', completed: 0, total: 0 },
    metadataExtraction: { status: total ? 'running' : 'success', completed: 0, total },
    files: [],
    rows: [],
    contentFiles: [],
    logs: [],
  };
}

function createInitialOutlineAnalysis(signature, bidFiles) {
  return {
    status: 'pending',
    progress: 0,
    message: '等待元数据提取完成后开始目录分析',
    signature,
    started_at: now(),
    updated_at: now(),
    tenderSentenceCount: 0,
    tenderMatchedItemCount: 0,
    extraction: { status: bidFiles.length ? 'pending' : 'success', completed: 0, total: bidFiles.length },
    files: [],
    duplicateGroups: [],
    pairwiseSimilarities: [],
  };
}

function createInitialContentAnalysis(signature, bidFiles) {
  return {
    status: 'pending',
    progress: 0,
    message: '等待正文内容提取完成后开始正文比对',
    signature,
    started_at: now(),
    updated_at: now(),
    tenderSentenceCount: 0,
    tenderMatchedSentenceCount: 0,
    totalSentenceCount: 0,
    extraction: { status: bidFiles.length ? 'pending' : 'success', completed: 0, total: bidFiles.length },
    duplicateSentences: [],
  };
}

function createInitialImageAnalysis(signature, bidFiles) {
  return {
    status: 'pending',
    progress: 0,
    message: '等待正文内容提取完成后开始图片比对',
    signature,
    started_at: now(),
    updated_at: now(),
    extraction: { status: bidFiles.length ? 'pending' : 'success', completed: 0, total: bidFiles.length },
    totalImageCount: 0,
    files: [],
    duplicateImages: [],
  };
}

// 终止工作进程及其派生子进程树，避免取消或退出时残留 Office/LibreOffice 转换进程。
function terminateWorkerProcess(child) {
  if (!child) return;
  if (process.platform === 'win32' && child.pid) {
    const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true });
    killer.on('error', () => {
      try { child.kill(); } catch {}
    });
    return;
  }
  try { child.kill(); } catch {}
}

// 标书查重主进程调度服务：将重计算隔离到独立 Node 子进程，主进程只负责落库、推事件与终止进程。
function createDuplicateCheckService({ app, configStore, workspaceStore } = {}) {
  const activeWorkers = new Set();

  function analysisProgress(value) {
    if (!value) return 0;
    if (value.status === 'success' || value.status === 'error') return 100;
    return Math.max(0, Math.min(Number(value.progress) || 0, 99));
  }

  function overallProgress(state) {
    const values = [
      analysisProgress(state?.metadataAnalysis),
      analysisProgress(state?.outlineAnalysis),
      analysisProgress(state?.contentAnalysis),
      analysisProgress(state?.imageAnalysis),
    ];
    return Math.round(values.reduce((sum, value) => sum + value, 0) / values.length);
  }

  function latestAnalysisMessage(state) {
    return state?.imageAnalysis?.message
      || state?.contentAnalysis?.message
      || state?.outlineAnalysis?.message
      || state?.metadataAnalysis?.message
      || '标书查重分析运行中。';
  }

  function isCurrentDuplicateCheckSignature(signature) {
    if (!signature) return true;
    const current = workspaceStore.loadDuplicateCheck() || {};
    const currentSignature = createSignature({
      tenderFile: current.tenderFile || null,
      tenderFiles: Array.isArray(current.tenderFiles) ? current.tenderFiles : [],
      bidFiles: Array.isArray(current.bidFiles) ? current.bidFiles : [],
    });
    return currentSignature === signature;
  }

  // 在独立子进程（ELECTRON_RUN_AS_NODE）中执行查重，支持通过 AbortSignal 立即终止进程树并等待退出。
  function runAnalysisInWorker({ signature, payload, config, onProgress, signal }) {
    if (signal?.aborted) {
      return Promise.reject(signal.reason || new Error('标书查重分析已取消'));
    }

    const child = fork(WORKER_SCRIPT_PATH, [], {
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      windowsHide: true,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    });
    activeWorkers.add(child);

    return new Promise((resolve, reject) => {
      let settled = false;
      let abortKillTimer = null;
      let stderrText = '';

      child.stderr?.on('data', (chunk) => {
        stderrText = `${stderrText}${chunk.toString('utf8')}`.slice(-2000);
      });

      const cleanup = () => {
        if (abortKillTimer) {
          clearTimeout(abortKillTimer);
          abortKillTimer = null;
        }
        signal?.removeEventListener('abort', onAbort);
      };

      const finishResolve = (status) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(status);
      };

      const finishReject = (error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      };

      const onAbort = () => {
        terminateWorkerProcess(child);
        abortKillTimer = setTimeout(() => {
          try { child.kill('SIGKILL'); } catch {}
          finishReject(signal.reason || new Error('标书查重分析已取消'));
        }, 2000);
      };

      signal?.addEventListener('abort', onAbort, { once: true });

      child.on('error', (error) => {
        activeWorkers.delete(child);
        finishReject(error);
      });

      child.on('message', (message) => {
        if (settled || signal?.aborted || !message) return;
        if (message.type === 'progress') {
          try {
            onProgress(message.field, message.partial);
          } catch (error) {
            terminateWorkerProcess(child);
            finishReject(error);
          }
          return;
        }
        if (message.type === 'done') {
          finishResolve(message.status || 'error');
          return;
        }
        if (message.type === 'error') {
          finishReject(new Error(message.message || '标书查重分析失败'));
        }
      });

      // 等待 close 而非 exit，确保主进程同步写库期间积压在 IPC 管道中的最后一批结果和 done 消息先被完整消费。
      child.once('close', (code) => {
        activeWorkers.delete(child);
        if (settled) return;
        if (signal?.aborted) {
          finishReject(signal.reason || new Error('标书查重分析已取消'));
          return;
        }
        const detail = stderrText.trim();
        finishReject(new Error(detail ? `标书查重工作进程异常退出（退出码 ${code}）：${detail}` : `标书查重工作进程异常退出（退出码 ${code}）`));
      });

      child.send({
        type: 'start',
        userDataPath: app.getPath('userData'),
        config,
        signature,
        payload,
      });
    });
  }

  // 应用退出时强制结束所有残留的查重工作进程。
  function close() {
    for (const child of activeWorkers) {
      terminateWorkerProcess(child);
    }
    activeWorkers.clear();
  }

  return {
    close,
    async runAnalysisTask({ workspaceStore: taskWorkspaceStore, updateTask, checkpointTask, payload, taskControl }) {
      const signal = taskControl?.signal;
      const signature = createSignature(payload);
      const force = payload.force === true;
      const bidFiles = Array.isArray(payload.bidFiles) ? payload.bidFiles : [];
      const tenderFiles = getTenderFilesFromPayload(payload);
      const current = taskWorkspaceStore.loadDuplicateCheck() || {};
      if (!force
        && current.metadataAnalysis?.signature === signature && current.metadataAnalysis?.status === 'success'
        && current.outlineAnalysis?.signature === signature && current.outlineAnalysis?.status === 'success'
        && current.contentAnalysis?.signature === signature && current.contentAnalysis?.status === 'success'
        && current.imageAnalysis?.signature === signature && current.imageAnalysis?.status === 'success') {
        checkpointTask({ status: 'success', progress: 100, logs: ['标书查重分析已完成，无需重复分析。'] });
        return;
      }

      const metadataAnalysis = createInitialAnalysis(signature, bidFiles);
      const outlineAnalysis = createInitialOutlineAnalysis(signature, bidFiles);
      const contentAnalysis = createInitialContentAnalysis(signature, bidFiles);
      const imageAnalysis = createInitialImageAnalysis(signature, bidFiles);
      let analysisState = {
        metadataAnalysis,
        outlineAnalysis,
        contentAnalysis,
        imageAnalysis,
      };
      const initialLogs = [force ? '开始重新执行标书查重分析。' : '开始执行标书查重分析。'];
      let latestLog = initialLogs[0];
      checkpointTask({ status: 'running', progress: 0, logs: initialLogs }, {
        tenderFile: tenderFiles[0] || null,
        tenderFiles,
        bidFiles,
        metadataAnalysis,
        outlineAnalysis,
        contentAnalysis,
        imageAnalysis,
      });

      const notifyTask = (field, analysisPartial) => {
        if (signal?.aborted) return;
        analysisState = {
          ...analysisState,
          [field]: { ...(analysisState[field] || {}), ...analysisPartial },
        };
        const message = latestAnalysisMessage(analysisState);
        const partial = { status: 'running', progress: overallProgress(analysisState) };
        if (message && message !== latestLog) {
          latestLog = message;
          partial.logs = [message];
        }
        const detailFields = field === 'metadataAnalysis'
          ? ['contentFiles', 'files']
          : field === 'outlineAnalysis'
            ? ['files', 'duplicateGroups', 'pairwiseSimilarities']
            : field === 'contentAnalysis'
              ? ['duplicateSentences']
              : ['files', 'duplicateImages'];
        const hasResultChange = detailFields.some((key) => Object.prototype.hasOwnProperty.call(analysisPartial, key));
        const hasTerminalTransition = ['success', 'error'].includes(analysisPartial.status);
        (hasResultChange || hasTerminalTransition ? checkpointTask : updateTask)(partial, { [field]: analysisPartial });
      };

      const config = configStore ? configStore.load() : { components: { file_parser: { provider: 'local' } } };
      let finalStatus;
      try {
        finalStatus = await runAnalysisInWorker({
          signature,
          payload,
          config,
          onProgress: notifyTask,
          signal,
        });
      } catch (error) {
        if (signal?.aborted) throw error;
        const message = error?.message || '标书查重分析失败';
        const timestamp = now();
        const failedSections = {};
        for (const field of ['metadataAnalysis', 'outlineAnalysis', 'contentAnalysis', 'imageAnalysis']) {
          const section = analysisState[field];
          if (!section || (section.status !== 'running' && section.status !== 'pending')) continue;
          const patch = {
            status: 'error',
            message,
            updated_at: timestamp,
            ...(section.signature ? { signature: section.signature } : {}),
          };
          if (section.contentExtraction && (section.contentExtraction.status === 'running' || section.contentExtraction.status === 'pending')) {
            patch.contentExtraction = { ...section.contentExtraction, status: 'error' };
          }
          if (section.metadataExtraction && (section.metadataExtraction.status === 'running' || section.metadataExtraction.status === 'pending')) {
            patch.metadataExtraction = { ...section.metadataExtraction, status: 'error' };
          }
          if (section.extraction && (section.extraction.status === 'running' || section.extraction.status === 'pending')) {
            patch.extraction = { ...section.extraction, status: 'error' };
          }
          failedSections[field] = patch;
        }
        checkpointTask({ status: 'error', progress: 100, error: message, logs: [message] }, failedSections);
        return;
      }
      if (signal?.aborted || !isCurrentDuplicateCheckSignature(signature)) {
        return;
      }
      const doneLog = finalStatus === 'success' ? '标书查重分析完成。' : '标书查重分析完成，部分结果失败。';
      checkpointTask({ status: finalStatus, progress: 100, logs: [doneLog] });
    },
  };
}

module.exports = { createDuplicateCheckService };
