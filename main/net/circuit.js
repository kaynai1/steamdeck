'use strict';

/**
 * 轻量熔断器（阶段六·可靠性收尾）
 *
 * 为什么需要：
 *   断网、DNS 故障、代理挂掉时，每一个请求都会各自等满 15–25 秒超时。
 *   库存、查价、体检、挂单同时触发，用户看到的是整个软件「卡死」。
 *   熔断器在连续失败达到阈值后直接短路，让调用方立刻拿到 E_CIRCUIT_OPEN，
 *   冷却期结束后放一个探测请求（半开），成功才恢复。
 *
 * 设计：
 *   - 按 key（通常是接口 label）独立计数，互不牵连；
 *   - 只统计网络类失败（5xx / 超时 / 连接错误），401/429 不计入；
 *   - 冷却期后只放行一个探测请求，避免恢复瞬间又并发打满。
 */

const CODES = require('./errors').CODES;
const { mk } = require('./errors');

const DEFAULT_OPTIONS = {
  threshold: 6,
  windowMs: 60 * 1000,
  cooldownMs: 30 * 1000,
};

class CircuitBreaker {
  constructor(options = {}) {
    this.options = { ...DEFAULT_OPTIONS, ...options };
    this.states = new Map();
  }

  stateOf(key) {
    let s = this.states.get(key);
    if (!s) {
      s = {
        failures: [],
        openedAt: 0,
        probing: false,
        successAt: 0,
        lastError: '',
        totalFailures: 0,
        totalOpens: 0,
      };
      this.states.set(key, s);
    }
    return s;
  }

  /** 是否允许发起请求；半开状态只允许一个探测 */
  allow(key, now = Date.now()) {
    const s = this.stateOf(key);
    if (!s.openedAt) return true;
    if (now - s.openedAt < this.options.cooldownMs) return false;
    if (s.probing) return false;
    s.probing = true;
    return true;
  }

  success(key) {
    const s = this.stateOf(key);
    s.failures = [];
    s.openedAt = 0;
    s.probing = false;
    s.successAt = Date.now();
    s.lastError = '';
  }

  failure(key, err, now = Date.now()) {
    const s = this.stateOf(key);
    const code = err && err.code;
    // 登录失效、限流、业务拒绝不代表链路坏了，不参与熔断
    if (code === CODES.AUTH || code === CODES.RATE_LIMIT) {
      s.probing = false;
      return;
    }
    s.probing = false;
    s.failures.push(now);
    s.failures = s.failures.filter((t) => now - t <= this.options.windowMs);
    s.totalFailures += 1;
    s.lastError = (err && err.message) || '';
    if (s.failures.length >= this.options.threshold) {
      s.openedAt = now;
      s.failures = [];
      s.totalOpens += 1;
    }
  }

  /** 调用方在真正发请求前检查；熔断中直接抛可读错误 */
  assertAllowed(key, label) {
    if (this.allow(key)) return;
    throw mk(CODES.CIRCUIT, `接口 ${label || key} 连续失败，已暂停 ${Math.ceil(
      this.options.cooldownMs / 1000
    )} 秒后自动恢复`, { circuitKey: key, retryable: true });
  }

  remainingMs(key, now = Date.now()) {
    const s = this.stateOf(key);
    if (!s.openedAt) return 0;
    return Math.max(0, this.options.cooldownMs - (now - s.openedAt));
  }

  snapshot(now = Date.now()) {
    const out = {};
    for (const [key, s] of this.states) {
      out[key] = {
        open: !!s.openedAt,
        remainingMs: s.openedAt ? Math.max(0, this.options.cooldownMs - (now - s.openedAt)) : 0,
        probing: !!s.probing,
        recentFailures: s.failures.length,
        totalFailures: s.totalFailures,
        totalOpens: s.totalOpens,
        lastError: s.lastError,
        successAt: s.successAt,
      };
    }
    return out;
  }

  reset() {
    this.states.clear();
  }
}

const circuit = new CircuitBreaker();

module.exports = { CircuitBreaker, circuit, DEFAULT_OPTIONS };
