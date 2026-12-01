'use strict';

/**
 * 统一出站入口（阶段二·第二批）
 *
 * 两种传输：
 *   - communityGet / communityForm：需要登录态的 Steam 社区接口，走 steamBridge
 *     的隐藏窗口（Origin / Referer / Sec-Fetch 由 Chromium 原生带上）；
 *   - publicFetch：公开接口 / 商店域，走 Electron 的 net.fetch（Chromium 网络栈），
 *     这样设置页里的 loginProxy 才会生效；Node 的全局 fetch 不走分区代理。
 *
 * 客户端统一做三件事：
 *   1. 可选的全局令牌桶等待（limit: 'price' / 'orderbook' / 'history'）；
 *   2. 指标记录（label 决定统计维度）；
 *   3. 错误归类（net/errors）：桥接错误原样保留，直连异常归类成 E_NET / E_NET_TIMEOUT。
 */

const electron = require('electron');
const bridge = require('../steamBridge');
const session = require('../session');
const limiter = require('./limiter');
const metrics = require('./metrics');
const { classify } = require('./errors');

const DEFAULT_TIMEOUT_MS = 20000;

/** persist:steam 分区；net.fetch 带上它才会走登录窗口配置的代理 */
function partitionSession() {
  try {
    if (electron.session && typeof electron.session.fromPartition === 'function') {
      return electron.session.fromPartition(session.LOGIN_PARTITION);
    }
  } catch {
    /* ignore */
  }
  return null;
}

function steamFetch(url, init, useSession) {
  if (electron.net && typeof electron.net.fetch === 'function') {
    const ses = useSession ? partitionSession() : null;
    return electron.net.fetch(url, ses ? { ...init, session: ses } : init);
  }
  // 极老的 Electron 没有 net.fetch，退回 Node 的 fetch（不走分区代理）
  return fetch(url, init);
}

async function track(label, fn) {
  const startedAt = Date.now();
  try {
    const res = await fn();
    const status = res && typeof res.status === 'number' ? res.status : 0;
    metrics.record(label, {
      ok: !status || (status >= 200 && status < 400),
      status,
      ms: Date.now() - startedAt,
    });
    return res;
  } catch (err) {
    const e = classify(err);
    metrics.record(label, {
      ok: false,
      code: e.code,
      message: e.message,
      status: e.status,
      ms: Date.now() - startedAt,
    });
    throw e;
  }
}

/** 需要登录态的社区 GET；桥接层已经对 GET 做了一次通道重试 */
function communityGet(url, opts = {}) {
  return track(opts.label || 'community.get', async () => {
    if (opts.limit) await limiter.acquire(opts.limit, opts.priority);
    const res = await bridge.request(url, {
      method: opts.method || 'GET',
      headers: opts.headers,
      body: opts.body,
      timeoutMs: opts.timeoutMs,
      deadlineMs: opts.deadlineMs,
    });
    if (res && res.status === 429 && opts.limit) {
      limiter.penalize(opts.limit, opts.retryAfterMs);
    }
    return res;
  });
}

/** 社区写接口（sellitem / removelisting / mobileconf）；不做自动重试 */
function communityForm(url, fields, opts = {}) {
  return track(opts.label || 'community.post', async () => {
    if (opts.limit) await limiter.acquire(opts.limit, opts.priority);
    const res = await bridge.postForm(url, fields, {
      headers: opts.headers,
      timeoutMs: opts.timeoutMs,
    });
    if (res && res.status === 429 && opts.limit) {
      limiter.penalize(opts.limit, opts.retryAfterMs);
    }
    return res;
  });
}

/**
 * 公开接口 / 商店域请求。
 * opts.session !== false 时带 persist:steam 分区，代理设置才会生效。
 */
function publicFetch(url, opts = {}) {
  return track(opts.label || 'public.fetch', async () => {
    if (opts.limit) await limiter.acquire(opts.limit, opts.priority);
    const timeoutMs = Number(opts.timeoutMs) || DEFAULT_TIMEOUT_MS;
    const init = {
      method: opts.method || 'GET',
      headers: opts.headers || {},
      redirect: opts.redirect || 'follow',
      signal: AbortSignal.timeout(timeoutMs),
    };
    if (opts.body !== undefined && opts.body !== null) init.body = opts.body;
    const res = await steamFetch(url, init, opts.session !== false);
    if (res && res.status === 429 && opts.limit) {
      limiter.penalize(opts.limit, opts.retryAfterMs);
    }
    return res;
  });
}

module.exports = {
  communityGet,
  communityForm,
  publicFetch,
  steamFetch,
  partitionSession,
  DEFAULT_TIMEOUT_MS,
};
