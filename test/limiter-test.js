'use strict';

/**
 * net/limiter 单元测试（纯 Node）
 *   1. 速率：burst 用完后必须按 ratePerMin 等待；
 *   2. 优先级：interactive 永远排在 background 前面；
 *   3. 429 处罚：penalize 后该桶暂停，恢复前不再放行。
 */

const { Limiter } = require('../main/net/limiter.js');

function assert(cond, message) {
  if (!cond) throw new Error(`断言失败：${message}`);
}

(async () => {
  // 600 次/分 = 每 100ms 一个令牌
  const cfg = { price: { ratePerMin: 600, burst: 1 } };

  // 1) 速率
  {
    const l = new Limiter(cfg);
    await l.acquire('price');
    const t0 = Date.now();
    await l.acquire('price');
    const gap = Date.now() - t0;
    assert(gap >= 60, `第二个令牌应该等待，实际 ${gap}ms`);
    assert(gap < 800, `等待时间不应过长，实际 ${gap}ms`);
    console.log(`PASS 1：burst 用完后第二个请求等待 ${gap}ms（600 次/分）`);
  }

  // 2) 优先级
  {
    const l = new Limiter(cfg);
    await l.acquire('price'); // 用掉唯一令牌
    const order = [];
    const bg = l.acquire('price', 'background').then(() => order.push('background'));
    const ia = l.acquire('price', 'interactive').then(() => order.push('interactive'));
    await Promise.all([bg, ia]);
    assert(order[0] === 'interactive', `interactive 应该先拿到令牌，实际顺序 ${order.join(',')}`);
    console.log(`PASS 2：优先级生效（${order.join(' → ')}）`);
  }

  // 3) 429 处罚
  {
    const l = new Limiter(cfg);
    l.penalize('price', 300);
    const t0 = Date.now();
    await l.acquire('price');
    const waited = Date.now() - t0;
    assert(waited >= 250, `处罚期内应该暂停，实际只等了 ${waited}ms`);
    const snap = l.snapshot().price;
    assert(snap.penalties === 1, `penalties 应为 1，实际 ${snap.penalties}`);
    assert(snap.ratePerMin < 600, `处罚后速率应下降，实际 ${snap.ratePerMin}`);
    console.log(`PASS 3：429 处罚暂停 ${waited}ms，速率降到 ${snap.ratePerMin}/分`);
  }

  // 4) 未知类别直接放行，不能把功能卡死
  {
    const l = new Limiter(cfg);
    const t0 = Date.now();
    await l.acquire('not-a-bucket');
    assert(Date.now() - t0 < 50, '未知类别应立即放行');
    console.log('PASS 4：未知类别放行，不影响主流程');
  }

  console.log('\n全部通过');
  process.exit(0);
})().catch((err) => {
  console.error('FAIL：', err && err.message ? err.message : err);
  process.exit(1);
});
