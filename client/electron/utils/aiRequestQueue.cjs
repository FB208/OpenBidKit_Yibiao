const AI_QUEUE_SCOPE_PAUSED = 'AI_QUEUE_SCOPE_PAUSED';
// 并发上限来自配置文件；短时缓存避免出队和状态查询反复同步读取，改配置后最迟 1 秒生效。
const LIMIT_CACHE_MS = 1000;
const {
  AI_REQUEST_MAX_ATTEMPTS,
  getAiRetryDelayMs,
  isRetryableAiRequestError,
} = require('./aiRetry.cjs');

function createQueueScopePausedError() {
  const error = new Error('AI 请求队列已暂停');
  error.code = AI_QUEUE_SCOPE_PAUSED;
  return error;
}

function normalizeLimit(value, fallback = 10) {
  const number = Number(value);
  return Math.max(1, Number.isFinite(number) ? Math.round(number) : fallback);
}

function createAiRequestQueue(options = {}) {
  let activeCount = 0;
  const queue = [];
  const retryingJobs = new Set();
  const pausedScopes = new Set();
  const getLimit = typeof options.getLimit === 'function'
    ? options.getLimit
    : () => options.limit || 10;
  const fallbackLimit = normalizeLimit(options.defaultLimit, 10);
  let cachedLimit = 0;
  let cachedLimitAt = 0;

  function currentLimit() {
    const now = Date.now();
    if (cachedLimit && now - cachedLimitAt < LIMIT_CACHE_MS) return cachedLimit;
    try {
      cachedLimit = normalizeLimit(getLimit(), fallbackLimit);
    } catch {
      cachedLimit = fallbackLimit;
    }
    cachedLimitAt = now;
    return cachedLimit;
  }

  function rejectIfPaused(job) {
    if (!job.scopeId || !pausedScopes.has(job.scopeId)) {
      return false;
    }

    settleJob(job, 'reject', createQueueScopePausedError());
    return true;
  }

  function cleanupJob(job) {
    if (job.retryTimer) {
      clearTimeout(job.retryTimer);
      job.retryTimer = null;
    }
    job.signal?.removeEventListener?.('abort', job.onAbort);
  }

  function settleJob(job, method, value) {
    if (job.settled) return;
    job.settled = true;
    job.state = 'settled';
    cleanupJob(job);
    job[method](value);
  }

  function removeQueuedJob(job) {
    const index = queue.indexOf(job);
    if (index < 0) return false;
    queue.splice(index, 1);
    return true;
  }

  function cancelPendingJob(job) {
    if (job.state === 'queued') {
      removeQueuedJob(job);
    } else if (job.state === 'retrying') {
      retryingJobs.delete(job);
    } else {
      return;
    }
    settleJob(job, 'reject', job.signal?.reason || new Error('AI 请求已取消'));
  }

  function pump() {
    while (activeCount < currentLimit() && queue.length) {
      const job = queue.shift();
      if (job.signal?.aborted) {
        settleJob(job, 'reject', job.signal.reason || new Error('AI 请求已取消'));
        continue;
      }
      if (rejectIfPaused(job)) {
        continue;
      }

      job.state = 'active';
      activeCount += 1;
      void runJob(job);
    }
  }

  // 高优请求（如主 Agent 思考）排在普通等待子任务之前，同优先级保持先进先出。
  function insertQueuedJob(job) {
    if (job.priority === 'high') {
      const index = queue.findIndex((item) => item.priority !== 'high');
      if (index >= 0) {
        queue.splice(index, 0, job);
        return;
      }
    }
    queue.push(job);
  }

  function scheduleRetry(job) {
    job.state = 'retrying';
    retryingJobs.add(job);
    job.retryTimer = setTimeout(() => {
      retryingJobs.delete(job);
      job.retryTimer = null;
      if (!rejectIfPaused(job)) {
        job.state = 'queued';
        insertQueuedJob(job);
        pump();
      }
    }, getAiRetryDelayMs(job.attempts - 1));
  }

  async function runJob(job) {
    try {
      if (rejectIfPaused(job)) {
        return;
      }

      const result = await job.runner({ attempt: job.attempts, maxAttempts: job.maxAttempts });
      settleJob(job, 'resolve', result);
    } catch (error) {
      if (job.signal?.aborted) {
        settleJob(job, 'reject', job.signal.reason || error);
      } else if (isRetryableAiRequestError(error) && job.attempts < job.maxAttempts) {
        job.attempts += 1;
        scheduleRetry(job);
      } else {
        settleJob(job, 'reject', error);
      }
    } finally {
      activeCount = Math.max(0, activeCount - 1);
      pump();
    }
  }

  function enqueue(runner, options = {}) {
    return new Promise((resolve, reject) => {
      const job = {
        runner,
        resolve,
        reject,
        scopeId: String(options.scopeId || options.queueScopeId || '').trim(),
        signal: options.signal,
        onAbort: null,
        attempts: 1,
        maxAttempts: Math.max(1, Math.floor(Number(options.maxAttempts) || AI_REQUEST_MAX_ATTEMPTS)),
        priority: options.priority === 'high' ? 'high' : 'normal',
        retryTimer: null,
        state: 'queued',
        settled: false,
      };

      job.onAbort = () => cancelPendingJob(job);
      if (job.signal?.aborted) {
        settleJob(job, 'reject', job.signal.reason || new Error('AI 请求已取消'));
        return;
      }
      job.signal?.addEventListener?.('abort', job.onAbort, { once: true });

      if (rejectIfPaused(job)) {
        return;
      }

      insertQueuedJob(job);
      pump();
    });
  }

  function pauseScope(scopeId) {
    const normalizedScopeId = String(scopeId || '').trim();
    if (!normalizedScopeId) {
      return 0;
    }

    pausedScopes.add(normalizedScopeId);
    let discarded = 0;
    for (let index = queue.length - 1; index >= 0; index -= 1) {
      const job = queue[index];
      if (job.scopeId !== normalizedScopeId) {
        continue;
      }

      queue.splice(index, 1);
      settleJob(job, 'reject', createQueueScopePausedError());
      discarded += 1;
    }

    for (const job of Array.from(retryingJobs)) {
      if (job.scopeId !== normalizedScopeId) {
        continue;
      }

      retryingJobs.delete(job);
      if (job.retryTimer) {
        clearTimeout(job.retryTimer);
        job.retryTimer = null;
      }
      settleJob(job, 'reject', createQueueScopePausedError());
      discarded += 1;
    }

    return discarded;
  }

  function resumeScope(scopeId) {
    const normalizedScopeId = String(scopeId || '').trim();
    if (normalizedScopeId) {
      pausedScopes.delete(normalizedScopeId);
    }
  }

  function getStatus() {
    return {
      active: activeCount,
      queued: queue.length,
      retrying: retryingJobs.size,
      limit: currentLimit(),
      pausedScopes: [...pausedScopes],
    };
  }

  return {
    enqueue,
    pauseScope,
    resumeScope,
    getStatus,
  };
}

module.exports = {
  AI_QUEUE_SCOPE_PAUSED,
  AI_REQUEST_MAX_ATTEMPTS,
  createAiRequestQueue,
  createQueueScopePausedError,
};
