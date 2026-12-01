'use strict';

/**
 * 版本更新检查
 *
 * 不做静默自动安装：这个软件是用户从网盘/朋友手里拿到的安装包，
 * 没有代码签名，也没有固定的发布服务器，静默替换 exe 的风险大于收益。
 * 这里只做「读一个 JSON → 比较版本 → 提示下载」：
 *
 *   {
 *     "version": "2.6.42",
 *     "url": "https://example.com/SteamDesk-2.6.42-x64.exe",
 *     "notes": "本次更新内容…"
 *   }
 *
 * 默认更新源是本项目的 GitHub Releases（未发布 release 时检查会静默跳过）；
 * 在设置里填了自定义更新源则优先用自定义源。地址必须是 https
 * （本地调试允许 http://127.0.0.1）。
 */

const { app, shell, net, session } = require('electron');
const { EventEmitter } = require('events');
const crypto = require('crypto');
const store = require('./store');
const logger = require('./logger');
const notify = require('./notify');

const TIMEOUT_MS = 12000;
const REPO_SLUG = 'kaynai1/steamdeck';
const DEFAULT_UPDATE_URL = `https://api.github.com/repos/${REPO_SLUG}/releases/latest`;
/* 备用源：GitHub Releases 的 RSS feed（网页资产，不受 API 匿名限额 60次/小时限制）。
 * 限流场景：api.github.com 匿名额度按 IP 计——走 Clash 等共享节点时几百人分摊额度，
 * 403 几乎必然；此时直连重试（IP 换成本机出口）；仍 403/失败再走 atom（走代理可达，无限流）。 */
const ATOM_UPDATE_URL = `https://github.com/${REPO_SLUG}/releases.atom`;

/* ---------------- 安装包下载参数 ----------------
 * 国内直连 github.com / release-assets.githubusercontent.com 经常不通或只有几十 KB/s，
 * 所以下载前先并行探测「直连 + 若干 GitHub 加速镜像」的真实速度，选最快的那个；
 * 再按 HTTP Range 把文件切成 4 段并行下载（单连接被限速时并行能明显叠加带宽），
 * 每段失败可续传重试，全部下完再拼装并用 GitHub API 的 SHA-256 digest 校验。
 * 镜像只用于官方仓库资产；自定义更新源只用直连，避免把内网地址发给第三方。 */
const DOWNLOAD_CONNECTIONS = 4;
const MIN_CHUNK_BYTES = 2 * 1024 * 1024;
const PROBE_BYTES = 256 * 1024;
const PROBE_TIMEOUT_MS = 9000;
const IDLE_TIMEOUT_MS = 45 * 1000;
/** 连续多少轮「一个字节都没多下」就放弃；只要有进展就一直续传（另有总时限） */
const MAX_STALLED_ROUNDS = 8;
const DOWNLOAD_DEADLINE_MS = 45 * 60 * 1000;
/** 分片重试退避基数（测试里调小，避免等几秒） */
const RETRY_BASE_MS = Number(process.env.STEAMDESK_UPDATE_RETRY_BASE_MS) || 500;

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}
const MIRROR_PREFIXES = [
  'https://hk.gh-proxy.com/',
  'https://ghfast.top/',
  'https://gh-proxy.com/',
  'https://ghproxy.net/',
];

/**
 * 更新事件（main.js 负责转发到渲染进程）:
 *   - found        检查到可用新版本 { current, latest, url, notes, ... }
 *   - dl-progress  安装包下载进度 { got, total, percent }
 */
const events = new EventEmitter();
events.setMaxListeners(20);

let last = null;
/** 正在进行的下载（同一时间只允许一个） */
let downloadInFlight = null;
/** 当前下载状态：供弹窗重开时恢复「下载中 xx%」而不是又出现一个可点的按钮 */
const dlState = { running: false, progress: null };

function withTimeout(promise, ms, label) {
  let t = null;
  const timeout = new Promise((_, reject) => {
    t = setTimeout(
      () => reject(Object.assign(new Error(`${label}超时（网络或代理问题）`), { code: 'E_TIMEOUT' })),
      ms
    );
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(t));
}

/** 网络类错误的人话提示（GitHub 下载在很多网络下直连不通，指向代理设置） */
function netErrMsg(e) {
  const raw = (e && e.message) || String(e || '网络错误');
  if (/ERR_|timeout|timed out|aborted|fetch failed|network|reset/i.test(raw)) {
    return '连不上 GitHub（检查更新走 api.github.com，下载安装包走 github.com，部分网络直连不通）。请开启 Clash / v2rayN 等代理后重试；软件已自动探测本机代理，也可在「设置 → 登录窗口代理」手动填写。';
  }
  return raw;
}

/* ----------------------------------------------------------------------------
 * 更新专用网络栈：走 Electron net.fetch（Chromium 网络栈），
 * ① 配置了登录代理 → 走它；② 否则跟随系统代理（Clash 开系统代理即可用）；
 * ③ 系统代理也不通时自动探测本机常见端口，找到可用代理就启用并记住。
 * 为什么不用 Node 的 fetch：它不认 Windows 系统代理，也不认 session.setProxy。
 * -------------------------------------------------------------------------- */
let updaterSes = null;
let directSes = null;

async function getUpdaterSession(proxy) {
  if (!updaterSes) updaterSes = session.fromPartition('persist:steamdesk-updater');
  try {
    if (proxy) await updaterSes.setProxy({ mode: 'fixed_servers', proxyRules: proxy });
    else await updaterSes.setProxy({ mode: 'system' });
  } catch { /* setProxy 失败不阻塞请求 */ }
  return updaterSes;
}

/** 强制直连的会话（绕开系统代理：用于 API 被 403 限流时换本机出口 IP 重试） */
async function getDirectSession() {
  if (!directSes) directSes = session.fromPartition('persist:steamdesk-updater');
  try { await directSes.setProxy({ mode: 'direct' }); } catch { /* ignore */ }
  return directSes;
}

async function updaterFetch(url, opts = {}) {
  const ses = await getUpdaterSession(String(store.getSettings().loginProxy || '').trim());
  // ①/② 配置代理或跟随系统
  try {
    return await net.fetch(url, { ...opts, session: ses });
  } catch (e) {
    const configured = String(store.getSettings().loginProxy || '').trim();
    // ③ 自动探测本机代理：只在没配置代理时尝试，找到就启用并记住
    if (configured) throw new Error(netErrMsg(e));
    let det = null;
    try {
      det = await require('./proxyDetect').detectProxy();
    } catch { /* 探测失败按直连报错 */ }
    if (det && det.found) {
      try {
        const ses2 = await getUpdaterSession(det.proxy);
        const res = await net.fetch(url, { ...opts, session: ses2 });
        try {
          store.setSettings({ loginProxy: det.proxy });
        } catch { /* 记不住只影响下次 */ }
        logger.info('更新请求自动启用本机代理', { proxy: det.proxy });
        return res;
      } catch (e2) {
        throw new Error(netErrMsg(e2));
      }
    }
    throw new Error(netErrMsg(e));
  }
}

/** 直连版本 updaterFetch（不走任何代理；API 限流时换本机出口重试用） */
async function updaterFetchDirect(url, opts = {}) {
  const ses = await getDirectSession();
  return net.fetch(url, { ...opts, session: ses });
}

function norm(v) {
  return String(v || '')
    .trim()
    .replace(/^v/i, '')
    .split('-')[0];
}

/** 比较版本号：a > b 返回 1，相等 0，小于 -1 */
function compare(a, b) {
  const pa = norm(a).split('.').map((x) => Number(x) || 0);
  const pb = norm(b).split('.').map((x) => Number(x) || 0);
  const n = Math.max(pa.length, pb.length);
  for (let i = 0; i < n; i++) {
    const x = pa[i] || 0;
    const y = pb[i] || 0;
    if (x > y) return 1;
    if (x < y) return -1;
  }
  return 0;
}

function allowedUrl(url) {
  try {
    const u = new URL(String(url));
    if (u.protocol === 'https:') return true;
    return u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost');
  } catch {
    return false;
  }
}

/** 从 GitHub Releases API 响应里提取版本信息 */
function fromGitHubRelease(json) {
  if (!json || typeof json !== 'object') return null;
  const tag = String(json.tag_name || '').trim();
  if (!tag) return null;
  const assets = Array.isArray(json.assets) ? json.assets : [];
  /* 优先挑 x64 安装包，其次任意 exe/zip 资产 */
  const pick =
    assets.find((a) => /x64.*\.exe$/i.test(a.name || '')) ||
    assets.find((a) => /installer|setup/i.test(a.name || '') && /\.exe$/i.test(a.name || '')) ||
    assets.find((a) => /\.exe$/i.test(a.name || '')) ||
    assets.find((a) => /\.zip$/i.test(a.name || ''));
  return {
    version: norm(tag),
    url: pick ? String(pick.browser_download_url || '') : '',
    size: pick ? Number(pick.size) || 0 : 0,
    digest: pick ? String(pick.digest || '').replace(/^sha256:/i, '').toLowerCase() : '',
    htmlUrl: String(json.html_url || ''),
    notes: String(json.body || '').slice(0, 2000),
  };
}

/** 从 releases.atom RSS 中提取最新版本号（第一个 entry 即最新 release） */
function fromAtomFeed(xml) {
  const s = String(xml || '');
  if (!s) return null;
  const idMatch = s.match(/<entry[\s\S]*?<id>\s*tag:github\.com[^<]*?\/(v?[\d][\w.\-]*)\s*<\/id>/);
  let tag = idMatch ? idMatch[1] : '';
  if (!tag) {
    const linkMatch = s.match(/<entry[\s\S]*?releases\/tag\/(v?[\d][\w.\-]*?)["'?<]/);
    if (linkMatch) tag = linkMatch[1];
  }
  if (!tag) return null;
  const ver = norm(tag);
  return {
    version: ver,
    // 本仓库资产命名固定，直接拼直链；拼错的兼容場景由下载时的 302/404 兑现
    url: `https://github.com/${REPO_SLUG}/releases/download/v${ver}/SteamDesk-${ver}-setup.exe`,
    htmlUrl: `https://github.com/${REPO_SLUG}/releases/tag/v${ver}`,
    notes: '',
  };
}

async function check(opts = {}) {
  const s = store.getSettings();
  const customUrl = String(s.updateUrl || '').trim();
  const url = customUrl || DEFAULT_UPDATE_URL;
  const current = app.getVersion();
  const usingDefault = !customUrl;
  if (!allowedUrl(url)) {
    throw Object.assign(new Error('更新源必须是 https 地址（本地调试可用 http://127.0.0.1）'), {
      code: 'E_BAD_URL',
    });
  }
  const headers = { 'User-Agent': 'SteamDesk-Updater' };
  if (/api\.github\.com/.test(url)) headers.Accept = 'application/vnd.github+json';
  let res = await withTimeout(updaterFetch(url, { redirect: 'follow', headers }), TIMEOUT_MS, '检查更新');

  /* ---- 回退①：GitHub API 匿名限流（403/429）时，用直连出口重试一次 ----
   * 场景：开 Clash 系统代理 → api.github.com 走机场共享节点 → 匿名额度被上百人分摊 → 403。
   * api.github.com 国内本机直连多数可达，直连就换成自己的 IP，额度另算。 */
  if ((res.status === 403 || res.status === 429) && /api\.github\.com/.test(url)) {
    try {
      const retry = await withTimeout(updaterFetchDirect(url, { redirect: 'follow', headers }), TIMEOUT_MS, '检查更新(直连重试)');
      if (retry.ok || retry.status === 404) {
        logger.info('API 限流，直连重试成功', { status: res.status, retryStatus: retry.status });
        res = retry;
      }
    } catch { /* 直连也不通：继续用原响应走回退② */ }
  }

  /* ---- 回退②：默认源仍 403/429/失败 → releases.atom RSS（网页资产，不受 API 限额） ----
   * 场景：本机出口 IP 也被限流（运营商共享出口），此时唯一出路是不走 API 的网页源。
   * 下载直链按本仓库固定命名拼接。 */
  if ((res.status === 403 || res.status === 429 || !res.ok) && /api\.github\.com/.test(url)) {
    try {
      const atomRes = await withTimeout(updaterFetch(ATOM_UPDATE_URL, { redirect: 'follow', headers: { 'User-Agent': 'SteamDesk-Updater' } }), TIMEOUT_MS, '检查更新(RSS)');
      if (atomRes.ok) {
        const atomInfo = fromAtomFeed(await atomRes.text());
        if (atomInfo && atomInfo.version) {
          logger.info('已用 RSS 备用源取得版本', { via: 'atom', latest: atomInfo.version });
          const result = {
            configured: true,
            usingDefault,
            current,
            latest: atomInfo.version,
            hasUpdate: compare(atomInfo.version, current) > 0,
            url: atomInfo.url,
            htmlUrl: atomInfo.htmlUrl,
            notes: atomInfo.notes || '本次通过 RSS 备用源取得版本（GitHub API 匿名额度用尽时自动切换）；完整更新说明见 GitHub 发布页。',
            at: Date.now(),
            via: 'atom',
          };
          last = result;
          store.setSettings({ updateLastCheckAt: result.at, updateLastVersion: result.latest });
          if (result.hasUpdate) events.emit('found', result);
          if (result.hasUpdate && opts.notify !== false) {
            notify.send(`发现新版本 ${result.latest}`, `当前 ${current}。点此打开下载页。`, {
              onClick: () => {
                if (result.url) shell.openExternal(result.url).catch(() => {});
              },
            });
          }
          return result;
        }
      }
    } catch { /* RSS 也不通：走原错误路径 */ }
  }

  /* GitHub 仓库还没有发布 release 时返回 404：不算错误，只是“没有可检查的新版本” */
  if (res.status === 404 && /api\.github\.com/.test(url)) {
    const result = {
      configured: true,
      usingDefault,
      current,
      hasUpdate: false,
      noRelease: true,
      url: '',
      notes: '',
      at: Date.now(),
    };
    last = result;
    store.setSettings({ updateLastCheckAt: result.at });
    return result;
  }
  if (!res.ok) {
    const hint = (res.status === 403 || res.status === 429)
      ? `GitHub API 匿名额度用尽（HTTP ${res.status}）——常见于代理/共享出口 IP（如 Clash 机场节点）。直连与 RSS 备用源也都不可用：请稍后再试，或直接到 GitHub Releases 页面下载。`
      : `更新源返回 HTTP ${res.status}`;
    throw new Error(hint);
  }
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error('更新源返回的不是 JSON');
  }
  let latest = '';
  let downloadUrl = '';
  let notes = '';
  let digest = '';
  let size = 0;
  if (/api\.github\.com/.test(url) && json && json.tag_name) {
    const rel = fromGitHubRelease(json);
    latest = (rel && rel.version) || '';
    downloadUrl = (rel && rel.url) || '';
    notes = (rel && rel.notes) || '';
    digest = (rel && rel.digest) || '';
    size = (rel && rel.size) || 0;
    if (!downloadUrl && rel && rel.htmlUrl) downloadUrl = rel.htmlUrl;
  } else {
    latest = norm(json && json.version);
    downloadUrl = String((json && json.url) || '').trim();
    notes = String((json && json.notes) || '').slice(0, 2000);
  }
  if (!latest) throw new Error('更新源缺少 version 字段（或 release 没有 tag）');
  if (downloadUrl && !allowedUrl(downloadUrl)) {
    throw new Error('下载地址必须是 https 地址');
  }
  const result = {
    configured: true,
    usingDefault,
    current,
    latest,
    hasUpdate: compare(latest, current) > 0,
    url: downloadUrl,
    size,
    digest,
    notes,
    at: Date.now(),
  };
  last = result;
  store.setSettings({ updateLastCheckAt: result.at, updateLastVersion: latest });
  logger.info('检查更新', { current, latest, hasUpdate: result.hasUpdate });
  if (result.hasUpdate) events.emit('found', result);
  if (result.hasUpdate && opts.notify !== false) {
    notify.send(`发现新版本 ${latest}`, `当前 ${current}。点此打开下载页。`, {
      onClick: () => {
        if (downloadUrl) shell.openExternal(downloadUrl).catch(() => {});
      },
    });
  }
  return result;
}

/** 启动 30 秒后自动检查一次；可在设置里关闭自动检查 */
function autoCheck() {
  if (store.getSettings().updateAutoEnabled === false) return;
  if (store.getSettings().automationPaused === true) return;
  check({ notify: false }).catch((err) => logger.warn('自动检查更新失败', { message: err && err.message }));
}

function openDownload(url) {
  const target = String(url || (last && last.url) || '').trim();
  if (!target) throw new Error('没有可用的下载地址');
  if (!allowedUrl(target)) throw new Error('下载地址必须是 https 地址');
  shell.openExternal(target);
  return { opened: true, url: target };
}

/**
 * 下载更新安装包到系统「下载」目录并直接启动安装程序。
 * 下载完自动运行 setup exe（NSIS 安装器自己会引导安装）；
 * portable 版（zip/exe 免安装）则打开所在文件夹。
 * 返回 { path, launched, bytes }。
 */
const fs = require('fs');
const path = require('path');

function isOfficialUpdate(url) {
  try {
    const u = new URL(String(url || ''));
    return (
      u.protocol === 'https:' &&
      u.hostname === 'github.com' &&
      /^\/kaynai1\/steamdeck\//i.test(u.pathname)
    );
  } catch {
    return false;
  }
}

/** 下载完成后计算 SHA-256（流式，避免 70MB+ 安装包整块进内存） */
function sha256Of(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(file);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

/** 下载地址对应的原始资产名（本地存成 ...-update.exe，不能拿本地名去对 SHA256SUMS） */
function assetNameOf(target) {
  try {
    const parts = new URL(String(target)).pathname.split('/');
    return decodeURIComponent(parts[parts.length - 1] || '');
  } catch {
    return '';
  }
}

/** 自定义镜像前缀优先；没填就用内置列表 */
function mirrorPrefixes() {
  const custom = String(store.getSettings().updateMirror || '').trim();
  return custom ? [custom] : MIRROR_PREFIXES;
}

/** 镜像地址：前缀 + 原始地址，或前缀里的 {url} 占位符 */
function applyMirror(prefix, url) {
  const p = String(prefix || '').trim();
  if (!p) return '';
  if (p.includes('{url}')) return p.replace(/\{url\}/g, url);
  return p.replace(/\/+$/, '') + '/' + url;
}

/** 下载候选：官方资产才加镜像；自定义更新源只用直连，不漏给第三方 */
function downloadCandidates(target, opts = {}) {
  const list = [{ url: target, kind: 'direct', label: '直连' }];
  if (opts.mirrors !== false && isOfficialUpdate(target)) {
    for (const prefix of mirrorPrefixes()) {
      const url = applyMirror(prefix, target);
      if (!url || url === target) continue;
      let label = prefix;
      try {
        label = new URL(prefix.replace(/\{url\}/g, '')).host || prefix;
      } catch {
        /* 保留原样 */
      }
      list.push({ url, kind: 'mirror', label, prefix });
    }
  }
  return list;
}

/** 按连接数把文件切成连续分段；总量未知（0）时返回空数组，走单流 */
function planChunks(total, connections = DOWNLOAD_CONNECTIONS) {
  const size = Number(total) || 0;
  if (size <= 0) return [];
  const count = Math.max(1, Math.min(connections, Math.ceil(size / MIN_CHUNK_BYTES)));
  const chunkSize = Math.ceil(size / count);
  const chunks = [];
  for (let i = 0; i < count; i++) {
    const start = i * chunkSize;
    if (start >= size) break;
    chunks.push({ index: i, start, end: Math.min(size, start + chunkSize) - 1, done: 0 });
  }
  return chunks;
}

/** 探测一个候选源：取 256KB 样本算速度，同时拿到总大小和是否支持 Range */
async function probeCandidate(cand) {
  const started = Date.now();
  const res = await updaterFetch(cand.url, {
    headers: { 'User-Agent': 'SteamDesk-Updater', Range: `bytes=0-${PROBE_BYTES - 1}` },
    redirect: 'follow',
    signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
  });
  if (!res.ok && res.status !== 206) throw new Error(`HTTP ${res.status}`);
  const contentRange = String(res.headers.get('content-range') || '');
  const m = contentRange.match(/\/(\d+)\s*$/);
  const total = m ? Number(m[1]) : Number(res.headers.get('content-length')) || 0;
  const ranges = res.status === 206 || /bytes/i.test(String(res.headers.get('accept-ranges') || ''));
  let bytes = 0;
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    while (bytes < PROBE_BYTES) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.length;
    }
    try { await reader.cancel(); } catch { /* 已关闭 */ }
  } else if (res.body && typeof res.body.arrayBuffer === 'function') {
    bytes = (await res.body.arrayBuffer()).byteLength;
  }
  if (!bytes) throw new Error('没有收到数据');
  const ms = Math.max(300, Date.now() - started); // 小样本噪声大，按 300ms 下限计算
  return Object.assign({}, cand, { ok: true, total, ranges, bytes, speed: bytes / (ms / 1000) });
}

/** 速度排序；直连达到最快源 70% 时优先直连（少经过一层第三方） */
function orderProbes(probes) {
  const list = (probes || [])
    .filter((p) => p && p.ok !== false)
    .sort((a, b) => b.speed - a.speed);
  const directAt = list.findIndex((p) => p.kind === 'direct');
  if (directAt > 0 && list[0].speed > 0 && list[directAt].speed >= list[0].speed * 0.7) {
    const [direct] = list.splice(directAt, 1);
    list.unshift(direct);
  }
  return list;
}

function pickBestProbe(probes) {
  return orderProbes(probes)[0] || null;
}

/** 尝试从同目录 SHA256SUMS.txt 取期望哈希（直连 + 镜像都试） */
async function expectedSha256(target, fileName) {
  if (!fileName) return '';
  let sums = '';
  try {
    const u = new URL(String(target));
    const parts = u.pathname.split('/');
    parts[parts.length - 1] = 'SHA256SUMS.txt';
    u.pathname = parts.join('/');
    sums = u.toString();
  } catch {
    return '';
  }
  for (const cand of downloadCandidates(sums)) {
    try {
      const res = await updaterFetch(cand.url, {
        headers: { 'User-Agent': 'SteamDesk-Updater' },
        redirect: 'follow',
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (!res.ok) continue;
      const text = await res.text();
      for (const line of String(text || '').split(/\r?\n/)) {
        const m = line.trim().match(/^([a-f0-9]{64})\s+\*?(.+)$/i);
        if (m && m[2].trim() === fileName) return m[1].toLowerCase();
      }
    } catch {
      /* 这个源不通就换下一个 */
    }
  }
  return '';
}

/** 检查更新时 API 返回的 asset digest（RSS 备用源没有） */
function knownDigest(target) {
  if (!last || last.url !== target) return '';
  const d = String(last.digest || '').toLowerCase();
  return /^[a-f0-9]{64}$/.test(d) ? d : '';
}

/** 已下载的分片按大小续传；超出应有长度的做截断 */
async function prepareParts(partBase, total, connections) {
  const parts = planChunks(total, connections);
  for (const part of parts) {
    part.file = `${partBase}.part${part.index}`;
    const len = part.end - part.start + 1;
    try {
      const st = await fs.promises.stat(part.file);
      if (st.size > len) await fs.promises.truncate(part.file, len);
      part.done = Math.min(st.size, len);
    } catch {
      part.done = 0;
    }
  }
  return parts;
}

/** 下载一个分片的剩余部分；连接空闲超过 45 秒会中断，交给上层续传重试 */
async function fetchPartOnce(part, cand, onBytes) {
  const from = part.start + part.done;
  if (from > part.end) return;
  const ac = new AbortController();
  let idle = setTimeout(() => ac.abort(), IDLE_TIMEOUT_MS);
  const bump = () => {
    clearTimeout(idle);
    idle = setTimeout(() => ac.abort(), IDLE_TIMEOUT_MS);
  };
  try {
    const res = await updaterFetch(cand.url, {
      headers: { 'User-Agent': 'SteamDesk-Updater', Range: `bytes=${from}-${part.end}` },
      redirect: 'follow',
      signal: ac.signal,
    });
    if (res.status === 200) {
      throw Object.assign(new Error('服务器不支持分段下载'), { code: 'E_NO_RANGE' });
    }
    if (res.status !== 206) throw new Error(`下载失败 HTTP ${res.status}`);
    if (!res.body || typeof res.body.getReader !== 'function') throw new Error('响应没有可读数据');
    const fh = await fs.promises.open(part.file, part.done > 0 ? 'a' : 'w');
    try {
      const reader = res.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        await fh.write(value);
        part.done += value.length;
        onBytes(value.length);
        bump();
      }
    } finally {
      await fh.close();
    }
  } finally {
    clearTimeout(idle);
  }
}

/** 并行下载全部分片（每个分片最多两轮候选源重试，失败从已下载位置续传） */
async function runChunks(parts, candidates, onBytes, onActive) {
  const usable = (candidates || []).filter((c) => c && c.ranges);
  if (!usable.length) throw Object.assign(new Error('没有支持分段的下载源'), { code: 'E_NO_RANGE' });
  let active = 0;
  await Promise.all(
    parts.map(async (part) => {
      const len = part.end - part.start + 1;
      if (part.done >= len) return;
      active += 1;
      onActive(active);
      try {
        let lastErr = null;
        let prevDone = -1;
        let stalled = 0;
        const deadline = Date.now() + DOWNLOAD_DEADLINE_MS;
        while (part.done < len) {
          // 所有候选源都试过还没下完，说明链路在抖：退避后从已下载位置续传，
          // 不再按「两轮就放弃」直接报错（10 分钟下 100MB 的弱网很常见）。
          // 有进展就一直续传；连续 MAX_STALLED_ROUNDS 轮一点没动才放弃。
          if (stalled >= MAX_STALLED_ROUNDS || Date.now() > deadline) {
            throw lastErr || new Error('分段下载不完整，请重试');
          }
          for (const cand of usable) {
            try {
              await fetchPartOnce(part, cand, onBytes);
              if (part.done >= len) return;
            } catch (e) {
              lastErr = e;
              if (e.code === 'E_NO_RANGE') throw e;
            }
          }
          // 只有这一轮真的没推进才退避；有进展就继续下，别让弱网白白多等
          stalled = part.done > prevDone ? 0 : stalled + 1;
          prevDone = part.done;
          if (part.done < len && stalled) {
            await sleep(Math.min(8000, RETRY_BASE_MS * 2 ** Math.min(stalled, 4)));
          }
        }
      } finally {
        active -= 1;
        onActive(active);
      }
    })
  );
}

/** 按顺序拼装分片，完成后删除临时文件 */
async function concatParts(parts, file) {
  const out = await fs.promises.open(file, 'w');
  try {
    let pos = 0;
    for (const part of parts) {
      const len = part.end - part.start + 1;
      let st = null;
      try { st = await fs.promises.stat(part.file); } catch { /* 缺失按不完整处理 */ }
      if (!st || st.size !== len) throw new Error('分段文件不完整，请重试');
      const rs = fs.createReadStream(part.file);
      for await (const chunk of rs) {
        await out.write(chunk, 0, chunk.length, pos);
        pos += chunk.length;
      }
    }
  } finally {
    await out.close();
  }
  for (const part of parts) {
    try { fs.rmSync(part.file, { force: true }); } catch { /* 忽略 */ }
  }
}

/** 单流下载（源不支持 Range、或总大小未知时使用）；同样空闲 45 秒中断 */
async function streamToFile(url, file, totalHint, onBytes) {
  const ac = new AbortController();
  let idle = setTimeout(() => ac.abort(), IDLE_TIMEOUT_MS);
  const bump = () => {
    clearTimeout(idle);
    idle = setTimeout(() => ac.abort(), IDLE_TIMEOUT_MS);
  };
  let out = null;
  try {
    const res = await updaterFetch(url, {
      headers: { 'User-Agent': 'SteamDesk-Updater' },
      redirect: 'follow',
      signal: ac.signal,
    }).catch((e) => {
      throw new Error(netErrMsg(e));
    });
    if (!res.ok) throw new Error(`下载失败 HTTP ${res.status}`);
    const total = Number(res.headers.get('content-length')) || Number(totalHint) || 0;
    if (!res.body || typeof res.body.getReader !== 'function') throw new Error('响应没有可读数据');
    out = fs.createWriteStream(file);
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      await new Promise((resolve, reject) => out.write(value, (err) => (err ? reject(err) : resolve())));
      onBytes(value.length, total);
      bump();
    }
    await new Promise((resolve, reject) => out.end((err) => (err ? reject(err) : resolve())));
    return total;
  } finally {
    clearTimeout(idle);
    if (out) out.destroy();
  }
}

async function downloadUpdate(url) {
  // 同一时间只允许一个下载：重复点按钮会让两个流程同时写同一批分片，
  // 进度数字在两条流之间来回跳，还会拼出损坏的安装包。
  if (downloadInFlight) return downloadInFlight;
  dlState.running = true;
  dlState.progress = { got: 0, total: Number(last && last.size) || 0, percent: 0, speed: 0, connections: 0, probing: true };
  downloadInFlight = doDownloadUpdate(url)
    .finally(() => {
      downloadInFlight = null;
      dlState.running = false;
      dlState.progress = null;
    });
  return downloadInFlight;
}

async function doDownloadUpdate(url) {
  const target = String(url || (last && last.url) || '').trim();
  if (!target) throw new Error('没有可用的下载地址');
  if (!allowedUrl(target)) throw new Error('下载地址必须是 https 地址');
  if (!/\.(exe|zip)$/i.test(target)) {
    throw new Error('下载地址不是安装包（.exe/.zip），请在浏览器打开该链接手动下载');
  }
  const dir = app.getPath('downloads') || app.getPath('home');
  const name = `SteamDesk-${(last && norm(last.latest)) || Date.now()}-update${path.extname(target).toLowerCase()}`;
  const file = path.join(dir, name);
  try { if (fs.existsSync(file)) fs.rmSync(file, { force: true }); } catch { /* 忽略 */ }
  // 分片名带下载地址指纹：断点续传只在同一资产内复用，不会串到 portable / 旧版本
  const urlTag = crypto.createHash('sha1').update(target).digest('hex').slice(0, 10);
  const partBase = `${file}.${urlTag}`;
  const cleanParts = () => {
    try {
      for (const f of fs.readdirSync(dir)) {
        if (f.startsWith(name) && f.includes('.part')) {
          try { fs.rmSync(path.join(dir, f), { force: true }); } catch { /* 忽略 */ }
        }
      }
    } catch { /* 忽略 */ }
  };

  let total = Number(last && last.size) || 0;
  let got = 0;
  let connections = 0;
  let lastEmit = 0;
  let lastGot = 0;
  let lastAt = Date.now();
  let lastBytesAt = Date.now();
  let speed = 0;
  let restarting = false;
  const emit = (force) => {
    const now = Date.now();
    const dt = now - lastAt;
    if (dt >= 150) {
      const instant = ((got - lastGot) * 1000) / dt;
      speed = speed > 0 ? speed * 0.65 + instant * 0.35 : instant;
      lastGot = got;
      lastAt = now;
    }
    if (!force && now - lastEmit < 300) return;
    lastEmit = now;
    const snapshot = {
      got,
      total,
      percent: total ? Math.min(100, Math.round((got / total) * 100)) : 0,
      speed: Math.max(0, Math.round(speed)),
      connections,
      // 3 秒没有新数据：界面显示「连接中断，正在续传」，别让人以为卡死
      stalled: got > 0 && got < total && now - lastBytesAt > 3000,
      // 回退到单流：进度确实会从 0 开始，界面要说明原因
      restarting,
    };
    dlState.progress = snapshot;
    events.emit('dl-progress', snapshot);
  };
  const onBytes = (n) => {
    lastBytesAt = Date.now();
    got += n;
    emit(false);
  };

  // ① 并行探速：直连和镜像各取 256KB 样本，选出真正能跑满带宽的源
  events.emit('dl-progress', { got: 0, total, percent: 0, speed: 0, connections: 0, probing: true });
  dlState.progress = { got: 0, total, percent: 0, speed: 0, connections: 0, probing: true };
  const probes = await Promise.all(
    downloadCandidates(target).map((cand) =>
      probeCandidate(cand).catch((e) => Object.assign({}, cand, { ok: false, error: e }))
    )
  );
  const best = pickBestProbe(probes);
  if (!best) {
    const firstErr = probes.find((p) => p && p.error);
    throw new Error(netErrMsg(firstErr && firstErr.error));
  }
  const ordered = orderProbes(probes);
  const usedMirror = best.kind === 'mirror';
  logger.info('更新包下载源已选定', {
    source: usedMirror ? 'mirror' : 'direct',
    host: best.label,
    speedKBps: Math.round(best.speed / 1024),
    total: best.total || total,
    candidates: probes.map((p) => ({
      host: p.label,
      ok: !!p.ok,
      speedKBps: p.ok ? Math.round(p.speed / 1024) : 0,
    })),
  });

  if (best.ranges && (best.total || total)) {
    // ② 分段并行 + 断点续传
    total = best.total || total;
    const parts = await prepareParts(partBase, total, DOWNLOAD_CONNECTIONS);
    got = parts.reduce((sum, part) => sum + part.done, 0);
    lastGot = got;
    lastAt = Date.now();
    emit(true);
    // 心跳：连接卡住时没有新字节，界面也能看到「正在续传」而不是停在旧百分比
    const heartbeat = setInterval(() => emit(false), 1000);
    try {
      await runChunks(parts, ordered, onBytes, (n) => {
        connections = n;
        emit(true); // 连接数变化立即推送，别被 300ms 节流吞掉
      });
      await concatParts(parts, file);
      got = total;
      connections = 0;
      emit(true);
    } catch (e) {
      if (e.code !== 'E_NO_RANGE') throw e;
      // 源声称支持 Range 实际不支持：清掉分片，退回单流
      for (const part of parts) {
        try { fs.rmSync(part.file, { force: true }); } catch { /* 忽略 */ }
      }
      got = 0;
      speed = 0;
      lastGot = 0;
      lastAt = Date.now();
      connections = 1;
      restarting = true;
      emit(true);
      total = await streamToFile(best.url, file, total, onBytes);
      restarting = false;
    } finally {
      clearInterval(heartbeat);
    }
  } else {
    // ③ 源不支持分段或总大小未知：单流下载
    connections = 1;
    emit(true);
    total = await streamToFile(best.url, file, total, onBytes);
  }
  connections = 0;
  emit(true);
  logger.info('更新安装包已下载', { file, bytes: got || total, source: usedMirror ? 'mirror' : 'direct' });

  // ★ 完整性校验 ★
  // 优先用检查更新时 GitHub API 返回的 asset digest（可信），老 Release 没 digest
  // 时再读同目录 SHA256SUMS.txt。走镜像但拿不到哈希时不自动运行安装程序。
  const verifyEvent = {
    got: got || total,
    total: total || got,
    percent: 100,
    speed: 0,
    connections: 0,
    verifying: true,
  };
  dlState.progress = verifyEvent;
  events.emit('dl-progress', verifyEvent);
  const expected = knownDigest(target) || (await expectedSha256(target, assetNameOf(target)));
  const official = isOfficialUpdate(target);
  let verified = false;
  if (expected) {
    const actual = await sha256Of(file);
    if (actual !== expected) {
      try { fs.rmSync(file, { force: true }); } catch { /* ignore */ }
      cleanParts(); // 分片也删掉，避免下次续传出错的数据
      throw Object.assign(
        new Error('更新包校验失败（SHA-256 不匹配），已删除下载文件，请到 GitHub Releases 手动下载'),
        { code: 'E_UPDATE_HASH' }
      );
    }
    verified = true;
    logger.info('更新包 SHA-256 校验通过', { file, viaDigest: !!knownDigest(target) });
  } else {
    logger.warn('更新包没有 digest / SHA256SUMS.txt，跳过校验', {
      file,
      official,
      source: usedMirror ? 'mirror' : 'direct',
    });
  }

  // 官方仓库的安装包才自动运行；走镜像但没校验依据时只打开所在文件夹。
  const canAutoRun = official && (verified || (!expected && !usedMirror));
  const launched = canAutoRun && /\.exe$/i.test(name)
    ? shell.openPath(file).then((r) => r === '').catch(() => false)
    : shell.showItemInFolder(file);
  return {
    path: file,
    bytes: got || total,
    verified,
    official,
    source: usedMirror ? 'mirror' : 'direct',
    launched: await Promise.resolve(launched),
  };
}

function getState() {
  const s = store.getSettings();
  return {
    current: app.getVersion(),
    url: s.updateUrl || '',
    usingDefault: !String(s.updateUrl || '').trim(),
    autoEnabled: s.updateAutoEnabled !== false,
    lastAt: Number(s.updateLastCheckAt) || 0,
    lastVersion: s.updateLastVersion || '',
    last,
    // 下载进行中：弹窗重新打开时直接显示进度，而不是又出现一个可点的按钮
    downloading: dlState.running,
    progress: dlState.running ? dlState.progress : null,
  };
}

module.exports = {
  check,
  autoCheck,
  openDownload,
  downloadUpdate,
  getState,
  compare,
  events,
  // 供单测使用（不需要真的下载）
  _applyMirror: applyMirror,
  _downloadCandidates: downloadCandidates,
  _planChunks: planChunks,
  _runChunks: runChunks,
  _orderProbes: orderProbes,
  _assetNameOf: assetNameOf,
};
