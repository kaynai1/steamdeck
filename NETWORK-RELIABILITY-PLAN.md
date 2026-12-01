# SteamDesk 网络层可靠性改造方案

> 版本：v1（2026-12-01）
> 目标版本：2.7.x
> 范围：`main/steamBridge.js`、`main/session.js`、所有访问 Steam 的业务模块

---

## 1. 目标与非目标

### 目标

1. **单点故障不再扩散**：一次超时、断网、429、窗口崩溃，只影响那一个请求，不会让整个软件的 Steam 功能永久卡死。
2. **所有出站请求有统一超时、限速、重试、错误分类和指标**。
3. **错误信息可行动**：用户能分清「再试一次」「重新登录」「换代理」。
4. **多账号身份正确**：操作哪个账号，就用哪个账号的会话。
5. **429 显著下降**：全局限速 + 自适应退避，而不是各模块各自为战。

### 非目标

- 不替换「隐藏浏览器窗口」这个方案。Steam 社区接口校验 Origin / Referer / Sec-Fetch / 指纹，用 Node 侧 HTTP 客户端伪造会稳定 401/400（代码注释里已经验证过两次）。
- 不提高并发来「变快」。在 Steam 的限流面前，并发只会更快撞墙。
- 不重写业务逻辑（定价、风控、策略保持不变）。

---

## 2. 问题模型：为什么是「偶尔全部一起挂」

```
业务模块
   │  inventory / seller / market / guard / sessionWatch ...
   ▼
steamBridge.request()  ──►  enqueue()  ──►  全局 chain（模块级单条 Promise 链）
                                              │
                                              ▼
                                    隐藏 BrowserWindow
                                    executeJavaScript(fetch)
```

四个结构性缺陷叠加：

| # | 缺陷 | 位置 | 后果 |
|---|---|---|---|
| 1 | `executeJavaScript` 无超时 | `steamBridge.js:210`、`:354` | 渲染进程卡住 → Promise 永不结束 |
| 2 | 页内 `fetch` 无 `AbortController` | `steamBridge.js:99`、`:147` | 连接被黑洞 → 请求挂到 TCP 超时（数分钟） |
| 3 | 全局单条 `chain` 串行 | `steamBridge.js:71` | 一个任务卡住，**后面所有请求永远排队** |
| 4 | 窗口只监听 `closed` | `steamBridge.js:316` | 渲染进程崩溃后 `isDestroyed()` 仍为 false，窗口「活着但不能用」 |

所以「时不时挂掉」的真实过程是：Steam 或代理抖了一下 → 一个页内 fetch 挂住 → 整条 chain 被它占住 → 库存、查价、上架、体检全部停在排队状态 → 重启软件才恢复。

其余问题见第 3 节各模块设计。

---

## 3. 目标架构

```
业务模块（inventory / seller / market / health / priceGuard ...）
        │
        ▼
┌──────────────────────────────────────────────┐
│ net/client.js                                │
│  · 统一入口 request(spec)                     │
│  · 错误分类 / 重试决策 / 熔断 / 指标            │
│  · 优先级（interactive / background）          │
└──────────────┬───────────────────────────────┘
               │ acquire()
               ▼
┌──────────────────────────────────────────────┐
│ net/limiter.js                               │
│  · 全局令牌桶（默认 20 次/分，burst 5）         │
│  · 429 处罚：全局暂停 + 降速 + 缓慢恢复         │
│  · interactive 优先于 background               │
└──────────────┬───────────────────────────────┘
               │
     ┌─────────┴──────────┐
     ▼                    ▼
┌───────────────┐   ┌────────────────────┐
│ bridge 传输    │   │ electron 传输       │
│ 登录态社区接口  │   │ 公开接口 / 商店域    │
│ 窗口池 + 超时   │   │ net.fetch + 代理    │
│ 崩溃重建        │   │ AbortSignal.timeout │
└───────────────┘   └────────────────────┘
```

两条传输通道按「是否需要登录态」和「是否会被 Steam 校验浏览器上下文」选择，不再用一条通道兜底所有场景。

---

## 4. 模块设计

### 4.1 统一客户端 `net/client.js`

```js
request({
  url,
  method = 'GET',
  headers = {},
  body,                 // 字符串或 URLSearchParams
  auth = 'community',   // none | community | store
  timeoutMs = 20000,
  retries = 0,          // 只有幂等 GET 才允许 > 0
  priority = 'interactive', // interactive | background
  idempotent = false,
  expect = 'json',      // json | text | any
  label,                // 日志/指标用，如 'inventory.page'
})
→ { ok, status, headers, body, json, channel, ms, attempts }
```

请求管线：

```js
async function request(spec) {
  const startedAt = Date.now();
  let attempt = 0;

  for (;;) {
    await limiter.acquire({ kind: hostKind(spec.url), priority: spec.priority });

    let res;
    try {
      res = await transportOf(spec).send(spec);   // 自带超时
    } catch (raw) {
      const err = classify(raw);
      metrics.record(spec, err, Date.now() - startedAt);
      if (!shouldRetry(err, spec, attempt)) throw err;
      await backoff(attempt++, err);
      continue;
    }

    if (res.status === 429) {
      const wait = retryAfterMs(res) || 20000;
      limiter.penalize(hostKind(spec.url), wait);   // 全局暂停，而不是单请求重试
      const err = mkErr('E_RATE_LIMIT', `Steam 限流，${Math.ceil(wait / 1000)} 秒后恢复`, { retryable: true });
      metrics.record(spec, err, Date.now() - startedAt);
      if (!shouldRetry(err, spec, attempt)) throw err;
      attempt++;
      continue;
    }

    if (res.status >= 500) { /* 同上，按 E_UPSTREAM_5XX 退避 */ }
    if (res.status === 401 || res.status === 403 || looksLikeLogin(res)) {
      throw mkErr('E_AUTH', '登录态已失效，请重新登录', { retryable: false, status: res.status });
    }

    metrics.record(spec, null, Date.now() - startedAt);
    return parseBody(res, spec.expect);
  }
}
```

要点：

- **超时在传输层内部完成**，client 不依赖上层打断；
- 429 的退避作用在**全局限速器**上，避免 3 个 worker 同时各自重试再次撞墙；
- 指标在每一层出口记录一次，不重复计数。

### 4.2 统一错误模型 `net/errors.js`

| code | 含义 | 可重试 | 用户提示 |
|---|---|---|---|
| `E_NET_TIMEOUT` | 连接/响应超时 | 是 | 网络超时，正在重试… |
| `E_NET_RESET` | ECONNRESET / ENOTFOUND / 代理断开 | 是 | 网络中断 |
| `E_CHANNEL_DOWN` | 桥接窗口不可用/崩溃 | 重建后一次 | 会话通道重连中 |
| `E_CHANNEL_TIMEOUT` | `executeJavaScript` 超时 | 重建后一次 | 通道无响应，已重建 |
| `E_RATE_LIMIT` | 429 | 是 | Steam 限流，N 秒后恢复 |
| `E_UPSTREAM_5XX` | 500–599 | 是（GET） | Steam 服务异常 |
| `E_AUTH` | 401/403/登录页 | 否 | 请重新登录 |
| `E_BAD_RESPONSE` | 该是 JSON 却是 HTML | 否 | 返回异常，附前 200 字符 |
| `E_UPSTREAM_BIZ` | `success:false` 等业务失败 | 否 | 原样透出 Steam 文案 |
| `E_CIRCUIT_OPEN` | 熔断中 | 否 | 连续失败，稍后再试 |

**关键约束：通道故障必须映射成 `E_CHANNEL_*`，绝不能映射成 `E_AUTH`。** 现在的回落路径 `communityFetch → session.authFetch` 正是把 401 伪装成「登录失效」的来源。

### 4.3 桥接传输 `net/transport/bridge.js`

保留现有思路，改掉四件事：

#### (1) 状态机

```
none ──ensure()──► loading ──did-finish-load──► ready
                     │                          │
                     │ 30s 未完成 / 失败          │ render-process-gone
                     ▼                          ▼
                    dead ◄──────────────────────┘
```

- `ensure()` 在超时时 **reject**，不再 resolve（当前 `steamBridge.js:305` 是 resolve）；
- 加载完成后校验 `webContents.getURL()` 的 origin 必须是 `steamcommunity.com`，否则重建一次；
- 每次请求前检查 `webContents.isCrashed()`。

#### (2) 任务级超时 + 队列永不锁死

```js
// 页内 fetch 自带 abort
const ctl = new AbortController();
const timer = setTimeout(() => ctl.abort(), req.timeoutMs || 15000);
try {
  const res = await fetch(req.url, { ...init, signal: ctl.signal });
  ...
} finally {
  clearTimeout(timer);
}
```

```js
// 外层再兜一层，防止渲染进程本身卡住
function runScript(win, script, deadlineMs) {
  return Promise.race([
    win.webContents.executeJavaScript(script, true),
    new Promise((_, rej) =>
      setTimeout(
        () => rej(Object.assign(new Error('通道超时'), { code: 'E_CHANNEL_TIMEOUT' })),
        deadlineMs
      )
    ),
  ]);
}
```

队列从「Promise 链」改为「显式 FIFO + 每任务 deadline」：

```js
function pump() {
  if (busy || !queue.length) return;
  busy = true;
  const task = queue.shift();
  runTaskWithDeadline(task)       // 一定会在 deadline 内结束
    .then(task.resolve, task.reject)
    .finally(() => { busy = false; pump(); });
}
```

这是**根因修复**：即使某个任务真的卡住，它也会在 25 秒后释放队列，而不是永远占着。

#### (3) 崩溃与看门狗

```js
wc.on('render-process-gone', () => markDead('renderer-crashed'));
wc.on('unresponsive', () => markDead('unresponsive'));
win.on('closed', () => markDead('closed'));

// 30 秒一次：loading 超过 40 秒，或队列非空且 40 秒无进展 → 重建
setInterval(watchdog, 30000);
```

#### (4) 两个窗口，读写分离

| 窗口 | 入口页 | 用途 |
|---|---|---|
| `readWin` | `https://steamcommunity.com/` | 库存、挂单同步、历史行情、订单簿、体检 |
| `writeWin` | `https://steamcommunity.com/market/` | sellitem、removelisting、手机确认 |

同一个 `persist` 分区，Cookie 天然共享；写入操作串行、读取操作互不阻塞，避免一次上架刷新拖住整页库存。

空闲 5 分钟销毁 `readWin`（Cookie 在分区里不会丢），控制内存。

#### (5) 删除 `authFetch` 回落

`communityFetch` 在桥接失败后回落 `session.authFetch`（`steamBridge.js:378`），而这条通道按作者自己的注释会被 Steam 401/400。它唯一的价值是「看起来没崩」，代价是误报登录失效。

- 需要登录态的接口：通道失败就是 `E_CHANNEL_DOWN`，重建后重试一次，再失败就如实报错；
- 公开接口（priceoverview / orderbook）：直接走 electron 传输，不需要桥；
- `authFetch` 保留但只用于诊断页自检，不参与业务。

### 4.4 直连传输 `net/transport/electron.js`

- 一律用 `net.fetch`（Chromium 网络栈），并带上 `persist:steam` 对应的 `session`，这样设置页的 `loginProxy` 才会生效；
- 每个请求 `AbortSignal.timeout(spec.timeoutMs)`；
- 公开市场接口补齐 `User-Agent`、`Referer`、`Accept-Language`；
- 需要登录态的请求不要走这条通道。

### 4.5 全局限速器 `net/limiter.js`

```js
class HostLimiter {
  constructor({ ratePerMin = 20, burst = 5 }) { ... }

  async acquire({ kind, priority }) {
    // interactive 队列为空之前，background 不取令牌
  }

  penalize(kind, retryAfterMs) {
    this.pausedUntil[kind] = Date.now() + retryAfterMs;
    this.rate[kind] = Math.max(5, this.rate[kind] * 0.5); // 降速
    // 10 分钟内线性恢复到基准值
  }
}
```

规则：

1. **所有**出站请求都必须 `acquire`，包括后台任务、直连、图片代理之外的所有 Steam 调用；
2. 默认 `steamcommunity` 20 次/分（来自 README 的实测数据），`store.steampowered.com` 30 次/分，`api.steampowered.com` 30 次/分，全部可在设置里调；
3. 并发与限速解耦：并发只用于掩盖 RTT（读 2、写 1），总 QPS 由令牌桶决定；
4. 后台任务（体检、库存监控、补货、守价、阶梯、掉落监控、价格提醒）标记 `background`，用户点击的操作标记 `interactive`，后者永远优先；
5. 429 时 `penalize` 全局暂停并降速，恢复是渐进的，避免「暂停 20 秒后立刻又以原速率冲」。

### 4.6 重试与幂等

| 操作 | 自动重试 | 说明 |
|---|---|---|
| GET 库存 / 挂单同步 / 行情 / 订单簿 | 2 次，指数退避 + 抖动 | 幂等 |
| GET 历史行情 | 1 次 | 同上 |
| `removelisting` | 1 次 | 重复下架只会返回错误，安全 |
| `sellitem`（上架） | **不盲目重试** | 超时后无法确认是否已挂上，重试可能重复上架 |
| 手机确认 `ajaxop` | 1 次 | 重复批准由 Steam 幂等处理 |

上架的模糊失败处理：

```js
// 超时 / 通道断开后
const synced = await seller.syncListings(ctx, null);
if (synced.map[row.assetId]) {
  // 已经挂上了，按成功处理
} else {
  // 确认没挂上，才允许重试一次；仍失败就停下并提示用户核对
}
```

这条规则同时修掉一个潜在事故：现在 `sellOne` 超时会被当作可重试错误，存在重复挂单风险。

### 4.7 多账号会话隔离

现状：桥永远用 `persist:steam` 里「当前登录」的 Cookie，而 `getSession(steamId)` 返回的是该账号的存档 Cookie —— 真正发请求的是桥，所以拉 B 号库存实际用的是 A 号身份；体检又用存档 Cookie 直连，两套通道结论可能相反。

方案：**每账号一个分区**。

```
persist:steam:7656119xxxxxxxxxx1
persist:steam:7656119xxxxxxxxxx2
```

- `openLogin(steamId)` 在该账号的分区里打开登录窗口；
- `getSession(steamId)` 直接读该分区；
- 桥按 `(steamId, role)` 建窗口，Cookie 由 Chromium 按分区隔离；
- `dropSession(steamId)` 清空该分区；
- 加密备份 `cookies:<id>` 保留，用于分区丢失后的恢复，不再参与常规请求。

迁移：启动时对每个 `cookies:<id>` 创建分区并写入 Cookie；旧的 `persist:steam` 作为当前账号的初始分区迁移过去。一次性完成，写入 `settings.partitionMigration` 标记。

### 4.8 会话安全：登录不再毁掉现有会话

`openLogin()` 当前在打开窗口前就删除分区里的 `steamLoginSecure`（`session.js:246`），用户中途关闭窗口不会恢复，之后所有需要登录的接口一起失败。

改为：

1. 打开窗口前记录旧值 `oldLoginSecure`；
2. 轮询时只有在 `steamLoginSecure` **值发生变化**时才判定登录成功（同一账号重新登录也会换新值）；
3. 用户关闭窗口且值未变化 → 旧会话原样保留；
4. 登录失败不写备份、不清分区。

### 4.9 指标与诊断

`net/metrics.js` 内存环形缓冲，按 `label` 聚合最近 1 小时：

```
{ label, count, ok, fail: { E_*: n }, rate429, p50ms, p95ms, lastError, lastAt }
```

- 设置页新增「接口健康」：每个接口的成功率、P95、429 次数、最近错误；
- 一键自检：对库存、挂单、查价、历史行情各发 1 次请求并展示结果与耗时；
- 日志只记一条结构化请求记录（debug 级），429/重试/通道重建记 warn；
- 导出的诊断包（`diag.js`）包含指标快照，方便你远程看用户的问题。

---

## 5. 代码改造清单

### 新增

| 文件 | 内容 |
|---|---|
| `main/net/client.js` | 统一入口、错误分类、重试、熔断、指标 |
| `main/net/limiter.js` | 令牌桶、优先级、429 处罚与恢复 |
| `main/net/metrics.js` | 指标环形缓冲与聚合 |
| `main/net/errors.js` | 错误码与分类工具 |
| `main/net/transport/bridge.js` | 由 `steamBridge.js` 演进：状态机、窗口池、超时、看门狗 |
| `main/net/transport/electron.js` | `net.fetch` 通道 |
| `main/net/queue.js` | 显式 FIFO + 任务 deadline |

### 修改

| 文件 | 改动 |
|---|---|
| `main/steamBridge.js` | 保留薄兼容层，内部转调 `net/transport/bridge`；删除 `authFetch` 回落 |
| `main/market.js` | 删除主进程直连 `fetch`；`quoteOne` 纳入限速；修复 `quoteMany` 的 600ms 全局间隔 |
| `main/inventory.js` | 走 `net/client`；按账号分区 |
| `main/seller.js` | 上架改为「模糊失败先核对再重试」；下架可重试 |
| `main/steamGuard.js`、`sessionWatch.js` | 走 `net/client` |
| `main/health.js` | 改用账号分区 + `net.fetch`；`background` 优先级 |
| `main/priceGuard.js`、`restock.js`、`dropWatch.js`、`priceAlerts.js`、`priceHistory.js` | 全部走 `net/client`，标记 `background` |
| `main/session.js` | 每账号分区；登录不再预删 Cookie；`authFetch` 仅保留诊断用 |
| `main.js` | 初始化网络层；新增 `net:stats` / `net:probe` IPC |
| `renderer/*` | 「接口健康」页与自检按钮 |

### 删除/降级

- `communityFetch` 对 `authFetch` 的回落；
- `quoteMany` 里 `quoteIntervalMs / 3` 的间隔摊薄；
- `ensure()` 的 20 秒「假装成功」；
- 各模块里分散的「失败就看 401 规则」判断，统一交给错误分类。

---

## 6. 分阶段实施与验收

### 阶段一：P0 止血（0.5–1 天）

改动：页内 abort、外层竞速超时、队列 deadline、看门狗、崩溃重建、`ensure` 改 reject。

验收：

- 拉库存途中禁用网卡 60 秒 → 25 秒内报「通道超时」，恢复网络后下一次操作正常；
- 连续 10 次人为冻结渲染进程（DevTools `debugger`）→ 队列每次都能自行释放，无需重启。

### 阶段二：统一限速与错误模型（1–2 天）

改动：`net/client`、`limiter`、`errors`、`metrics`；所有模块改走统一入口；修复查价间隔。

验收：

- 1000 件库存查价，全程 429 次数 < 5；
- 同时跑后台守价和手动查价，手动请求不被后台拖延；
- 错误提示能区分超时 / 限流 / 登录失效 / 通道故障。

### 阶段三：传输拆分与业务改造（2–3 天）

改动：双窗口读写分离、公开接口走 `net.fetch`、上架幂等核对。

验收：

- 上架过程中拔网线 → 恢复后不会重复挂单，同步结果正确；
- 配置 `loginProxy` 后，价格查询确实走代理（代理日志可见）。

### 阶段四：多账号分区（1–2 天）

改动：每账号 `persist:steam:<steamid>`、迁移逻辑、登录安全。

验收：

- A、B 两个账号交替拉库存，数据与账号一一对应；
- 打开登录窗口后直接关闭 → 原会话仍可用。

### 阶段五：可观测性与浸泡（1–2 天）

改动：接口健康页、自检、故障注入脚本。

验收：

- 2 小时混合请求浸泡，无线程卡死、无队列堆积；
- 故障注入（超时 10%、重置 5%、429 5%）下，软件可用性 > 99%，所有错误可在指标页看到。

总工作量约 1 周（熟悉代码的前提下），其中阶段一 + 阶段二就能解决 90% 的「时不时挂掉」。

---

## 7. 测试方案

### 单元测试（无 Electron）

- 令牌桶节奏、优先级、429 惩罚与恢复；
- 重试决策表（幂等 / 非幂等 / 各类错误）；
- 队列 deadline 释放；
- 错误分类（401 vs 通道故障 vs 业务失败）。

### 故障注入

用 `loginProxy` 指向本地一个可控代理（Node `http` 实现）：

- 每 10 个请求随机挂起 60 秒；
- 5% 直接重置连接；
- 5% 返回 429 + `Retry-After: 30`；
- 1% 返回 HTML 登录页。

断言：桥接窗口会自动重建；队列不堆积；429 后全局暂停而不是并发重试；指标计数正确。

### 浸泡

`npm run soak`（Electron 主进程内跑）：

- 模拟 3 个账号 × 500 件库存 × 4 种接口；
- 记录 P50/P95、429 率、内存、窗口重建次数；
- 连续 2 小时无泄漏、无永久挂起。

### 真机

- 两账号、真实库存，验证多账号隔离与上架核对；
- 代理开 / 关两种网络环境各跑一遍。

---

## 8. 风险与回滚

| 风险 | 缓解 |
|---|---|
| 重写桥接层影响上架 | 保留旧 `steamBridge.request/postForm` 签名，新实现放在后面；出问题改一行开关切回旧实现一个版本 |
| 限速过严导致批量查价变慢 | 默认值来自实测 20 次/分；设置页可调；缓存 10 分钟仍然生效 |
| 多账号分区迁移失败 | 迁移前把整个用户数据目录备份到 `backup/`；迁移幂等，失败自动回退到单分区模式 |
| 双窗口增加内存 | 读窗口空闲 5 分钟销毁；实测单个 Steam 页面约 80–150MB，可接受 |
| `net.fetch` 与 Node `fetch` 行为差异 | 只用于公开接口和商店域，登录态请求仍走桥；先灰度一个版本 |

---

## 9. 关键代码草图

### 9.1 限速器

```js
class Limiter {
  constructor(opts = {}) {
    this.cfg = { ratePerMin: 20, burst: 5, ...opts };
    this.tokens = this.cfg.burst;
    this.last = Date.now();
    this.pausedUntil = 0;
    this.rate = this.cfg.ratePerMin;
    this.waiters = { interactive: [], background: [] };
    setInterval(() => this.refill(), 250);
  }

  refill() {
    const now = Date.now();
    if (now < this.pausedUntil) return;
    const perMs = this.rate / 60000;
    this.tokens = Math.min(this.cfg.burst, this.tokens + (now - this.last) * perMs);
    this.last = now;
    this.dispatch();
  }

  dispatch() {
    while (this.tokens >= 1) {
      const w = this.waiters.interactive.shift() || this.waiters.background.shift();
      if (!w) return;
      this.tokens -= 1;
      w();
    }
  }

  acquire(priority = 'interactive') {
    return new Promise((resolve) => {
      this.waiters[priority].push(resolve);
      this.dispatch();
    });
  }

  penalize(retryAfterMs = 20000) {
    const now = Date.now();
    this.pausedUntil = Math.max(this.pausedUntil, now + retryAfterMs);
    this.rate = Math.max(5, this.rate * 0.5);
    const recoverAt = now + 10 * 60000;
    const timer = setInterval(() => {
      if (Date.now() >= recoverAt) {
        this.rate = this.cfg.ratePerMin;
        clearInterval(timer);
      } else {
        this.rate = Math.min(this.cfg.ratePerMin, this.rate * 1.05);
      }
    }, 30000);
  }
}
```

### 9.2 桥接任务

```js
async function runTask(task) {
  const win = await pool.acquire(task.role);      // read | write
  const script = `(${inPageFetch.toString()})(${JSON.stringify(task.payload)})`;

  let raw;
  try {
    raw = await Promise.race([
      win.webContents.executeJavaScript(script, true),
      timeoutReject(task.deadlineMs, 'E_CHANNEL_TIMEOUT', '会话通道无响应'),
    ]);
  } catch (err) {
    if (err.code === 'E_CHANNEL_TIMEOUT') pool.markDead(win, err.code);
    throw err;
  }

  if (!raw || typeof raw !== 'object') {
    pool.markDead(win, 'empty-result');
    throw mkErr('E_CHANNEL_DOWN', '会话通道返回为空');
  }
  if (raw.error) {
    // 页内网络错误：重建一次再交给 client 决定是否重试
    throw mkErr('E_CHANNEL_DOWN', `页面内请求失败：${raw.error}`);
  }
  return wrap(raw);
}
```

### 9.3 上架的模糊失败

```js
try {
  res = await sellOne(row);
} catch (err) {
  if (err.code === 'E_NET_TIMEOUT' || err.code === 'E_CHANNEL_DOWN' || err.code === 'E_CHANNEL_TIMEOUT') {
    const synced = await syncListings(ctx, null);
    if (synced.map[row.assetId]) {
      return { status: 'listed', note: '超时但已确认挂上' };
    }
  }
  throw err;
}
```

---

## 10. 附：接口 → 目标通道对照

| 接口 | 现在 | 目标通道 | 优先级 |
|---|---|---|---|
| `/inventory/...` | bridge | bridge/read | interactive |
| `/market/priceoverview` | 主进程 fetch + bridge 回落 | electron | interactive / background |
| `/market/orderbook` | bridge | electron（公开） | background |
| `/market/pricehistory` | bridge | bridge/read（需登录） | background |
| `/market/mylistings/render` | bridge | bridge/read | interactive |
| `/market/sellitem` | bridge/write | bridge/write | interactive |
| `/market/removelisting` | bridge/write | bridge/write | interactive |
| `/mobileconf/getlist`、`ajaxop` | bridge | bridge/write | interactive |
| `/my/profile`、`/my/` | 直连 + bridge | 账号分区 electron | background |
| 商店、免费游戏、Epic 等 | fetch / net.fetch | electron | background |

---

## 11. 一句话版本

把所有 Steam 请求收进「统一客户端 + 全局限速器 + 超时可控的双通道」，让每个请求都有 deadline、每种失败都有明确归类、每个账号都有独立会话；这样网络再抖，也只是某一次操作失败，而不是整个软件失联。
