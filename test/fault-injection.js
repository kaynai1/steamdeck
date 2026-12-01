'use strict';

/**
 * 故障注入测试（纯 Node + 本地 HTTP 服务）
 *
 * 模拟方案 §7 的四种故障，验证统一客户端的行为：
 *   1. 5xx 抖动：GET 自动重试并最终成功；
 *   2. 429：按 Retry-After 处罚，且不在本次调用里盲目重试；
 *   3. 挂起：按 timeoutMs 归类成 E_NET_TIMEOUT；
 *   4. 连续失败：熔断打开后直接抛 E_CIRCUIT_OPEN，不再请求服务器。
 *
 * 用法：
 *   node test/fault-injection.js            # 快速验证
 *   node test/fault-injection.js --soak 300 # 额外发 300 次混合请求做浸泡
 */

const assert = require('assert');
const http = require('http');
const Module = require('module');

let hits = 0;
const hitsByPath = new Map();

const server = http.createServer((req, res) => {
  hits += 1;
  const path = req.url.split('?')[0];
  hitsByPath.set(path, (hitsByPath.get(path) || 0) + 1);

  if (path === '/flaky') {
    // 前两次 500，第三次成功
    if (hitsByPath.get(path) <= 2) {
      res.writeHead(500, { 'Content-Type': 'text/plain' });
      res.end('boom');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{"ok":true}');
    return;
  }
  if (path === '/429') {
    res.writeHead(429, { 'Retry-After': '1', 'Content-Type': 'text/plain' });
    res.end('slow down');
    return;
  }
  if (path === '/boom') {
    res.writeHead(503, { 'Content-Type': 'text/plain' });
    res.end('down');
    return;
  }
  if (path === '/hang') {
    // 永不响应，等客户端超时
    return;
  }
  if (path === '/reset') {
    req.socket.destroy();
    return;
  }
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end('{"ok":true}');
});

const fakeElectron = {
  BrowserWindow: class {},
  Menu: {},
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: (s) => Buffer.from(String(s)),
    decryptString: (b) => b.toString(),
  },
  session: {
    fromPartition(partition) {
      return { partition, __fake: true };
    },
  },
  net: {
    // 用 Node 的 fetch 访问本地服务；真实环境是 Chromium 的 net.fetch
    fetch: (url, init) => fetch(url, init),
  },
};

const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'electron') return fakeElectron;
  return origLoad.call(this, request, parent, isMain);
};

const path = require('path');
const ROOT = path.join(__dirname, '..', 'main') + path.sep;
const client = require(ROOT + 'net/client');
const metrics = require(ROOT + 'net/metrics');
const limiter = require(ROOT + 'net/limiter');

let pass = 0;
function ok(name) {
  pass += 1;
  console.log(`PASS ${pass}：${name}`);
}

function stat(label) {
  return metrics.snapshot()[label] || {};
}

(async () => {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  // 1) 5xx 重试
  {
    const res = await client.publicFetch(`${base}/flaky`, {
      label: 'fault.flaky',
      retries: 2,
      timeoutMs: 4000,
    });
    assert.strictEqual(res.status, 200, '第三次应该成功');
    assert.strictEqual(hitsByPath.get('/flaky'), 3, '应该请求三次');
    assert.strictEqual(stat('fault.flaky').ok, 1, '指标应记一次成功');
    ok('5xx 抖动：指数退避重试后成功');
  }

  // 2) 429 不盲目重试，并按 Retry-After 处罚
  {
    const before = limiter.snapshot().community.penalties;
    await assert.rejects(
      () =>
        client.publicFetch(`${base}/429`, {
          label: 'fault.429',
          limit: 'community',
          retries: 2,
          timeoutMs: 4000,
        }),
      (err) => err.code === 'E_RATE_LIMIT' && err.status === 429 && err.retryAfterMs === 1000
    );
    assert.strictEqual(hitsByPath.get('/429'), 1, '429 不应自动重试');
    assert.strictEqual(limiter.snapshot().community.penalties, before + 1);
    ok('429：读取 Retry-After、全局处罚、不盲目重试');
  }

  // 3) 挂起 → E_NET_TIMEOUT
  {
    const t0 = Date.now();
    await assert.rejects(
      () => client.publicFetch(`${base}/hang`, { label: 'fault.hang', retries: 0, timeoutMs: 300 }),
      (err) => err.code === 'E_NET_TIMEOUT'
    );
    const ms = Date.now() - t0;
    assert.ok(ms < 3000, `应在超时后尽快失败，实际 ${ms}ms`);
    ok(`挂起请求 ${ms}ms 后按 E_NET_TIMEOUT 失败`);
  }

  // 4) 连接重置 → E_NET 并重试
  {
    await assert.rejects(
      () => client.publicFetch(`${base}/reset`, { label: 'fault.reset', retries: 1, timeoutMs: 3000 }),
      (err) => err.code === 'E_NET' || err.code === 'E_NET_TIMEOUT'
    );
    assert.ok(hitsByPath.get('/reset') >= 2, '连接重置应重试一次');
    ok('连接重置：归类 E_NET 并重试');
  }

  // 5) 熔断：连续 6 次 5xx 后，第 7 次直接短路
  {
    const key = 'fault.circuit';
    for (let i = 0; i < 6; i++) {
      await client
        .publicFetch(`${base}/boom`, { label: key, circuitKey: key, retries: 0, timeoutMs: 3000 })
        .catch(() => {});
    }
    const beforeHits = hitsByPath.get('/boom');
    await assert.rejects(
      () => client.publicFetch(`${base}/boom`, { label: key, circuitKey: key, retries: 0, timeoutMs: 3000 }),
      (err) => err.code === 'E_CIRCUIT_OPEN'
    );
    assert.strictEqual(hitsByPath.get('/boom'), beforeHits, '熔断后不应再请求服务器');
    ok('连续失败熔断，后续请求直接短路');
  }

  // 6) 可选浸泡
  const idx = process.argv.indexOf('--soak');
  if (idx >= 0) {
    const n = Math.max(10, Number(process.argv[idx + 1]) || 100);
    const t0 = Date.now();
    let okCount = 0;
    let failCount = 0;
    for (let i = 0; i < n; i++) {
      const pathname = i % 10 === 0 ? '/flaky' : i % 17 === 0 ? '/boom' : '/';
      try {
        await client.publicFetch(`${base}${pathname}`, {
          label: 'soak.mixed',
          circuitKey: 'soak.mixed',
          retries: 1,
          timeoutMs: 3000,
        });
        okCount += 1;
      } catch {
        failCount += 1;
      }
    }
    console.log(`SOAK：${n} 次请求，成功 ${okCount}，失败 ${failCount}，耗时 ${Date.now() - t0}ms`);
    assert.ok(okCount > 0, '浸泡应至少有一次成功');
  }

  console.log(`\n全部通过（${pass} 项）`);
  server.close();
  process.exit(0);
})().catch((err) => {
  console.error('FAIL：', err && err.message);
  server.close();
  process.exit(1);
});
