'use strict';

/**
 * 备用接口注册表
 *
 * 同一个能力（查价、订单簿）准备多个数据源：
 *   1. 主接口失败 / 429 / 返回空时，按健康顺序依次尝试备用接口；
 *   2. 每个来源独立记录冷却，连续失败后暂时跳过，避免每次都先撞同一个坏接口；
 *   3. 解析结果统一成 market.js 需要的字段，调用方不用关心来源差异。
 *
 * 已接入的备用来源（均为 Steam 官方公开接口，不需要额外 API Key）：
 *   查价：
 *     - /market/search/render/     搜索结果里的 sell_price（最稳定）
 *     - /market/listings/.../render 挂单页片段里的最低价
 *     - /market/itemordershistogram 订单簿直方图里的最低在售价
 *   订单簿：
 *     - /market/itemordershistogram 买卖盘最低价与挂单数
 *
 * itemordershistogram 需要 item_nameid，来源于挂单页 HTML 里的
 * Market_LoadOrderSpread( <id> )，所以这一路会多一次页面请求。
 */

const client = require('./client');
const metrics = require('./metrics');
const { mk } = require('./errors');

const SOURCE_COOLDOWN_MS = 5 * 60 * 1000;
const SOURCE_FAIL_THRESHOLD = 2;

const health = new Map(); // sourceId -> { fails, until, lastError, lastOkAt }

function healthOf(id) {
  let h = health.get(id);
  if (!h) {
    h = { fails: 0, until: 0, lastError: '', lastOkAt: 0 };
    health.set(id, h);
  }
  return h;
}

function available(id, now = Date.now()) {
  return healthOf(id).until <= now;
}

function markOk(id) {
  const h = healthOf(id);
  h.fails = 0;
  h.until = 0;
  h.lastError = '';
  h.lastOkAt = Date.now();
}

function markFail(id, err) {
  const h = healthOf(id);
  h.fails += 1;
  h.lastError = (err && err.message) || String(err || '');
  if (h.fails >= SOURCE_FAIL_THRESHOLD) {
    h.until = Date.now() + SOURCE_COOLDOWN_MS;
    h.fails = 0;
  }
}

function snapshot() {
  const now = Date.now();
  const out = {};
  for (const [id, h] of health) {
    out[id] = {
      available: h.until <= now,
      cooldownMs: Math.max(0, h.until - now),
      lastError: h.lastError,
      lastOkAt: h.lastOkAt,
    };
  }
  return out;
}

/* --------------------------------- 解析 ---------------------------------- */

function parseNumber(text) {
  const cleaned = String(text == null ? '' : text).replace(/[^\d.,]/g, '').replace(/,/g, '');
  const n = parseFloat(cleaned);
  return Number.isFinite(n) ? n : null;
}

/** 搜索结果：sell_price 是最低价（单位：分） */
function lowestFromSearch(json, hashName) {
  const results = Array.isArray(json && json.results) ? json.results : [];
  if (!results.length) return null;
  const exact = results.find((r) => String(r.hash_name || '') === String(hashName));
  const row = exact || results[0];
  if (!row) return null;
  const cents = Number(row.sell_price);
  const lowest = Number.isFinite(cents) && cents > 0 ? cents / 100 : parseNumber(row.sell_price_text);
  if (lowest === null) return null;
  return {
    lowest,
    lowestText: row.sell_price_text || `¥ ${lowest.toFixed(2)}`,
    sellListings: Number(row.sell_listings) || 0,
    appId: Number(row.asset_description && row.asset_description.appid) || null,
  };
}

/** 挂单页 render 片段：从 HTML 里取所有 market_listing_price，取最小值 */
function lowestFromRender(json) {
  const html = String((json && json.results_html) || '');
  if (!html) return null;
  const re = /market_listing_price[^>]*>\s*([^<]+)</gi;
  let best = null;
  let bestText = '';
  let m;
  while ((m = re.exec(html))) {
    const n = parseNumber(m[1]);
    if (n !== null && (best === null || n < best)) {
      best = n;
      bestText = m[1].trim();
    }
  }
  if (best === null) return null;
  return { lowest: best, lowestText: bestText || `¥ ${best.toFixed(2)}` };
}

/** 挂单页 HTML 里的 Market_LoadOrderSpread( <item_nameid> ) */
function itemNameIdOf(html) {
  const m = String(html || '').match(/Market_LoadOrderSpread\(\s*(\d+)\s*\)/);
  return m ? m[1] : '';
}

/** 订单簿直方图：价格单位是分（字符串） */
function parseHistogram(json) {
  if (!json || !json.success) return null;
  const sellCents = Number(json.lowest_sell_order);
  const buyCents = Number(json.highest_buy_order);
  const sell = Number.isFinite(sellCents) && sellCents > 0 ? sellCents / 100 : 0;
  const buy = Number.isFinite(buyCents) && buyCents > 0 ? buyCents / 100 : 0;
  if (!sell && !buy) return null;
  return {
    sell,
    buy,
    sellCount: Array.isArray(json.sell_order_graph) ? json.sell_order_graph.length : 0,
    buyCount: Array.isArray(json.buy_order_graph) ? json.buy_order_graph.length : 0,
    sellText: json.sell_order_summary || '',
    buyText: json.buy_order_summary || '',
  };
}

/* -------------------------------- 各数据源 -------------------------------- */

async function searchRender({ appId, hashName }, opts = {}) {
  const url = new URL('https://steamcommunity.com/market/search/render/');
  url.searchParams.set('query', hashName);
  url.searchParams.set('start', '0');
  url.searchParams.set('count', '10');
  url.searchParams.set('search_descriptions', '0');
  url.searchParams.set('sort_column', 'popular');
  url.searchParams.set('sort_dir', 'desc');
  url.searchParams.set('appid', String(appId));
  url.searchParams.set('norender', '1');

  const res = await client.publicFetch(url.toString(), {
    label: 'market.price.search',
    limit: 'price',
    priority: opts.priority || 'background',
    retries: 0,
    timeoutMs: 10000,
    headers: {
      Accept: 'application/json, text/plain, */*',
      'Accept-Language': 'zh-CN,zh;q=0.9',
      Referer: `https://steamcommunity.com/market/search?appid=${appId}`,
    },
  });
  if (!res.ok) throw mk('E_HTTP', `搜索接口返回 ${res.status}`, { status: res.status });
  const json = await res.json();
  const row = lowestFromSearch(json, hashName);
  if (!row) throw mk('E_NO_DATA', '搜索结果里没有该物品');
  return { ...row, source: 'search' };
}

async function listingsRender({ appId, hashName }, opts = {}) {
  const url = new URL(
    `https://steamcommunity.com/market/listings/${Number(appId)}/${encodeURIComponent(hashName)}/render/`
  );
  url.searchParams.set('query', '');
  url.searchParams.set('start', '0');
  url.searchParams.set('count', '1');
  url.searchParams.set('country', 'CN');
  url.searchParams.set('language', 'schinese');
  url.searchParams.set('currency', '23');
  url.searchParams.set('norender', '1');

  const res = await client.publicFetch(url.toString(), {
    label: 'market.price.render',
    limit: 'price',
    priority: opts.priority || 'background',
    retries: 0,
    timeoutMs: 12000,
    headers: {
      Accept: 'application/json, text/plain, */*',
      'Accept-Language': 'zh-CN,zh;q=0.9',
      Referer: `https://steamcommunity.com/market/listings/${Number(appId)}/${encodeURIComponent(hashName)}`,
    },
  });
  if (!res.ok) throw mk('E_HTTP', `挂单片段返回 ${res.status}`, { status: res.status });
  const json = await res.json();
  const row = lowestFromRender(json);
  if (!row) throw mk('E_NO_DATA', '挂单片段里没有价格');
  return { ...row, source: 'render' };
}

async function histogram({ appId, hashName }, opts = {}) {
  const pageUrl = `https://steamcommunity.com/market/listings/${Number(appId)}/${encodeURIComponent(hashName)}`;
  const page = await client.publicFetch(pageUrl, {
    label: 'market.price.listingPage',
    limit: 'price',
    priority: opts.priority || 'background',
    retries: 0,
    timeoutMs: 15000,
    headers: {
      Accept: 'text/html,application/xhtml+xml',
      'Accept-Language': 'zh-CN,zh;q=0.9',
    },
  });
  if (!page.ok) throw mk('E_HTTP', `挂单页返回 ${page.status}`, { status: page.status });
  const html = await page.text();
  const nameId = itemNameIdOf(html);
  if (!nameId) throw mk('E_NO_DATA', '挂单页里没有 item_nameid');

  const url = new URL('https://steamcommunity.com/market/itemordershistogram');
  url.searchParams.set('country', 'CN');
  url.searchParams.set('language', 'schinese');
  url.searchParams.set('currency', '23');
  url.searchParams.set('item_nameid', nameId);
  url.searchParams.set('two_factor', '0');

  const res = await client.publicFetch(url.toString(), {
    label: 'market.price.histogram',
    limit: 'orderbook',
    priority: opts.priority || 'background',
    retries: 0,
    timeoutMs: 10000,
    headers: {
      Accept: 'application/json, text/plain, */*',
      Referer: pageUrl,
    },
  });
  if (!res.ok) throw mk('E_HTTP', `订单簿直方图返回 ${res.status}`, { status: res.status });
  const json = await res.json();
  const row = parseHistogram(json);
  if (!row || !row.sell) throw mk('E_NO_DATA', '订单簿直方图里没有在售价');
  return {
    lowest: row.sell,
    lowestText: row.sellText || `¥ ${row.sell.toFixed(2)}`,
    buy: row.buy,
    sell: row.sell,
    sellCount: row.sellCount,
    buyCount: row.buyCount,
    itemNameId: nameId,
    source: 'histogram',
  };
}

const PRICE_SOURCES = [
  { id: 'search', run: searchRender },
  { id: 'render', run: listingsRender },
  { id: 'histogram', run: histogram },
];

/**
 * 依次尝试备用查价来源。
 * @returns {Promise<null|{lowest:number, lowestText:string, source:string}>}
 */
async function quoteFallbacks(params) {
  const errors = [];
  for (const src of PRICE_SOURCES) {
    if (!available(src.id)) continue;
    const startedAt = Date.now();
    try {
      const out = await src.run(params);
      markOk(src.id);
      metrics.record(`market.price.${src.id}`, {
        ok: true,
        ms: Date.now() - startedAt,
      });
      return out;
    } catch (err) {
      errors.push({ source: src.id, error: err && err.message });
      markFail(src.id, err);
      metrics.record(`market.price.${src.id}`, {
        ok: false,
        code: (err && err.code) || 'E_UNKNOWN',
        message: err && err.message,
        ms: Date.now() - startedAt,
      });
      // 限流时继续换来源没有意义，交给上层统一处理
      if (err && err.code === 'E_RATE_LIMIT') break;
    }
  }
  return null;
}

/** 订单簿备用来源：itemordershistogram */
async function orderbookFallback(params, opts = {}) {
  if (!available('histogram')) return null;
  const startedAt = Date.now();
  try {
    const out = await histogram(params, opts);
    markOk('histogram');
    metrics.record('market.orderbook.histogram', { ok: true, ms: Date.now() - startedAt });
    return {
      appId: Number(params.appId),
      marketHashName: params.hashName,
      currency: 23,
      buy: out.buy,
      buyCount: out.buyCount,
      sell: out.sell,
      sellCount: out.sellCount,
      source: 'histogram',
      at: Date.now(),
    };
  } catch (err) {
    markFail('histogram', err);
    metrics.record('market.orderbook.histogram', {
      ok: false,
      code: (err && err.code) || 'E_UNKNOWN',
      message: err && err.message,
      ms: Date.now() - startedAt,
    });
    return null;
  }
}

module.exports = {
  quoteFallbacks,
  orderbookFallback,
  snapshot,
  // 解析函数导出给单测
  lowestFromSearch,
  lowestFromRender,
  itemNameIdOf,
  parseHistogram,
};
