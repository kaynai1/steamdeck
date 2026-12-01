'use strict';

const { BrowserWindow, Menu, session: electronSession } = require('electron');
const fs = require('fs');
const net = require('net');
const path = require('path');
const store = require('./store');
const logger = require('./logger');

/**
 * 登录设计说明（重要）：
 * 本应用不接触账号密码。登录通过内嵌浏览器窗口完成，
 * 用户在 Steam 官方页面上自行输入账号，成功后我们只保存 Cookie。
 * 主进程永远不调用登录接口，也不读取密码输入框。
 *
 * ★ 分区（partition）一致性是本模块最容易出错的地方 ★
 * 每个账号有独立分区 persist:steam:<steamid>，登录窗口、桥接窗口、
 * net.fetch 都必须使用同一个账号的分区，否则会"拿 A 的 Cookie 读 B 的库存"。
 * 读取时如果误用 defaultSession，读到的永远是空对象，
 * 表现为"明明登录成功了，却提示未获取到会话"。
 *
 * 旧版单分区 persist:steam 仍然保留：它是「当前账号」的兼容分区，
 * 启动时会幂等地把里面的 Cookie 复制到对应账号分区里。
 */

const LOGIN_PARTITION = 'persist:steam';
// goto=market：登录成功后直接回到市场页，避免跳回首页后判定不了
const LOGIN_URL = 'https://steamcommunity.com/login/home/?goto=market';

let loginWin = null;
let pendingResolve = null;
let pollTimer = null;
let loginHintId = '';
let loginOldSecure = '';

/** 分区名：有 steamId 用独立分区，没有则用旧的单分区 */
function partitionFor(steamId) {
  const id = steamId ? String(steamId) : '';
  return id ? `${LOGIN_PARTITION}:${id}` : LOGIN_PARTITION;
}

/** 已创建过的分区（用于统一应用代理） */
const knownSessions = new Map();

/** 取某个账号的分区（不存在则由 Electron 自动创建） */
function ses(steamId) {
  const partition = partitionFor(steamId);
  let s = knownSessions.get(partition);
  if (!s) {
    s = electronSession.fromPartition(partition);
    s.__proxyMode = null;
    s.__partition = partition;
    knownSessions.set(partition, s);
  }
  return s;
}

/**
 * 直连兜底（临时）。
 *
 * 典型场景：Clash / v2rayN 退出后，Windows 的「使用代理服务器」已经关掉，
 * 但 Chromium 仍缓存着启动时读到的 127.0.0.1:7890，所有请求直接报
 * -130 ERR_PROXY_CONNECTION_FAILED。用户什么都没配，却一直连不上。
 *
 * 通道加载失败时探测到代理不可达，就临时把该账号的分区切成直连并重试。
 * 只影响内存里的运行状态，不改设置、不重启应用；10 分钟后自动恢复跟随设置。
 */
const DIRECT_FALLBACK_MS = 10 * 60 * 1000;
const directFallbacks = new Map(); // partition -> 到期时间戳

function directFallbackActive(partition) {
  const until = directFallbacks.get(partition) || 0;
  if (until > Date.now()) return true;
  if (until) directFallbacks.delete(partition);
  return false;
}

function clearDirectFallbacks() {
  directFallbacks.clear();
}

/** 把 "127.0.0.1:7890" / "[::1]:7890" 拆成 host + port */
function splitHostPort(value) {
  const str = String(value || '').trim().replace(/^[a-z][a-z0-9+.-]*:\/\//i, '');
  const m = /^\[([^\]]+)\]:(\d+)$/.exec(str) || /^([^:\s]+):(\d+)$/.exec(str);
  if (!m) return null;
  const port = Number(m[2]);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
  return { host: m[1], port };
}

/** 只测 TCP 端口是否有人监听，不发任何请求，不泄露账号信息 */
function probeTcp(host, port, timeoutMs = 1500) {
  return new Promise((resolve) => {
    let done = false;
    let sock = null;
    const finish = (ok) => {
      if (done) return;
      done = true;
      try {
        sock.destroy();
      } catch {
        /* ignore */
      }
      resolve(ok);
    };
    try {
      sock = net.connect({ host, port });
    } catch {
      resolve(false);
      return;
    }
    sock.setTimeout(timeoutMs, () => finish(false));
    sock.once('connect', () => finish(true));
    sock.once('error', () => finish(false));
  });
}

/**
 * 解析该账号分区对目标地址实际会用的代理，并判断端口是否可达。
 * 用于加载失败时把「-130」翻译成「代理 127.0.0.1:7890 连不上」。
 */
async function diagnoseProxy(steamId, target = 'https://steamcommunity.com/') {
  const s = ses(steamId);
  await ensureProxy(s);
  let rule = '';
  try {
    rule = String((await s.resolveProxy(target)) || '');
  } catch (e) {
    return { rule: '', proxy: '', reachable: null, error: (e && e.message) || '代理解析失败' };
  }
  const m = /(PROXY|HTTPS|SOCKS5?)\s+([^\s;]+)/i.exec(rule);
  if (!m) return { rule: rule || 'DIRECT', proxy: '', reachable: null };
  // 去掉 user:pass@，代理凭证不写日志、不进提示
  const endpoint = m[2].replace(/^[^@/]*@/, '');
  const hp = splitHostPort(endpoint);
  if (!hp) return { rule, proxy: endpoint, reachable: null };
  const reachable = await probeTcp(hp.host, hp.port);
  return { rule, proxy: `${hp.host}:${hp.port}`, reachable };
}

/** 通道失败时临时改直连（不改设置），返回是否切换成功 */
async function forceDirect(steamId) {
  const s = ses(steamId);
  directFallbacks.set(s.__partition, Date.now() + DIRECT_FALLBACK_MS);
  s.__proxyMode = null;
  await ensureProxy(s);
  return { partition: s.__partition, until: directFallbacks.get(s.__partition) };
}

/**
 * 给分区应用当前代理设置（幂等：模式没变就不重复调用）。
 * 新分区是懒创建的，所以每次真正发请求前都要过一遍这里。
 */
async function ensureProxy(s) {
  const rule = String(store.getSettings().loginProxy || '').trim();
  const fallback = directFallbackActive(s.__partition);
  // 直连兜底优先于设置：直到到期或用户重新应用代理
  const mode = fallback ? 'direct:fallback' : rule ? `fixed:${rule}` : 'system';
  if (s.__proxyMode === mode) return;
  try {
    if (fallback) {
      await s.setProxy({ mode: 'direct' });
    } else if (rule) {
      await s.setProxy({ mode: 'fixed_servers', proxyRules: rule });
    } else {
      await s.setProxy({ mode: 'system' });
    }
    s.__proxyMode = mode;
  } catch {
    /* 代理设置失败不阻塞请求，按系统代理继续 */
  }
}

/** 按账号准备好分区（注册 + 代理），供桥接和 net.fetch 使用 */
async function preparePartition(steamId) {
  const s = ses(steamId);
  await ensureProxy(s);
  return s;
}

/** 当前账号：优先 settings.currentSteamId，其次旧分区里能解析出的账号 */
async function currentSteamId() {
  const cur = String(store.getSettings().currentSteamId || '');
  if (cur) return cur;
  try {
    const legacy = await readCookies();
    const id = parseSteamIdFromCookie(legacy.steamLoginSecure);
    if (id) {
      store.setSettings({ currentSteamId: id });
      return id;
    }
  } catch {
    /* ignore */
  }
  return '';
}

/**
 * 解析 steamLoginSecure 里的 SteamID64。
 * 常见形态：76561198xxxxxxxxx%7C%7CeyJhbGciOi...
 * 少数情况下不带 ||，退化为在解码后的串里找 17 位数字。
 */
function parseSteamIdFromCookie(cookieValue) {
  if (!cookieValue) return null;
  let raw = cookieValue;
  try {
    raw = decodeURIComponent(cookieValue);
  } catch {
    /* 保持原样 */
  }
  const id = String(raw).split('||')[0];
  if (/^\d{17}$/.test(id)) return id;
  const m = String(raw).match(/\d{17}/);
  return m ? m[0] : null;
}

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';

/**
 * 只读社区域（steamcommunity.com）的 Cookie。
 *
 * ★ 这里曾经出过一个致命 bug，务必不要改回合并写法 ★
 * 早先的版本把 steamcommunity.com 和 store.steampowered.com 的 Cookie
 * 合并进同一个 { name: value } 对象。两个域都有 steamLoginSecure，
 * 后写入的商店域值会把社区域的覆盖掉。用商店域的凭证去请求
 * steamcommunity.com 的库存/挂单接口，Steam 一律返回 401 / 400，
 * 表现为"明明登录了却拉不到任何数据"。
 *
 * 结论：拼 Cookie 头必须按域隔离。所有社区接口只用社区域 Cookie。
 */
async function readCookies(steamId) {
  const s = ses(steamId);
  const map = {};
  try {
    const cookies = await s.cookies.get({ domain: 'steamcommunity.com' });
    for (const c of cookies) map[c.name] = c.value;
  } catch {
    /* 读不到就返回空，由上层提示重新登录 */
  }
  return map;
}

/** 商店域 Cookie 单独取，不要和社区域混用 */
async function readStoreCookies(steamId) {
  const s = ses(steamId);
  const map = {};
  try {
    // 用父域 steampowered.com 才能匹配到 .steampowered.com 上的 Cookie，
    // 写 store.steampowered.com 反而匹配不到。
    const cookies = await s.cookies.get({ domain: 'steampowered.com' });
    for (const c of cookies) map[c.name] = c.value;
  } catch {
    /* ignore */
  }
  return map;
}

/**
 * 带登录态的请求。
 *
 * 优先用 session.fetch：它由 Electron 按 Cookie 的 domain/path 自动匹配，
 * 天然不会出现"拿 A 域凭证去请求 B 域"的问题，也能自动处理 cookie 过期。
 * 只有在极老的 Electron 上才回落到手动拼社区域 Cookie。
 */
async function authFetch(url, init = {}, steamId) {
  const id = steamId ? String(steamId) : await currentSteamId();
  const s = await preparePartition(id);
  const headers = {
    'User-Agent': UA,
    'Accept-Language': 'zh-CN,zh;q=0.9',
    ...(init.headers || {}),
  };

  if (typeof s.fetch === 'function') {
    return s.fetch(url, { ...init, headers, credentials: 'include' });
  }

  // 回落路径：只带社区域 Cookie
  const cookies = await readCookies(id);
  const cookieHeader = Object.entries(cookies)
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
  return fetch(url, {
    ...init,
    headers: cookieHeader ? { ...headers, Cookie: cookieHeader } : headers,
  });
}

/** 只要拿到 steamLoginSecure 就算登录成功 */
async function tryFinish(reason) {
  if (!pendingResolve) return;
  const cookies = await readCookies(loginHintId);
  if (!cookies.steamLoginSecure) return; // 还没登录成功，继续等
  // 登录窗口打开时就有旧会话：只有 Cookie 真的换了值才算这次登录成功。
  // 用户中途关窗时旧值原样保留，不会因为"预清理"把现有会话弄坏。
  if (loginOldSecure && cookies.steamLoginSecure === loginOldSecure) return;

  const resolver = pendingResolve;
  pendingResolve = null;
  stopPolling();

  const steamId = parseSteamIdFromCookie(cookies.steamLoginSecure);
  try {
    // 登录发生在旧单分区（没带 steamId）时，把 Cookie 复制到这个账号自己的分区，
    // 之后的库存 / 挂单 / 体检才能按账号隔离。
    if (steamId) {
      store.setSettings({ currentSteamId: steamId });
      if (partitionFor(loginHintId) !== partitionFor(steamId)) {
        await applyCookies(cookies, steamId);
      }
      // 旧单分区保留一份「当前账号」的镜像：不带 steamId 的历史调用
      // （图片/公告/愿望单等公开或只读通道）仍然能拿到有效会话。
      if (loginHintId) await applyCookies(cookies).catch(() => 0);
    }
    store.saveSecret(`cookies:${steamId || 'unknown'}`, JSON.stringify(cookies));
  } catch (err) {
    resolver({
      ok: false,
      reason: 'save-failed',
      message: `登录成功但 Cookie 无法加密保存：${err.message}`,
    });
    closeWin();
    return;
  }

  resolver({
    ok: true,
    steamId,
    hasSession: !!cookies.sessionid,
    cookieCount: Object.keys(cookies).length,
    reason,
  });
  closeWin();
}

function stopPolling() {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

function closeWin() {
  stopPolling();
  if (loginWin && !loginWin.isDestroyed()) {
    // 先摘掉 closed 监听，避免把成功误判成用户取消
    loginWin.removeAllListeners('closed');
    loginWin.close();
  }
  loginWin = null;
}

/**
 * 打开登录窗口。返回 { ok:true, steamId, ... } 或 { ok:false, reason }。
 *
 * 判定方式：轮询 Cookie 而不是判断 URL。
 * Steam 登录成功后的落地页会随 goto、二步验证、地区而变化，
 * 按 URL 判断非常容易漏，按 Cookie 出现与否判断才是可靠的。
 */
/**
 * 登录页加载失败的引导页：steamcommunity.com 在部分网络环境下
 * 直接连不上（超时/被重置/DNS 污染），以前的表现是一片黑屏，
 * 用户不知道发生了什么。这里给出明确的错误说明和重试入口。
 *
 * 特别说明：UU / 雷神这类游戏加速器是「进程级」加速，只接管
 * steam.exe 等白名单进程，对独立程序的登录窗口无效，而且不提供
 * 系统代理端口 —— 所以开了加速器仍然会被重置。需要的是一个提供
 * 本地代理端口的全局代理工具，在「设置 → 登录窗口代理」里填写。
 */
function loginErrorPageHtml(errorCode, errorDescription, extraNote = '') {
  const safeMsg = `${errorDescription || '连接失败'}（错误码 ${errorCode || '未知'}）`;
  return `
    <!DOCTYPE html>
    <html>
    <head><meta charset="utf-8"><title>Steam 登录页加载失败</title></head>
    <body style="font-family:system-ui,-apple-system,'Microsoft YaHei',sans-serif;padding:32px 22px;text-align:center;color:#E5E5E5;background:#1B2838;">
      <div style="font-size:40px;margin-bottom:14px">&#127760;</div>
      <h3 style="margin:0 0 10px;font-size:17px;color:#fff;">Steam 登录页打不开</h3>
      <p style="font-size:12.5px;color:#B8C6D2;line-height:1.7;max-width:430px;margin:0 auto 12px;">
        窗口里加载的是 Steam 官方登录页（steamcommunity.com）。<br>
        当前网络连不上这个地址：${safeMsg}
      </p>
      ${extraNote ? `<div style="font-size:12px;color:#E8D48A;line-height:1.75;max-width:430px;margin:0 auto 12px;text-align:left;background:rgba(224,166,60,.08);border:1px solid #8A6E2E;border-radius:10px;padding:12px 14px;">${extraNote}</div>` : ''}
      <div style="font-size:12px;color:#C9D6E2;line-height:1.75;max-width:430px;margin:0 auto 12px;text-align:left;background:rgba(255,255,255,.05);border:1px solid #3D5165;border-radius:10px;padding:12px 14px;">
        <b style="color:#fff">关于加速器的重要说明</b><br>
        UU / 雷神这类游戏加速器只加速 Steam 客户端（steam.exe）进程，<b>不会代理本软件的登录窗口</b>，所以开了加速器仍然连不上。<br>
        请改用提供<b>本地代理端口</b>的全局代理工具（如 Clash、v2rayN），填入「设置 → 登录窗口代理」后点「重新加载」。也可以用旁边的「检测代理」自动探测。
      </div>
      <div style="display:flex;gap:10px;justify-content:center;flex-wrap:wrap;">
        <button onclick="location.href='https://steamcommunity.com/login/home/?goto=market'"
          style="padding:9px 18px;background:#0078D4;color:#fff;border:none;border-radius:8px;cursor:pointer;font-size:13px;">重新加载登录页</button>
        <button onclick="location.href='https://store.steampowered.com/login/?goto=market'"
          style="padding:9px 18px;background:transparent;color:#B8C6D2;border:1px solid #4A5A6A;border-radius:8px;cursor:pointer;font-size:13px;">用商店域登录入口</button>
      </div>
      <div style="margin-top:16px;font-size:11px;color:#6B7B8A;">本应用不获取密码，登录只在 Steam 官方页面完成。</div>
    </body>
    </html>
  `;
}

/**
 * 应用登录分区代理：settings.loginProxy 非空时把登录窗口和
 * 所有走 persist:steam 分区的 Steam 请求（登录页 / 库存 / 市场）
 * 都指到这个代理上；留空则跟随系统代理。
 */
async function applyProxy() {
  const rule = String(store.getSettings().loginProxy || '').trim();
  // 用户主动改/重新应用代理：撤销临时的直连兜底，按设置来
  clearDirectFallbacks();
  try {
    // 所有已创建的分区（含每个账号的分区）都要应用，否则多账号下
    // 只有当前账号走代理、其它账号的请求仍然直连。
    const all = new Set([ses(), ...knownSessions.values()]);
    for (const s of all) {
      s.__proxyMode = null; // 强制重新应用
      await ensureProxy(s);
    }
    return { ok: true, proxy: rule || '(跟随系统代理)' };
  } catch (e) {
    return { ok: false, message: (e && e.message) || '代理设置失败' };
  }
}

async function openLogin(steamIdHint) {
  if (loginWin && !loginWin.isDestroyed()) {
    loginWin.focus();
    return { ok: false, reason: 'already-open', message: '登录窗口已经打开了，请在其中完成登录。' };
  }

  // 记录旧值用于判定"这次真的登录成功了吗"，但不再预先删除 Cookie：
  // 旧版本在开窗前就把 steamLoginSecure 删了，用户中途关窗后原会话直接报废。
  loginHintId = steamIdHint ? String(steamIdHint) : '';
  loginOldSecure = '';
  try {
    const old = await readCookies(loginHintId);
    loginOldSecure = old.steamLoginSecure || '';
  } catch {
    /* 读不到就当作没有旧会话 */
  }
  await preparePartition(loginHintId).catch(() => {});

  return new Promise((resolve) => {
    pendingResolve = resolve;

    loginWin = new BrowserWindow({
      width: 560,
      height: 760,
      title: '登录 Steam（在官方页面输入，本应用不获取密码）',
      backgroundColor: '#1B2838',
      autoHideMenuBar: true,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        partition: partitionFor(loginHintId),
      },
    });

    // 每次打开登录窗口前重新应用代理设置（用户可能刚在设置里填了端口）
    applyProxy().catch(() => {});

    // 主判定：轮询 Cookie（1.2s 一次，足够快且不打扰）
    pollTimer = setInterval(() => {
      tryFinish('cookie-detected');
    }, 1200);

    // ★ 加载失败 / 超时的兜底：以前这里什么都不做，网络不通就是一片黑屏 ★
    // ★ 2.6.66 再进一步：失败时先自动探测本机代理，找到了就自动启用并重试一次 ★
    let loaded = false;
    let failHandled = false;
    let proxyAutoTried = false;
    let slowTimer = null;

    const showNetError = async (errorCode, errorDescription, extraNote = '') => {
      if (failHandled || !loginWin || loginWin.isDestroyed()) return;
      failHandled = true;
      clearTimeout(slowTimer);
      const html = loginErrorPageHtml(errorCode, errorDescription, extraNote);
      loginWin
        .loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`)
        .catch(() => {});
    };

    /** 失败后的第一反应：探测本机代理，命中就自动启用并重载登录页 */
    const autoProxyThen = async (errorCode, errorDescription) => {
      if (failHandled || !loginWin || loginWin.isDestroyed()) return;
      if (!store.getSettings().loginProxy && !proxyAutoTried) {
        proxyAutoTried = true;
        let detected = null;
        try {
          detected = await require('./proxyDetect').detectProxy();
        } catch {
          detected = null;
        }
        if (detected && detected.found) {
          store.setSettings({ loginProxy: detected.proxy });
          await applyProxy();
          logger.info('登录失败，已自动启用本机代理并重试', { proxy: detected.proxy });
          loginWin.loadURL(LOGIN_URL).catch(() => {});
          return; // 重载成功与否由事件再驱动
        }
        // 没探测到可用代理 → 走错误引导页（说明里带上探测结果）
        await showNetError(errorCode, errorDescription, '已自动探测本机常见代理端口（Clash / v2rayN 等），未发现可用代理；如果你正在运行代理工具，请确认它的端口后到「设置 → 登录窗口代理」填写。');
        return;
      }
      // 已配置代理或已自动试过 → 直接错误页
      await showNetError(errorCode, errorDescription);
    };

    loginWin.webContents.on('did-fail-load', (_event, errorCode, errorDescription) => {
      if (errorCode === -3) return; // 忽略 ABORTED（主动取消/跳转打断）
      autoProxyThen(errorCode, errorDescription);
    });
    // 从错误页点「重新加载」后允许再次检测失败
    loginWin.webContents.on('did-navigate', (_e, url) => {
      if (/^https:/i.test(String(url || ''))) {
        failHandled = false;
        clearTimeout(slowTimer);
        slowTimer = setTimeout(() => {
          if (!loaded) autoProxyThen('TIMEOUT', '30 秒内没有加载完成');
        }, 30000);
      }
    });
    loginWin.webContents.on('did-finish-load', () => {
      loaded = true;
      clearTimeout(slowTimer);
    });

    loginWin.loadURL(LOGIN_URL).catch((err) => {
      autoProxyThen(err && err.code ? err.code : 'LOAD_FAIL', (err && err.message) || '页面加载失败');
    });
    // 首次加载的超时提示（30 秒没动静多半是连不上）
    slowTimer = setTimeout(() => {
      if (!loaded) autoProxyThen('TIMEOUT', '30 秒内没有加载完成');
    }, 30000);

    // 辅助判定：页面跳转后立刻查一次，缩短成功到提示的延迟
    const onNav = () => {
      setTimeout(() => tryFinish('redirect'), 600);
    };
    loginWin.webContents.on('did-navigate-in-page', onNav);
    loginWin.webContents.on('did-finish-load', onNav);

    loginWin.on('closed', () => {
      stopPolling();
      clearTimeout(slowTimer);
      loginWin = null;
      if (!pendingResolve) return;
      const r = pendingResolve;
      pendingResolve = null;
      r({ ok: false, reason: 'closed', message: '登录窗口已关闭，未检测到登录状态。' });
    });
  });
}

/** 打开移动端/市场待处理确认窗口（使用当前账号的分区，可在电脑上直接点确认） */
let confWin = null;
async function openMobileConfWindow(parentWin) {
  if (confWin && !confWin.isDestroyed()) {
    confWin.focus();
    return confWin;
  }
  const live = await getSession().catch(() => null);
  const confSteamId = (live && live.steamId) || '';
  await preparePartition(confSteamId).catch(() => {});
  confWin = new BrowserWindow({
    parent: parentWin || null,
    width: 520,
    height: 760,
    title: 'Steam 待处理确认（手机令牌与市场挂单批准）',
    autoHideMenuBar: false,
    backgroundColor: '#FFFFFF',
    webPreferences: {
      partition: partitionFor(confSteamId),
      nodeIntegration: false,
      contextIsolation: true,
    },
  });

  /**
   * ★ 地址必须用 /market/confirmation/ ★
   * 老的 /mobileconf/conf_list 已经被 Steam 下线（实测直接 404），
   * 窗口于是一片空白 —— 这就是"手机端上架无法显示"的直接原因。
   * 现在网页端的市场确认清单在 /market/confirmation/。
   */
  const targetUrl = 'https://steamcommunity.com/market/confirmation/';

  // 确认页可能出现"挂单刚提交、列表还没刷新"的情况，
  // 给一个原生菜单，方便用户手动刷新 / 回市场页 / 重新登录。
  try {
    confWin.setMenu(
      Menu.buildFromTemplate([
        {
          label: '刷新确认列表',
          click: () => confWin && !confWin.isDestroyed() && confWin.loadURL(targetUrl),
        },
        {
          label: '打开市场页',
          click: () =>
            confWin && !confWin.isDestroyed() && confWin.loadURL('https://steamcommunity.com/market/'),
        },
        {
          label: '重新登录',
          click: () =>
            confWin &&
            !confWin.isDestroyed() &&
            confWin.loadURL('https://steamcommunity.com/login/home/?goto=market%2Fconfirmation%2F'),
        },
      ])
    );
  } catch {
    /* 菜单失败不影响窗口 */
  }

  confWin.loadURL(targetUrl);

  // 如果被踢到登录页，直接在本窗口打开登录并回跳到确认清单，
  // 避免用户看到一个"空白的确认页"却不知道要先登录。
  let loginRedirected = false;
  confWin.webContents.on('did-finish-load', () => {
    if (!confWin || confWin.isDestroyed()) return;
    const current = confWin.webContents.getURL();
    if (!loginRedirected && /\/login/i.test(current)) {
      loginRedirected = true;
      confWin.loadURL('https://steamcommunity.com/login/home/?goto=market%2Fconfirmation%2F');
    }
  });

  // 页面加载错误时先尝试市场主页，仍失败再展示指引，避免纯白窗口
  let retried = false;
  confWin.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL) => {
    if (errorCode === -3) return; // 忽略 ABORTED
    // 确认页偶发 404/429：自动退回市场主页再试一次（那里有"待确认"入口）
    if (!retried && /confirmation/i.test(String(validatedURL || ''))) {
      retried = true;
      if (confWin && !confWin.isDestroyed()) {
        confWin.loadURL('https://steamcommunity.com/market/').catch(() => {});
      }
      return;
    }

    const safeMsg = `${errorDescription} (${errorCode})`;
    const fallbackHtml = `
      <!DOCTYPE html>
      <html>
      <head><meta charset="utf-8"><title>Steam 确认加载指引</title></head>
      <body style="font-family:system-ui,-apple-system,sans-serif;padding:32px 20px;text-align:center;color:#333;background:#F8F9FA;">
        <div style="font-size:36px;margin-bottom:12px">&#128241;</div>
        <h3 style="margin:0 0 10px;font-size:16px;">市场待确认清单加载提示</h3>
        <p style="font-size:12px;color:#666;line-height:1.6;max-width:380px;margin:0 auto 18px;">
          当前连接 Steam 社区较慢或网络中断（${safeMsg}）。<br>
          市场挂单确认页：<b>steamcommunity.com/market/confirmation/</b><br>
          如页面提示"没有需要确认的项目"，说明挂单已成功、无需额外确认；<br>
          若您绑定了手机令牌，确认项也会同时推送到手机 Steam App。
        </p>
        <div style="display:flex;gap:10px;justify-content:center;">
          <button onclick="location.href='https://steamcommunity.com/market/confirmation/'" style="padding:8px 16px;background:#0078D4;color:#fff;border:none;border-radius:6px;cursor:pointer;font-size:13px;">重新打开确认页</button>
          <button onclick="location.href='https://steamcommunity.com/market/'" style="padding:8px 16px;background:#fff;border:1px solid #ccc;border-radius:6px;cursor:pointer;font-size:13px;">打开市场主页</button>
        </div>
      </body>
      </html>
    `;
    if (confWin && !confWin.isDestroyed()) {
      confWin.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(fallbackHtml)}`);
    }
  });

  confWin.on('closed', () => { confWin = null; });
  return confWin;
}

/**
 * 自动获取或申请 Steam Web API Key：
 * 如果用户已在应用内完成网页登录，直接带 Cookie 请求 https://steamcommunity.com/dev/apikey
 * 1) 如果已有 key，从 HTML 提取并自动保存
 * 2) 如果没有，自动提交申请注册（domain: localhost）
 */
async function autoGetApiKey() {
  const sesData = await getSession();
  if (!sesData || !sesData.cookies || !sesData.cookies.steamLoginSecure) {
    return null;
  }
  const settings = store.getSettings();
  if (settings.apiKey && /^[0-9A-F]{32}$/i.test(settings.apiKey.trim())) {
    return settings.apiKey.trim();
  }

  try {
    const bridge = require('./steamBridge');
    const res = await bridge.communityFetch('https://steamcommunity.com/dev/apikey', {
      steamId: sesData.steamId,
    });
    const html = await res.text();

    const m = html.match(/Key:\s*([0-9A-F]{32})/i) || html.match(/<p>Key:\s*([0-9A-F]{32})<\/p>/i);
    if (m && m[1]) {
      const apiKey = m[1].toUpperCase();
      store.setSettings({ apiKey });
      return apiKey;
    }

    if (html.includes('registerkey') || !html.includes('Revoke My Steam Web API Key')) {
      const sessionId = sesData.cookies.sessionid || '';
      const regRes = await bridge.communityFetch('https://steamcommunity.com/dev/registerkey', {
        steamId: sesData.steamId,
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          domain: 'localhost',
          agreeToTerms: 'agreed',
          sessionid: sessionId,
          Submit: 'Register',
        }).toString(),
      });
      const regHtml = await regRes.text();
      const m2 = regHtml.match(/Key:\s*([0-9A-F]{32})/i) || regHtml.match(/<p>Key:\s*([0-9A-F]{32})<\/p>/i);
      if (m2 && m2[1]) {
        const apiKey = m2[1].toUpperCase();
        store.setSettings({ apiKey });
        return apiKey;
      }
    }
  } catch (err) {
    console.warn('[autoGetApiKey] failed:', err.message);
  }
  return null;
}

/**
 * 免 API Key 抓取游戏库：
 * 通过 Steam 社区已登录会话抓取个人资料游戏页 (含 rgGames)
 */
async function fetchGamesFromCommunity(steamId) {
  try {
    const bridge = require('./steamBridge');
    const library = require('./steamLibrary');
    const registry = require('./appRegistry');
    const urls = [
      `https://steamcommunity.com/profiles/${steamId}/games/?tab=all`,
      `https://steamcommunity.com/my/games/?tab=all`,
    ];
    for (const u of urls) {
      try {
        const res = await bridge.communityFetch(u, { steamId });
        const html = await res.text();
        const m = html.match(/var\s+rgGames\s*=\s*(\[[\s\S]*?\]);\s*\n/);
        if (m) {
          const list = JSON.parse(m[1]);
          if (Array.isArray(list) && list.length > 0) {
            return list.map((g) => ({
              appId: Number(g.appid),
              name: g.name,
              playtime: Number(g.hours_forever ? parseFloat(g.hours_forever) * 60 : g.playtime_forever) || 0,
              playtime2Weeks: 0,
              lastPlayed: (Number(g.last_played) || 0) * 1000,
              cover: library.coverUrl(g.appid),
              covers: library.coverUrls(g.appid),
              coversPortrait: library.portraitCoverUrls(g.appid),
              tradeable: registry.isKnown(g.appid),
              ctx: registry.ctxOf(g.appid),
            }));
          }
        }
      } catch { /* ignore single url */ }
    }
  } catch (e) {
    console.warn('[fetchGamesFromCommunity] failed:', e.message);
  }
  return [];
}

/**
 * 取会话。优先用内存/分区里的实时 Cookie，其次回落到加密存储。
 * 注意：不再依赖 defaultSession，否则永远拿不到登录窗口写入的 Cookie。
 */
const restoredPartitions = new Set();

async function getSession(steamId) {
  const explicit = steamId ? String(steamId) : '';
  const id = explicit || (await currentSteamId());

  // 有明确账号：只读它自己的分区，绝不回落到「当前登录」的分区
  if (id) {
    const live = await readCookies(id);
    if (live.steamLoginSecure) {
      return {
        steamId: parseSteamIdFromCookie(live.steamLoginSecure) || id,
        cookies: live,
        source: 'partition',
      };
    }
    // 分区被清（升级 / Electron 清理）：用加密备份恢复到该账号分区
    let saved = store.readSecret(`cookies:${id}`);
    // 登录时若拿不到 steamid 会存到 unknown，兜底读一次
    if (!saved) saved = store.readSecret('cookies:unknown');
    if (saved) {
      try {
        const cookies = JSON.parse(saved);
        if (cookies.steamLoginSecure) {
          if (!restoredPartitions.has(id)) {
            restoredPartitions.add(id);
            await applyCookies(cookies, id).catch(() => 0);
          }
          return {
            steamId: parseSteamIdFromCookie(cookies.steamLoginSecure) || id,
            cookies,
            source: 'stored',
          };
        }
      } catch {
        /* 备份损坏，按没有会话处理 */
      }
    }
    // 明确指定了账号：没有就是没有，不能拿别人的会话顶替
    if (explicit) return null;
  }

  // 没有当前账号 / 当前账号分区为空：沿用旧单分区行为
  const live = await readCookies();
  if (live.steamLoginSecure) {
    return {
      steamId: parseSteamIdFromCookie(live.steamLoginSecure) || null,
      cookies: live,
      source: 'live',
    };
  }
  return null;
}

/**
 * 把一份 Cookie 写回 persist:steam 分区。
 * 应用升级 / 分区被清理 / Electron 丢掉 session cookie 后，
 * 用加密存储里的备份恢复，避免"每次打开都要重新登录"。
 */
async function applyCookies(cookieMap, steamId) {
  const s = await preparePartition(steamId);
  let n = 0;
  for (const [name, value] of Object.entries(cookieMap || {})) {
    if (!name || value === null || value === undefined) continue;
    try {
      await s.cookies.set({
        url: 'https://steamcommunity.com/',
        name,
        value: String(value),
        path: '/',
      });
      n += 1;
    } catch {
      /* 单个 Cookie 写入失败不影响其它 */
    }
  }
  return n;
}

/* ------------------------- 分区迁移前的整目录快照 ------------------------- */

// 这些目录是 Chromium 的可重建缓存/日志，复制它们只会拖慢启动
const MIGRATION_SKIP_DIRS = new Set([
  'backup',
  'Cache',
  'Code Cache',
  'GPUCache',
  'DawnCache',
  'ShaderCache',
  'GrShaderCache',
  'logs',
  'Crashpad',
  'blob_storage',
]);

function copyDirSafe(src, dst, depth, counter) {
  if (depth > 8) return;
  let entries;
  try {
    entries = fs.readdirSync(src, { withFileTypes: true });
  } catch {
    return;
  }
  try {
    fs.mkdirSync(dst, { recursive: true });
  } catch {
    return;
  }
  for (const ent of entries) {
    const from = path.join(src, ent.name);
    const to = path.join(dst, ent.name);
    if (ent.isDirectory()) {
      if (MIGRATION_SKIP_DIRS.has(ent.name)) continue;
      copyDirSafe(from, to, depth + 1, counter);
    } else if (ent.isFile()) {
      try {
        fs.copyFileSync(from, to);
        counter.files += 1;
      } catch (err) {
        counter.failed += 1;
        try {
          logger.warn('迁移前备份单个文件失败', { file: ent.name, message: err && err.message });
        } catch { /* ignore */ }
      }
    }
  }
}

/**
 * 旧单分区 → 每账号分区之前，把整个 userData 目录快照一份。
 * 只做一次（settings.partitionMigrationBackupAt 标记），最多保留 3 份。
 * 目录里可能有个别 Chromium 锁文件，复制失败不阻断迁移，只记日志。
 */
function backupBeforeMigration() {
  const settings = store.getSettings();
  if (settings.partitionMigrationBackupAt) return { skipped: true };
  const base = store.baseDir;
  if (!base) return { skipped: true };
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const target = path.join(base, 'backup', `pre-migration-${stamp}`);
  const counter = { files: 0, failed: 0 };
  try {
    copyDirSafe(base, target, 0, counter);
    // 只保留最近 3 份迁移快照
    const root = path.join(base, 'backup');
    const dirs = fs
      .readdirSync(root)
      .filter((n) => /^pre-migration-/.test(n))
      .sort();
    for (const old of dirs.slice(0, Math.max(0, dirs.length - 3))) {
      try {
        fs.rmSync(path.join(root, old), { recursive: true, force: true });
      } catch { /* ignore */ }
    }
    store.setSettings({
      partitionMigrationBackupAt: Date.now(),
      partitionMigrationBackupPath: target,
      partitionMigrationBackupFiles: counter.files,
      partitionMigrationBackupFailed: counter.failed,
    });
    try {
      logger.info('分区迁移前整目录备份完成', { target, files: counter.files, failed: counter.failed });
    } catch { /* ignore */ }
    return { ok: true, target, ...counter };
  } catch (err) {
    try {
      logger.warn('分区迁移前整目录备份失败', { message: err && err.message });
    } catch { /* ignore */ }
    return { error: err && err.message };
  }
}

/**
 * 启动时恢复登录态：
 *   1) 分区里已有 steamLoginSecure → 直接算已登录（正常情况下就是这条路）；
 *   2) 没有的话，从加密存储里的 cookies:<steamId> 备份写回分区。
 * 返回 { loggedIn, steamId, source }。
 */
async function restoreSavedSession(steamIdHint) {
  const settings = store.getSettings();
  let migratedId = '';

  // 1) 旧单分区迁移（幂等）：把 persist:steam 里的会话复制到对应账号分区，
  //    之后所有请求都按账号隔离；旧分区保留，兼容尚未重新登录的场景。
  try {
    const legacy = await readCookies();
    const legacyId = parseSteamIdFromCookie(legacy.steamLoginSecure);
    if (legacyId && legacy.steamLoginSecure) {
      migratedId = legacyId;
      const target = await readCookies(legacyId);
      if (!target.steamLoginSecure) {
        // 真正发生迁移前先整目录快照，出问题可以直接拿回去
        backupBeforeMigration();
        await applyCookies(legacy, legacyId);
      }
      if (!settings.currentSteamId) {
        store.setSettings({ currentSteamId: legacyId });
        settings.currentSteamId = legacyId;
      }
    }
  } catch {
    /* 迁移失败不影响后面的备份恢复 */
  }

  // 2) 收集所有可能恢复的账号：显式 hint > 当前账号 > 迁移账号 > 本机账号
  const ids = [];
  if (steamIdHint) ids.push(String(steamIdHint));
  if (settings.currentSteamId) ids.push(String(settings.currentSteamId));
  if (migratedId) ids.push(migratedId);
  try {
    const accounts = require('./steamAccounts');
    const scan = accounts.scanAccounts();
    for (const u of scan.users || []) ids.push(String(u.steamId));
  } catch {
    /* ignore */
  }
  const unique = [...new Set(ids.filter(Boolean))];
  const preferred = steamIdHint ? String(steamIdHint) : String(settings.currentSteamId || migratedId || '');

  // 3) 逐个账号：分区已有 Cookie 就直接用；否则从加密备份恢复到它自己的分区
  for (const id of unique) {
    const live = await readCookies(id);
    if (live.steamLoginSecure) {
      if (!preferred || id === preferred) {
        return {
          loggedIn: true,
          source: 'live',
          steamId: parseSteamIdFromCookie(live.steamLoginSecure) || id,
          cookieCount: Object.keys(live).length,
        };
      }
      continue;
    }

    let raw = null;
    try {
      raw = store.readSecret(`cookies:${id}`);
    } catch {
      continue;
    }
    if (!raw) continue;
    let cookies = null;
    try {
      cookies = JSON.parse(raw);
    } catch {
      continue;
    }
    if (!cookies || !cookies.steamLoginSecure) continue;

    const targetId = parseSteamIdFromCookie(cookies.steamLoginSecure) || id;
    const n = await applyCookies(cookies, targetId);
    if (!n) continue;

    const now = await readCookies(targetId);
    if (!now.steamLoginSecure) continue;

    if (!store.getSettings().currentSteamId) {
      store.setSettings({ currentSteamId: targetId });
    }
    if (!preferred || targetId === preferred || id === preferred) {
      return {
        loggedIn: true,
        source: 'restored',
        steamId: parseSteamIdFromCookie(now.steamLoginSecure) || targetId,
        cookieCount: Object.keys(now).length,
      };
    }
  }

  // 4) 没有任何已知账号时，最后尝试一次旧的 unknown 备份
  try {
    const raw = store.readSecret('cookies:unknown');
    if (raw) {
      const cookies = JSON.parse(raw);
      const id = parseSteamIdFromCookie(cookies && cookies.steamLoginSecure);
      if (id) {
        await applyCookies(cookies, id);
        const now = await readCookies(id);
        if (now.steamLoginSecure) {
          store.setSettings({ currentSteamId: id });
          return { loggedIn: true, source: 'restored', steamId: id, cookieCount: Object.keys(now).length };
        }
      }
    }
  } catch {
    /* ignore */
  }

  return { loggedIn: false, source: 'none', steamId: steamIdHint || null, cookieCount: 0 };
}

/** 列出本地有会话的账号 */
async function listSessions() {
  const accounts = require('./steamAccounts');
  const scan = accounts.scanAccounts();
  const current = String(store.getSettings().currentSteamId || '') || (await currentSteamId());

  const rows = [];
  for (const u of scan.users) {
    let hasStored = false;
    try {
      hasStored = !!store.readSecret(`cookies:${u.steamId}`);
    } catch {
      hasStored = false;
    }
    const live = await readCookies(u.steamId);
    rows.push({
      steamId: u.steamId,
      personaName: u.personaName,
      accountName: u.accountName,
      online: !!current && String(u.steamId) === String(current),
      hasSession: hasStored || !!live.steamLoginSecure,
    });
  }
  return rows;
}

async function dropSession(steamId) {
  const id = steamId ? String(steamId) : '';
  if (id) {
    try {
      store.removeSecret(`cookies:${id}`);
    } catch {
      /* ignore */
    }
    restoredPartitions.delete(id);
  }
  try {
    const s = ses(id);
    const cookies = await s.cookies.get({ domain: 'steamcommunity.com' });
    await Promise.all(
      cookies.map((c) => s.cookies.remove(`https://${c.domain}${c.path}`, c.name))
    );
  } catch {
    /* 忽略清理失败 */
  }
  try {
    const current = String(store.getSettings().currentSteamId || '');
    if (id && current === id) store.setSettings({ currentSteamId: '' });
  } catch {
    /* ignore */
  }
  return { ok: true };
}

module.exports = {
  openLogin,
  openMobileConfWindow,
  restoreSavedSession,
  applyCookies,
  autoGetApiKey,
  fetchGamesFromCommunity,
  getSession,
  listSessions,
  dropSession,
  readCookies,
  readStoreCookies,
  authFetch,
  applyProxy,
  diagnoseProxy,
  forceDirect,
  partitionFor,
  preparePartition,
  currentSteamId,
  LOGIN_PARTITION,
  // 单测用
  _backupBeforeMigration: backupBeforeMigration,
  _copyDirSafe: copyDirSafe,
};
