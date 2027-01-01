const { AI_QUEUE_SCOPE_PAUSED } = require('./aiRequestQueue.cjs');
const { copyAiHttpError, isInsufficientBalanceError } = require('./aiHttpError.cjs');
const { markAiRequestError } = require('./aiRetry.cjs');

const AI_UPSTREAM_UNAVAILABLE = 'AI_UPSTREAM_UNAVAILABLE';
const AI_UPSTREAM_FAILURE_LIMIT = 10;

// 判断错误是否属于队列作用域级致命熔断（HTTP 402 余额不足或服务商连续请求失败熔断）。
function isScopeHaltedError(error) {
  if (!error) return false;
  if (error.code === AI_UPSTREAM_UNAVAILABLE || isInsufficientBalanceError(error)) return true;
  return Boolean(error.cause && isScopeHaltedError(error.cause));
}

// 构造服务商连续请求失败的作用域熔断错误，保留最后一次底层通信错误详情与 HTTP 响应载荷。
function createAiUpstreamUnavailableError(error, limit = AI_UPSTREAM_FAILURE_LIMIT) {
  const detail = String(error?.message || error || '请求失败').trim();
  const upstreamError = new Error(
    `AI 服务商连续 ${limit} 个请求失败，已停止派发剩余请求，已完成结果已保留，服务恢复后点击继续或重试即可接着处理。最后一次错误：${detail}`,
    { cause: error },
  );
  copyAiHttpError(error, upstreamError);
  markAiRequestError(upstreamError, { retryable: false });
  upstreamError.code = AI_UPSTREAM_UNAVAILABLE;
  return upstreamError;
}

// 暂停或作用域熔断（402 / 连续失败）时队列拦截的请求与信号中止一样按已中断处理，不记为单节业务错误。
function isBatchCancelled(error, signal) {
  return Boolean(signal?.aborted) || error?.code === AI_QUEUE_SCOPE_PAUSED || isScopeHaltedError(error);
}

module.exports = {
  AI_UPSTREAM_FAILURE_LIMIT,
  AI_UPSTREAM_UNAVAILABLE,
  createAiUpstreamUnavailableError,
  isBatchCancelled,
  isScopeHaltedError,
};
