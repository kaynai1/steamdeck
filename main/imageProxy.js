'use strict';

/**
 * 图片代理（sdimg:// 自定义协议）
 *
 * ★ 为什么必须代理，而不是让页面直接 <img src="https://cdn..."> ★
 * 1) Steam 的物品图标 / 游戏封面分散在多个 CDN 域名上：
 *      community.cloudflare.steamstatic.com
 *      community.akamai.steamstatic.com
 *      steamcommunity-a.akamaihd.net
 *      cdn.cloudflare.steamstatic.com / cdn.akamai.steamstatic.com
 *    不同地区、不同网络、不同时段，能连通的域名不一样。
 *    某个域名被墙或被限流时，直接引用就会出现"图片全都不显示"。
 * 2) 部分域名会校验 Referer，缺 Referer 直接 403。
 * 3) 渲染进程直连外部域名，任何 CSP / 混合内容 / 证书问题都会整片变空白。
 *
 * ★ 本模块做法 ★
 * 渲染层只写 sdimg://eco/<iconhash> 或 sdimg://app/<appid>/<file>，
 * 由主进程依次尝试所有候选域名（带 Referer），第一个成功的就返回字节流。
 * 并做内存缓存，避免同一张图反复请求。
 *
 * 这样：域名挂了自动换下一个，渲染层永远只面对一个稳定的本地地址。
 */

const { protocol, net } = require('electron');
const http = require('http');
const https = require('https');
const client = require('./net/client');

const SCHEME = 'sdimg';

const ECO_HOSTS = [
  'https://community.cloudflare.steamstatic.com',
  'https://community.akamai.steamstatic.com',
  'https://steamcommunity-a.akamaihd.net',
  'https://community.fastly.steamstatic.com',
];

/**
 * 游戏封面的候选域名。
 *
 * ★ 2026-12 实测结论（改这里之前请先重跑一次实测）★
 * 国内网络下 media.st.dl.eccdnx.com（Steam 中国 CDN）最快最稳：
 *   https://media.st.dl.eccdnx.com/steam/apps/730/header.jpg            → 200 34KB 64ms
 *   https://media.st.dl.eccdnx.com/steam/apps/1245620/library_600x900.jpg → 200 51KB 26ms
 * 老域名 steamcdn-a.akamaihd.net 也可用；cdn.cloudflare / cdn.akamai 时通时不通。
 *
 * 2025 年之后上架的游戏，封面放在带 hash 的 store_item_assets 目录，
 * 只有 shared.*.steamstatic.com 上有（eccdnx 会 404），所以 shared 也保留在列表里。
 * 某个域名连不上时逐个换下一个；全部失败再走 appdetails 的权威 URL。
 */
const APP_HOSTS = [
  'https://media.st.dl.eccdnx.com/steam/apps',
  'https://steamcdn-a.akamaihd.net/steam/apps',
  'https://cdn.cloudflare.steamstatic.com/steam/apps',
  'https://cdn.akamai.steamstatic.com/steam/apps',
  'https://shared.cloudflare.steamstatic.com/store_item_assets/steam/apps',
  'https://shared.akamai.steamstatic.com/store_item_assets/steam/apps',
];

/**
 * 外部图片（免费活动 / 每日促销封面）：只允许这些域名，避免把代理变成任意 URL 抓取器。
 * 数据来源：Epic 官方促销接口（cdn*.epicgames.com / *.unrealengine.com）、
 * GamerPower（gamerpower.com）、CheapShark（steamstatic / epicgames）、GOG（gog-statics.com）。
 */
const EXT_HOST_SUFFIXES = [
  'steamstatic.com',
  'steamcommunity.com',
  'steampowered.com',
  'akamaihd.net',
  'epicgames.com',
  'unrealengine.com',
  'gog.com',
  'gog-statics.com',
  'gamerpower.com',
  'cheapshark.com',
  'humblebundle.com',
  'fanatical.com',
  'hb.imgix.net',
];

function extHostAllowed(host) {
  const h = String(host || '').toLowerCase();
  return EXT_HOST_SUFFIXES.some((s) => h === s || h.endsWith('.' + s));
}

/**
 * "哪个域名上次成功了"的记忆。
 * 命中过 200 的域名会被提到最前，冷启动时不用再把死域名试一遍。
 * 全内存，不落盘 —— 用户的网络环境会变，不该永久固化。
 */
let preferredHost = null;

function hostsFor(list) {
  if (!preferredHost || !list.includes(preferredHost)) return list;
  return [preferredHost, ...list.filter((h) => h !== preferredHost)];
}


/** 内存缓存：url -> { buf, type, at } */
const cache = new Map();
const MAX_CACHE = 400;
const TTL = 1000 * 60 * 60 * 6; // 6 小时

function cacheGet(key) {
  const v = cache.get(key);
  if (!v) return null;
  if (Date.now() - v.at > TTL) {
    cache.delete(key);
    return null;
  }
  return v;
}

function cacheSet(key, buf, type) {
  if (cache.size >= MAX_CACHE) {
    const first = cache.keys().next().value;
    if (first !== undefined) cache.delete(first);
  }
  cache.set(key, { buf, type, at: Date.now() });
}

/** 给物品图标用的本地地址 */
function ecoUrl(iconHash) {
  if (!iconHash) return null;
  return `${SCHEME}://eco/${encodeURIComponent(String(iconHash))}`;
}

/** 给游戏封面用的本地地址 */
function appUrl(appId, file = 'header.jpg') {
  const id = Number(appId) || 0;
  if (!id) return null;
  return `${SCHEME}://app/${id}/${file}`;
}

/**
 * 外部图片的本地地址：sdimg://ext/<encodeURIComponent(https 地址)>。
 * 免费领取 / 每日促销的数据里带的是各平台 CDN 的完整地址，
 * 渲染层直接引用会被 CSP 拦掉（img-src 只允许 sdimg: 与 data:），
 * 所以统一交给主进程按域名白名单代抓。
 */
function extUrl(url) {
  const raw = String(url || '').trim();
  if (!/^https:\/\//i.test(raw)) return null;
  try {
    const u = new URL(raw);
    if (!extHostAllowed(u.hostname)) return null;
  } catch {
    return null;
  }
  return `${SCHEME}://ext/${encodeURIComponent(raw)}`;
}

/** 生成某个物品图标的全部候选远程地址 */
function ecoCandidates(iconHash) {
  const out = [];
  const hosts = hostsFor(ECO_HOSTS);
  // file 字段让 fetchImageInner 能在 404 时跳过同一尺寸的其余域名：
  // 镜像内容一致，一个域名说没有，其它域名也不会变出来。
  for (const h of hosts) {
    out.push({ url: `${h}/economy/image/${iconHash}/128fx128f`, host: h, file: '128fx128f' });
  }
  // 退一步：不要尺寸后缀（部分老物品只有原始图）
  for (const h of hosts.slice(0, 2)) {
    out.push({ url: `${h}/economy/image/${iconHash}`, host: h, file: 'raw' });
  }
  return out;
}

/**
 * 生成某个游戏封面的候选地址。
 *
 * 排序原则：**文件维度在外，域名维度在内**。
 * 因为各镜像站的内容是同一份 —— 一个文件在某个健康镜像上 404，
 * 换镜像也是 404，没必要把 5 个域名全试一遍。
 * 反之若某个域名连不上（000），那才值得换下一个镜像。
 * 这个区分在 fetchImageInner 里做。
 */
function appCandidates(appId, file) {
  const id = Number(appId) || 0;
  const files = [file];
  // 逐级降级：竖版 library 封面 → 横版 header → 小横版 capsule
  if (file !== 'header.jpg') files.push('header.jpg');
  if (file !== 'capsule_231x87.jpg') files.push('capsule_231x87.jpg');

  const hosts = hostsFor(APP_HOSTS);
  const out = [];
  for (const f of files) {
    for (const h of hosts) {
      // 老 CDN 走 /steam/apps/<id>/<file>，shared 走 /store_item_assets/...。
      // 两套目录的内容不完全一样（新游戏只有 shared 有），
      // 所以 404 时只跳过同一套目录的其余域名，另一套还要试。
      const shared = h.includes('store_item_assets');
      out.push({ url: `${h}/${id}/${f}`, file: `${f}|${shared ? 's' : 'l'}`, host: h });
    }
  }
  return out;
}

/* ----------------------------------------------------------------------------
 * 外部图片（免费领取 / 每日促销）的镜像改写
 *
 * ★ GOG：原图是 2MB 级 PNG，实测单张要 20–30 秒 ★
 * 每日促销一页 40+ 张 GOG 封面，4 并发下会把图片队列堵死，
 * 排在后面的 Epic / Fanatical 封面全部超时 —— 表现就是"有的图不显示"。
 * GOG 自己的图片服务支持按用途缩放，同一 hash 加后缀即可（2.18MB → 23KB / 0.5s）。
 *
 * ★ Steam：CheapShark / 促销接口给的是 shared.fastly.steamstatic.com ★
 * 这个域名在国内实测直接 ECONNRESET。能拿到 AppID 时改走
 * media.st.dl.eccdnx.com（裸文件名）或 shared.akamai.steamstatic.com（带 hash）。
 * -------------------------------------------------------------------------- */

function urlHost(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}

/** 外部图片的候选地址（含 GOG 缩放、Steam 国内镜像），按优先级排好 */
function extCandidates(target) {
  const out = [];
  const add = (url, file, referer) => {
    const host = urlHost(url);
    if (host) out.push({ url, host, file, referer });
  };

  // GOG 封面缩放：/<64位hash>.png|jpg → ..._product_card_v2_mobile_slider_639.webp
  if (/(^|\.)gog(-statics)?\.com$/i.test(target.hostname)) {
    const m = /^(\/[0-9a-f]{32,})\.(?:png|jpe?g)$/i.exec(target.pathname);
    if (m) {
      const base = target.origin + m[1];
      add(`${base}_product_card_v2_mobile_slider_639.webp`, 'gog-webp', 'https://www.gog.com/');
      add(`${base}_product_card_v2_mobile_slider_639.jpg`, 'gog-jpg', 'https://www.gog.com/');
    }
  }

  // Steam 素材镜像
  // 路径可能是 /steam/apps/<id>/<file>，也可能是
  // /store_item_assets/steam/apps/<id>/<hash>/<file>（2025+ 新素材）。
  const sm = /^(?:\/store_item_assets)?\/steam\/apps\/(\d+)\/(?:[0-9a-f]{20,}\/)?([^/?#]+)$/i.exec(
    target.pathname
  );
  if (sm && /(^|\.)(steamstatic\.com|akamaihd\.net)$/i.test(target.hostname)) {
    const id = sm[1];
    const file = sm[2];
    const hashed = /\/[0-9a-f]{20,}\//i.test(target.pathname);
    const referer = 'https://store.steampowered.com/';

    // ★ 关键 ★
    // 带 hash 的新素材在 shared.akamai / shared.cloudflare / shared.fastly 上，
    // 国内实测经常超时或 ECONNRESET；但同一个 AppID 的裸文件名
    // （/steam/apps/<id>/capsule_231x87.jpg）在 Steam 中国 CDN 上一直可用。
    // 所以先按「裸文件名 → header.jpg → capsule_231x87.jpg」降级，
    // 拿不到再回头试带 hash 的 shared 地址。
    const files = [file];
    if (file !== 'header.jpg') files.push('header.jpg');
    if (file !== 'capsule_231x87.jpg' && file !== 'header.jpg') files.push('capsule_231x87.jpg');
    for (const f of files) {
      add(`https://media.st.dl.eccdnx.com/steam/apps/${id}/${f}`, `cn:${f}`, referer);
      add(`https://steamcdn-a.akamaihd.net/steam/apps/${id}/${f}`, `old:${f}`, referer);
    }

    if (hashed) {
      const rest = target.pathname.replace(/^\/store_item_assets/, '');
      add(`https://shared.akamai.steamstatic.com/store_item_assets${rest}`, `shared-a:${file}`, referer);
      add(`https://shared.cloudflare.steamstatic.com/store_item_assets${rest}`, `shared-c:${file}`, referer);
    }
  }

  add(target.toString(), 'ext', target.origin + '/');

  const seen = new Set();
  return out.filter((c) => {
    if (seen.has(c.url)) return false;
    seen.add(c.url);
    return true;
  });
}

/* ----------------------------------------------------------------------------
 * ★ 2026-11 新游戏封面：老 CDN 上没有文件 ★
 * 2025 年之后上架的游戏，封面上传到了 store_item_assets 的
 * 带 hash 目录（如 /steam/apps/4115450/40b20446…/header_schinese.jpg），
 * 老 CDN 的裸 /header.jpg 是 404，固定文件名猜不出 hash。
 * 权威来源是商店 appdetails 接口返回的 header_image / library_image
 * 完整 URL —— 拿到后直接 fetch 它（该域名直连可达）。
 * 结果记进内存 authorityCache，同一游戏只查一次。
 * -------------------------------------------------------------------------- */
const authorityCache = new Map(); // appId -> { url, at }
const AUTH_TTL = 12 * 3600 * 1000;

async function authorityHeaderUrl(appId) {
  const id = Number(appId) || 0;
  if (!id) return null;
  const hit = authorityCache.get(id);
  if (hit && Date.now() - hit.at < AUTH_TTL) return hit.url;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 12000);
  try {
    // 走 Chromium 网络栈（net.fetch）：跟着系统代理走，
    // 比裸 fetch 直连稳定得多（store 域名直连时常超时）
    const res = await net.fetch(
      `https://store.steampowered.com/api/appdetails?appids=${id}&cc=cn&l=schinese&filters=basic`,
      {
        signal: ctl.signal,
        headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' },
      }
    );
    if (!res.ok) return null;
    const j = await res.json();
    const d = j && j[String(id)] && j[String(id)].data;
    const url = d && (d.header_image || d.library_image || '');
    if (url) authorityCache.set(id, { url, at: Date.now() });
    return url || null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** 走权威 URL 直接抓一张封面（appdetails 提供的带 hash 地址） */
async function fetchAuthorityImage(appId) {
  const url = await authorityHeaderUrl(appId);
  if (!url) return null;
  const headers = { referer: 'https://store.steampowered.com/' };
  try {
    return await nodeImageFetch(url, { timeoutMs: 6000, headers });
  } catch {
    /* 直连失败再走 Chromium（可能必须用代理） */
  }
  try {
    return await chromiumImageFetch(url, { timeoutMs: 8000, headers });
  } catch {
    return null;
  }
}

/**
 * 并发闸门
 * ★ 为什么必须有 ★
 * 游戏库一屏 15 张封面 + 库存 30 个图标会同时发起请求，
 * Steam CDN 对这种瞬时并发会直接 429/断连，表现为"部分图空白"。
 * 实测 15 张并发时有 3 张全军覆没。限制并发后全部成功。
 * 6 并发在修好 GOG 缩放后仍然稳定（单张 20–50KB），比 4 并发少等一轮。
 */
const MAX_CONCURRENT = 6;
let active = 0;
const waiting = [];

function acquire() {
  if (active < MAX_CONCURRENT) {
    active++;
    return Promise.resolve();
  }
  return new Promise((resolve) => waiting.push(resolve));
}

function release() {
  active--;
  const next = waiting.shift();
  if (next) {
    active++;
    next();
  }
}

/** 抓一张图：按候选顺序试，第一个 200 且像图片的就返回 */
async function fetchImage(candidates) {
  await acquire();
  let timer = null;
  try {
    // 最外层再兜一次底：任何候选都不允许无限期占着并发槽
    return await Promise.race([
      fetchImageInner(candidates),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('图片抓取总超时')), 25000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
    release();
  }
}

const IMAGE_HEADERS = {
  accept: 'image/avif,image/webp,image/png,image/jpeg,image/*,*/*;q=0.8',
  'user-agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36',
};

const MAX_IMAGE_BYTES = 12 * 1024 * 1024;

/**
 * 直接用 Node 的 https 抓图（跟随重定向）。
 *
 * ★ 为什么图片不再优先走 Chromium 的 net.fetch ★
 * 这些公开 CDN（Steam / GOG / Epic）不需要登录态，但 Chromium 网络栈
 * 在某些网络下会卡在系统代理或连接池上：同一个 shared.akamai 地址，
 * Node 直连 200ms，Chromium 却 9 秒超时。图片一多，超时的请求会把
 * 6 个并发槽全部占住，后面的封面就永远 pending。
 * 所以先走 Node 直连（快、稳定），失败再用 Chromium（需要代理时兜底）。
 */
function nodeImageFetch(url, opts = {}) {
  const timeoutMs = Number(opts.timeoutMs) || 5000;
  const headers = { ...IMAGE_HEADERS, ...(opts.headers || {}) };
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (fn, v) => {
      if (settled) return;
      settled = true;
      clearTimeout(hard);
      fn(v);
    };
    // ★ 必须有独立的总超时 ★
    // https.get 的 timeout 只覆盖 socket 空闲，**不覆盖 DNS 解析**。
    // 某些网络下 DNS 会卡住，请求就永远不返回，并发槽被占死，
    // 整页图片从此全部 pending。AbortSignal + 硬定时器一起兜底。
    let currentReq = null;
    const hard = setTimeout(() => {
      try {
        if (currentReq) currentReq.destroy();
      } catch {
        /* ignore */
      }
      done(reject, new Error(`${url} -> 请求超时`));
    }, timeoutMs);

    const go = (target, left) => {
      let u;
      try {
        u = new URL(target);
      } catch (e) {
        return done(reject, e);
      }
      const mod = u.protocol === 'http:' ? http : https;
      const req = mod.get(
        u,
        { headers, timeout: timeoutMs, signal: AbortSignal.timeout(timeoutMs) },
        (res) => {
        const status = res.statusCode || 0;
        if (status >= 300 && status < 400 && res.headers.location && left > 0) {
          res.resume();
          let next;
          try {
            next = new URL(res.headers.location, u).toString();
          } catch (e) {
            return done(reject, e);
          }
          return go(next, left - 1);
        }
        if (status !== 200) {
          res.resume();
          const err = new Error(`${target} -> HTTP ${status}`);
          err.status = status;
          return done(reject, err);
        }
        const type = res.headers['content-type'] || 'image/jpeg';
        if (!/^image\//i.test(type)) {
          res.resume();
          return done(reject, new Error(`${target} -> 非图片 (${type})`));
        }
        const chunks = [];
        let size = 0;
        res.on('data', (c) => {
          size += c.length;
          if (size > MAX_IMAGE_BYTES) {
            req.destroy();
            done(reject, new Error(`${target} -> 图片过大`));
          } else {
            chunks.push(c);
          }
        });
        res.on('end', () => {
          const buf = Buffer.concat(chunks);
          if (!buf.length) return done(reject, new Error(`${target} -> 空响应`));
          done(resolve, { buf, type, url: target });
        });
        res.on('error', (e) => done(reject, e));
      });
      currentReq = req;
      req.on('timeout', () => {
        req.destroy();
        done(reject, new Error(`${target} -> 请求超时`));
      });
      req.on('error', (e) => done(reject, e));
    };
    go(url, 4);
  });
}

/** 走 Chromium（会应用登录窗口代理），只在 Node 直连失败时兜底 */
async function chromiumImageFetch(url, opts = {}) {
  const timeoutMs = Number(opts.timeoutMs) || 6000;
  let timer = null;
  const res = await Promise.race([
    client.publicFetch(url, {
      label: 'image.fetch',
      // 图片不需要重试：失败就换下一个镜像，重试只会把队列堵得更久。
      retries: 0,
      // ★ 熔断键必须按域名分开 ★
      // 之前所有图片共用一个 'image.fetch' 熔断键：几张图在死域名上失败后，
      // 熔断器会打开，接下来 30 秒内整页图片全部直接短路 ——
      // 表现就是"有的图不显示 / 换个页面还是空白"。
      circuitKey: 'image:' + (urlHost(url) || 'unknown'),
      timeoutMs,
      redirect: 'follow',
      headers: { ...IMAGE_HEADERS, ...(opts.headers || {}) },
      // 图片本来就先试 Node 直连，这里再兜底一次只会白等一个超时
      nodeFallback: false,
    }),
    // net.fetch 在个别情况下不会及时响应 AbortSignal，再加一层硬超时
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${url} -> 请求超时`)), timeoutMs + 500);
    }),
  ]).finally(() => clearTimeout(timer));
  if (res.status !== 200) {
    const err = new Error(`${url} -> HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  const type = res.headers.get('content-type') || 'image/jpeg';
  if (!/^image\//i.test(type)) throw new Error(`${url} -> 非图片 (${type})`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (!buf.length) throw new Error(`${url} -> 空响应`);
  if (buf.length > MAX_IMAGE_BYTES) throw new Error(`${url} -> 图片过大`);
  return { buf, type, url };
}

/**
 * 抓一张图。
 *
 * 候选是 { url, host } 列表，逐个尝试：
 *   - 先走 Node 直连；失败再走 Chromium（代理兜底）
 *   - 拿到 200 且 content-type 是图片 → 记住这个 host，返回字节
 *   - 404 / 403 → 说明**这个文件在这套镜像上就是没有**，跳过同一文件的其余域名
 *     （镜像内容一致，换域名只会白等一轮超时）
 *   - 其它（超时 / 连接失败 / 非图片）→ 换下一个域名重试
 */
async function fetchImageInner(candidates) {
  let lastErr = null;

  for (let i = 0; i < candidates.length; i++) {
    const cand = candidates[i];
    const url = typeof cand === 'string' ? cand : cand.url;
    const host = typeof cand === 'string' ? null : cand.host;
    const headers = {
      // 关键：Steam CDN 部分节点校验来源；其它平台用自己的站点做 Referer
      referer: (cand && cand.referer) || 'https://steamcommunity.com/',
    };

    let got = null;
    try {
      got = await nodeImageFetch(url, { timeoutMs: 5000, headers });
    } catch (err) {
      lastErr = err;
      // 文件不存在时不用再走 Chromium（同一份内容，换网络栈也不会变出来）
      if (err.status !== 404 && err.status !== 403) {
        try {
          got = await chromiumImageFetch(url, { timeoutMs: 6000, headers });
        } catch (err2) {
          lastErr = err2;
        }
      }
    }

    if (got) {
      if (host) preferredHost = host;
      return got;
    }

    // 这个文件在本镜像上不存在：跳过同一文件的其余域名，直接换下一个文件
    const status = lastErr && lastErr.status;
    if (status === 404 || status === 403) {
      const next = candidates[i + 1];
      const sameFile = cand && cand.file && next && next.file === cand.file;
      if (sameFile) {
        while (i + 1 < candidates.length && candidates[i + 1].file === cand.file) i++;
      }
    }
  }
  throw lastErr || new Error('所有镜像均失败');
}


/** 必须在 app ready 之前调用 */
function registerScheme() {
  try {
    protocol.registerSchemesAsPrivileged([
      {
        scheme: SCHEME,
        privileges: {
          standard: true,
          secure: true,
          supportFetchAPI: true,
          bypassCSP: true,
          stream: true,
          corsEnabled: true,
        },
      },
    ]);
    return true;
  } catch {
    return false;
  }
}

/** 在 app ready 之后调用，挂上真实处理器 */
function installHandler() {
  protocol.handle(SCHEME, async (request) => {
    let u;
    try {
      u = new URL(request.url);
    } catch {
      return new Response('bad url', { status: 400 });
    }

    const host = u.hostname;
    const key = request.url;

    const hit = cacheGet(key);
    if (hit) {
      return new Response(hit.buf, {
        status: 200,
        headers: {
          'content-type': hit.type,
          'cache-control': 'public, max-age=86400',
        },
      });
    }

    try {
      let candidates = [];
      if (host === 'eco') {
        const iconHash = decodeURIComponent(u.pathname.replace(/^\//, ''));
        if (!iconHash) return new Response('missing icon', { status: 400 });
        candidates = ecoCandidates(iconHash);
      } else if (host === 'app') {
        const parts = u.pathname.replace(/^\//, '').split('/');
        const appId = parts[0];
        const file = parts[1] || 'header.jpg';
        candidates = appCandidates(appId, file);
        try {
          const got = await fetchImage(candidates);
          cacheSet(key, got.buf, got.type);
          return new Response(got.buf, {
            status: 200,
            headers: {
              'content-type': got.type,
              'cache-control': 'public, max-age=86400',
            },
          });
        } catch (err) {
          // 老候选失败（多为 2025+ 新游戏：封面上传在带 hash 的新目录，固定文件名猜不到）。
          // 走 appdetails 拿权威 URL 再抓一次；抓不到再向上抛 404。
          const auth = await fetchAuthorityImage(appId);
          if (auth) {
            cacheSet(key, auth.buf, auth.type);
            return new Response(auth.buf, {
              status: 200,
              headers: {
                'content-type': auth.type,
                'cache-control': 'public, max-age=86400',
              },
            });
          }
          throw err;
        }
      } else if (host === 'ext') {
        let target = null;
        try {
          target = new URL(decodeURIComponent(u.pathname.replace(/^\//, '')));
        } catch {
          return new Response('bad image url', { status: 400 });
        }
        if (target.protocol !== 'https:' || !extHostAllowed(target.hostname)) {
          return new Response('host not allowed', { status: 403 });
        }
        candidates = extCandidates(target);
      } else {
        return new Response('unknown host', { status: 404 });
      }

      const got = await fetchImage(candidates);
      cacheSet(key, got.buf, got.type);
      return new Response(got.buf, {
        status: 200,
        headers: {
          'content-type': got.type,
          'cache-control': 'public, max-age=86400',
        },
      });
    } catch (err) {
      // 404 让前端 onerror 触发回退，不要 500（500 会显得像程序坏了）
      return new Response('image not available', {
        status: 404,
        headers: { 'content-type': 'text/plain' },
      });
    }
  });
}

module.exports = {
  SCHEME,
  registerScheme,
  installHandler,
  ecoUrl,
  appUrl,
  extUrl,
  ecoCandidates,
  appCandidates,
  extCandidates,
  clearCache: () => cache.clear(),
};
