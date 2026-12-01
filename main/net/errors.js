'use strict';

/**
 * 统一错误模型（阶段二·第二批）
 *
 * 业务模块只需要关心三件事：
 *   1. 这是网络问题、限流、登录失效，还是 Steam 明确拒绝？
 *   2. 能不能重试？
 *   3. 错误信息能不能直接给用户看？
 *
 * 约束：桥接层抛出的 E_BRIDGE* 原样保留，不再二次包装；
 * 只有直接网络请求（Chromium fetch / Node fetch）的原始异常才在这里归类。
 */

const CODES = {
  NET_TIMEOUT: 'E_NET_TIMEOUT',
  NET: 'E_NET',
  RATE_LIMIT: 'E_RATE_LIMIT',
  UPSTREAM_5XX: 'E_UPSTREAM_5XX',
  AUTH: 'E_AUTH',
  BAD_RESPONSE: 'E_BAD_RESPONSE',
  BUSINESS: 'E_UPSTREAM_BIZ',
  CIRCUIT: 'E_CIRCUIT_OPEN',
  UNKNOWN: 'E_UNKNOWN',
};

/** 这些错误重复发同一个请求是安全的（仅对幂等请求使用） */
const RETRYABLE = new Set([
  CODES.NET_TIMEOUT,
  CODES.NET,
  CODES.RATE_LIMIT,
  CODES.UPSTREAM_5XX,
  'E_BRIDGE_TIMEOUT',
  'E_BRIDGE',
]);

const NET_RE = /ENOTFOUND|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|UND_ERR|ERR_INTERNET_DISCONNECTED|ERR_NAME_NOT_RESOLVED|ERR_CONNECTION_RESET|ERR_CONNECTION_REFUSED|ERR_TIMED_OUT|ERR_PROXY_CONNECTION_FAILED|ERR_TUNNEL_CONNECTION_FAILED|ERR_NETWORK_CHANGED|ERR_ADDRESS_UNREACHABLE/i;

function mk(code, message, extra) {
  return Object.assign(new Error(message), { code }, extra || {});
}

function classify(err) {
  if (!err) return mk(CODES.UNKNOWN, '未知错误');
  // 已经带业务错误码的（例如 E_NO_SESSION / E_BRIDGE_TIMEOUT）原样返回
  if (err.code && /^E_/.test(String(err.code))) return err;

  const name = String(err.name || '');
  const text = [
    name,
    err.code || '',
    (err.cause && (err.cause.code || err.cause.name)) || '',
    err.message || '',
  ].join(' ');

  if (name === 'TimeoutError' || /ETIMEDOUT|ERR_TIMED_OUT|UND_ERR_CONNECT_TIMEOUT/i.test(text)) {
    return mk(CODES.NET_TIMEOUT, `请求超时：${err.message || name}`, { cause: err });
  }
  if (name === 'AbortError' || /ERR_ABORTED|AbortError/i.test(text)) {
    return mk(CODES.NET_TIMEOUT, '请求已中止或超时', { cause: err });
  }
  if (NET_RE.test(text)) {
    const cause = (err.cause && err.cause.code) || err.code || err.message || name;
    return mk(CODES.NET, `网络错误：${cause}`, { cause: err });
  }
  return mk(CODES.UNKNOWN, err.message || String(err), { cause: err });
}

function isRetryable(err) {
  return !!(err && RETRYABLE.has(err.code));
}

/** HTTP 状态 → 错误码；200/404 这类业务状态由调用方自己判断 */
function httpCode(status) {
  if (status === 429) return CODES.RATE_LIMIT;
  if (status >= 500) return CODES.UPSTREAM_5XX;
  if (status === 401 || status === 403) return CODES.AUTH;
  return null;
}

module.exports = { CODES, mk, classify, isRetryable, httpCode, RETRYABLE };
