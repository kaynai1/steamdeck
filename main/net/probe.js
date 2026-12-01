'use strict';

/**
 * 一键接口自检（设置 → 接口健康）
 *
 * 只发两条真实请求，用来区分「软件坏了」和「网络/登录态坏了」：
 *   1. 公开查价：验证代理、DNS、Chromium 网络栈是否通；
 *   2. 社区 /my/：验证该账号的登录态是否仍然有效。
 *
 * 结果只包含状态与耗时，不包含任何 Cookie 或凭证。
 */

const client = require('./client');
const bridge = require('../steamBridge');

const PRICE_URL = (() => {
  const url = new URL('https://steamcommunity.com/market/priceoverview/');
  url.searchParams.set('appid', '730');
  url.searchParams.set('currency', '23');
  url.searchParams.set('market_hash_name', 'AK-47 | Redline (Field-Tested)');
  return url.toString();
})();

async function run(steamId) {
  const rows = [];

  const started = Date.now();
  try {
    const res = await client.publicFetch(PRICE_URL, {
      label: 'probe.price',
      priority: 'interactive',
      timeoutMs: 12000,
      headers: { Accept: 'application/json, text/plain, */*' },
    });
    let json = null;
    try {
      json = await res.json();
    } catch {
      /* 非 JSON 也能从状态码判断 */
    }
    const price = json && (json.lowest_price || json.median_price);
    rows.push({
      name: '公开查价',
      ok: res.ok && !!price,
      status: res.status,
      ms: Date.now() - started,
      message: price ? `最低 ${price}` : res.status === 429 ? '被限流（429）' : `HTTP ${res.status}`,
    });
  } catch (err) {
    rows.push({
      name: '公开查价',
      ok: false,
      ms: Date.now() - started,
      message: (err && err.message) || '请求失败',
    });
  }

  const started2 = Date.now();
  try {
    const res = await client.communityGet('https://steamcommunity.com/my/', {
      label: 'probe.session',
      steamId,
      priority: 'interactive',
      timeoutMs: 12000,
      headers: { Accept: 'text/html,application/xhtml+xml' },
    });
    const login = bridge.looksLikeLogin(res);
    rows.push({
      name: '社区登录态',
      ok: res.ok && !login,
      status: res.status,
      ms: Date.now() - started2,
      message: login ? '被跳回登录页，需要重新登录' : '会话可用',
    });
  } catch (err) {
    rows.push({
      name: '社区登录态',
      ok: false,
      ms: Date.now() - started2,
      message: (err && err.message) || '请求失败',
    });
  }

  return { at: Date.now(), rows };
}

module.exports = { run };
