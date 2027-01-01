const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { getDeveloperLogsDir } = require('../../utils/paths.cjs');
const { AI_QUEUE_SCOPE_PAUSED } = require('../../utils/aiRequestQueue.cjs');
const { isScopeHaltedError } = require('../../utils/aiBatchGuard.cjs');
const { AI_BALANCE_INSUFFICIENT, isInsufficientBalanceError } = require('../../utils/aiHttpError.cjs');
const { getAiRequestActivity, runWithAiRequestActivity, notifyAiResponse } = require('../../utils/aiRequestActivity.cjs');
const { createAgentOpenAiProxy } = require('../agent/agentOpenAiProxy.cjs');
const { isExpectedAgentInterruption, resolveAgentAbortReason } = require('../agent/agentInterruption.cjs');
const { trackAgentRuntime } = require('../agent/agentRuntimeAnalytics.cjs');
const { preparePiEnvironment } = require('./piEnvironment.cjs');
const { restorePiErrorMessage } = require('./piRetryErrorNormalizer.cjs');
const { createPiSession, loadPiModules } = require('./piSessionFactory.cjs');
const { AGENT_REPORTED_FAILURE_CODE } = require('./piTaskFailureTool.cjs');
const { createWorkspaceBaseline } = require('./piWorkspaceBaseline.cjs');
const { createSubmissionPolicy, buildSubmissionRepairPrompt } = require('./piSubmissionPolicy.cjs');
const { createStageLoopGuard } = require('./piStageLoopGuard.cjs');
const {
  AGENT_STALLED_LOOP_CODE,
  STALL_DIAGNOSIS_LIMIT,
  buildGuidancePrompt,
  diagnoseFailure,
  extractSessionRecord,
  resolveStall,
  runDiagnosisTask,
  shouldSkipDiagnosis,
} = require('./piStallDiagnosis.cjs');
const { ensureDiagnosisSource } = require('../diagnosisSourceService.cjs');
const {
  createPersistentAgentTask,
  getPersistentAgentSessionPath,
  loadPersistentAgentTask,
  updatePersistentAgentTask,
} = require('./piPersistentTaskStore.cjs');
const {
  SAFE_REPAIR_ACTIONS,
  analyzePiSelfCheckWithModel,
  createPiEnvironmentSnapshot,
  createPiDiagnosticSections,
  createPiSelfCheckSteps,
  diagnosePiSelfCheck,
  ensureLoopbackNoProxy,
  runPiLoopbackSelfCheck,
  runPiTextModelSelfCheck,
  runPiToolEnvironmentSelfCheck,
  serializeDiagnosticError,
  summarizeTextModelConfig,
  validatePiSessionSnapshot,
} = require('./piSelfCheckService.cjs');

const DEFAULT_IDLE_TIMEOUT_MS = 8 * 60 * 1000;
const DEFAULT_NORMAL_REQUEST_TIMEOUT_MS = 15 * 60 * 1000;
const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 5 * 60 * 1000;
const DEFAULT_PI_HTTP_IDLE_TIMEOUT_MS = 15 * 60 * 1000;
const MAX_RETRIES = 3;
// Runtime 写入的输入文件所在的受保护分组。
const INPUT_BASELINE_GROUP = 'inputs';
const STATUS_TICK_MS = 1000;
// 达到 max_turns_per_prompt 时的错误码；该错误不进入执行重试续跑。
const AGENT_TURN_LIMIT_CODE = 'AGENT_TURN_LIMIT';
const SELF_CHECK_OUTPUT_FILE = 'agent-self-check-result.json';
const SELF_CHECK_OUTPUT_SCHEMA = {
  type: 'object',
  required: ['message', 'input', 'node'],
  additionalProperties: false,
  properties: {
    message: { const: 'YIBIAO_PI_AGENT_SELF_CHECK_OK' },
    input: { const: 'YIBIAO_PI_AGENT_SELF_CHECK_INPUT' },
    node: { const: 'YIBIAO_PI_NODE_OK' },
  },
};
const PI_RUNTIME_ID = 'pi';
const PI_RUNTIME_NAME = 'Pi Agent';
const PI_RUNTIME = Object.freeze({
  id: PI_RUNTIME_ID,
  displayName: PI_RUNTIME_NAME,
  description: '使用内嵌 Pi SDK 智能体链路。',
});

function nowIso() {
  return new Date().toISOString();
}

function normalizeTimeoutMs(value, fallback = DEFAULT_IDLE_TIMEOUT_MS) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.floor(number) : fallback;
}

function normalizeMaxRetries(value) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.max(0, Math.min(MAX_RETRIES, Math.floor(number))) : 1;
}

function safeTaskSegment(value) {
  return String(value || crypto.randomUUID()).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 120) || crypto.randomUUID();
}

// 限制任务输入和输出只能使用普通相对路径，并禁止覆盖 Pi 资源文件。
function safeRelativePath(value) {
  const relative = String(value || '').replace(/\\/g, '/').replace(/^\/+/, '');
  const lower = relative.toLowerCase();
  if (!relative || relative.includes('..')) throw new Error(`非法文件路径：${value}`);
  if (
    lower === 'agents.md'
    || lower === 'claude.md'
    || lower.startsWith('.pi/')
    || lower.startsWith('.agents/')
  ) {
    throw new Error(`Pi Agent 保留路径不允许作为任务文件：${value}`);
  }
  return relative;
}

function ensureInsideRoot(rootDir, targetPath, sourcePath) {
  const root = path.resolve(rootDir);
  const target = path.resolve(targetPath);
  if (target !== root && !target.startsWith(`${root}${path.sep}`)) throw new Error(`文件路径越界：${sourcePath}`);
  return target;
}

function clearDirectory(dir) {
  fs.mkdirSync(dir, { recursive: true });
  fs.readdirSync(dir, { withFileTypes: true }).forEach((entry) => {
    fs.rmSync(path.join(dir, entry.name), { recursive: true, force: true });
  });
}

async function clearDirectoryAsync(dir) {
  await fs.promises.mkdir(dir, { recursive: true });
  const entries = await fs.promises.readdir(dir, { withFileTypes: true });
  await Promise.all(entries.map((entry) => fs.promises.rm(path.join(dir, entry.name), { recursive: true, force: true })));
}

async function writeWorkspaceFilesAsync(workspaceDir, files = []) {
  await fs.promises.mkdir(workspaceDir, { recursive: true });
  for (const file of files) {
    const relative = safeRelativePath(file.path);
    const target = ensureInsideRoot(workspaceDir, path.join(workspaceDir, relative), file.path);
    await fs.promises.mkdir(path.dirname(target), { recursive: true });
    await fs.promises.writeFile(target, String(file.content || ''), 'utf-8');
  }
}

// 阶段开始时预建空白产物，已有输入、输出及失败现场均不覆盖。
async function prepareOutputFilesAsync(workspaceDir, files = []) {
  for (const file of files) {
    const relative = safeRelativePath(file);
    const target = ensureInsideRoot(workspaceDir, path.join(workspaceDir, relative), file);
    await fs.promises.mkdir(path.dirname(target), { recursive: true });
    try {
      await fs.promises.writeFile(target, '', { encoding: 'utf-8', flag: 'wx' });
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
    }
  }
}

async function readOutputAsync(workspaceDir, outputFile) {
  const relative = safeRelativePath(outputFile);
  const target = ensureInsideRoot(workspaceDir, path.join(workspaceDir, relative), outputFile);
  try {
    return { path: target, content: await fs.promises.readFile(target, 'utf-8') };
  } catch (error) {
    if (error?.code === 'ENOENT') return { path: target, content: '' };
    throw error;
  }
}

function createDefaultPrompt(task, outputFile) {
  return `请只在当前工作目录内工作。

任务：
${task}

要求：
1. 先阅读当前目录中的输入文件。
2. 自主判断下一步需要做什么。
3. 将最终结果写入 ${outputFile}。
4. 不要访问当前工作目录外的文件。
5. 不要联网。
6. 最终回复简要说明处理动作和输出文件。`;
}

function compactText(value, maxLength = 300) {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  return text.length > maxLength ? `${text.slice(0, maxLength - 1)}…` : text;
}

// 识别 Pi 手动压缩在当前上下文无需处理时返回的正常结果。
function isCompactionNoopError(error) {
  const message = String(error?.message || error || '').toLowerCase();
  return message.includes('nothing to compact') || message.includes('already compacted');
}

// 提取一条 Agent 消息中的完整文本内容。
function extractMessageText(message) {
  return (Array.isArray(message?.content) ? message.content : [])
    .filter((part) => part?.type === 'text')
    .map((part) => part.text || '')
    .join('\n')
    .trim();
}

function extractAssistantText(messages = []) {
  const assistant = [...messages].reverse().find((message) => message?.role === 'assistant');
  return extractMessageText(assistant);
}

// 解包本地代理转发上游异常时生成的 JSON 包装文本（如 500: {"message":"...","type":"proxy_error"}），还原可读报错。
function unwrapPiProxyErrorMessage(value) {
  const restored = restorePiErrorMessage(value);
  const match = restored.match(/^(?:(\d{3})\s*:\s*)?(\{[\s\S]*\})$/);
  if (!match) return { message: restored, httpStatus: 0 };
  const httpStatus = match[1] ? Number(match[1]) : 0;
  try {
    const parsed = JSON.parse(match[2]);
    const inner = parsed?.error && typeof parsed.error === 'object' ? parsed.error : parsed;
    const message = typeof inner?.message === 'string' ? inner.message.trim() : '';
    if (!message) return { message: restored, httpStatus };
    if (inner?.type === 'proxy_error') return { message, httpStatus };
    const formatted = httpStatus && httpStatus !== 402 && !message.includes(`HTTP ${httpStatus}`)
      ? `AI 服务商返回 HTTP ${httpStatus} 错误：${message}`
      : message;
    return { message: formatted, httpStatus };
  } catch {
    return { message: restored, httpStatus };
  }
}

function getAssistantError(messages = []) {
  const assistant = [...messages].reverse().find((message) => message?.role === 'assistant');
  return assistant?.stopReason === 'error'
    ? unwrapPiProxyErrorMessage(assistant.errorMessage || 'Pi Agent 模型请求失败').message
    : '';
}

function getAssistantErrorDetails(messages = []) {
  const assistant = [...messages].reverse().find((message) => message?.role === 'assistant');
  if (!assistant || assistant.stopReason !== 'error') return null;
  const unwrapped = unwrapPiProxyErrorMessage(assistant.errorMessage || 'Pi Agent 模型请求失败');
  return {
    stop_reason: assistant.stopReason,
    error_message: unwrapped.message,
    http_status: unwrapped.httpStatus,
    api: assistant.api || '',
    provider: assistant.provider || '',
    model: assistant.model || '',
    timestamp: assistant.timestamp || 0,
  };
}

function buildRetryPrompt(outputFile, error, attempt, maxRetries) {
  return `上一轮执行失败：${compactText(error?.message || error, 800)}

本次结果文件：${outputFile}。在当前会话和工作区中，根据上述错误修复该文件。继续遵守当前阶段的可修改范围、工具权限及完成条件；已有文件优先局部修正，不因重试扩大修改范围或重新执行已完成阶段。
这是第 ${attempt}/${maxRetries} 次自动修复机会。`;
}

// 记录一次实际发送的修复提示，执行异常和提交报告共用原有重试诊断。
function createRetrySummary(attempt, message, outputContent) {
  return {
    attempt,
    at: nowIso(),
    error: compactText(message, 600),
    output_chars: String(outputContent || '').length,
  };
}

function createRuntimeDiagnostics(limit = 500) {
  const events = [];
  return {
    events,
    record(event, payload = {}) {
      events.push({ at: nowIso(), event, ...payload });
      if (events.length > limit) events.splice(0, events.length - limit);
    },
  };
}

function normalizeMonitorValue(value) {
  if (value === undefined) return undefined;
  try {
    return JSON.parse(JSON.stringify(value, (_key, item) => {
      if (typeof item === 'bigint') return String(item);
      if (item instanceof Error) return { name: item.name, message: item.message, stack: item.stack || '' };
      return item;
    }));
  } catch {
    return String(value);
  }
}

function createPiRuntimeService({ app, configStore, aiService, isMonitorActive, onMonitorEvent, requestUserQuestion, runChildTask }) {
  const runtime = PI_RUNTIME;
  const runtimeId = PI_RUNTIME_ID;
  const runtimeName = PI_RUNTIME_NAME;
  let environment = preparePiEnvironment(app);
  const { layout } = environment;
  const diagnostics = createRuntimeDiagnostics(2000);
  const listeners = new Set();
  let phase = 'stopped';
  let healthy = false;
  let message = `${runtimeName} 未启动`;
  let updatedAt = nowIso();
  let lastHealthAt = '';
  let lastHealthError = '';
  let restartPending = false;
  let restartPendingReason = '';
  let proxy = null;
  let proxyInfo = null;
  let startPromise = null;
  let closePromise = null;
  let activeTask = null;
  let activeController = null;
  let statusTimer = null;
  let sdkVersion = '';

  // Pi 事件只在开发者监视器实际挂载时转换为 IPC 可传输数据。
  function emitMonitorEvent(event = {}) {
    if (!isMonitorActive?.()) return;
    try {
      onMonitorEvent?.({
        ...event,
        task_id: event.task_id || activeTask?.task_id || '',
        session_id: event.session_id || activeTask?.session_id || '',
        title: event.title || activeTask?.title || '',
        at: event.at || nowIso(),
      });
    } catch {}
  }

  function getActiveTaskSummary() {
    if (!activeTask) return null;
    const started = new Date(activeTask.started_at).getTime();
    const lastActivity = new Date(activeTask.last_activity_at).getTime();
    return {
      task_id: activeTask.task_id,
      session_id: activeTask.session_id || '',
      title: activeTask.title,
      stage: activeTask.stage,
      progress_text: activeTask.progress_text,
      started_at: activeTask.started_at,
      last_activity_at: activeTask.last_activity_at,
      last_progress_at: activeTask.last_progress_at,
      elapsed_seconds: Math.max(0, Math.floor((Date.now() - started) / 1000)),
      idle_seconds: Math.max(0, Math.floor((Date.now() - lastActivity) / 1000)),
      waiting_for_user: Boolean(activeTask.waiting_for_user),
      workspace_dir: activeTask.workspace_dir || '',
    };
  }

  // 聚合子任务时跳过共享队列查询，避免每个子任务重复同步读取模型配置。
  function getStatus({ includeProxyStatus = true } = {}) {
    return {
      phase,
      healthy,
      message,
      updated_at: updatedAt,
      last_health_at: lastHealthAt,
      last_health_error: lastHealthError,
      restart_pending: restartPending,
      restart_pending_reason: restartPendingReason,
      active_task: getActiveTaskSummary(),
      queued_count: 0,
      queued_tasks: [],
      proxy: (includeProxyStatus ? proxy?.getStatus?.() : null) || { active: 0, queued: 0, limit: 0 },
      runtime_details: {
        sdk_version: sdkVersion,
        runtime_root: layout.runtimeRoot,
        workspace_dir: activeTask?.workspace_dir || layout.workspaceDir,
      },
    };
  }

  // 推送只通知状态变化；共享 AI 队列状态由 agentService 汇总时统一读取一次。
  function emitStatus() {
    const status = getStatus({ includeProxyStatus: false });
    listeners.forEach((listener) => {
      try { listener(status); } catch {}
    });
  }

  function setPhase(nextPhase, nextMessage) {
    phase = nextPhase;
    healthy = ['starting', 'idle', 'running', 'restarting'].includes(nextPhase);
    message = nextMessage || message;
    updatedAt = nowIso();
    diagnostics.record('runtime.phase', { phase, message });
    emitStatus();
  }

  function touchActivity(event = {}) {
    if (!activeTask || event.task_token !== activeTask.task_token) return;
    const now = nowIso();
    if (event.activity !== false) activeTask.last_activity_at = now;
    if (event.visible !== false && event.message) {
      activeTask.stage = event.stage || activeTask.stage;
      activeTask.progress_text = event.message;
      activeTask.last_progress_at = now;
      message = event.message;
    }
    diagnostics.record(event.source || 'runtime.activity', event);
    try { activeTask.onActivity?.({ ...event, at: now }); } catch {}
    emitStatus();
  }

  // 同步持久 Agent 任务检查点，并通知所属业务任务落盘必要状态。
  function checkpointPersistentTask(partial = {}) {
    if (!activeTask?.persistent_task_key) return null;
    const updated = updatePersistentAgentTask(app, activeTask.persistent_task_key, partial);
    try { activeTask.onCheckpoint?.(updated.state); } catch {}
    return updated;
  }

  // 加载 Pi SDK 并启动本地 AI Proxy。
  async function ensureStarted() {
    if (proxy && phase !== 'unhealthy' && phase !== 'stopped' && phase !== 'closing') return proxyInfo;
    if (startPromise) return startPromise;
    startPromise = (async () => {
      setPhase(phase === 'unhealthy' ? 'restarting' : 'starting', `正在启动 ${runtimeName}`);
      const { codingAgent } = await loadPiModules();
      sdkVersion = codingAgent.VERSION || '';
      proxy = createAgentOpenAiProxy({
        app,
        aiService,
        runtime,
        normalRequestTimeoutMs: DEFAULT_NORMAL_REQUEST_TIMEOUT_MS,
        streamIdleTimeoutMs: DEFAULT_STREAM_IDLE_TIMEOUT_MS,
        diagnostics,
        onActivity: touchActivity,
        getActivityContext: () => activeTask ? {
          task_token: activeTask.task_token,
          task_id: activeTask.task_id,
          queue_scope_id: activeTask.queue_scope_id,
          output_token_limit: activeTask.output_token_limit || 0,
          ai_request_activity: activeTask.ai_request_activity,
        } : null,
        verifyLoopback: true,
        loopbackHosts: ['127.0.0.1', '::1', 'localhost'],
      });
      proxyInfo = await proxy.start();
      lastHealthAt = nowIso();
      lastHealthError = '';
      setPhase(activeTask ? 'running' : 'idle', activeTask ? `${runtimeName} 正在执行任务` : `${runtimeName} 空闲`);
      if (!statusTimer) statusTimer = setInterval(() => { if (activeTask) emitStatus(); }, STATUS_TICK_MS);
      return proxyInfo;
    })();
    try {
      return await startPromise;
    } catch (error) {
      lastHealthError = error?.message || String(error);
      try { await proxy?.close?.(); } catch {}
      proxy = null;
      proxyInfo = null;
      setPhase('unhealthy', `${runtimeName} 启动失败`);
      throw error;
    } finally {
      startPromise = null;
    }
  }

  async function archiveWorkspace(taskId) {
    const taskDir = path.join(layout.tasksRoot, safeTaskSegment(taskId));
    const archivedWorkspace = path.join(taskDir, 'workspace');
    await fs.promises.rm(taskDir, { recursive: true, force: true });
    await fs.promises.mkdir(taskDir, { recursive: true });
    await fs.promises.cp(layout.workspaceDir, archivedWorkspace, { recursive: true });
    return { taskDir, archivedWorkspace };
  }

  // 普通任务结果已交付或诊断已读取后删除归档现场。
  async function deleteTaskArchive(taskId) {
    const taskDir = path.join(layout.tasksRoot, safeTaskSegment(taskId));
    await fs.promises.rm(taskDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => undefined);
  }

  function writeJson(filePath, value) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(value, null, 2), 'utf-8');
  }

  async function writeJsonAsync(filePath, value) {
    await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
    await fs.promises.writeFile(filePath, JSON.stringify(value, null, 2), 'utf-8');
  }

  function subscribeSession(session, taskToken, diffEntries, modelRetryStats) {
    let streamedText = '';
    return session.subscribe((event) => {
      if (event.type === 'message_start' && event.message?.role === 'assistant') {
        streamedText = '';
      }
      if (event.type === 'message_update' && event.assistantMessageEvent?.type === 'text_delta') {
        const delta = event.assistantMessageEvent.delta || '';
        streamedText += delta;
        if (isMonitorActive?.()) emitMonitorEvent({ type: 'assistant_delta', delta });
        return;
      }
      if (event.type === 'message_end' && event.message?.role === 'assistant') {
        const completedText = extractMessageText(event.message) || streamedText.trim();
        streamedText = '';
        if (isMonitorActive?.()) emitMonitorEvent({ type: 'assistant_end', text: completedText });
        touchActivity({
          task_token: taskToken,
          stage: 'assistant_text',
          message: compactText(completedText, 200),
          source: 'pi.message',
          visible: Boolean(completedText),
          activity: false,
        });
        return;
      }
      if (event.type === 'tool_execution_start') {
        if (isMonitorActive?.()) {
          emitMonitorEvent({
            type: 'tool_start',
            tool_call_id: event.toolCallId || '',
            tool_name: event.toolName || '',
            args: normalizeMonitorValue(event.args),
          });
        }
        touchActivity({
          task_token: taskToken,
          stage: 'tool',
          message: `正在调用工具：${event.toolName}`,
          source: 'pi.tool.start',
          visible: true,
          activity: true,
          meta: { tool: event.toolName },
        });
        return;
      }
      if (event.type === 'tool_execution_update') {
        if (isMonitorActive?.()) {
          emitMonitorEvent({
            type: 'tool_update',
            tool_call_id: event.toolCallId || '',
            tool_name: event.toolName || '',
            partial_result: normalizeMonitorValue(event.partialResult),
          });
        }
        touchActivity({ task_token: taskToken, stage: 'tool', message: '', source: 'pi.tool.update', visible: false, activity: true });
        return;
      }
      if (event.type === 'tool_execution_end') {
        const details = event.result?.details || {};
        if (details.diff || details.patch) diffEntries.push({ tool: event.toolName, diff: details.diff || '', patch: details.patch || '' });
        if (isMonitorActive?.()) {
          emitMonitorEvent({
            type: 'tool_end',
            tool_call_id: event.toolCallId || '',
            tool_name: event.toolName || '',
            result: normalizeMonitorValue(event.result),
            is_error: Boolean(event.isError),
          });
        }
        touchActivity({
          task_token: taskToken,
          stage: 'tool',
          message: `${event.toolName} ${event.isError ? '执行失败' : '执行完成'}`,
          source: 'pi.tool.end',
          visible: true,
          activity: true,
          meta: { tool: event.toolName, is_error: Boolean(event.isError) },
        });
        return;
      }
      if (event.type === 'auto_retry_start') {
        modelRetryStats.count += 1;
        const errorMessage = restorePiErrorMessage(event.errorMessage || '模型服务暂时不可用');
        const delaySeconds = Math.max(0, Math.round(Number(event.delayMs || 0) / 1000));
        const retryMessage = `模型请求遇到临时错误，${delaySeconds} 秒后进行第 ${event.attempt}/${event.maxAttempts} 次重试：${compactText(errorMessage, 160)}`;
        if (isMonitorActive?.()) {
          emitMonitorEvent({
            type: 'auto_retry_start',
            attempt: event.attempt,
            maximum: event.maxAttempts,
            delay_ms: event.delayMs,
            message: errorMessage,
            model_retry_count: modelRetryStats.count,
          });
        }
        touchActivity({
          task_token: taskToken,
          stage: 'model_retry',
          message: retryMessage,
          source: 'pi.auto-retry.start',
          visible: true,
          activity: true,
          meta: { attempt: event.attempt, maximum: event.maxAttempts, delay_ms: event.delayMs, error: errorMessage, model_retry_count: modelRetryStats.count },
        });
        return;
      }
      if (event.type === 'auto_retry_end') {
        const finalError = restorePiErrorMessage(event.finalError || '');
        const retryMessage = event.success
          ? `模型请求已恢复，第 ${event.attempt} 次重试成功`
          : `模型请求重试 ${event.attempt} 次后仍失败${finalError ? `：${compactText(finalError, 160)}` : ''}`;
        if (isMonitorActive?.()) {
          emitMonitorEvent({
            type: 'auto_retry_end',
            attempt: event.attempt,
            success: Boolean(event.success),
            final_error: finalError,
            message: retryMessage,
            model_retry_count: modelRetryStats.count,
          });
        }
        touchActivity({
          task_token: taskToken,
          stage: 'model_retry',
          message: retryMessage,
          source: 'pi.auto-retry.end',
          visible: true,
          activity: true,
          meta: { attempt: event.attempt, success: Boolean(event.success), error: finalError, model_retry_count: modelRetryStats.count },
        });
        return;
      }
      if (['agent_start', 'agent_end', 'agent_settled', 'turn_start', 'turn_end', 'compaction_start', 'compaction_end'].includes(event.type)) {
        if (isMonitorActive?.()) emitMonitorEvent({ type: event.type });
        touchActivity({ task_token: taskToken, stage: event.type, message: '', source: `pi.${event.type}`, visible: false, activity: true });
      }
    });
  }

  function bindAbort(parentSignal, controller, getSession) {
    const abortSession = () => {
      const session = getSession();
      try { session?.abortCompaction?.(); } catch {}
      void session?.abort?.().catch(() => undefined);
    };
    const abort = () => {
      if (!controller.signal.aborted) controller.abort(resolveAgentAbortReason(parentSignal));
      abortSession();
    };
    if (parentSignal?.aborted) abort();
    else parentSignal?.addEventListener?.('abort', abort, { once: true });
    const sessionAbort = () => abortSession();
    controller.signal.addEventListener('abort', sessionAbort, { once: true });
    return () => {
      parentSignal?.removeEventListener?.('abort', abort);
      controller.signal.removeEventListener('abort', sessionAbort);
    };
  }

  function startWatchdog(controller, timeoutMs, taskToken) {
    return setInterval(() => {
      if (!activeTask || activeTask.waiting_for_user) return;
      const idleMs = Date.now() - new Date(activeTask.last_activity_at).getTime();
      if (idleMs < timeoutMs || controller.signal.aborted) return;
      const error = new Error('Pi Agent 长时间无进展，已停止本轮任务');
      error.code = 'AGENT_STALLED';
      touchActivity({ task_token: taskToken, stage: 'stalled', message: error.message, source: 'pi.watchdog', visible: true, activity: false });
      controller.abort(error);
    }, 2000);
  }

  // 暂停当前工具调用并等待 Renderer 返回用户答案；终止确认不进入业务可读的提问记录。
  async function waitForUserQuestion(request, signal, taskToken, { recordAnswer = true } = {}) {
    if (!activeTask || activeTask.task_token !== taskToken) {
      throw new Error('当前 Agent 任务已结束，无法继续提问');
    }
    const workflowStage = activeTask.workflow_stage;
    activeTask.waiting_for_user = true;
    touchActivity({
      task_token: taskToken,
      stage: 'waiting_for_user',
      message: 'Agent 正在等待您的回答',
      source: 'pi.user-question.waiting',
      visible: true,
      activity: true,
    });
    let settledMessage = '';
    try {
      const result = await requestUserQuestion({
        ...request,
        task_id: activeTask.task_id,
        session_id: activeTask.session_id || '',
        task_title: activeTask.title,
        queue_scope_id: activeTask.queue_scope_id || '',
      }, signal);
      if (recordAnswer && activeTask?.task_token === taskToken) {
        activeTask.user_question_answers.push({
          workflow_stage: workflowStage,
          question: String(request.question || ''),
          answer: String(result.answer || ''),
          selected_option: String(result.selected_option || ''),
          is_custom: Boolean(result.is_custom),
          answered_at: nowIso(),
        });
      }
      settledMessage = recordAnswer
        ? '已收到回答，Agent 正在继续执行'
        : `终止确认：用户选择“${String(result.selected_option || '')}”`;
      return result;
    } finally {
      if (activeTask?.task_token === taskToken) {
        activeTask.waiting_for_user = false;
        touchActivity({
          task_token: taskToken,
          stage: settledMessage ? 'running' : activeTask.stage,
          message: settledMessage,
          source: 'pi.user-question.settled',
          visible: Boolean(settledMessage),
          activity: true,
        });
      }
    }
  }

  // 在多阶段工作流中等待业务侧用户操作，期间不计入 Agent 无进展超时。
  async function waitForExternalUser(waiter, waitMessage, taskToken, waitState = {}) {
    if (!activeTask || activeTask.task_token !== taskToken) {
      throw new Error('当前 Agent 任务已结束，无法继续等待用户操作');
    }
    activeTask.waiting_for_user = true;
    touchActivity({
      task_token: taskToken,
      stage: 'waiting_for_user',
      message: waitMessage || 'Agent 正在等待您的操作',
      source: 'pi.workflow.waiting',
      visible: true,
      activity: true,
    });
    const signal = activeController?.signal;
    let onAbort;
    try {
      const result = await new Promise((resolve, reject) => {
        onAbort = () => reject(signal?.reason || new Error('Agent 任务已取消'));
        if (signal?.aborted) {
          onAbort();
          return;
        }
        signal?.addEventListener?.('abort', onAbort, { once: true });
        Promise.resolve(waiter).then(resolve, reject);
      });
      return result;
    } finally {
      signal?.removeEventListener?.('abort', onAbort);
      if (activeTask?.task_token === taskToken) {
        activeTask.waiting_for_user = false;
        touchActivity({
          task_token: taskToken,
          stage: 'running',
          message: '已收到用户操作，Agent 正在继续执行',
          source: 'pi.workflow.resumed',
          visible: true,
          activity: true,
        });
      }
    }
  }

  // 为本轮 Agent 建立 AI 请求归属；子任务自动继承进入时的父任务上下文。
  async function runTask(payload = {}) {
    const parentActivity = getAiRequestActivity();
    const taskToken = crypto.randomUUID();
    const aiActivity = {
      onResponse() {
        if (activeTask?.task_token !== taskToken || !activeController || activeController.signal.aborted) return;
        // AI 响应只刷新空闲时间，不重复经过业务进度回调；状态沿用每秒推送。
        activeTask.last_activity_at = nowIso();
        notifyAiResponse(parentActivity);
      },
    };
    return runWithAiRequestActivity(aiActivity, () => executeTask(payload, taskToken, aiActivity));
  }

  // 执行单个 Pi Agent 任务，并保持业务输出协议一致。
  async function executeTask(payload, taskToken, aiActivity) {
    if (activeTask) throw new Error(`${runtimeName} 正在执行其他任务`);
    const taskId = payload.task_id || crypto.randomUUID();
    const title = payload.title || '易标智能体任务';
    const outputFile = payload.output_file || 'agent-result.md';
    const timeoutMs = normalizeTimeoutMs(payload.timeout_ms);
    const maxRetries = normalizeMaxRetries(payload.max_retries);
    // 每条提示词之后最多执行的轮数，0 表示不限制；目前由 agentService 为子代理统一设置。
    const maxTurnsPerPrompt = Math.max(0, Math.floor(Number(payload.max_turns_per_prompt) || 0));
    const summaryEnabled = payload.summary_enabled !== false;
    const retryAttempts = [];
    const modelRetryStats = { count: 0 };
    const startedAt = nowIso();
    const persistentConfig = payload.persistent_task && typeof payload.persistent_task === 'object'
      ? payload.persistent_task
      : null;
    let persistentTask = null;
    if (persistentConfig?.task_key) {
      persistentTask = persistentConfig.mode === 'resume'
        ? loadPersistentAgentTask(app, persistentConfig.task_key)
        : createPersistentAgentTask(app, persistentConfig.task_key, {
          run_id: taskId,
          title,
          status: 'running',
          phase: payload.initial_stage || 'initial',
          agent_connection: 'running',
          session_file: '',
        }, {
          preserveWorkspace: persistentConfig.preserve_workspace === true,
        });
      if (!persistentTask) throw new Error('持久 Agent 任务不存在，请重新执行当前业务任务');
      if (persistentTask.state.run_id !== taskId) throw new Error('持久 Agent 任务与当前业务任务不匹配，请重新执行当前业务任务');
      if (persistentConfig.mode === 'resume' && !persistentTask.state.session_file) {
        throw new Error('持久 Agent Session 不存在，请重新执行当前业务任务');
      }
    }
    const transientTaskDir = path.join(layout.tasksRoot, safeTaskSegment(taskId));
    // 借用已有工作区的子任务只拥有自己的会话目录，不能清空父任务文件。
    const sharedWorkspace = Boolean(payload.workspace_dir);
    const workspaceDir = payload.workspace_dir || persistentTask?.paths.workspaceDir || path.join(transientTaskDir, 'workspace');
    const persistentSessionFile = persistentConfig?.mode === 'resume'
      ? getPersistentAgentSessionPath(app, persistentConfig.task_key, persistentTask.state.session_file)
      : '';
    activeTask = {
      task_id: taskId,
      session_id: '',
      title,
      stage: payload.initial_stage || persistentTask?.state.phase || 'starting',
      progress_text: `正在启动 ${runtimeName}`,
      started_at: startedAt,
      last_activity_at: startedAt,
      last_progress_at: startedAt,
      task_token: taskToken,
      ai_request_activity: aiActivity,
      onActivity: payload.onActivity,
      onCheckpoint: payload.onCheckpoint,
      waiting_for_user: false,
      user_question_answers: [],
      workspace_dir: workspaceDir,
      persistent_task_key: persistentConfig?.task_key || '',
      queue_scope_id: String(payload.queue_scope_id || payload.queueScopeId || '').trim(),
      output_token_limit: Number(payload.output_token_limit) > 0 ? Math.floor(Number(payload.output_token_limit)) : 0,
      stage_index: Number(payload.initial_stage_index || persistentTask?.state.stage_index || 0),
      workflow_stage: payload.initial_stage || persistentTask?.state.phase || 'starting',
    };
    let prompt = payload.prompt || createDefaultPrompt(payload.task || '请分析当前输入文件并输出结果。', outputFile);
    if (isMonitorActive?.()) {
      emitMonitorEvent({
        type: 'task_start',
        task_id: taskId,
        title,
        workspace_dir: workspaceDir,
        stage_index: activeTask.stage_index,
        workflow_stage: activeTask.workflow_stage,
        prompt,
        output_file: outputFile,
        files: (payload.files || []).map((file) => ({ path: String(file.path || ''), content: String(file.content || '') })),
      });
    }
    activeController = new AbortController();
    setPhase('running', activeTask.progress_text);
    let session = null;
    let sessionSnapshot = null;
    let unsubscribe = null;
    let unsubscribeTurnLimit = null;
    let archivedWorkspace = '';
    const diffEntries = [];
    const cleanupAbort = bindAbort(payload.signal, activeController, () => session);
    const watchdog = startWatchdog(activeController, timeoutMs, taskToken);

    // 受保护文件原件放在工作区外；持久任务随任务目录保存，普通任务每次重新登记。
    const baselineDir = persistentTask ? path.join(persistentTask.paths.taskRoot, 'baseline') : path.join(transientTaskDir, 'baseline');
    let baseline = null;
    let pendingRepairBackups = null;
    // Agent 结果文件不登记保护，其余由 Runtime 写入的输入文件被改动后在提交校验前还原。
    const agentOutputFiles = [outputFile, ...(payload.prepare_output_files || []), ...Object.keys(payload.json_validation_schemas || {})];
    const writeInputFiles = async (files = [], outputFiles = []) => {
      await writeWorkspaceFilesAsync(workspaceDir, files);
      const excluded = new Set([...agentOutputFiles, ...outputFiles].map(safeRelativePath));
      baseline.protect(INPUT_BASELINE_GROUP, files.map(file => safeRelativePath(file.path)).filter(file => !excluded.has(file)));
    };

    try {
      if (!persistentTask && !sharedWorkspace) await clearDirectoryAsync(workspaceDir);
      if (!persistentTask) await fs.promises.rm(baselineDir, { recursive: true, force: true });
      baseline = createWorkspaceBaseline({ workspaceDir, baselineDir });
      await writeInputFiles(payload.files || []);
      await prepareOutputFilesAsync(workspaceDir, payload.prepare_output_files);
      await ensureStarted();
      // 诊断自身不递归；声明由父步骤接管诊断的并行子会话不自行修改共享文件。
      const isDiagnosis = payload.is_diagnosis === true;
      const delegateDiagnosisToParent = payload.delegate_diagnosis_to_parent === true;
      let stagePrompt = prompt;
      let stallDiagnoses = [];
      let stageStartEntryId = null;
      const resolveEditableFiles = async (error) => {
        if (typeof payload.diagnosis_editable_files === 'function') return await payload.diagnosis_editable_files(error);
        return Array.isArray(payload.diagnosis_editable_files) ? payload.diagnosis_editable_files : [];
      };
      const resolveReadOnlyPaths = async (error) => {
        if (typeof payload.diagnosis_readonly_paths === 'function') return await payload.diagnosis_readonly_paths(error);
        return Array.isArray(payload.diagnosis_readonly_paths) ? payload.diagnosis_readonly_paths : [];
      };
      const runAgentDiagnosis = async ({ mode, error, toolCall = null, allowRetry = false }) => {
        const editableFiles = allowRetry ? await resolveEditableFiles(error) : [];
        const readOnlyPaths = await resolveReadOnlyPaths(error);
        const notify = message => touchActivity({ task_token: taskToken, stage: 'stall_diagnosis', message, source: 'pi.stall-diagnosis', visible: true, activity: true });
        return diagnoseFailure({
          mode,
          title,
          stage: activeTask.workflow_stage,
          prompt: stagePrompt,
          error,
          toolCall,
          record: extractSessionRecord(session?.sessionManager, stageStartEntryId, { stage: activeTask.workflow_stage, sessionFile: session?.sessionFile || '' }),
          workspaceDir,
          sessionFile: session?.sessionFile || '',
          stateFile: persistentTask?.paths.stateFile || '',
          readOnlyPaths,
          editableFiles,
          allowGuide: true,
          allowRetry: allowRetry && editableFiles.length > 0,
          diagnoses: stallDiagnoses,
          maxAttempts: STALL_DIAGNOSIS_LIMIT,
          runChildTask,
          sourceDir: await ensureDiagnosisSource(app),
          signal: activeController.signal,
          notify,
          onActivity: event => touchActivity({ task_token: taskToken, stage: 'stall_diagnosis', source: `pi.stall-diagnosis.${event?.source || 'activity'}`, visible: false, activity: true }),
        });
      };
      const created = await createPiSession({
        workspaceDir,
        sessionsDir: persistentTask?.paths.sessionsDir || (sharedWorkspace ? path.join(transientTaskDir, 'sessions') : undefined),
        sessionFile: persistentSessionFile,
        environment,
        proxyInfo,
        config: configStore.load(),
        timeoutMs: DEFAULT_PI_HTTP_IDLE_TIMEOUT_MS,
        outputTokenLimit: Number(payload.output_token_limit) > 0 ? Math.floor(Number(payload.output_token_limit)) : 0,
        jsonValidationSchemas: payload.json_validation_schemas,
        summaryEnabled,
        isFinalToolCall: payload.is_final_tool_call,
        requestUserQuestion: (request, signal) => waitForUserQuestion(request, signal, taskToken),
        // 失败交回父 Agent 的子会话直接报告失败；其余 Agent 请求终止须经用户确认。
        requestTerminationDecision: payload.failure_handled_by_parent === true
          ? null
          : (request, signal) => waitForUserQuestion(request, signal, taskToken, { recordAnswer: false }),
        reportTaskFailure: (reason, options = {}) => {
          const error = new Error(String(reason || '').trim() || 'Agent 无法继续当前任务');
          error.code = AGENT_REPORTED_FAILURE_CODE;
          if (options?.userConfirmedTermination === true) error.userConfirmedTermination = true;
          if (!activeController.signal.aborted) activeController.abort(error);
        },
        openXmlTool: payload.open_xml_tool,
        createTools: payload.create_tools,
        parallelSearch: payload.parallel_search === true,
        activeTools: payload.active_tools,
        fixedToolList: payload.fixed_tool_list === true,
        beforeToolCall: payload.before_tool_call,
        workspaceInstructions: payload.workspace_instructions,
        baseline,
        onBusinessToolFailure: isDiagnosis ? null : async ({ toolName, params, error, consecutiveFailures, sameErrorFailures, recentErrors, environmentError, retryTool }) => {
          if (environmentError) {
            if (!activeController.signal.aborted) activeController.abort(error);
            return null;
          }
          if (delegateDiagnosisToParent) {
            error.diagnosisContext = {
              toolName,
              params,
              consecutiveFailures,
              sameErrorFailures,
              recentErrors,
              workspaceDir,
              sessionFile: session?.sessionFile || '',
              record: extractSessionRecord(session?.sessionManager, stageStartEntryId, { stage: activeTask.workflow_stage, sessionFile: session?.sessionFile || '' }),
            };
            if (!activeController.signal.aborted) activeController.abort(error);
            return null;
          }
          const outcome = await runAgentDiagnosis({
            mode: 'tool_failure',
            error,
            toolCall: { name: toolName, params, consecutiveFailures, sameErrorFailures, recentErrors },
            allowRetry: true,
          });
          if (outcome.skipped) return null;
          if (outcome.action === 'retry') {
            try {
              const result = await retryTool();
              outcome.backups.cleanup();
              return { action: 'retry_result', result };
            } catch (retryError) {
              outcome.backups.restore();
              if (stallDiagnoses.length > 0) stallDiagnoses[stallDiagnoses.length - 1].retryError = retryError?.message || String(retryError);
              if (outcome.diagnosis?.guidance) {
                return { action: 'guide', guidance: `${outcome.diagnosis.guidance}（重调仍失败：${retryError?.message || String(retryError)}）` };
              }
              throw retryError;
            }
          }
          if (outcome.action === 'guide') {
            return { action: 'guide', guidance: outcome.diagnosis.guidance };
          }
          if (!activeController.signal.aborted) activeController.abort(outcome.error || error);
          throw outcome.error || error;
        },
      });
      session = created.session;
      sessionSnapshot = created.snapshot;
      activeTask.session_id = session.sessionId || '';
      try {
        payload.onSessionStarted?.({
          task_id: taskId,
          task_key: persistentConfig?.task_key || '',
          session_id: activeTask.session_id,
          workspace_dir: workspaceDir,
        });
      } catch {}
      emitMonitorEvent({
        type: 'session_start',
        task_id: taskId,
        session_id: activeTask.session_id,
        title,
        workspace_dir: workspaceDir,
      });
      if (persistentTask) {
        persistentTask = checkpointPersistentTask({
          status: 'running',
          phase: activeTask.workflow_stage,
          agent_connection: 'running',
          session_file: created.sessionFile ? path.basename(created.sessionFile) : persistentTask.state.session_file || '',
        });
      }
      if (!persistentSessionFile && session.messages.length === 0 && Array.isArray(payload.prefix_prompts)) {
        for (const prefixText of payload.prefix_prompts) {
          if (!prefixText) continue;
          const prefixMessage = {
            role: 'user',
            content: [{ type: 'text', text: String(prefixText) }],
            timestamp: Date.now(),
          };
          session.sessionManager.appendMessage(prefixMessage);
          session.agent.state.messages.push(prefixMessage);
        }
      }
      unsubscribe = subscribeSession(session, taskToken, diffEntries, modelRetryStats);
      // 发送提示词前清零，压缩不清零；第 maxTurnsPerPrompt + 1 轮开始时中止本次任务。
      let turnsInPrompt = 0;
      if (maxTurnsPerPrompt) {
        unsubscribeTurnLimit = session.subscribe((event) => {
          if (event.type !== 'turn_start' || activeController.signal.aborted) return;
          turnsInPrompt += 1;
          if (turnsInPrompt <= maxTurnsPerPrompt) return;
          const error = new Error(`子代理在一次任务提示后已连续执行 ${maxTurnsPerPrompt} 轮仍未结束，已停止本次子任务`);
          error.code = AGENT_TURN_LIMIT_CODE;
          touchActivity({ task_token: taskToken, stage: 'turn_limit', message: error.message, source: 'pi.turn-limit', visible: true, activity: false });
          activeController.abort(error);
        });
      }
      let assistantText = '';
      let validationResult = null;
      let retryCount = 0;
      let stageIndex = Number(payload.initial_stage_index || persistentTask?.state.stage_index || 0);
      stagePrompt = prompt;
      let submission = createSubmissionPolicy();
      // 空转判定与诊断次数只在本次运行内有效：用户继续任务时重新计数；换阶段时诊断次数归零。
      const stageLoop = createStageLoopGuard();
      stallDiagnoses = [];
      // 本阶段会话记录的起点，诊断时从这里摘录原 Agent 的执行记录。
      stageStartEntryId = session.sessionManager?.getLeafId?.() || null;
      const acceptedSubmissionIssues = [];

      const createWorkflowMeta = () => ({
        stage: stageIndex,
        workflow_stage: activeTask.workflow_stage,
        task_id: taskId,
        title,
        output_file: outputFile,
        workspace_dir: workspaceDir,
        session_id: session.sessionId,
        signal: activeController.signal,
        // 程序交接中的真实活动归属父任务，沿用现有无进展计时和取消机制。
        onActivity: (event = {}) => touchActivity({
          ...event, task_token: taskToken, task_id: taskId, session_id: session.sessionId, title, workspace_dir: workspaceDir,
        }),
        user_question_answers: activeTask.user_question_answers.map((item) => ({ ...item })),
        readFile: async (filePath) => (await readOutputAsync(workspaceDir, filePath)).content,
        writeFiles: async (files) => writeInputFiles(files),
        baseline,
        waitForUser: (waiter, waitMessage, waitState) => waitForExternalUser(waiter, waitMessage, taskToken, waitState),
      });

      // 识别队列作用域熔断（402 / 连续 10 次失败）或未拿到模型回复的底层通信错误，直接终止重试并透出真实错误。
      const resolveFatalAiChannelError = (error) => {
        const scopeError = activeTask?.queue_scope_id ? aiService?.getScopeHaltedError?.(activeTask.queue_scope_id) : null;
        if (scopeError) return scopeError;
        if (isInsufficientBalanceError(error)) {
          error.code = AI_BALANCE_INSUFFICIENT;
          return error;
        }
        const rawMsg = String(error?.message || '').trim();
        if (/^402\b/.test(rawMsg) || error?.piAssistantError?.http_status === 402) {
          const cleanMsg = rawMsg.replace(/^402[:\s]+/, '').trim() || 'AI 服务商账户余额不足（HTTP 402），请充值或更换模型后点击继续。';
          const balanceErr = new Error(cleanMsg);
          balanceErr.code = AI_BALANCE_INSUFFICIENT;
          balanceErr.status = 402;
          balanceErr.statusCode = 402;
          return balanceErr;
        }
        if (isScopeHaltedError(error) || error?.isAiRequestError === true || Boolean(error?.piAssistantError)) {
          return error;
        }
        return null;
      };

      // 阶段交接压缩：开始前登记待补压缩，成功或无需压缩时清除；可选压缩失败或被中断时保留，续跑在该阶段要求发出前补做。
      let pendingCompactionStage = persistentTask?.state.compaction_pending?.stage || '';
      const runStageCompaction = async (targetStage, options = {}) => {
        const pending = {
          stage: targetStage,
          compaction_stage: options.compaction_stage || `${targetStage}_compaction`,
          compaction_instructions: options.compaction_instructions,
          compaction_message: options.compaction_message,
          compaction_complete_message: options.compaction_complete_message,
          compaction_optional: options.compaction_optional === true,
        };
        const compactionStage = pending.compaction_stage;
        activeTask.workflow_stage = compactionStage;
        pendingCompactionStage = targetStage;
        checkpointPersistentTask({
          status: 'running',
          phase: compactionStage,
          agent_connection: 'running',
          compaction_pending: pending,
        });
        touchActivity({
          task_token: taskToken,
          stage: compactionStage,
          message: pending.compaction_message || 'Agent 正在压缩上下文',
          source: 'pi.workflow.compaction',
          visible: true,
          activity: true,
        });
        let completed = false;
        try {
          await session.compact(pending.compaction_instructions);
          if (activeController.signal.aborted) throw activeController.signal.reason;
          completed = true;
          touchActivity({
            task_token: taskToken,
            stage: compactionStage,
            message: pending.compaction_complete_message || 'Agent 上下文压缩完成',
            source: 'pi.workflow.compaction.completed',
            visible: true,
            activity: true,
          });
        } catch (error) {
          if (activeController.signal.aborted) throw activeController.signal.reason;
          const channelError = resolveFatalAiChannelError(error);
          if (channelError && isScopeHaltedError(channelError)) throw channelError;
          if (error?.code === AI_QUEUE_SCOPE_PAUSED) throw error;
          const noop = isCompactionNoopError(error);
          // 可选压缩只用于缩减上下文，失败时保留原上下文继续下一阶段。
          if (!noop && !pending.compaction_optional) throw channelError || error;
          completed = noop;
          touchActivity({
            task_token: taskToken,
            stage: compactionStage,
            message: noop ? '当前上下文无需压缩，继续执行下一阶段' : `上下文压缩失败，按原上下文继续：${compactText(error?.message || error, 160)}`,
            source: noop ? 'pi.workflow.compaction.skipped' : 'pi.workflow.compaction.failed',
            visible: true,
            activity: true,
          });
        }
        if (completed) pendingCompactionStage = '';
        activeTask.workflow_stage = targetStage;
        checkpointPersistentTask({
          status: 'running',
          phase: targetStage,
          agent_connection: 'running',
          ...(completed ? { compaction_pending: null } : {}),
        });
      };

      // 续跑时该阶段要求尚未发出而交接压缩未完成（失败或被暂停），先补做压缩再发送阶段要求。
      const resumePendingCompaction = persistentConfig?.mode === 'resume' ? persistentTask?.state.compaction_pending : null;
      if (resumePendingCompaction?.stage === activeTask.workflow_stage && persistentTask.state.prompted_stage !== activeTask.workflow_stage) {
        await runStageCompaction(activeTask.workflow_stage, resumePendingCompaction);
      }

      // 提交校验前先还原被改动的受保护文件，再按任务规则校验结果；还原本身不算校验失败。
      const checkSubmission = async (attempt) => {
        const restored = baseline.restore();
        if (restored.length) {
          touchActivity({
            task_token: taskToken,
            stage: activeTask.workflow_stage,
            message: `已还原 ${restored.length} 个被改动的程序文件：${compactText(restored.join('、'), 200)}`,
            source: 'pi.baseline.restored',
            visible: true,
            activity: true,
          });
        }
        const output = await readOutputAsync(workspaceDir, outputFile);
        checkpointPersistentTask({
          status: 'running',
          phase: activeTask.workflow_stage,
          agent_connection: 'running',
          session_file: session.sessionFile ? path.basename(session.sessionFile) : persistentTask?.state.session_file || '',
        });
        const nextCandidate = {
          success: true,
          runtime_id: runtimeId,
          task_id: taskId,
          title,
          output_file: outputFile,
          output_content: output.content,
          assistant_text: assistantText,
          session_id: session.sessionId,
          retry_count: retryAttempts.length,
          retry_attempts: [...retryAttempts],
          model_retry_count: modelRetryStats.count,
        };
        let report;
        if (typeof payload.validateOutput === 'function') {
          report = await payload.validateOutput(nextCandidate, {
            attempt,
            ...createWorkflowMeta(),
            retry_attempts: [...retryAttempts],
          });
        } else if (outputFile && created.jsonValidator?.hasPreset(outputFile)) {
          // 未自定义 validateOutput 但为目标输出文件预置了 Schema 时，由 Runtime 自动强制执行结构校验并驱动会话内修复。
          const presetCheck = created.jsonValidator.validateContent(outputFile, output.content);
          const details = presetCheck.details;
          report = details.valid
            ? { value: JSON.parse(output.content), issues: [] }
            : {
              value: null,
              issues: (details.errors || []).map(err => ({
                severity: 'blocking',
                file: outputFile,
                message: `${outputFile} 校验未通过${err.path ? `（${err.path}）` : ''}：${err.message}`,
              })),
            };
        } else {
          report = { value: null, issues: [] };
        }
        return { candidate: nextCandidate, report, restored };
      };

      // 两类修复共用既有活动、监控及重试记录；提交修复没有固定次数上限。
      const recordRetry = (message, outputContent, retryPrompt, maximum) => {
        retryAttempts.push(createRetrySummary(retryAttempts.length + 1, message, outputContent));
        retryCount = retryAttempts.length;
        touchActivity({
          task_token: taskToken,
          stage: 'retry',
          message: `${runtimeName} 正在自动修复：${compactText(message, 160)}`,
          source: 'pi.retry',
          visible: true,
          activity: true,
        });
        stagePrompt = retryPrompt;
        emitMonitorEvent({
          type: 'retry',
          task_id: taskId,
          title,
          attempt: retryCount,
          ...(maximum === undefined ? {} : { maximum }),
          message: compactText(message, 600),
          prompt: stagePrompt,
        });
      };

      while (true) {
        let candidate = null;
        let acceptedIssues = [];
        // 本阶段期间有用户回答时不算空转，例如由用户决定是否继续调整的阶段。
        const answersBefore = activeTask.user_question_answers.length;
        // 执行异常只使用原 max_retries，提交策略在同一业务阶段的续接中保持。
        let executionRetries = 0;
        while (true) {
          let report;
          let restored;
          try {
            if (activeController.signal.aborted) throw activeController.signal.reason;
            activeTask.stage_index = stageIndex;
            // prompted_stage 记录已发给 Agent 的阶段，续跑据此只发送“继续之前的任务”；阶段要求发出后不再补做该阶段的交接压缩。
            const clearsPendingCompaction = pendingCompactionStage === activeTask.workflow_stage;
            if (clearsPendingCompaction) pendingCompactionStage = '';
            checkpointPersistentTask({
              status: 'running',
              phase: activeTask.workflow_stage,
              agent_connection: 'running',
              prompted_stage: activeTask.workflow_stage,
              ...(clearsPendingCompaction ? { compaction_pending: null } : {}),
            });
            turnsInPrompt = 0;
            await session.prompt(stagePrompt, { expandPromptTemplates: false });
            if (activeController.signal.aborted) throw activeController.signal.reason;
            const assistantError = getAssistantError(session.messages);
            if (assistantError) {
              const details = getAssistantErrorDetails(session.messages);
              const error = new Error(assistantError);
              error.piAssistantError = details;
              if (details?.http_status === 402) {
                error.code = AI_BALANCE_INSUFFICIENT;
                error.status = 402;
                error.statusCode = 402;
              }
              throw error;
            }
            assistantText = summaryEnabled ? extractAssistantText(session.messages) : '';
            ({ candidate, report, restored } = await checkSubmission(submission.attempts + 1));
          } catch (error) {
            if (activeController.signal.aborted) throw activeController.signal.reason || error;
            const channelError = resolveFatalAiChannelError(error);
            if (channelError) {
              if (pendingRepairBackups) {
                pendingRepairBackups.restore();
                pendingRepairBackups = null;
              }
              throw channelError;
            }
            if (executionRetries >= maxRetries) {
              if (pendingRepairBackups) {
                pendingRepairBackups.restore();
                pendingRepairBackups = null;
                if (stallDiagnoses.length > 0) stallDiagnoses[stallDiagnoses.length - 1].retryError = error?.message || String(error);
              }
              if (!isDiagnosis && !delegateDiagnosisToParent && !shouldSkipDiagnosis(error, activeController.signal)) {
                const outcome = await runAgentDiagnosis({ mode: 'agent_failure', error, allowRetry: true });
                if (!outcome.skipped) {
                  if (outcome.action === 'retry' || outcome.action === 'guide') {
                    if (outcome.action === 'retry') pendingRepairBackups = outcome.backups;
                    executionRetries = 0;
                    const nextPrompt = buildGuidancePrompt(outcome.diagnosis, stagePrompt, { mode: 'agent_failure' });
                    recordRetry(outcome.diagnosis.cause, '', nextPrompt);
                    continue;
                  }
                  throw outcome.error || error;
                }
              }
              throw error;
            }
            executionRetries += 1;
            const retryPrompt = typeof payload.buildRetryPrompt === 'function'
              ? await payload.buildRetryPrompt({ kind: 'execution', error }, {
                ...createWorkflowMeta(),
                attempt: executionRetries,
                max_retries: maxRetries,
                retry_attempts: [...retryAttempts],
              })
              : buildRetryPrompt(outputFile, error, executionRetries, maxRetries);
            if (retryPrompt === null) throw error;
            const output = await readOutputAsync(workspaceDir, outputFile);
            recordRetry(error?.message || String(error), output.content, retryPrompt, maxRetries);
            continue;
          }

          // 预期产物问题由报告决定；停止决策在执行 catch 之外，不消耗执行重试预算。
          const decision = submission.inspect(report);
          if (decision.action === 'stop') {
            if (pendingRepairBackups) {
              pendingRepairBackups.restore();
              pendingRepairBackups = null;
            }
            const blocking = report.issues.filter(issue => issue.severity === 'blocking');
            const error = new Error(`已按最低完成目标再修复一轮，仍存在阻塞流程的问题，任务已停止：\n${blocking.map(issue => issue.message).join('\n')}`);
            error.agentValidationFailed = true;
            error.issues = report.issues;
            if (stallDiagnoses.length > 0) stallDiagnoses[stallDiagnoses.length - 1].retryError = error.message;
            if (!isDiagnosis && !delegateDiagnosisToParent) {
              const outcome = await runAgentDiagnosis({ mode: 'agent_failure', error, allowRetry: true });
              if (!outcome.skipped) {
                if (outcome.action === 'retry' || outcome.action === 'guide') {
                  if (outcome.action === 'retry') pendingRepairBackups = outcome.backups;
                  submission = createSubmissionPolicy();
                  const nextPrompt = buildGuidancePrompt(outcome.diagnosis, stagePrompt, { mode: 'agent_failure' });
                  recordRetry(outcome.diagnosis.cause, candidate.output_content, nextPrompt);
                  continue;
                }
                throw outcome.error || error;
              }
            }
            throw error;
          }
          if (decision.action === 'accept') {
            if (pendingRepairBackups) {
              pendingRepairBackups.cleanup();
              pendingRepairBackups = null;
            }
            validationResult = report.value;
            acceptedIssues = report.issues;
            if (acceptedIssues.length) {
              acceptedSubmissionIssues.push({ stage: activeTask.workflow_stage, issues: acceptedIssues });
              touchActivity({
                task_token: taskToken,
                stage: activeTask.workflow_stage,
                message: `仍有 ${acceptedIssues.length} 项质量问题，保留当前结果继续后续流程：${compactText(acceptedIssues.map(issue => issue.message).join('；'), 200)}`,
                source: 'pi.submission.accepted',
                visible: true,
                activity: true,
              });
            }
            break;
          }

          const businessPrompt = typeof payload.buildRetryPrompt === 'function'
            ? await payload.buildRetryPrompt({ kind: 'submission', report, mode: decision.mode }, {
              ...createWorkflowMeta(),
              attempt: decision.attempt,
              retry_attempts: [...retryAttempts],
            })
            : `本次结果文件：${outputFile}。在当前会话和工作区修复，保留已完成内容。`;
          const repairDetails = [
            restored.length ? `程序已还原被改动的文件：${restored.join('、')}。这些文件由程序维护，不要修改。` : '',
            businessPrompt,
          ].filter(Boolean).join('\n');
          const retryPrompt = buildSubmissionRepairPrompt(report, decision, repairDetails);
          recordRetry(report.issues.map(issue => issue.message).join('\n'), candidate.output_content, retryPrompt);
        }

        if (typeof payload.continueTask !== 'function') break;
        const completedStageIndex = stageIndex;
        const completedWorkflowStage = activeTask.workflow_stage;
        const continueMeta = {
          ...createWorkflowMeta(),
          validation_result: validationResult,
          accepted_issues: acceptedIssues,
        };
        let continuation = await payload.continueTask(candidate, continueMeta);
        // 同阶段原样重发且期间没有用户回答即判定空转：暂停原 Agent，由诊断 Agent 给出结论后按结论续接、收尾或停止。
        if (continuation?.prompt && continuation.stage && continuation.complete !== true) {
          const loop = stageLoop.inspect({ stage: continuation.stage, prompt: continuation.prompt,
            userAnswered: activeTask.user_question_answers.length > answersBefore });
          if (loop.stalled) {
            const stalledStage = continuation.stage;
            const stalledPrompt = continuation.prompt;
            const notify = message => touchActivity({ task_token: taskToken, stage: 'stall_diagnosis', message, source: 'pi.stall-diagnosis', visible: true, activity: true });
            try {
              continuation = await resolveStall({
                continuation, diagnoses: stallDiagnoses, guard: stageLoop, meta: continueMeta, notify, signal: activeController.signal,
                finisher: payload.stalled_stage_finishers?.[stalledStage],
                runDiagnosis: async ({ attempt, previous, categories }) => runDiagnosisTask({
                  runChildTask, title, stage: stalledStage, prompt: stalledPrompt,
                  sourceDir: await ensureDiagnosisSource(app), workspaceDir,
                  sessionFile: session.sessionFile || '', stateFile: persistentTask?.paths.stateFile || '',
                  record: extractSessionRecord(session.sessionManager, stageStartEntryId, { stage: stalledStage, sessionFile: session.sessionFile || '' }),
                  categories, attempt, previous, signal: activeController.signal,
                  // 诊断子任务的活动只用于保持主任务的无进展计时，进度由 notify 统一展示。
                  onActivity: event => touchActivity({ task_token: taskToken, stage: 'stall_diagnosis', source: `pi.stall-diagnosis.${event?.source || 'activity'}`, visible: false, activity: true }),
                }),
              });
            } catch (error) {
              if (error?.code === AGENT_STALLED_LOOP_CODE) touchActivity({ task_token: taskToken, stage: 'stalled_loop', message: error.message, source: 'pi.stage-loop', visible: true, activity: false });
              throw error;
            }
          }
        }
        if (!continuation || continuation.complete === true || !continuation.prompt) break;
        emitMonitorEvent({
          type: 'task_output',
          task_id: taskId,
          title,
          workspace_dir: workspaceDir,
          stage_index: completedStageIndex,
          workflow_stage: completedWorkflowStage,
          output_file: candidate.output_file || outputFile,
          output_content: candidate.output_content || '',
        });
        const continuationFiles = Array.isArray(continuation.files) ? continuation.files : [];
        if (continuationFiles.length) {
          await writeInputFiles(continuationFiles, continuation.prepare_output_files || []);
        }
        await prepareOutputFilesAsync(workspaceDir, continuation.prepare_output_files);
        stageIndex = Number.isFinite(Number(continuation.stage_index))
          ? Number(continuation.stage_index)
          : stageIndex + 1;
        activeTask.stage_index = stageIndex;
        const continuationStage = continuation.stage || `workflow_stage_${stageIndex}`;
        if (continuationStage !== completedWorkflowStage) {
          submission = createSubmissionPolicy();
          stallDiagnoses = [];
          stageStartEntryId = session.sessionManager?.getLeafId?.() || null;
        }
        activeTask.workflow_stage = continuationStage;
        stagePrompt = continuation.prompt;
        // 与压缩并行的程序步骤：先登记错误处理，压缩结束后再等待其完成，之后才发送提示词。
        const beforePrompt = continuation.await_before_prompt ? Promise.resolve(continuation.await_before_prompt) : null;
        beforePrompt?.catch(() => {});
        if (continuation.compact_before_prompt === true) await runStageCompaction(continuationStage, continuation);
        if (beforePrompt) {
          try {
            await beforePrompt;
          } catch (error) {
            if (activeController.signal.aborted) throw activeController.signal.reason;
            throw error;
          }
          if (activeController.signal.aborted) throw activeController.signal.reason;
          // 与程序步骤并行的压缩可能被其批量请求挤占而失败（如排队后被限流），程序步骤结束后在发出阶段要求前补做一次；仍失败按原上下文继续。
          if (continuation.compact_before_prompt === true && pendingCompactionStage === continuationStage) {
            await runStageCompaction(continuationStage, { ...continuation, compaction_message: '上下文压缩未完成，正在重新压缩' });
          }
        }
        emitMonitorEvent({
          type: 'task_input',
          task_id: taskId,
          title,
          workspace_dir: workspaceDir,
          stage_index: stageIndex,
          workflow_stage: continuationStage,
          prompt: stagePrompt,
          files: continuationFiles.map((file) => ({ path: String(file.path || ''), content: String(file.content || '') })),
        });
        touchActivity({
          task_token: taskToken,
          stage: continuationStage,
          message: continuation.message || 'Agent 正在继续执行下一阶段',
          source: 'pi.workflow.continue',
          visible: Boolean(continuation.message),
          activity: true,
        });
      }

      const output = await readOutputAsync(workspaceDir, outputFile);
      archivedWorkspace = persistentTask ? workspaceDir : '';
      const result = {
        success: true,
        runtime_id: runtimeId,
        task_id: taskId,
        title,
        workspace_dir: archivedWorkspace,
        runtime_workspace_dir: workspaceDir,
        runtime_root: layout.runtimeRoot,
        output_file: outputFile,
        output_content: output.content,
        assistant_text: assistantText,
        diff: diffEntries,
        session_id: session.sessionId,
        retry_count: retryCount,
        retry_attempts: retryAttempts,
        model_retry_count: modelRetryStats.count,
        validation_result: validationResult,
        accepted_submission_issues: acceptedSubmissionIssues,
        diagnostics: {
          session: sessionSnapshot,
          events: diagnostics.events.filter((event) => String(event.at || '') >= startedAt),
        },
      };
      if (persistentTask) {
        await writeJsonAsync(persistentTask.paths.resultFile, result);
        checkpointPersistentTask({
          status: 'running',
          phase: activeTask.workflow_stage,
          agent_connection: 'idle',
          session_file: session.sessionFile ? path.basename(session.sessionFile) : persistentTask.state.session_file || '',
        });
      }
      emitMonitorEvent({
        type: 'task_end',
        task_id: taskId,
        title,
        workspace_dir: archivedWorkspace,
        stage_index: activeTask.stage_index,
        workflow_stage: activeTask.workflow_stage,
        output_file: outputFile,
        output_content: output.content,
        assistant_text: assistantText,
        retry_count: retryCount,
        model_retry_count: modelRetryStats.count,
      });
      trackAgentRuntime(app, configStore, 'success', { modelRetryCount: modelRetryStats.count });
      return result;
    } catch (error) {
      if (activeController.signal.aborted && activeController.signal.reason instanceof Error) {
        error = activeController.signal.reason;
      }
      if (pendingRepairBackups) {
        const backups = pendingRepairBackups;
        pendingRepairBackups = null;
        try {
          backups.restore();
        } catch (restoreError) {
          const mergedError = new Error(`${error?.message || String(error)}；${restoreError.message}`, { cause: error });
          mergedError.backupDir = restoreError.backupDir;
          error = mergedError;
        }
      }
      let output = { path: '', content: '' };
      try { output = await readOutputAsync(workspaceDir, outputFile); } catch {}
      if (persistentTask) {
        archivedWorkspace = workspaceDir;
        const current = loadPersistentAgentTask(app, persistentConfig.task_key);
        checkpointPersistentTask({
          status: error?.code === 'AGENT_DISCONNECTED' ? 'interrupted' : 'error',
          phase: activeTask.workflow_stage,
          agent_connection: 'idle',
          error: error?.message || String(error),
          session_file: session?.sessionFile ? path.basename(session.sessionFile) : current?.state?.session_file || '',
        });
      } else {
        archivedWorkspace = workspaceDir;
      }
      if (error && typeof error === 'object') {
        error.agentRuntimeId = runtimeId;
        error.agentTaskId = taskId;
        error.agentTitle = title;
        error.agentWorkspaceDir = archivedWorkspace || workspaceDir;
        error.agentRuntimeRoot = layout.runtimeRoot;
        error.agentOutputFile = outputFile;
        error.agentOutputPath = archivedWorkspace ? path.join(archivedWorkspace, outputFile) : output.path;
        error.agentPartialOutput = output.content;
        error.agentPartialOutputChars = output.content.length;
        error.agentRetryAttempts = retryAttempts;
        error.agentModelRetryCount = modelRetryStats.count;
        error.agentDiagnostics = {
          session: sessionSnapshot,
          session_messages: Array.isArray(session?.messages) ? [...session.messages] : [],
          diff: [...diffEntries],
          events: diagnostics.events.filter((event) => String(event.at || '') >= startedAt),
          assistant_error: error.piAssistantError || null,
          error: serializeDiagnosticError(error),
        };
      }
      emitMonitorEvent({
        type: 'task_error',
        task_id: taskId,
        title,
        workspace_dir: archivedWorkspace || workspaceDir,
        stage_index: activeTask.stage_index,
        workflow_stage: activeTask.workflow_stage,
        output_file: outputFile,
        output_content: output.content,
        message: error?.message || String(error),
      });
      if (!isExpectedAgentInterruption(error)) {
        trackAgentRuntime(app, configStore, 'failed', { modelRetryCount: modelRetryStats.count });
      }
      throw error;
    } finally {
      unsubscribe?.();
      unsubscribeTurnLimit?.();
      session?.dispose?.();
      cleanupAbort();
      clearInterval(watchdog);
      activeTask = null;
      activeController = null;
      if (!persistentTask) {
        try { await deleteTaskArchive(taskId); } catch {}
      }
      if (phase !== 'closing' && phase !== 'stopped') {
        if (restartPending) {
          await restart(restartPendingReason || 'config changed').catch((error) => {
            lastHealthError = error?.message || String(error);
            setPhase('unhealthy', `${runtimeName} 重启失败`);
          });
        } else {
          setPhase(proxy ? 'idle' : 'unhealthy', proxy ? `${runtimeName} 空闲` : `${runtimeName} 异常`);
        }
      }
    }
  }

  async function runAgentLinkSelfCheck() {
    const taskCheckedAt = nowIso();
    const taskStartedAt = Date.now();
    try {
      const result = await runTask({
        task_id: `${runtimeId}-agent-self-check-latest`,
        title: `${runtimeName} 自检`,
        output_file: SELF_CHECK_OUTPUT_FILE,
        files: [{ path: 'self-check-input.txt', content: 'YIBIAO_PI_AGENT_SELF_CHECK_INPUT' }],
        prompt: `请完成以下自检：
1. 使用 read 工具读取 self-check-input.txt。
2. 使用 bash 工具执行 node -e "console.log('YIBIAO_PI_NODE_OK')"。
3. 使用 write 工具将 JSON 写入 ${SELF_CHECK_OUTPUT_FILE}，格式为 {"message":"YIBIAO_PI_AGENT_SELF_CHECK_OK","input":"YIBIAO_PI_AGENT_SELF_CHECK_INPUT","node":"YIBIAO_PI_NODE_OK"}。
4. 使用 json-validation 工具校验 ${SELF_CHECK_OUTPUT_FILE}。程序已预置 Schema，只传 file_path，不要传入 schema。
5. 不要访问当前工作区以外的文件。
完成上述步骤后结束本任务。`,
        json_validation_schemas: { [SELF_CHECK_OUTPUT_FILE]: SELF_CHECK_OUTPUT_SCHEMA },
        timeout_ms: 5 * 60 * 1000,
        max_retries: 0,
      });
      const sessionSnapshot = result.diagnostics?.session || {};
      const snapshotValidation = validatePiSessionSnapshot(sessionSnapshot);
      const validationToolSucceeded = (result.diagnostics?.events || []).some((event) => (
        event.source === 'pi.tool.end'
        && event.meta?.tool === 'json-validation'
        && event.meta?.is_error === false
      ));
      let output = null;
      let outputValid = false;
      let outputMessage = '';
      try {
        output = JSON.parse(result.output_content || '{}');
        outputValid = output.message === 'YIBIAO_PI_AGENT_SELF_CHECK_OK'
          && output.input === 'YIBIAO_PI_AGENT_SELF_CHECK_INPUT'
          && output.node === 'YIBIAO_PI_NODE_OK';
        outputMessage = outputValid ? '输出内容符合预期' : 'Pi Agent 自检输出不符合预期';
      } catch (error) {
        outputMessage = `Pi Agent 自检输出不是合法 JSON：${error?.message || String(error)}`;
      }
      const success = snapshotValidation.resourcesValid
        && snapshotValidation.toolsValid
        && validationToolSucceeded
        && outputValid;
      return {
        success,
        task_completed: true,
        checked_at: taskCheckedAt,
        duration_ms: Date.now() - taskStartedAt,
        message: success
          ? 'Pi Agent 极简任务执行成功'
          : !validationToolSucceeded
            ? 'Pi Agent 未成功执行 json-validation 工具'
            : outputMessage || 'Pi Agent 极简任务未通过校验',
        session_id: result.session_id || '',
        workspace_dir: result.workspace_dir || layout.workspaceDir,
        output_file: SELF_CHECK_OUTPUT_FILE,
        output_content: result.output_content || '',
        output_valid: outputValid,
        output_message: outputMessage,
        parsed_output: output,
        validation_tool_succeeded: validationToolSucceeded,
        session_snapshot: sessionSnapshot,
        snapshot_validation: snapshotValidation,
        retry_count: result.retry_count || 0,
        retry_attempts: result.retry_attempts || [],
        model_retry_count: result.model_retry_count || 0,
        diagnostics: {
          ...(result.diagnostics || {}),
          events: (result.diagnostics?.events || []).filter((event) => String(event.at || '') >= taskCheckedAt),
        },
        error: null,
      };
    } catch (error) {
      return {
        success: false,
        task_completed: false,
        checked_at: taskCheckedAt,
        duration_ms: Date.now() - taskStartedAt,
        message: error?.message || `${runtimeName} 自检任务失败`,
        session_id: '',
        workspace_dir: error?.agentWorkspaceDir || layout.workspaceDir,
        output_file: SELF_CHECK_OUTPUT_FILE,
        output_content: error?.agentPartialOutput || '',
        output_valid: false,
        output_message: '智能体任务失败，未执行输出校验',
        parsed_output: null,
        validation_tool_succeeded: false,
        session_snapshot: error?.agentDiagnostics?.session || {},
        snapshot_validation: validatePiSessionSnapshot(error?.agentDiagnostics?.session || {}),
        retry_count: error?.agentRetryAttempts?.length || 0,
        retry_attempts: error?.agentRetryAttempts || [],
        model_retry_count: error?.agentModelRetryCount || 0,
        diagnostics: {
          ...(error?.agentDiagnostics || {}),
          events: (error?.agentDiagnostics?.events || []).filter((event) => String(event.at || '') >= taskCheckedAt),
        },
        error: serializeDiagnosticError(error),
      };
    }
  }

  async function executeSafeRepairActions(actionIds) {
    const allowed = new Map(SAFE_REPAIR_ACTIONS.map((item) => [item.id, item]));
    const requested = new Set((actionIds || []).filter((id) => allowed.has(id)));
    const order = [
      'apply-loopback-no-proxy',
      'rebuild-pi-tool-environment',
      'reset-pi-self-check-workspace',
      'restart-pi-runtime',
      'retry-pi-session',
    ];
    const actions = [];
    for (const id of order) {
      if (!requested.has(id)) continue;
      const meta = allowed.get(id);
      const startedAt = Date.now();
      try {
        let detail = null;
        if (id === 'apply-loopback-no-proxy') {
          detail = {
            process: ensureLoopbackNoProxy(process.env),
            pi_environment: ensureLoopbackNoProxy(environment.env),
          };
        } else if (id === 'rebuild-pi-tool-environment') {
          environment = preparePiEnvironment(app);
          detail = { runtime_root: environment.layout.runtimeRoot };
        } else if (id === 'reset-pi-self-check-workspace') {
          clearDirectory(layout.workspaceDir);
          detail = { workspace_dir: layout.workspaceDir };
        } else if (id === 'restart-pi-runtime') {
          await restart('Pi 自检安全自动修复');
          detail = { proxy_base_url: proxyInfo?.baseUrl || '' };
        } else if (id === 'retry-pi-session') {
          detail = { message: '将在修复动作完成后重新创建 Session' };
        }
        actions.push({
          id,
          label: meta.label,
          success: true,
          message: '执行成功',
          duration_ms: Date.now() - startedAt,
          detail,
        });
      } catch (error) {
        actions.push({
          id,
          label: meta.label,
          success: false,
          message: error?.message || String(error),
          duration_ms: Date.now() - startedAt,
          error: serializeDiagnosticError(error),
        });
      }
    }
    return actions;
  }

  // 执行环境、模型、loopback、Pi SDK、工具和输出文件的完整自检，并尝试安全修复。
  async function runSelfCheck() {
    const checkedAt = nowIso();
    const startedAt = Date.now();
    const checkId = crypto.randomUUID();
    const steps = createPiSelfCheckSteps();
    const logDir = getDeveloperLogsDir(app, `${runtimeId}-self-check`);
    const logFile = path.join(logDir, 'latest.json');
    let config = {};
    let environmentSnapshot = null;
    let modelCheck = null;
    let loopbackCheck = null;
    let toolCheck = null;
    let agentCheck = null;
    let diagnosis = null;
    let repair = null;
    let runtimeStarted = false;
    let runtimeStartError = null;
    let topLevelError = null;

    const setStep = (id, status, stepMessage) => {
      const step = steps.find((item) => item.id === id);
      if (!step) return;
      const timestamp = nowIso();
      if (status === 'running') {
        step.started_at = timestamp;
        step.started_ms = Date.now();
      } else {
        step.completed_at = timestamp;
        if (step.started_ms) step.duration_ms = Date.now() - step.started_ms;
      }
      step.status = status;
      step.message = stepMessage || '';
      step.updated_at = timestamp;
    };
    const skipPendingSteps = () => {
      steps.filter((step) => step.status === 'pending').forEach((step) => setStep(step.id, 'skipped', '因前置条件不足未执行'));
    };

    try {
      fs.mkdirSync(logDir, { recursive: true });
      diagnostics.record('self_check.start', { check_id: checkId });

      setStep('environment', 'running', '正在采集应用、系统、代理和模型配置');
      config = configStore.load();
      environmentSnapshot = createPiEnvironmentSnapshot(app, layout, config);
      setStep('environment', 'success', '环境快照已采集');

      setStep('sdk', 'running', '正在加载 Pi SDK');
      try {
        const { codingAgent } = await loadPiModules();
        sdkVersion = sdkVersion || codingAgent.VERSION || '';
        setStep('sdk', 'success', sdkVersion ? `Pi SDK ${sdkVersion}` : 'Pi SDK 已加载');
      } catch (error) {
        topLevelError = error;
        setStep('sdk', 'error', error?.message || String(error));
      }

      setStep('runtime', 'running', `正在启动 ${runtimeName} AI Proxy`);
      try {
        await ensureStarted();
        runtimeStarted = true;
        setStep('runtime', 'success', `${layout.runtimeRoot}，Proxy=${proxyInfo?.baseUrl || '-'}`);
      } catch (error) {
        runtimeStartError = error;
        topLevelError = topLevelError || error;
        setStep('runtime', 'error', error?.message || String(error));
      }

      setStep('tools', 'running', '正在检查共享命令环境');
      try {
        toolCheck = runPiToolEnvironmentSelfCheck(environment);
        setStep('tools', toolCheck.success ? 'success' : 'error', toolCheck.summary);
      } catch (error) {
        topLevelError = topLevelError || error;
        toolCheck = { success: false, summary: error?.message || String(error), items: [], error: serializeDiagnosticError(error) };
        setStep('tools', 'error', toolCheck.summary);
      }

      modelCheck = await runPiTextModelSelfCheck(config, (probeId, status, probe) => {
        const stepId = `model-${probeId}`;
        const message = status === 'running'
          ? `正在执行${probe.label || '文本模型检测'}`
          : `${probe.message}，${probe.duration_ms} ms${probe.status ? `，HTTP ${probe.status}` : ''}`;
        setStep(stepId, status, message);
      });

      if (runtimeStarted) {
        setStep('loopback', 'running', '正在检测 TCP、原生 HTTP、全局 fetch 和认证模型路由');
        loopbackCheck = await runPiLoopbackSelfCheck(proxyInfo);
        setStep('loopback', loopbackCheck.success ? 'success' : 'error', loopbackCheck.message);
      } else {
        loopbackCheck = {
          success: false,
          message: runtimeStartError?.message || 'Pi Runtime 未启动，无法执行 loopback 检测',
          blocked_by_system: runtimeStartError?.code === 'AGENT_PROXY_LOOPBACK_BLOCKED',
          startup_attempts: runtimeStartError?.loopbackAttempts || [],
          probes: {},
          error: serializeDiagnosticError(runtimeStartError),
        };
        setStep('loopback', loopbackCheck.blocked_by_system ? 'error' : 'skipped', loopbackCheck.message);
      }

      if (runtimeStarted) {
        setStep('agent', 'running', `正在执行 ${runtimeName} 极简自检任务`);
        agentCheck = await runAgentLinkSelfCheck();
        setStep('agent', agentCheck.success ? 'success' : 'error', `${agentCheck.message}${agentCheck.session_id ? `，session_id=${agentCheck.session_id}` : ''}`);
      } else {
        agentCheck = { success: false, message: 'Pi Runtime 未启动，智能体任务未执行', session_snapshot: {}, output_valid: false, error: serializeDiagnosticError(topLevelError) };
        setStep('agent', 'skipped', agentCheck.message);
      }

      const sessionSnapshot = agentCheck.session_snapshot || {};
      const snapshotValidation = agentCheck.snapshot_validation || validatePiSessionSnapshot(sessionSnapshot);
      if (Object.keys(sessionSnapshot).length) {
        setStep('resources', snapshotValidation.resourcesValid ? 'success' : 'error', snapshotValidation.resourcesValid ? '仅加载易标内置工作区指令' : 'Pi 资源加载结果不符合配置');
      } else {
        setStep('resources', 'skipped', 'Session 未创建，无法校验资源加载');
      }
      if (agentCheck.output_valid) {
        setStep('output', 'success', agentCheck.output_message);
      } else {
        setStep('output', agentCheck.task_completed ? 'error' : 'skipped', agentCheck.output_message || '智能体任务失败，未执行输出校验');
      }

      const failedModelProbes = Object.values(modelCheck?.probes || {}).filter((probe) => probe?.success === false);
      if (agentCheck?.success && failedModelProbes.length) {
        failedModelProbes.forEach((probe) => {
          setStep(`model-${probe.id}`, 'warning', `${probe.message}，${probe.duration_ms} ms${probe.status ? `，HTTP ${probe.status}` : ''}；真实 Pi Agent 工具链路已通过`);
        });
      }

      const eventsBeforeDiagnosis = diagnostics.events.filter((event) => String(event.at || '') >= String(agentCheck?.checked_at || checkedAt));
      // 真实 Agent 端到端结果优先，独立模型探针只负责提供诊断信息。
      const initialSuccess = Boolean(
        runtimeStarted
        && toolCheck?.success
        && loopbackCheck?.success
        && agentCheck?.success
      );

      setStep('diagnosis', 'running', initialSuccess ? '正在生成自检结论' : '正在执行规则诊断和文本模型分析');
      if (initialSuccess) {
        const hasModelProbeWarning = failedModelProbes.length > 0;
        diagnosis = {
          resolved: true,
          final_summary: hasModelProbeWarning
            ? 'Pi Agent 端到端链路正常，但独立文本模型探针存在非关键警告。'
            : 'Pi SDK、当前文本模型、loopback、工具、资源和输出链路均正常。',
          rules: {
            source: 'rules',
            category: hasModelProbeWarning ? 'model-probe-warning' : 'normal',
            summary: hasModelProbeWarning ? '真实 Pi Agent 工具链路已通过，模型探针警告不影响使用' : '未发现异常',
            confidence: 'high',
            evidence: hasModelProbeWarning ? failedModelProbes.map((probe) => probe.message || `${probe.label}失败`) : [],
            recommended_action_ids: [],
          },
          ai: null,
        };
      } else {
        const rules = diagnosePiSelfCheck({
          modelCheck,
          loopbackCheck,
          toolCheck,
          agentCheck,
          events: eventsBeforeDiagnosis,
          error: agentCheck?.error || topLevelError,
        });
        const configuredProbe = modelCheck?.probes?.[modelCheck?.configured_mode];
        const ai = configuredProbe?.success
          ? await analyzePiSelfCheckWithModel(aiService, {
            rules,
            model_check: modelCheck,
            loopback_check: loopbackCheck,
            tool_check: { success: toolCheck?.success, summary: toolCheck?.summary },
            agent_check: {
              success: agentCheck?.success,
              message: agentCheck?.message,
              output_valid: agentCheck?.output_valid,
              snapshot_validation: agentCheck?.snapshot_validation,
              error: agentCheck?.error,
            },
            events: eventsBeforeDiagnosis,
          })
          : null;
        diagnosis = {
          resolved: false,
          rules,
          ai,
          final_summary: rules.category === 'loopback-blocked'
            ? rules.summary
            : ai?.success && ai.result?.summary ? ai.result.summary : rules.summary,
        };
      }
      setStep('diagnosis', 'success', diagnosis.final_summary);

      if (initialSuccess) {
        setStep('repair', 'skipped', '自检正常，无需修复');
        setStep('recheck', 'skipped', '未执行修复，无需复检');
        repair = { attempted: false, success: true, actions: [], recheck: null };
      } else {
        const configuredProbe = modelCheck?.probes?.[modelCheck?.configured_mode];
        const repairableCategory = !['text-model', 'tool-calling', 'loopback-blocked'].includes(diagnosis.rules?.category);
        const requestedActions = configuredProbe?.success && repairableCategory
          ? [...new Set([
            ...(diagnosis.rules?.recommended_action_ids || []),
            ...(diagnosis.ai?.result?.recommended_action_ids || []),
          ])]
          : [];
        if (!requestedActions.length) {
          repair = { attempted: false, success: false, actions: [], recheck: null };
          setStep('repair', 'skipped', diagnosis.rules?.category === 'loopback-blocked'
            ? '系统层 loopback 被阻断，安全自动修复不会修改系统网络策略'
            : configuredProbe?.success ? '没有匹配到可执行的安全修复动作' : '文本模型检测未通过，不执行自动修复');
          setStep('recheck', 'skipped', '未执行自动修复');
        } else {
          setStep('repair', 'running', `准备执行 ${requestedActions.length} 个内置安全修复动作`);
          const actions = await executeSafeRepairActions(requestedActions);
          const actionSuccess = actions.every((action) => action.success);
          setStep('repair', actionSuccess ? 'success' : 'error', actionSuccess ? '安全修复动作执行完成' : '部分安全修复动作执行失败');

          setStep('recheck', 'running', '正在重新检测工具、loopback 和 Pi Agent');
          const recheckTool = requestedActions.includes('rebuild-pi-tool-environment')
            ? runPiToolEnvironmentSelfCheck(environment)
            : toolCheck;
          const recheckLoopback = proxyInfo ? await runPiLoopbackSelfCheck(proxyInfo) : loopbackCheck;
          const recheckAgent = proxyInfo ? await runAgentLinkSelfCheck() : agentCheck;
          const recheckSuccess = Boolean(
            actionSuccess
            && recheckTool?.success
            && recheckLoopback?.success
            && recheckAgent?.success
          );
          repair = {
            attempted: true,
            success: recheckSuccess,
            requested_action_ids: requestedActions,
            actions,
            before: {
              tool_check: toolCheck,
              loopback_check: loopbackCheck,
              agent_check: agentCheck,
            },
            recheck: {
              success: recheckSuccess,
              tool_check: recheckTool,
              loopback_check: recheckLoopback,
              agent_check: recheckAgent,
            },
          };
          setStep('recheck', recheckSuccess ? 'success' : 'error', recheckSuccess ? '自动修复后复检通过' : '自动修复后复检仍未通过');
          if (recheckSuccess) {
            diagnosis.resolved = true;
            diagnosis.final_summary = `已定位并自动修复：${diagnosis.final_summary}`;
          } else {
            const postRepairRules = diagnosePiSelfCheck({
              modelCheck,
              loopbackCheck: recheckLoopback,
              toolCheck: recheckTool,
              agentCheck: recheckAgent,
              events: diagnostics.events.filter((event) => String(event.at || '') >= String(recheckAgent?.checked_at || checkedAt)),
              error: recheckAgent?.error,
            });
            diagnosis.post_repair_rules = postRepairRules;
            diagnosis.final_summary = postRepairRules.summary;
          }
        }
      }

      const finalAgentCheck = repair?.recheck?.agent_check || agentCheck;
      const finalSessionSnapshot = finalAgentCheck?.session_snapshot || agentCheck?.session_snapshot || {};
      const finalSuccess = initialSuccess || Boolean(repair?.success);
      diagnostics.record('self_check.end', { check_id: checkId, success: finalSuccess, repaired: Boolean(repair?.attempted && repair?.success) });
      const currentEvents = diagnostics.events.filter((event) => String(event.at || '') >= checkedAt);
      const conclusion = finalSuccess
        ? diagnosis?.final_summary || 'Pi SDK、当前文本模型、loopback、工具、资源和输出链路均正常。'
        : diagnosis?.final_summary || 'Pi Agent 自检失败。';
      const result = {
        report_version: 3,
        check_id: checkId,
        success: finalSuccess,
        repaired: Boolean(repair?.attempted && repair?.success),
        status: finalSuccess ? 'normal' : 'error',
        message: finalSuccess ? repair?.attempted ? `${runtimeName} 已自动修复并通过自检` : `${runtimeName} 自检正常` : runtimeStartError?.message || finalAgentCheck?.message || topLevelError?.message || `${runtimeName} 自检失败`,
        checked_at: checkedAt,
        duration_ms: Date.now() - startedAt,
        log_dir: logDir,
        log_file: logFile,
        runtime_root: layout.runtimeRoot,
        workspace_dir: finalAgentCheck?.workspace_dir || layout.workspaceDir,
        output_file: SELF_CHECK_OUTPUT_FILE,
        output_path: path.join(finalAgentCheck?.workspace_dir || layout.workspaceDir, SELF_CHECK_OUTPUT_FILE),
        output_content: finalAgentCheck?.output_content || '',
        conclusion,
        sdk_version: sdkVersion,
        model_config: summarizeTextModelConfig(config),
        model_check: modelCheck,
        environment: environmentSnapshot,
        loopback_check: repair?.recheck?.loopback_check || loopbackCheck,
        tool_check: repair?.recheck?.tool_check || toolCheck,
        agent_check: finalAgentCheck,
        session_snapshot: finalSessionSnapshot,
        diagnosis,
        repair,
        steps: steps.map(({ started_ms: _startedMs, ...step }) => step),
        diagnostics: {
          events: currentEvents,
          error: finalSuccess ? null : finalAgentCheck?.error || serializeDiagnosticError(topLevelError),
          assistant_error: finalAgentCheck?.diagnostics?.assistant_error || null,
        },
        error: finalSuccess ? undefined : finalAgentCheck?.error || serializeDiagnosticError(topLevelError),
        detail_text: conclusion,
        runtime_status: getStatus(),
      };
      result.sections = createPiDiagnosticSections({
        layout,
        sdkVersion,
        sessionSnapshot: finalSessionSnapshot,
        toolCheck: result.tool_check,
        modelCheck,
        agentCheck: finalAgentCheck,
        loopbackCheck: result.loopback_check,
        diagnosis,
        repair,
      });
      writeJson(logFile, result);
      return result;
    } catch (error) {
      topLevelError = error;
      const current = steps.find((step) => step.status === 'running');
      if (current) setStep(current.id, 'error', error?.message || String(error));
      skipPendingSteps();
      const result = {
        report_version: 3,
        check_id: checkId,
        success: false,
        repaired: false,
        status: 'error',
        message: error?.message || `${runtimeName} 自检失败`,
        checked_at: checkedAt,
        duration_ms: Date.now() - startedAt,
        log_dir: logDir,
        log_file: logFile,
        runtime_root: layout.runtimeRoot,
        workspace_dir: layout.workspaceDir,
        output_file: SELF_CHECK_OUTPUT_FILE,
        output_path: path.join(layout.workspaceDir, SELF_CHECK_OUTPUT_FILE),
        conclusion: 'Pi 自检编排发生异常，完整错误链已写入报告。',
        sdk_version: sdkVersion,
        model_config: summarizeTextModelConfig(config),
        model_check: modelCheck,
        environment: environmentSnapshot,
        loopback_check: loopbackCheck,
        tool_check: toolCheck,
        agent_check: agentCheck,
        session_snapshot: agentCheck?.session_snapshot || {},
        diagnosis,
        repair,
        steps: steps.map(({ started_ms: _startedMs, ...step }) => step),
        diagnostics: {
          events: diagnostics.events.filter((event) => String(event.at || '') >= checkedAt),
          error: serializeDiagnosticError(error),
        },
        error: serializeDiagnosticError(error),
        detail_text: error?.stack || error?.message || String(error),
        runtime_status: getStatus(),
      };
      result.sections = createPiDiagnosticSections({
        layout,
        sdkVersion,
        sessionSnapshot: result.session_snapshot,
        toolCheck,
        modelCheck,
        agentCheck,
        loopbackCheck,
        diagnosis,
        repair,
      });
      try { writeJson(logFile, result); } catch {}
      return result;
    }
  }

  async function warmup() {
    await ensureStarted();
    return getStatus();
  }

  async function restart(reason = 'manual') {
    if (activeTask) {
      restartPending = true;
      restartPendingReason = reason;
      emitStatus();
      return getStatus();
    }
    restartPending = false;
    restartPendingReason = '';
    setPhase('restarting', `正在重启 ${runtimeName}`);
    await proxy?.close?.();
    proxy = null;
    proxyInfo = null;
    await ensureStarted();
    return getStatus();
  }

  function handleConfigChanged(nextConfig = {}, previousConfig = {}) {
    if (Number(nextConfig.context_length_limit || 0) !== Number(previousConfig.context_length_limit || 0)) {
      if (activeTask) {
        restartPending = true;
        restartPendingReason = 'context_length_limit changed';
        emitStatus();
      } else if (proxy) {
        void restart('context_length_limit changed').catch((error) => {
          lastHealthError = error?.message || String(error);
          setPhase('unhealthy', `${runtimeName} 重启失败`);
        });
      }
    }
  }

  function onStatus(listener) {
    if (typeof listener !== 'function') return () => {};
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  async function close() {
    if (closePromise) return closePromise;
    closePromise = (async () => {
      setPhase('closing', `正在关闭 ${runtimeName}`);
      if (activeController && !activeController.signal.aborted) {
        const error = new Error('Agent 服务正在关闭');
        error.code = 'AGENT_DISCONNECTED';
        activeController.abort(error);
      }
      if (startPromise) await startPromise.catch(() => undefined);
      await proxy?.close?.();
      proxy = null;
      proxyInfo = null;
      if (statusTimer) clearInterval(statusTimer);
      statusTimer = null;
      setPhase('stopped', `${runtimeName} 已停止`);
      healthy = false;
    })().finally(() => { closePromise = null; });
    return closePromise;
  }

  return {
    warmup,
    runTask,
    deleteTaskArchive,
    runSelfCheck,
    getStatus,
    restart,
    handleConfigChanged,
    onStatus,
    close,
  };
}

module.exports = {
  createPiRuntimeService,
};
