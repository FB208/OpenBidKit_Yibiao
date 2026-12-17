const path = require('node:path');
const crypto = require('node:crypto');
const { getAiLogsDir } = require('./paths.cjs');
const { enqueueJsonReplace } = require('./silentFileLog.cjs');

const MAX_AI_LOG_TITLE_LENGTH = 64;

function createAiRequestId() {
  return `${new Date().toISOString().replace(/[:.]/g, '-')}-${crypto.randomUUID()}`;
}

function sanitizeAiLogTitle(value) {
  return String(value || '')
    .replace(/[<>:"/\\|?*\x00-\x1F]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_AI_LOG_TITLE_LENGTH)
    .replace(/[. ]+$/g, '');
}

// 递归移除请求中的 Base64 图片正文，保留图片类型和消息结构用于诊断。
function sanitizeAiLogRequest(value) {
  if (typeof value === 'string') {
    const match = /^data:image\/[^;]+;base64,/i.exec(value);
    return match ? `${match[0]}[图片数据已省略]` : value;
  }
  if (Array.isArray(value)) {
    return value.map(sanitizeAiLogRequest);
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, sanitizeAiLogRequest(item)]));
  }
  return value;
}

function resolveAiLogTitle(request, fallback = '') {
  return sanitizeAiLogTitle(request?.logTitle || request?.log_title || request?.progressLabel || request?.schemaName || fallback);
}

function buildAiLogFileName(payload) {
  const requestId = String(payload.request_id || createAiRequestId()).trim();
  const logTitle = sanitizeAiLogTitle(payload.log_title);
  if (!logTitle) {
    return `${requestId}.json`;
  }

  const match = /^(.+)-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(requestId);
  if (match) {
    return `${match[1]}-${logTitle}-${match[2]}.json`;
  }
  return `${requestId}-${logTitle}.json`;
}

// 按请求 ID 写入 AI 请求日志；普通模式仅保存失败记录，开发者模式记录完整生命周期。
function writeAiLog(app, config, payload) {
  if (!config?.developer_mode && !String(payload?.type || '').endsWith('-error')) {
    return;
  }

  try {
    const logsDir = getAiLogsDir(app);
    const logTitle = sanitizeAiLogTitle(payload.log_title);
    const logPayload = {
      ...payload,
      ...(payload.request ? { request: sanitizeAiLogRequest(payload.request) } : {}),
      ...(logTitle ? { log_title: logTitle } : {}),
    };
    const fileName = buildAiLogFileName(logPayload);
    enqueueJsonReplace(path.join(logsDir, fileName), logPayload, {
      space: 2,
      removeOnFailure: logPayload.status !== 'pending',
    });
  } catch {
    // AI 请求日志不能影响模型调用。
  }
}

function getRawAiErrorResponse(error) {
  for (const key of ['raw_response_body', 'raw_response_payload', 'raw_response_data']) {
    if (Object.prototype.hasOwnProperty.call(error || {}, key)) {
      return error[key];
    }
  }
  return undefined;
}

function getAiErrorLogResponse(error, fallbackResponse) {
  const rawResponse = getRawAiErrorResponse(error);
  return rawResponse === undefined ? fallbackResponse : rawResponse;
}

function getAiErrorLogError(error, fallbackMessage) {
  const rawResponse = getRawAiErrorResponse(error);
  return rawResponse === undefined || rawResponse === '' ? fallbackMessage : rawResponse;
}

module.exports = {
  buildAiLogFileName,
  createAiRequestId,
  getAiErrorLogError,
  getAiErrorLogResponse,
  resolveAiLogTitle,
  sanitizeAiLogTitle,
  writeAiLog,
};
