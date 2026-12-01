'use strict';

/**
 * 一键接口自检（设置 → 接口健康）
 *
 * 逐项发一条真实请求，用来区分「软件坏了」和「网络 / 代理 / 登录态坏了」：
 *   1. 公开查价：验证代理、DNS、Chromium 网络栈是否通；
 *   2. 市场搜索：验证市场读接口与备用数据源可用；
 *   3. 社区 /my/：验证该账号的登录态；
 *   4. 我的挂单：验证上架/下架依赖的挂单接口；
 *   5. 历史行情：验证需要登录的历史价格接口。
 *
 * 结果只包含状态与耗时，不包含任何 Cookie 或凭证。
 */

const client = require('./client');
const bridge = require('../steamBridge');

const PRICE_HASH = 'AK-47 | Redline (Field-Tested)';
const PRICE_URL = (() => {
  const url = new URL('https://steamcommunity.com/market/priceoverview/');
  url.searchParams.set('appid', '730');
  url.searchParams.set('currency', '23');
  url.searchParams.set('market_hash_name', PRICE_HASH);
  return url.toString();
})();

const SEARCH_URL = (() => {
  const url = new URL('https://steamcommunity.com/market/search/render/');
  url.searchParams.set('query', PRICE_HASH);
  url.searchParams.set('start', '0');
  url.searchParams.set('count', '5');
  url.searchParams.set('search_descriptions', '0');
  url.searchParams.set('sort_column', 'popular');
  url.searchParams.set('sort_dir', 'desc');
  url.searchParams.set('appid', '730');
  url.searchParams.set('norender', '1');
  return url.toString();
})();

const HISTORY_URL = (() => {
  const url = new URL('https://steamcommunity.com/market/pricehistory/');
  url.searchParams.set('appid', '730');
  url.searchParams.set('market_hash_name', PRICE_HASH);
  url.searchParams.set('currency', '23');
  url.searchParams.set('language', 'schinese');
  return url.toString();
})();

const LISTINGS_URL =
  'https://steamcommunity.com/market/mylistings/render/?query=&start=0&count=1&norender=1&cc=CN&l=schinese';

async function checkOne(name, fn) {
  const started = Date.now();
  try {
    const out = await fn();
    return {
      name,
      ok: !!out.ok,
      status: out.status,
      ms: Date.now() - started,
      message: out.message,
    };
  } catch (err) {
    return {
      name,
      ok: false,
      ms: Date.now() - started,
      message: (err && err.message) || '请求失败',
      code: (err && err.code) || undefined,
    };
  }
}

async function run(steamId) {
  const rows = [];

  rows.push(
    await checkOne('公开查价', async () => {
      const res = await client.publicFetch(PRICE_URL, {
        label: 'probe.price',
        limit: 'price',
        priority: 'interactive',
        retries: 0,
        timeoutMs: 12000,
        headers: { Accept: 'application/json, text/plain, */*' },
      });
      let json = null;
      try {
        json = await res.json();
      } catch { /* 非 JSON 也能从状态码判断 */ }
      const price = json && (json.lowest_price || json.median_price);
      return {
        ok: res.ok && !!price,
        status: res.status,
        message: price ? `最低 ${price}` : res.status === 429 ? '被限流（429）' : `HTTP ${res.status}`,
      };
    })
  );

  rows.push(
    await checkOne('市场搜索', async () => {
      const res = await client.publicFetch(SEARCH_URL, {
        label: 'probe.search',
        limit: 'community',
        priority: 'interactive',
        retries: 0,
        timeoutMs: 12000,
        headers: { Accept: 'application/json, text/plain, */*' },
      });
      let json = null;
      try {
        json = await res.json();
      } catch { /* ignore */ }
      const n = json && Array.isArray(json.results) ? json.results.length : 0;
      return {
        ok: res.ok && json && json.success === true,
        status: res.status,
        message: n ? `返回 ${n} 条结果` : res.status === 429 ? '被限流（429）' : '没有返回结果',
      };
    })
  );

  rows.push(
    await checkOne('社区登录态', async () => {
      const res = await client.communityGet('https://steamcommunity.com/my/', {
        label: 'probe.session',
        steamId,
        role: 'read',
        priority: 'interactive',
        retries: 0,
        timeoutMs: 12000,
        headers: { Accept: 'text/html,application/xhtml+xml' },
      });
      const login = bridge.looksLikeLogin(res);
      return {
        ok: res.ok && !login,
        status: res.status,
        message: login ? '被跳回登录页，需要重新登录' : '会话可用',
      };
    })
  );

  rows.push(
    await checkOne('我的挂单', async () => {
      const res = await client.communityGet(LISTINGS_URL, {
        label: 'probe.listings',
        steamId,
        role: 'read',
        priority: 'interactive',
        retries: 0,
        timeoutMs: 12000,
        headers: { Accept: 'application/json, text/plain, */*' },
      });
      let json = null;
      try {
        json = await res.json();
      } catch { /* ignore */ }
      return {
        ok: res.ok && !!json && json.success !== false,
        status: res.status,
        message: json && json.success !== false ? '挂单接口可用' : '返回异常，可能需要重新登录',
      };
    })
  );

  rows.push(
    await checkOne('历史行情', async () => {
      const res = await client.communityGet(HISTORY_URL, {
        label: 'probe.history',
        steamId,
        role: 'read',
        limit: 'history',
        priority: 'interactive',
        retries: 0,
        timeoutMs: 15000,
        headers: { Accept: 'application/json, text/plain, */*' },
      });
      let json = null;
      try {
        json = await res.json();
      } catch { /* ignore */ }
      return {
        ok: res.ok && !!json && json.success === true,
        status: res.status,
        message:
          json && json.success === true
            ? `返回 ${Array.isArray(json.prices) ? json.prices.length : 0} 条记录`
            : '需要登录态或该物品暂无成交记录',
      };
    })
  );

  return { at: Date.now(), rows };
}

module.exports = { run };
