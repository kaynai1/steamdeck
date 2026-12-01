'use strict';

/**
 * 熔断器单测（纯 Node）
 *   1. 连续失败达到阈值后打开；
 *   2. 冷却期内拒绝；
 *   3. 冷却后只放一个探测请求；
 *   4. 探测成功恢复；401/429 不计入熔断。
 */

const assert = require('assert');
const { CircuitBreaker } = require('../main/net/circuit');

function ok(name) {
  console.log(`PASS：${name}`);
}

(async () => {
  // 1 + 2：阈值 2，冷却 80ms
  {
    const cb = new CircuitBreaker({ threshold: 2, cooldownMs: 80 });
    cb.failure('x', { code: 'E_NET', message: '断网' });
    assert(cb.allow('x'), '一次失败不应该熔断');
    cb.failure('x', { code: 'E_NET_TIMEOUT', message: '超时' });
    assert(!cb.allow('x'), '两次失败后应熔断');
    assert(cb.remainingMs('x') > 0, '应报告剩余冷却时间');
    ok('连续失败达到阈值后熔断');

    await new Promise((r) => setTimeout(r, 100));
    assert(cb.allow('x'), '冷却结束后应允许探测');
    assert(!cb.allow('x'), '半开状态只能放一个探测');
    cb.success('x');
    assert(cb.allow('x'), '探测成功后应完全恢复');
    ok('冷却后半开探测，成功即恢复');
  }

  // 3：401 / 429 不参与熔断
  {
    const cb = new CircuitBreaker({ threshold: 1, cooldownMs: 50 });
    cb.failure('auth', { code: 'E_AUTH', message: '登录失效' });
    assert(cb.allow('auth'), '登录失效不应熔断');
    cb.failure('rate', { code: 'E_RATE_LIMIT', message: '429' });
    assert(cb.allow('rate'), '限流不应熔断');
    ok('登录失效与限流不触发熔断');
  }

  console.log('\n全部通过');
})().catch((err) => {
  console.error('FAIL：', err && err.message);
  process.exit(1);
});
