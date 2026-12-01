'use strict';

const { BrowserWindow } = require('electron');
const session = require('./session');
const logger = require('./logger');

/**
 * 社区请求通道（第四次重写，务必读完再改）
 *
 * ★ 为什么不能用主进程直接 fetch ★
 * 前两版都试过在主进程发请求：
 *   1) 手动拼 Cookie 头  → 合并了两域，凭证串值，401/400
 *   2) 按域隔离 + session.fetch → 仍然 401/400
 * 原因是 Steam 的社区接口校验的不只是 Cookie：
 *   - Origin / Referer 必须来自 steamcommunity.com
 *   - Sec-Fetch-Site 必须是 same-origin
 *   - 部分接口还会核对 UA 与浏览器指纹、以及 sitelicense / webTradeEligibility
 * 从 Node 侧伪造这些头，Steam 一律判定为"非浏览器会话"，直接 401 / 400。
 *
 * ★ 本模块的做法 ★
 * 打开一个（默认隐藏的）BrowserWindow，导航到 https://steamcommunity.com/，
 * 用 executeJavaScript 在页面上下文里调用 fetch。
 * 此时请求由 Chromium 自己发出，Cookie 由浏览器内核按域注入，
 * Origin / Referer / Sec-Fetch 全部天然正确 —— 和用户在网页上点按钮毫无区别。
 * 这是唯一稳定拿到登录态数据的方式。
 *
 * ★ 可靠性改造（阶段一）★
 * 老版本所有请求共用一条模块级 Promise 链，而链上的任务没有超时。
 * Steam 或代理抖一下、隐藏窗口的渲染进程卡住，一个请求就永远不结束，
 * 后面的库存、查价、上架、体检全部排在它后面，表现为"所有接口一起挂，重启才好"。
 *
 * 现在保证：
 *   1) 页面内 fetch 自带 AbortController（默认 15 秒）；
 *   2) executeJavaScript 外层还有竞速超时（默认 20 秒）；
 *   3) 队列改成显式 FIFO，每个任务都有 deadline，卡住的任务会自行释放队列；
 *   4) 渲染进程崩溃 / 无响应会立即标记通道失效并重建；
 *   5) 看门狗每 30 秒检查一次，加载或任务异常超时也会强制重建；
 *   6) 窗口加载必须确认停在 steamcommunity.com 上，超时是 reject 而不是假装成功。
 *
 * ★ 多账号分区（阶段四）★
 * 每个账号一条独立通道：window / 队列 / 状态 / Cookie 全部按
 * persist:steam:<steamid> 隔离。调用方通过 options.steamId 指定账号；
 * 不传则使用旧单分区 persist:steam（当前账号的兼容通道）。
 * 通道空闲 5 分钟会销毁窗口（Cookie 留在分区里，下次请求自动重建）。
 *
 * 超时时间可以用环境变量在测试里调小：
 *   STEAMDESK_BRIDGE_LOAD_TIMEOUT_MS
 *   STEAMDESK_BRIDGE_SCRIPT_TIMEOUT_MS
 *   STEAMDESK_BRIDGE_FETCH_TIMEOUT_MS
 */

const COMMUNITY_HOME = process.env.STEAMDESK_BRIDGE_HOME || 'https://steamcommunity.com/';
// 写通道固定落在市场页：sellitem / removelisting 的 Referer 必须来自市场上下文
const MARKET_HOME = 'https://steamcommunity.com/market/';
const COMMUNITY_ORIGIN = (() => {
  try {
    return new URL(COMMUNITY_HOME).origin;
  } catch {
    return 'https://steamcommunity.com';
  }
})();

const LOAD_TIMEOUT_MS = Number(process.env.STEAMDESK_BRIDGE_LOAD_TIMEOUT_MS) || 25000;
const SCRIPT_TIMEOUT_MS = Number(process.env.STEAMDESK_BRIDGE_SCRIPT_TIMEOUT_MS) || 20000;
const PAGE_FETCH_TIMEOUT_MS = Number(process.env.STEAMDESK_BRIDGE_FETCH_TIMEOUT_MS) || 15000;
const WATCHDOG_MS = 30000;
const MAX_QUEUE = 200;
/** 通道空闲这么久就销毁窗口，控制多账号下的内存占用 */
const CHANNEL_IDLE_MS = 5 * 60 * 1000;

/**
 * 这些错误码常常不是真的断网，而是「代理工具已经关了，
 * Chromium 还记着启动时的系统代理」（典型 -130 ERR_PROXY_CONNECTION_FAILED）。
 * 首次命中时探一次代理、临时切直连再重试，避免用户被一个已经关掉的
 * 127.0.0.1:7890 卡到只能重启应用。
 */
const PROXY_FAIL_CODES = new Set([-130, -102, -105, -106, -109, -118]);

function bridgeLoadMessage(code, desc, extra = '') {
  return `无法打开 Steam 社区页（${code} ${desc}）${extra ? `；${extra}` : ''}；请检查网络或代理设置`;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function mkErr(code, message) {
  return Object.assign(new Error(message), { code });
}

function normalizeUrl(target) {
  if (/^https?:\/\//i.test(target)) return target;
  return COMMUNITY_ORIGIN + (String(target).startsWith('/') ? target : '/' + target);
}

/* --------------------------- 页面内脚本 ---------------------------- */

/**
 * 在页面上下文里执行的取数函数。
 * 必须自包含（会被 toString 序列化后注入），不能引用外部变量。
 *
 * AbortController 是这次改造加的：Chromium 的 fetch 默认没有超时，
 * 连接被黑洞时代码会一直等下去，进而占住整条通道队列。
 */
function inPageFetch(req) {
  return (async () => {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), Number(req.timeoutMs) || 15000);
    try {
      const method = String(req.method || 'GET').toUpperCase();
      const init = {
        method,
        credentials: 'include',
        cache: 'no-store',
        redirect: 'follow',
        headers: req.headers && typeof req.headers === 'object' ? req.headers : {},
        signal: ctl.signal,
      };
      if (req.body !== null && req.body !== undefined && method !== 'GET' && method !== 'HEAD') {
        init.body = req.body;
      }
      const res = await fetch(req.url, init);
      const text = await res.text();
      const headers = {};
      try {
        res.headers.forEach((v, k) => {
          headers[k] = v;
        });
      } catch (e) {
        /* ignore */
      }
      return {
        ok: !!res.ok,
        status: res.status,
        url: res.url,
        redirected: !!res.redirected,
        type: res.type,
        headers,
        body: text,
      };
    } catch (err) {
      return {
        error: String((err && err.message) || err),
        aborted: !!(err && (err.name === 'AbortError' || /abort/i.test(String(err.message || '')))),
      };
    } finally {
      clearTimeout(timer);
    }
  })();
}

/**
 * 在页面上下文里提交表单。
 *
 * ★ 为什么单独做一条通道 ★
 * sellitem / removelisting 这类接口的 sessionid 是**表单字段**，
 * Steam 会拿它和 Cookie 里的 sessionid 做比对。之前我们从加密存储里读
 * sessionid 再拼进表单，一旦 Cookie 在浏览器里轮换过（重新登录、手机令牌刷新），
 * 两边就对不上，Steam 直接回"session 校验失败"。
 * 现在改成：在页面里现读 document.cookie / g_sessionID，和浏览器实际发出的
 * Cookie 永远是同一份，杜绝这种错位。
 */
function inPagePostForm(req) {
  return (async () => {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), Number(req.timeoutMs) || 15000);
    try {
      // 优先用页面上的 g_sessionID：它是 Steam 服务端根据"这个页面收到的 Cookie"下发的值，
      // 和网页自己点出售时发的完全一致；document.cookie 只作兜底（可能有同名的多路径 Cookie）。
      const m = document.cookie.match(/(?:^|; )sessionid=([^;]+)/);
      const sid =
        (typeof g_sessionID !== 'undefined' && g_sessionID ? String(g_sessionID) : '') ||
        (m && m[1]) ||
        '';
      const body = new URLSearchParams(req.fields || {});
      if (sid) body.set('sessionid', sid);
      const res = await fetch(req.url, {
        method: 'POST',
        credentials: 'include',
        cache: 'no-store',
        redirect: 'follow',
        headers: req.headers || {},
        body: body.toString(),
        signal: ctl.signal,
      });
      const text = await res.text();
      return {
        ok: !!res.ok,
        status: res.status,
        url: res.url,
        redirected: !!res.redirected,
        body: text,
        sessionId: sid || '',
      };
    } catch (err) {
      return {
        error: String((err && err.message) || err),
        aborted: !!(err && (err.name === 'AbortError' || /abort/i.test(String(err.message || '')))),
      };
    } finally {
      clearTimeout(timer);
    }
  })();
}

/**
 * 执行一段页面脚本，并且一定在 deadline 内结束。
 *
 * executeJavaScript 在渲染进程卡住时不会 reject，所以只靠它自己不行。
 */
function runScriptOn(w, script, deadlineMs, label) {
  if (!w || w.isDestroyed()) {
    return Promise.reject(mkErr('E_BRIDGE', '会话通道未就绪'));
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(value);
    };
    const timer = setTimeout(() => {
      finish(mkErr('E_BRIDGE_TIMEOUT', `${label || '通道请求'}超时（${deadlineMs}ms）`));
    }, deadlineMs);

    try {
      w.webContents.executeJavaScript(script, true).then(
        (value) => finish(null, value),
        (err) => finish(err instanceof Error ? err : new Error(String(err)))
      );
    } catch (err) {
      finish(err instanceof Error ? err : new Error(String(err)));
    }
  });
}

/* ------------------------------ 通道 ------------------------------ */

/**
 * 一个账号（或旧单分区）对应一条通道。
 *
 * 老版本的状态全是模块级变量；现在收进类里，每个 steamId 一份。
 * 队列、看门狗、窗口重建的逻辑与阶段一保持一致，只是作用域从「全局」
 * 变成了「每个账号」——A 号窗口卡住不会连累 B 号。
 */
class Channel {
  constructor(steamId, role = 'read') {
    this.steamId = steamId ? String(steamId) : '';
    this.role = role === 'write' ? 'write' : 'read';
    this.partition = session.partitionFor(this.steamId);
    this.win = null;
    this.readyPromise = null;
    this.readyReject = null;
    this.state = 'none'; // none | loading | ready
    this.loadingStartedAt = 0;
    // 下一次打开通道时使用的入口页（默认社区首页；上架前会改成市场页）
    this.startUrl = null;
    this.lastError = null;
    this.lastActivityAt = Date.now();

    this.queue = [];
    this.busy = false;
    this.currentTask = null;
    this.idleTimer = null;
  }

  alive() {
    try {
      return (
        !!this.win &&
        !this.win.isDestroyed() &&
        !!this.win.webContents &&
        !this.win.webContents.isDestroyed() &&
        !this.win.webContents.isCrashed()
      );
    } catch {
      return false;
    }
  }

  /** 每次任务开始/结束时刷新空闲计时；空闲到期销毁窗口，Cookie 留在分区里 */
  touch() {
    this.lastActivityAt = Date.now();
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => this.destroyIdle(), CHANNEL_IDLE_MS);
    if (typeof this.idleTimer.unref === 'function') this.idleTimer.unref();
  }

  destroyIdle() {
    if (this.busy || this.queue.length) {
      this.touch();
      return;
    }
    this.resetWindow();
  }

  /** 丢掉当前窗口和加载状态；正在执行的任务会由它自己的 deadline 结束 */
  resetWindow() {
    const w = this.win;
    this.win = null;
    this.readyPromise = null;
    this.readyReject = null;
    this.state = 'none';
    this.loadingStartedAt = 0;
    if (w && !w.isDestroyed()) {
      try {
        w.destroy();
      } catch {
        /* ignore */
      }
    }
  }

  /** 通道彻底不可用：让等待加载的 ensure() 立刻失败，而不是干等到超时 */
  markBroken(reason) {
    const err = mkErr('E_BRIDGE', `会话通道不可用：${reason}`);
    this.lastError = err;
    const rj = this.readyReject;
    this.resetWindow();
    if (rj) {
      try {
        rj(err);
      } catch {
        /* ignore */
      }
    }
  }

  /* ------------------------------- 队列 ------------------------------- */

  /**
   * 显式 FIFO。
   *
   * 老版本用 `chain = chain.then(fn)` 串行化：任务没有 deadline 时，
   * 一个永不结束的 Promise 会让整条链永久停摆。现在每个任务自己保证
   * 在 deadline 内结束（页面 fetch 有 AbortController，外层有竞速超时，
   * ensure 有加载超时），pump 因此一定会继续往下走。
   */
  enqueue(fn, label) {
    if (this.queue.length >= MAX_QUEUE) {
      return Promise.reject(mkErr('E_BRIDGE_BUSY', '会话通道排队过多，请稍后再试'));
    }
    return new Promise((resolve, reject) => {
      this.queue.push({ fn, resolve, reject, label, enqueuedAt: Date.now(), startedAt: 0 });
      this.pump();
    });
  }

  pump() {
    if (this.busy || !this.queue.length) return;
    const task = this.queue.shift();
    this.busy = true;
    this.currentTask = task;
    task.startedAt = Date.now();
    this.lastActivityAt = task.startedAt;

    Promise.resolve()
      .then(task.fn)
      .then(
        (value) => task.resolve(value),
        (err) => task.reject(err)
      )
      .finally(() => {
        this.busy = false;
        this.currentTask = null;
        this.lastActivityAt = Date.now();
        this.touch();
        this.pump();
      });
  }

  stats() {
    return {
      partition: this.partition,
      role: this.role,
      steamId: this.steamId,
      state: this.state,
      busy: this.busy,
      queued: this.queue.length,
      current: this.currentTask ? this.currentTask.label : null,
      currentMs: this.currentTask ? Date.now() - this.currentTask.startedAt : 0,
      idleMs: this.win ? Date.now() - this.lastActivityAt : 0,
    };
  }

  runScript(script, deadlineMs, label) {
    return runScriptOn(this.win, script, deadlineMs, label);
  }

  /* ---------------------------- 窗口生命周期 ---------------------------- */

  /** 打开/复用通道窗口。加载失败或超时会 reject（不再"假装成功"）。 */
  async ensure() {
    if (this.state === 'ready' && this.alive()) return;
    if (this.state === 'loading' && this.readyPromise) return this.readyPromise;

    this.resetWindow();

    // 注册分区并应用代理：多账号下每个账号的请求都要走设置里的 loginProxy
    await session.preparePartition(this.steamId).catch(() => {});

    this.state = 'loading';
    this.loadingStartedAt = Date.now();

    const w = new BrowserWindow({
      show: false,
      width: 1180,
      height: 820,
      title: 'SteamDesk 会话通道',
      backgroundColor: '#1B2838',
      autoHideMenuBar: true,
      skipTaskbar: true,
      webPreferences: {
        partition: this.partition,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webSecurity: true,
        backgroundThrottling: false,
        spellcheck: false,
      },
    });
    this.win = w;
    this.touch();

    // 渲染进程崩溃 / 页面无响应：立即标记失效，下一次请求会重建窗口。
    // 老版本只监听 closed，崩溃后 isDestroyed() 仍是 false，窗口"活着但不能用"。
    w.webContents.on('render-process-gone', (_e, details) => {
      if (this.win !== w) return;
      const reason = (details && details.reason) || 'unknown';
      this.markBroken(`渲染进程退出（${reason}）`);
    });
    w.on('unresponsive', () => {
      if (this.win !== w) return;
      this.markBroken('页面无响应');
    });
    w.on('closed', () => {
      if (this.win !== w) return;
      this.win = null;
      this.readyPromise = null;
      this.state = 'none';
      const rj = this.readyReject;
      this.readyReject = null;
      if (rj) rj(mkErr('E_BRIDGE_LOAD', '会话通道窗口已关闭'));
    });

    this.readyPromise = new Promise((resolve, reject) => {
      let settled = false;
      let reloaded = false;
      let proxyRetried = false;
      let proxyNote = '';
      let timer = null;

      const settle = (err) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        this.readyReject = null;
        if (err) {
          this.state = 'none';
          this.resetWindow();
          reject(err);
        } else {
          this.state = 'ready';
          resolve();
        }
      };

      this.readyReject = (err) => settle(err || mkErr('E_BRIDGE_LOAD', '会话通道已失效'));

      timer = setTimeout(() => {
        settle(mkErr('E_BRIDGE_LOAD', `打开 Steam 社区页超时（${LOAD_TIMEOUT_MS}ms），请检查网络或代理设置`));
      }, LOAD_TIMEOUT_MS);

      // ★ 必须确认真的停在社区页上 ★
      // 老版本 20 秒后无条件 resolve，即使页面还在加载甚至停在 about:blank，
      // 后续注入的 fetch 会因为 Origin 不匹配被浏览器拦下，表现为莫名的请求失败。
      w.webContents.on('did-finish-load', () => {
        if (this.win !== w || settled) return;
        const url = String(w.webContents.getURL() || '');
        if (!url.startsWith(COMMUNITY_ORIGIN)) {
          if (!reloaded) {
            reloaded = true;
            w.loadURL(COMMUNITY_HOME).catch(() => {});
            return;
          }
          settle(mkErr('E_BRIDGE_LOAD', `会话通道停在了非预期页面：${url.slice(0, 100)}`));
          return;
        }
        settle();
      });

      w.webContents.on('did-fail-load', (_e, code, desc, _url, isMainFrame) => {
        if (isMainFrame === false) return;
        // -3 = ERR_ABORTED：主动重载/跳转打断上一次导航，不是网络失败
        if (code === -3) return;

        // 首次代理类错误：探测当前代理，若无人在监听就临时切直连重试一次。
        // 这样「Clash 关了但 Chromium 还走 7890」不用重启应用也能恢复。
        if (!proxyRetried && PROXY_FAIL_CODES.has(code)) {
          proxyRetried = true;
          (async () => {
            let info = null;
            try {
              info = await session.diagnoseProxy(this.steamId);
            } catch {
              /* 探测失败不影响重试 */
            }
            if (info && info.proxy) {
              proxyNote =
                info.reachable === false
                  ? `代理 ${info.proxy} 连不上（端口未监听）`
                  : info.reachable === true
                    ? `代理 ${info.proxy} 连接异常`
                    : `代理 ${info.proxy} 请求失败`;
            }
            logger.warn('会话通道加载失败，临时改用直连重试', {
              code,
              desc,
              steamId: this.steamId || '',
              proxy: (info && info.proxy) || '',
              reachable: info ? info.reachable : null,
            });
            try {
              await session.forceDirect(this.steamId);
            } catch {
              /* 切换失败也继续重试，至少清掉一次旧配置 */
            }
            if (this.win !== w || settled) return;
            try {
              await w.loadURL(entry);
            } catch (err) {
              settle(
                mkErr(
                  'E_BRIDGE_LOAD',
                  bridgeLoadMessage(
                    code,
                    desc,
                    `${proxyNote ? proxyNote + '，' : ''}改用直连仍失败：${err.message}`
                  )
                )
              );
            }
          })();
          return;
        }

        settle(
          mkErr(
            'E_BRIDGE_LOAD',
            bridgeLoadMessage(
              code,
              desc,
              proxyRetried ? `${proxyNote ? proxyNote + '，' : ''}已临时改用直连仍失败` : ''
            )
          )
        );
      });

      const entry = this.startUrl || (this.role === 'write' ? MARKET_HOME : COMMUNITY_HOME);
      this.startUrl = null; // 一次性生效，后续窗口仍回首页
      w.loadURL(entry).catch((err) => {
        settle(mkErr('E_BRIDGE_LOAD', `无法打开 Steam 社区页：${err.message}`));
      });
    });

    try {
      await this.readyPromise;
    } catch (err) {
      this.lastError = err;
      throw err;
    }
  }

  /* ------------------------------ 对外请求 ------------------------------ */

  async postFormInPage(target, fields, options = {}) {
    const url = normalizeUrl(target);
    const payload = {
      url,
      fields: fields || {},
      headers: options.headers || {},
      timeoutMs: Math.min(Number(options.timeoutMs) || PAGE_FETCH_TIMEOUT_MS, PAGE_FETCH_TIMEOUT_MS),
    };
    return this.enqueue(async () => {
      await this.ensure();
      if (!this.alive()) {
        throw mkErr('E_BRIDGE', '会话通道未就绪，请重试');
      }
      const script = `(${inPagePostForm.toString()})(${JSON.stringify(payload)})`;
      let raw;
      try {
        raw = await this.runScript(script, SCRIPT_TIMEOUT_MS, '页面表单提交');
      } catch (err) {
        this.markBroken(err.message || '表单提交失败');
        throw err.code ? err : mkErr('E_BRIDGE', `会话通道请求失败：${err.message}`);
      }
      if (!raw || typeof raw !== 'object') {
        this.markBroken('返回为空');
        throw mkErr('E_BRIDGE', '会话通道返回为空');
      }
      if (raw.error) {
        throw mkErr('E_BRIDGE_NET', `页面内请求失败：${raw.error}${raw.aborted ? '（超时）' : ''}`);
      }
      const wrapped = wrap(raw);
      wrapped.sessionId = raw.sessionId || '';
      wrapped.sessionIdLen = String(raw.sessionId || '').length;
      wrapped.channel = 'page';
      return wrapped;
    }, `post ${url}`);
  }

  /**
   * 提交表单到社区接口（sessionid 由页面自己补上）。
   *
   * 只有"窗口根本没加载起来"（E_BRIDGE_LOAD）才回落到 Cookie 通道：
   * 那种情况下请求确定没有发出去，回落是安全的。
   * 超时 / 通道中途失效不回落到 authFetch —— 无法确认 POST 是否已被 Steam 处理，
   * 重发可能造成重复上架。
   */
  async postForm(target, fields, options = {}) {
    try {
      return await this.postFormInPage(target, fields, options);
    } catch (err) {
      if (err && err.code === 'E_BRIDGE_LOAD') {
        const ses = await session.getSession(this.steamId);
        const sid = ses && ses.cookies ? ses.cookies.sessionid : '';
        const body = new URLSearchParams(fields || {});
        if (sid) body.set('sessionid', sid);
        const res = await session.authFetch(
          normalizeUrl(target),
          {
            method: 'POST',
            headers: { ...(options.headers || {}) },
            body: body.toString(),
          },
          this.steamId
        );
        try {
          res.channel = 'fallback';
          res.sessionIdLen = String(sid || '').length;
        } catch {
          /* Response 可能只读，标记失败不影响结果 */
        }
        return res;
      }
      throw err;
    }
  }

  /**
   * 在社区页上下文里发一次请求。
   * 返回 Response 形状对象；网络层失败抛 E_BRIDGE / E_BRIDGE_LOAD / E_BRIDGE_TIMEOUT。
   *
   * GET 在通道故障（超时、窗口崩溃）时会自动重建窗口重试一次；
   * POST 走 postFormInPage，不做自动重试。
   */
  async request(target, options = {}) {
    const url = normalizeUrl(target);
    const method = String(options.method || 'GET').toUpperCase();
    const headers = { ...(options.headers || {}) };
    const payload = {
      url,
      method,
      headers,
      body: options.body === undefined || options.body === null ? null : String(options.body),
      timeoutMs: Math.min(Number(options.timeoutMs) || PAGE_FETCH_TIMEOUT_MS, PAGE_FETCH_TIMEOUT_MS),
    };

    const deadline = Number(options.deadlineMs) || SCRIPT_TIMEOUT_MS;
    const retryable = new Set(['E_BRIDGE_TIMEOUT', 'E_BRIDGE', 'E_BRIDGE_NET']);
    let attempt = 0;

    for (;;) {
      attempt += 1;
      try {
        return await this.enqueue(async () => {
          await this.ensure();
          if (!this.alive()) {
            throw mkErr('E_BRIDGE', '会话通道未就绪，请重试');
          }
          const script = `(${inPageFetch.toString()})(${JSON.stringify(payload)})`;
          let raw;
          try {
            raw = await this.runScript(script, deadline, '页面请求');
          } catch (err) {
            this.markBroken(err.message || '页面请求失败');
            throw err.code ? err : mkErr('E_BRIDGE', `会话通道请求失败：${err.message}`);
          }
          if (!raw || typeof raw !== 'object') {
            this.markBroken('返回为空');
            throw mkErr('E_BRIDGE', '会话通道返回为空');
          }
          if (raw.error) {
            throw mkErr('E_BRIDGE_NET', `页面内请求失败：${raw.error}${raw.aborted ? '（超时）' : ''}`);
          }
          return wrap(raw);
        }, `request ${url}`);
      } catch (err) {
        if (method === 'GET' && attempt < 2 && retryable.has(err && err.code)) {
          continue;
        }
        throw err;
      }
    }
  }

  /** 读通道页面里的 sessionid（g_sessionID 与 document.cookie 各取一份） */
  pageSessionInfo() {
    return this.enqueue(async () => {
      await this.ensure();
      if (!this.alive()) return null;
      return this.runScript(
        `(function(){
          var m = document.cookie.match(/(?:^|; )sessionid=([^;]+)/);
          return {
            cookie: (m && m[1]) || '',
            g: (typeof g_sessionID !== 'undefined' ? String(g_sessionID) : ''),
            url: location.href,
            steamId: (typeof g_steamID !== 'undefined' ? String(g_steamID) : '')
          };
        })()`,
        Math.min(8000, SCRIPT_TIMEOUT_MS),
        '读取页面会话'
      );
    }, 'pageSessionInfo');
  }

  /**
   * 保证通道页面停在指定社区页上（已经是就不重开）。
   *
   * ★ 为什么重要 ★
   * Steam 的市场写接口（removelisting / sellitem）会看 Referer 是否来自市场页。
   * 通道默认停在社区首页，从首页发出的下架请求会被 Steam 直接回 400，
   * 而网页上点「下架」永远不会出这个错——差别就在这里。
   */
  ensurePage(target) {
    const want = normalizeUrl(target);
    return this.enqueue(async () => {
      if (this.state === 'ready' && this.alive()) {
        let cur = '';
        try {
          cur = await this.runScript('location.href', Math.min(5000, SCRIPT_TIMEOUT_MS), '读取当前页');
        } catch {
          /* 取不到就当作不在目标页 */
        }
        if (cur && String(cur).split('#')[0].startsWith(want)) {
          return { ok: true, reused: true, url: cur };
        }
      }
      this.startUrl = want;
      this.resetWindow();
      await this.ensure();
      return { ok: true, reused: false, url: want };
    }, 'ensurePage');
  }

  /** 强制刷新通道：重新导航到社区首页，让 Steam 重新下发社区侧 Cookie */
  refresh(target) {
    return this.enqueue(async () => {
      this.startUrl = target ? normalizeUrl(target) : null;
      this.resetWindow();
      await this.ensure();
      return { ok: true };
    }, 'refresh');
  }

  showWindow() {
    return this.enqueue(async () => {
      await this.ensure();
      if (!this.alive()) return { ok: false };
      this.win.setSkipTaskbar(false);
      this.win.show();
      this.win.focus();
      return { ok: true };
    }, 'showWindow');
  }

  hideWindow() {
    if (this.alive()) {
      this.win.hide();
      this.win.setSkipTaskbar(true);
    }
    return { ok: true };
  }
}

/* ---------------------------- 通道注册表 ---------------------------- */

const channels = new Map();
// 每个 (账号, 读写) 一个隐藏窗口。账号很多时不能无限增长：
// 超过上限先回收最久没活动、且没有排队任务的通道（Cookie 留在分区里，下次重建即可）。
const MAX_CHANNELS = 8;

function channelKey(ch) {
  return `${ch.steamId}|${ch.role}`;
}

function evictOneIdleChannel() {
  let victim = null;
  let victimAt = Infinity;
  for (const ch of channels.values()) {
    if (ch.busy || ch.queue.length) continue;
    if (ch.lastActivityAt < victimAt) {
      victim = ch;
      victimAt = ch.lastActivityAt;
    }
  }
  if (!victim) return false;
  channels.delete(channelKey(victim));
  victim.resetWindow();
  return true;
}

/**
 * 每个 (账号, 读/写) 一条通道。
 * 读窗口停在社区首页，写窗口停在市场页；两者共用同一个分区（Cookie 天然一致），
 * 但队列/窗口互相独立——大批量拉库存不会把 sellitem 堵在后面。
 */
function channelFor(steamId, role = 'read') {
  const id = steamId ? String(steamId) : '';
  const r = role === 'write' ? 'write' : 'read';
  const key = `${id}|${r}`;
  let ch = channels.get(key);
  if (!ch) {
    if (channels.size >= MAX_CHANNELS) evictOneIdleChannel();
    ch = new Channel(id, r);
    channels.set(key, ch);
  }
  return ch;
}

/** 系统从睡眠恢复 / 网络切换后调用：丢掉所有空闲窗口，下一次请求重建 */
function destroyIdleAll() {
  let n = 0;
  for (const [key, ch] of channels) {
    if (ch.busy || ch.queue.length) continue;
    channels.delete(key);
    ch.resetWindow();
    n += 1;
  }
  return n;
}

/**
 * 看门狗：即使某个任务绕过了 deadline（未来改代码时可能出现），
 * 也不能让通道无限期停在加载中或执行中。每个账号通道单独检查。
 */
const watchdog = setInterval(() => {
  const now = Date.now();
  for (const ch of channels.values()) {
    try {
      if (ch.state === 'loading' && ch.loadingStartedAt && now - ch.loadingStartedAt > LOAD_TIMEOUT_MS + 10000) {
        ch.markBroken('加载超时（看门狗）');
        continue;
      }
      if (ch.busy && ch.currentTask && ch.currentTask.startedAt && now - ch.currentTask.startedAt > SCRIPT_TIMEOUT_MS + 15000) {
        ch.markBroken('任务卡住（看门狗）');
      }
    } catch {
      /* 看门狗自身不能抛 */
    }
  }
}, WATCHDOG_MS);
if (typeof watchdog.unref === 'function') watchdog.unref();

/* ------------------------------ 公共工具 ------------------------------ */

/** 把页面返回包装成 Response 形状，让调用方代码保持简单 */
function wrap(raw) {
  const body = typeof raw.body === 'string' ? raw.body : '';
  return {
    ok: !!raw.ok,
    status: Number(raw.status) || 0,
    url: raw.url || '',
    redirected: !!raw.redirected,
    headers: raw.headers || {},
    body,
    text: async () => body,
    json: async () => JSON.parse(body),
  };
}

/** 判断返回体是不是被踢到登录页 */
function looksLikeLogin(r) {
  if (!r) return false;
  if (/\/login|signin/i.test(String(r.url || ''))) return true;
  if (r.status === 401) return true;
  const head = String(r.body || '').slice(0, 4000);
  if (/name="loginForm"|id="login_form"|g_steamID\s*=\s*false/.test(head)) return true;
  if (/^\s*</.test(head) && /Sign In|登录/i.test(head) && !/market_listing|inventory/i.test(head)) return true;
  return false;
}

/** 从 HTML 里抓 SteamID64（登录页会带 g_steamID） */
function extractSteamId(body) {
  const m = String(body || '').match(/g_steamID\s*=\s*["'](\d{17})["']/);
  return m ? m[1] : null;
}

/** 只留前 4 位，避免把会话凭证写进日志 */
function maskSid(s) {
  const v = String(s || '');
  return v ? `${v.slice(0, 4)}…(${v.length})` : '';
}

/* ------------------------------ 公共 API ------------------------------ */

/**
 * 兼容旧调用方的别名。
 *
 * ★ 不再回落到 session.authFetch ★
 * 那条通道用 Node 侧拼 Cookie 发请求，Steam 会按 Origin/Referer 校验返回 401/400，
 * 最终把「通道加载失败」伪装成「登录失效」。现在通道失败就如实抛 E_BRIDGE*，
 * 由 net/client 决定是否重试或切换备用接口。
 */
function communityFetch(target, options = {}) {
  return channelFor(options.steamId, options.role).request(target, options);
}

function request(target, options = {}) {
  return channelFor(options.steamId, options.role).request(target, options);
}

/** 写接口一律走写通道（市场页上下文 + 独立队列，不被读任务堵住） */
function postForm(target, fields, options = {}) {
  return channelFor(options.steamId, 'write').postForm(target, fields, options);
}

function refresh(target, options = {}) {
  return channelFor(options.steamId, options.role).refresh(target);
}

function ensurePage(target, options = {}) {
  return channelFor(options.steamId, options.role).ensurePage(target);
}

function ensure(steamId, role = 'read') {
  return channelFor(steamId, role).ensure();
}

function pageSessionInfo(steamId, role = 'read') {
  return channelFor(steamId, role).pageSessionInfo();
}

function showWindow(steamId, role = 'read') {
  return channelFor(steamId, role).showWindow();
}

function hideWindow(steamId, role = 'read') {
  return channelFor(steamId, role).hideWindow();
}

/**
 * 会话自检。给"账号管理"页用，输出不含任何 Cookie 值。
 * 返回 { partition, cookies:{...}, loggedIn, steamId, probe, queue }
 */
async function diagnose(steamId) {
  const ch = channelFor(steamId, 'read');
  const out = {
    partition: ch.partition,
    cookies: { community: [], store: [] },
    loggedIn: false,
    steamId: null,
    probe: null,
    bridgeReady: false,
    error: null,
    queue: queueStats(steamId),
  };

  try {
    const comm = await session.readCookies(steamId);
    out.cookies.community = Object.keys(comm).sort();
    out.cookies.hasSessionId = !!comm.sessionid;
    out.cookies.hasLoginSecure = !!comm.steamLoginSecure;
    try {
      const st = await session.readStoreCookies(steamId);
      out.cookies.store = Object.keys(st).sort();
    } catch {
      /* ignore */
    }
  } catch (err) {
    out.error = `读取 Cookie 失败：${err.message}`;
  }

  // sessionid 一致性：表单里的 sessionid 必须和 Cookie 里的一致，否则 sellitem 会回 Session mismatch
  try {
    const jar = await session.readCookies(steamId);
    const jarSid = jar.sessionid || '';
    const page = await ch.pageSessionInfo();
    out.session = {
      jar: maskSid(jarSid),
      page: page ? maskSid(page.cookie) : '',
      gSession: page ? maskSid(page.g) : '',
      pageUrl: page ? page.url : '',
      pageSteamId: page ? page.steamId : '',
      match: !!(jarSid && page && page.cookie && jarSid === page.cookie),
    };
  } catch (err) {
    out.session = { error: err.message };
  }

  try {
    const res = await ch.request('/my/profile', { headers: { Accept: 'text/html,application/xhtml+xml' } });
    out.bridgeReady = true;
    out.probe = { status: res.status, url: res.url };
    out.steamId = extractSteamId(res.body);
    out.loggedIn = !looksLikeLogin(res) && !!out.steamId;
    if (!out.loggedIn && !res.url.includes('/login')) {
      // 有些账号 profile 页被限但不是未登录，用 market 再确认一次
      const m = await ch.request('/market/', { headers: { Accept: 'text/html' } });
      out.probe.marketStatus = m.status;
      out.steamId = out.steamId || extractSteamId(m.body);
      out.loggedIn = !!out.steamId || /my_listing|market_listing_row|favorite/.test(String(m.body || ''));
    }
  } catch (err) {
    out.error = out.error || err.message;
  }

  out.queue = queueStats(steamId);
  return out;
}

/**
 * 队列状态；带 steamId 查该账号，不带返回当前通道 + 所有通道摘要。
 * 注意：查状态不能顺手创建通道，否则打开一次健康页就会凭空多出隐藏窗口。
 */
function queueStats(steamId, role = 'read') {
  const id = steamId ? String(steamId) : '';
  const r = role === 'write' ? 'write' : 'read';
  const ch = channels.get(`${id}|${r}`);
  const stats = ch
    ? ch.stats()
    : {
        partition: session.partitionFor(id),
        role: r,
        steamId: id,
        state: 'none',
        busy: false,
        queued: 0,
        current: null,
        currentMs: 0,
        idleMs: 0,
      };
  stats.channels = [...channels.values()].map((c) => ({
    partition: c.partition,
    role: c.role,
    state: c.state,
    busy: c.busy,
    queued: c.queue.length,
  }));
  stats.maxChannels = MAX_CHANNELS;
  return stats;
}

module.exports = {
  request,
  postForm,
  communityFetch,
  refresh,
  ensurePage,
  diagnose,
  showWindow,
  hideWindow,
  ensure,
  pageSessionInfo,
  queueStats,
  destroyIdleAll,
  looksLikeLogin,
  extractSteamId,
  get lastError() {
    const ch = channels.get('|read');
    return ch ? ch.lastError : null;
  },
};
