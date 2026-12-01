'use strict';

/**
 * Steam 出站请求限速器（阶段二·第一批）
 *
 * ★ 为什么需要 ★
 * 实测 Steam 市场接口大约 20 次/分钟之后开始返回 429。旧代码里限速是分散的：
 *   - quoteMany 用 3 个 worker，全局间隔被摊薄成 quoteIntervalMs / 3（约 600ms），
 *     相当于 100 次/分；
 *   - 守价、补货、掉落监控、价格提醒直接调 quoteOne，完全绕过 quoteMany 的限速；
 *   - 账号体检又用另一条通道直连。
 * 结果是各模块各自为战，429 之后又各自重试，越撞越狠。
 *
 * ★ 这里做什么 ★
 * 按接口类别分桶（价格 / 订单簿 / 历史行情），每个桶是独立的令牌桶：
 *   - 默认 价格 20 次/分、订单簿 30 次/分、历史 10 次/分，burst 用于吸收突发；
 *   - interactive（用户点击）优先于 background（后台巡检/守价/补货）；
 *   - 收到 429 时调用 penalize：该桶立即暂停、速率减半，10 分钟内缓慢恢复，
 *     避免"暂停 20 秒后立刻又以原速率冲"。
 *
 * 注意：限速与并发是两件事。并发用来掩盖单次 RTT，总 QPS 由令牌桶决定。
 */

const DEFAULTS = {
  price: { ratePerMin: 20, burst: 5 },
  orderbook: { ratePerMin: 30, burst: 8 },
  history: { ratePerMin: 10, burst: 3 },
  // 社区页面接口（库存、挂单、确认、资料）：之前完全没限速，
  // 多账号 + 后台巡检叠加时最容易撞 429。
  community: { ratePerMin: 30, burst: 8 },
};

const TICK_MS = 100;
const RECOVER_MS = 10 * 60 * 1000;
const MIN_RATE = 5;

class Limiter {
  constructor(config = {}) {
    this.buckets = new Map();
    this.timer = null;
    for (const [kind, cfg] of Object.entries({ ...DEFAULTS, ...config })) {
      this.buckets.set(kind, {
        kind,
        baseRate: Number(cfg.ratePerMin) || 20,
        rate: Number(cfg.ratePerMin) || 20,
        burst: Math.max(1, Number(cfg.burst) || 1),
        tokens: Math.max(1, Number(cfg.burst) || 1),
        last: Date.now(),
        pausedUntil: 0,
        recoverAt: 0,
        waiters: { interactive: [], background: [] },
        stats: { acquired: 0, waited: 0, lastWaitMs: 0, penalties: 0 },
      });
    }
  }

  ensureTimer() {
    if (this.timer) return;
    this.timer = setInterval(() => this.tick(), TICK_MS);
    if (typeof this.timer.unref === 'function') this.timer.unref();
  }

  tick() {
    const now = Date.now();
    for (const bucket of this.buckets.values()) this.pump(bucket, now);
  }

  hasWaiters() {
    for (const bucket of this.buckets.values()) {
      if (bucket.waiters.interactive.length || bucket.waiters.background.length) return true;
    }
    return false;
  }

  refill(bucket, now) {
    if (now < bucket.pausedUntil) {
      bucket.last = now;
      return;
    }
    if (now > bucket.last) {
      const perMs = bucket.rate / 60000;
      bucket.tokens = Math.min(bucket.burst, bucket.tokens + (now - bucket.last) * perMs);
      bucket.last = now;
    }
    if (bucket.recoverAt && now >= bucket.recoverAt) {
      bucket.rate = bucket.baseRate;
      bucket.recoverAt = 0;
    }
  }

  pump(bucket, now) {
    this.refill(bucket, now);
    while (bucket.tokens >= 1) {
      // interactive 永远排在 background 前面；
      // 只有 interactive 队列空了，后台任务才拿得到令牌。
      const waiter =
        bucket.waiters.interactive.shift() || bucket.waiters.background.shift();
      if (!waiter) break;
      bucket.tokens -= 1;
      bucket.stats.acquired += 1;
      const waited = now - waiter.enqueuedAt;
      bucket.stats.lastWaitMs = waited;
      if (waited > 50) bucket.stats.waited += 1;
      waiter.resolve();
    }
    // 闲下来就放开引用，避免空转的定时器把进程留住；
    // 有等待者时会重新 ref，保证令牌一定能发出来。
    if (!this.hasWaiters() && this.timer && typeof this.timer.unref === 'function') {
      this.timer.unref();
    }
  }

  /**
   * 申请一个令牌。未知类别直接放行（限速是优化，不能把功能卡死）。
   */
  acquire(kind, priority = 'interactive') {
    const bucket = this.buckets.get(kind);
    if (!bucket) return Promise.resolve();
    const lane = priority === 'background' ? 'background' : 'interactive';
    this.ensureTimer();
    return new Promise((resolve) => {
      bucket.waiters[lane].push({ enqueuedAt: Date.now(), resolve });
      // 有等待者时必须让定时器保持引用，否则空闲进程可能直接退出
      if (this.timer && typeof this.timer.ref === 'function') this.timer.ref();
      this.pump(bucket, Date.now());
    });
  }

  /** 收到 429：暂停该桶，并把速率减半，之后缓慢恢复 */
  penalize(kind, waitMs = 20000) {
    const bucket = this.buckets.get(kind);
    if (!bucket) return;
    const now = Date.now();
    const wait = Math.max(1000, Number(waitMs) || 20000);
    bucket.pausedUntil = Math.max(bucket.pausedUntil, now + wait);
    bucket.tokens = 0;
    bucket.last = now;
    bucket.stats.penalties += 1;
    if (!bucket.recoverAt) {
      bucket.rate = Math.max(MIN_RATE, bucket.baseRate / 2);
      bucket.recoverAt = now + RECOVER_MS;
    }
  }

  /**
   * 设置页调整速率：只改速率与突发上限，不清空当前桶，
   * 避免用户一保存就把队列里的请求全部放行。
   */
  setConfig(config = {}) {
    for (const [kind, cfg] of Object.entries(config || {})) {
      const bucket = this.buckets.get(kind);
      if (!bucket) continue;
      const rate = Number(cfg && cfg.ratePerMin);
      const burst = Number(cfg && cfg.burst);
      if (Number.isFinite(rate) && rate > 0) {
        bucket.baseRate = rate;
        if (!bucket.recoverAt) bucket.rate = rate;
      }
      if (Number.isFinite(burst) && burst > 0) {
        bucket.burst = burst;
        bucket.tokens = Math.min(bucket.tokens, burst);
      }
    }
  }

  snapshot() {
    const now = Date.now();
    const out = {};
    for (const [kind, bucket] of this.buckets) {
      out[kind] = {
        ratePerMin: Math.round(bucket.rate * 10) / 10,
        baseRatePerMin: bucket.baseRate,
        tokens: Math.round(bucket.tokens * 100) / 100,
        waiting: bucket.waiters.interactive.length + bucket.waiters.background.length,
        pausedMs: Math.max(0, bucket.pausedUntil - now),
        acquired: bucket.stats.acquired,
        waited: bucket.stats.waited,
        lastWaitMs: bucket.stats.lastWaitMs,
        penalties: bucket.stats.penalties,
      };
    }
    return out;
  }
}

const limiter = new Limiter();

module.exports = {
  Limiter,
  limiter,
  acquire: (kind, priority) => limiter.acquire(kind, priority),
  penalize: (kind, waitMs) => limiter.penalize(kind, waitMs),
  setConfig: (config) => limiter.setConfig(config),
  snapshot: () => limiter.snapshot(),
  DEFAULTS,
};
