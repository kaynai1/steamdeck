'use strict';

/**
 * 统一出站入口
 *
 * 两种传输：
 *   - communityGet / communityForm：需要登录态的 Steam 社区接口，走 steamBridge
 *     的隐藏窗口（Origin / Referer / Sec-Fetch 由 Chromium 原生带上）；
 *   - publicFetch：公开接口 / 商店域，走 Electron 的 net.fetch（Chromium 网络栈），
 *     这样设置页里的 loginProxy 才会生效；Node 的全局 fetch 不走分区代理。
 *
 * 客户端统一做六件事：
 *   1. 全局令牌桶等待（默认按接口类别，社区接口默认 community 桶）；
 *   2. 熔断（连续失败后短路，避免整机断网时所有模块一起等超时）；
 *   3. 幂等 GET 的指数退避重试（带抖动，POST 永不自动重试）；
 *   4. 429 全局处罚（优先用响应里的 Retry-After）；
 *   5. 指标记录（label 决定统计维度，带 traceId 便于串联日志）；
 *   6. 错误归类（net/errors）：桥接错误原样保留，直连异常归类成 E_NET / E_NET_TIMEOUT。
 */

const crypto = require('crypto');
const electron = require('electron');
const bridge = require('../steamBridge');
const session = require('../session');
const limiter = require('./limiter');
const metrics = require('./metrics');
const { circuit } = require('./circuit');
const { CODES, classify, isRetryable, mk } = require('./errors');

const DEFAULT_TIMEOUT_MS = 20000;
const DEFAULT_RETRIES = 1; // 首次之外的额外尝试次数
const MAX_BACKOFF_MS = 4000;

/**
 * 公开接口的 Node 直连兜底（2.7.6）
 *
 * Chromium 网络栈偶尔会对能正常访问的商店接口报 net::ERR_CONNECTION_TIMED_OUT
 * （实测 store.steampowered.com 的 featuredcategories 偶发，同一时刻 Node 直连正常）。
 * 这里在 Chromium 传输层报错后再用 Node 的 fetch 直连一次，不读分区、不走代理。
 *
 * 只用于幂等 GET/HEAD + 不带账号分区的公开接口：
 *   - 需要 Cookie 的请求直连没有登录态，失败会被误判成「登录已失效」；
 *   - steamcommunity.com 在国内被 DNS 污染，Chromium 都不通时直连只会白等一个超时；
 *   - 本机地址（单测、接口探测）不存在代理缓存失效问题。
 */
const DIRECT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const DIRECT_TIMEOUT_CAP_MS = 8000;

function urlHostName(url) {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return '';
  }
}

function directFallbackAllowed(url, method, opts) {
  if (typeof fetch !== 'function') return false;
  if (opts.nodeFallback === false) return false;
  if (opts.steamId) return false;
  if (method !== 'GET' && method !== 'HEAD') return false;
  const host = urlHostName(url);
  if (!host) return false;
  if (host === 'localhost' || host.endsWith('.localhost') || host === '127.0.0.1' || host === '[::1]') {
    return false;
  }
  if (host === 'steamcommunity.com' || host.endsWith('.steamcommunity.com')) return false;
  return true;
}

/** 用 Node fetch 绕过 Chromium 直连一次（不走分区、不走代理） */
function nodeDirectFetch(url, init, timeoutMs) {
  const headers = { ...(init.headers || {}) };
  if (!Object.keys(headers).some((k) => k.toLowerCase() === 'user-agent')) {
    headers['User-Agent'] = DIRECT_UA;
  }
  const ms = Math.min(
    DIRECT_TIMEOUT_CAP_MS,
    Math.max(1000, Number(timeoutMs) || DEFAULT_TIMEOUT_MS)
  );
  return fetch(url, {
    method: init.method,
    headers,
    redirect: init.redirect || 'follow',
    signal: AbortSignal.timeout(ms),
  });
}

/**
 * 账号分区；net.fetch 带上它才会用该账号的 Cookie 和登录代理。
 * opts.steamId 为空时使用旧单分区 persist:steam（当前账号）。
 */
async function partitionSession(steamId) {
  try {
    return await session.preparePartition(steamId);
  } catch {
    return null;
  }
}

async function steamFetch(url, init, opts = {}) {
  if (electron.net && typeof electron.net.fetch === 'function') {
    const useSession = opts && opts.session !== false;
    const ses = useSession ? await partitionSession(opts && opts.steamId) : null;
    return electron.net.fetch(url, ses ? { ...init, session: ses } : init);
  }
  // 极老的 Electron 没有 net.fetch，退回 Node 的 fetch（不走分区代理）
  return fetch(url, init);
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function backoffMs(attempt) {
  const base = Math.min(MAX_BACKOFF_MS, 400 * 2 ** (attempt - 1));
  return base + Math.floor(Math.random() * 250);
}

/** Retry-After 可能是秒数，也可能是 HTTP 日期 */
function retryAfterMs(res) {
  const headers = res && res.headers;
  if (!headers) return 0;
  const raw =
    (typeof headers.get === 'function' && headers.get('retry-after')) ||
    headers['retry-after'] ||
    headers['Retry-After'];
  if (!raw) return 0;
  const sec = Number(raw);
  if (Number.isFinite(sec) && sec > 0) return Math.min(10 * 60 * 1000, sec * 1000);
  const at = Date.parse(String(raw));
  if (Number.isFinite(at)) return Math.min(10 * 60 * 1000, Math.max(0, at - Date.now()));
  return 0;
}

function traceIdOf(opts) {
  if (opts && opts.traceId) return String(opts.traceId);
  return crypto.randomBytes(4).toString('hex');
}

/** 结构化请求日志：默认关闭，排查问题时设 STEAMDESK_NET_DEBUG=1 */
function debugLog(entry) {
  if (!process.env.STEAMDESK_NET_DEBUG) return;
  try {
    require('../logger').info('net.request', entry);
  } catch {
    /* 日志不可用不影响请求 */
  }
}

/**
 * 所有请求的统一外壳：熔断 → 令牌桶 → 传输 → 状态码处理 → 重试 → 指标。
 * fn(attempt, traceId) 负责真正发请求并返回 Response 形状的对象。
 */
async function execute(label, opts, fn) {
  const startedAt = Date.now();
  const traceId = traceIdOf(opts);
  const circuitKey = opts.circuitKey || label;
  const maxAttempts = Math.max(1, Number(opts.retries ?? DEFAULT_RETRIES) + 1);
  let lastErr = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (attempt === 1) circuit.assertAllowed(circuitKey, label);

    try {
      if (opts.limit) await limiter.acquire(opts.limit, opts.priority);
      const res = await fn(attempt, traceId);
      const status = res && typeof res.status === 'number' ? res.status : 0;

      if (status === 429) {
        const wait = retryAfterMs(res) || opts.retryAfterMs || 20000;
        limiter.penalize(opts.limit || 'community', wait);
        const err = mk(CODES.RATE_LIMIT, `Steam 限流，${Math.ceil(wait / 1000)} 秒后恢复`, {
          status: 429,
          retryable: true,
          traceId,
          retryAfterMs: wait,
        });
        metrics.record(label, {
          ok: false,
          code: err.code,
          message: err.message,
          status: 429,
          ms: Date.now() - startedAt,
          traceId,
        });
        throw err;
      }

      if (status >= 500) {
        const err = mk(CODES.UPSTREAM_5XX, `Steam 服务异常（HTTP ${status}）`, {
          status,
          retryable: true,
          traceId,
        });
        lastErr = err;
        if (attempt < maxAttempts) {
          await sleep(backoffMs(attempt));
          continue;
        }
        circuit.failure(circuitKey, err);
        metrics.record(label, {
          ok: false,
          code: err.code,
          message: err.message,
          status,
          ms: Date.now() - startedAt,
          traceId,
        });
        throw err;
      }

      if (status === 401 || status === 403) {
        const err = mk(CODES.AUTH, '登录态已失效，请重新登录', { status, traceId });
        metrics.record(label, {
          ok: false,
          code: err.code,
          message: err.message,
          status,
          ms: Date.now() - startedAt,
          traceId,
        });
        throw err;
      }

      circuit.success(circuitKey);
      const ms = Date.now() - startedAt;
      debugLog({ traceId, label, status, ms, attempt });
      metrics.record(label, {
        ok: !status || (status >= 200 && status < 400),
        status,
        ms,
        traceId,
      });
      return res;
    } catch (raw) {
      const err = raw && raw.code && /^E_/.test(String(raw.code)) ? raw : classify(raw);
      // 429 / 401 已经在上面的分支记录过，直接抛，不再重试
      if (err.code === CODES.RATE_LIMIT || err.code === CODES.AUTH || err.code === CODES.CIRCUIT) {
        throw err;
      }
      lastErr = err;
      if (attempt < maxAttempts && isRetryable(err)) {
        await sleep(backoffMs(attempt));
        continue;
      }
      circuit.failure(circuitKey, err);
      const ms = Date.now() - startedAt;
      debugLog({ traceId, label, status: err.status, ms, attempt, code: err.code, error: err.message });
      metrics.record(label, {
        ok: false,
        code: err.code,
        message: err.message,
        status: err.status,
        ms,
        traceId,
      });
      throw err;
    }
  }

  // 理论上走不到这里；保底抛最后一次错误
  throw lastErr || mk(CODES.UNKNOWN, '请求失败');
}

/** 需要登录态的社区 GET；默认走 community 限速桶，默认重试 1 次 */
function communityGet(url, opts = {}) {
  return execute(opts.label || 'community.get', {
    limit: opts.limit === null ? null : opts.limit || 'community',
    priority: opts.priority,
    retries: opts.retries ?? 1,
    circuitKey: opts.circuitKey,
    traceId: opts.traceId,
    retryAfterMs: opts.retryAfterMs,
  }, async (attempt, traceId) => {
    return bridge.request(url, {
      steamId: opts.steamId,
      role: opts.role,
      method: opts.method || 'GET',
      headers: opts.headers,
      body: opts.body,
      timeoutMs: opts.timeoutMs,
      deadlineMs: opts.deadlineMs,
      traceId,
    });
  });
}

/** 社区写接口（sellitem / removelisting / mobileconf）；永不自动重试 */
function communityForm(url, fields, opts = {}) {
  return execute(opts.label || 'community.post', {
    limit: opts.limit === null ? null : opts.limit || 'community',
    priority: opts.priority,
    retries: 0,
    circuitKey: opts.circuitKey,
    traceId: opts.traceId,
    retryAfterMs: opts.retryAfterMs,
  }, async (attempt, traceId) => {
    return bridge.postForm(url, fields, {
      steamId: opts.steamId,
      headers: opts.headers,
      timeoutMs: opts.timeoutMs,
      traceId,
    });
  });
}

/**
 * 公开接口 / 商店域请求。
 * opts.session !== false 时带账号分区，代理设置才会生效。
 */
function publicFetch(url, opts = {}) {
  const method = String(opts.method || 'GET').toUpperCase();
  const retries = opts.retries ?? (method === 'GET' ? DEFAULT_RETRIES : 0);
  return execute(opts.label || 'public.fetch', {
    limit: opts.limit || null,
    priority: opts.priority,
    retries,
    circuitKey: opts.circuitKey,
    traceId: opts.traceId,
    retryAfterMs: opts.retryAfterMs,
  }, async (attempt, traceId) => {
    const timeoutMs = Number(opts.timeoutMs) || DEFAULT_TIMEOUT_MS;
    const init = {
      method,
      headers: opts.headers || {},
      redirect: opts.redirect || 'follow',
      signal: AbortSignal.timeout(timeoutMs),
    };
    if (opts.body !== undefined && opts.body !== null) init.body = opts.body;
    try {
      return await steamFetch(url, init, {
        steamId: opts.steamId,
        session: opts.session !== false,
      });
    } catch (err) {
      // Chromium 传输层失败（超时 / 连接重置 / 代理缓存失效）时，公开 GET 再直连试一次
      if (!directFallbackAllowed(url, method, opts)) throw err;
      try {
        const res = await nodeDirectFetch(url, init, timeoutMs);
        debugLog({ traceId, label: opts.label || 'public.fetch', via: 'node-direct', status: res.status });
        return res;
      } catch (directErr) {
        // 仍然抛 Chromium 的原始错误：它带代理端点等上下文，用户更容易定位；
        // 直连失败原因只留给调试日志和排查属性。
        debugLog({
          traceId,
          label: opts.label || 'public.fetch',
          via: 'node-direct',
          error: (directErr && directErr.message) || String(directErr),
        });
        if (err && typeof err === 'object') err.directError = directErr;
        throw err;
      }
    }
  });
}

/**
 * 用指定账号的分区直接发请求（Chromium 自动带 Cookie，不需要手拼 Cookie 头）。
 * 主要给体检用：每个账号用自己的分区，结论才不会互相污染。
 */
function accountFetch(steamId, url, opts = {}) {
  return publicFetch(url, {
    ...opts,
    steamId,
    label: opts.label || 'account.fetch',
  });
}

module.exports = {
  communityGet,
  communityForm,
  publicFetch,
  accountFetch,
  steamFetch,
  partitionSession,
  execute,
  retryAfterMs,
  DEFAULT_TIMEOUT_MS,
};
