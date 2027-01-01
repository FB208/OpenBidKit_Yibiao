const {
  getErrorStatus,
  isRetryableHttpStatus,
  markAiRequestError,
} = require('./aiRetry.cjs');

const AI_BALANCE_INSUFFICIENT = 'AI_BALANCE_INSUFFICIENT';

function getBrowserWindow() {
  try {
    return require('electron').BrowserWindow;
  } catch {
    return null;
  }
}

function getHeaderValue(headers, name) {
  if (!headers?.get) return '';
  return headers.get(name) || '';
}

function parseResponseDetail(rawText) {
  try {
    const body = rawText ? JSON.parse(rawText) : null;
    return body?.error?.message || body?.message || '';
  } catch {
    return '';
  }
}

function createAiHttpErrorPayload(response, rawText, source, official) {
  return {
    status: Number(response?.status || 0),
    statusText: response?.statusText || '',
    contentType: getHeaderValue(response?.headers, 'content-type'),
    body: String(rawText || ''),
    source: source || 'ai-service',
    official: official === true,
    createdAt: new Date().toISOString(),
  };
}

function isAiHttpErrorHtmlPayload(payload) {
  if (!payload) return false;
  const contentType = String(payload.contentType || '').toLowerCase();
  if (contentType.includes('html')) return true;
  return /<!doctype\s+html|<html[\s>]/i.test(String(payload.body || ''));
}

function formatAiHttpErrorMessage(payload) {
  const statusLabel = payload.status
    ? `HTTP ${payload.status}${payload.statusText ? ` ${payload.statusText}` : ''}`
    : 'HTTP 错误';
  return `AI 服务商返回 ${statusLabel} 错误，请查看弹窗中的原始返回内容。`;
}

// 按服务商来源构造面向用户的 HTTP 402 欠费中文提示。
function formatInsufficientBalanceMessage(payload, detail) {
  if (payload.official) {
    return '易标官方 API 余额不足，请充值后点击继续。';
  }
  const cleanDetail = detail && !/^\s*insufficient_balance\s*$/i.test(detail) ? `：${detail}` : '';
  if (String(payload.source || '').includes('image')) {
    return `当前生图模型服务商账户余额不足（HTTP 402）${cleanDetail}，请充值或更换生图模型后点击继续。`;
  }
  return `当前文本模型服务商账户余额不足（HTTP 402）${cleanDetail}，请充值或更换模型后点击继续。`;
}

// 为非 402、非整页 HTML 的普通 HTTP 失败响应拼接状态码前缀，保留服务商报错信息。
function formatNonHtmlHttpErrorMessage(payload, detail, rawText, fallbackMessage) {
  const rawDetail = detail || String(rawText || '').trim();
  if (!payload.status) {
    return rawDetail || fallbackMessage;
  }
  const statusLabel = `HTTP ${payload.status}${payload.statusText ? ` ${payload.statusText}` : ''}`;
  if (!rawDetail) {
    return `AI 服务商返回 ${statusLabel} 错误（${fallbackMessage}）`;
  }
  if (rawDetail.includes(`HTTP ${payload.status}`)) {
    return rawDetail;
  }
  return `AI 服务商返回 HTTP ${payload.status} 错误：${rawDetail}`;
}

// 从上游 HTTP 响应构造标准 AI 错误对象，并对 402 欠费做不可重试标记与中文提示转换。
async function createAiHttpErrorFromResponse(response, fallbackMessage = 'AI 请求失败', options = {}) {
  const rawText = await response.text().catch(() => '');
  const payload = createAiHttpErrorPayload(response, rawText, options.source, options.official);
  const detail = parseResponseDetail(rawText);
  const isBalanceInsufficient = payload.status === 402;
  const message = isBalanceInsufficient
    ? formatInsufficientBalanceMessage(payload, detail)
    : isAiHttpErrorHtmlPayload(payload)
      ? formatAiHttpErrorMessage(payload)
      : formatNonHtmlHttpErrorMessage(payload, detail, rawText, fallbackMessage);
  const error = new Error(message);

  if (payload.status) {
    error.status = payload.status;
    error.statusCode = payload.status;
  }
  if (isBalanceInsufficient) {
    error.code = AI_BALANCE_INSUFFICIENT;
  }
  error.raw_response_body = rawText;
  error.aiHttpError = payload;
  error.ai_http_error = payload;
  error.aiHttpErrorDetail = detail;
  if (typeof options.responseFormatUnsupportedChecker === 'function') {
    error.responseFormatUnsupported = options.responseFormatUnsupportedChecker(detail || rawText);
  }

  return markAiRequestError(error, { retryable: !isBalanceInsufficient && isRetryableHttpStatus(payload.status) });
}

function getAiHttpError(error) {
  if (!error) return null;
  if (error.aiHttpError) return error.aiHttpError;
  if (error.ai_http_error) return error.ai_http_error;
  if (error.cause) return getAiHttpError(error.cause);
  return null;
}

// 判断错误链中是否属于 HTTP 402 账户余额不足错误。
function isInsufficientBalanceError(error) {
  if (!error) return false;
  if (error.code === AI_BALANCE_INSUFFICIENT) return true;
  if (getErrorStatus(error) === 402) return true;
  if (Number(getAiHttpError(error)?.status) === 402) return true;
  return Boolean(error.cause && isInsufficientBalanceError(error.cause));
}

// 复制上游 HTTP 错误载荷与欠费状态码到包装错误对象。
function copyAiHttpError(source, target) {
  const payload = getAiHttpError(source);
  if (!target) return target;
  if (source?.code === AI_BALANCE_INSUFFICIENT || Number(payload?.status) === 402) {
    target.code = AI_BALANCE_INSUFFICIENT;
  }
  const status = getErrorStatus(source) || Number(payload?.status || 0);
  if (status && !target.status && !target.statusCode) {
    target.status = status;
    target.statusCode = status;
  }
  if (!payload) return target;
  target.aiHttpError = payload;
  target.ai_http_error = payload;
  if (source.aiHttpErrorDetail) {
    target.aiHttpErrorDetail = source.aiHttpErrorDetail;
  }
  return target;
}

// 只认发往易标官方服务商的 HTTP 402 请求，其他服务商返回 402 不触发官方充值弹窗。
function isOfficialBalanceInsufficient(payload) {
  return Boolean(payload?.official && Number(payload?.status) === 402);
}

function sendToWindows(channel, ...args) {
  const BrowserWindow = getBrowserWindow();
  if (!BrowserWindow?.getAllWindows) return false;

  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed()) {
      window.webContents.send(channel, ...args);
    }
  }
  return true;
}

function emitAiHttpErrorToWindows(errorOrPayload, overrides = {}) {
  const payload = getAiHttpError(errorOrPayload) || errorOrPayload;
  if (!payload?.body && !payload?.status) return false;
  // 余额不足由主窗口统一跳转到设置并打开充值，所有失败出口共用这一处识别。
  if (isOfficialBalanceInsufficient(payload)) return sendToWindows('ai:balance-insufficient');
  if (!isAiHttpErrorHtmlPayload(payload)) return false;

  return sendToWindows('ai:http-error', {
    ...payload,
    ...overrides,
  });
}

// 服务商连续请求失败触发作用域熔断时，向前端窗口发送一次原始错误详情弹窗通知。
function emitAiUpstreamUnavailableToWindows(error, defaultSource = 'text-model') {
  const existingPayload = getAiHttpError(error);
  if (existingPayload) {
    if (isOfficialBalanceInsufficient(existingPayload)) {
      return sendToWindows('ai:balance-insufficient');
    }
    return sendToWindows('ai:http-error', {
      ...existingPayload,
      source: existingPayload.source || defaultSource,
    });
  }
  const body = String(error?.message || error || '').trim();
  if (!body) return false;
  return sendToWindows('ai:http-error', {
    status: getErrorStatus(error) || 0,
    statusText: '',
    contentType: 'text/plain; charset=utf-8',
    body,
    source: defaultSource,
    official: false,
    createdAt: new Date().toISOString(),
  });
}

module.exports = {
  AI_BALANCE_INSUFFICIENT,
  copyAiHttpError,
  createAiHttpErrorFromResponse,
  emitAiHttpErrorToWindows,
  emitAiUpstreamUnavailableToWindows,
  getAiHttpError,
  isAiHttpErrorHtmlPayload,
  isInsufficientBalanceError,
  isOfficialBalanceInsufficient,
};
