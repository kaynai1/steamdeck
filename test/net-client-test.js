'use strict';

/**
 * net/client + net/errors 单测（不需要真实 Electron）
 *
 * 用 Module._load 拦截 'electron'，提供最小的 session / net.fetch 假实现，
 * 再替换 steamBridge 的 request / postForm，验证：
 *   1. 错误归类（超时 / 断网 / 业务错误码原样保留）
 *   2. publicFetch 走分区 session，且异常归类为 E_NET*
 *   3. communityGet / communityForm 透传参数并记录指标
 *   4. 429 触发限速器处罚
 */

const assert = require('assert');
const Module = require('module');

const fetchCalls = [];
let fetchImpl = async () => ({ status: 200, ok: true });

const fakeSession = {
  fromPartition(partition) {
    return { partition, __fake: true };
  },
};

const fakeElectron = {
  BrowserWindow: class {},
  Menu: {},
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: (s) => Buffer.from(String(s)),
    decryptString: (b) => b.toString(),
  },
  session: fakeSession,
  net: {
    fetch(url, init) {
      fetchCalls.push({ url, init });
      return fetchImpl(url, init);
    },
  },
};

const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'electron') return fakeElectron;
  return origLoad.call(this, request, parent, isMain);
};

const ROOT = require('path').join(__dirname, '..', 'main') + require('path').sep;
const errors = require(ROOT + 'net/errors');
const metrics = require(ROOT + 'net/metrics');
const limiter = require(ROOT + 'net/limiter');
const bridge = require(ROOT + 'steamBridge');
const client = require(ROOT + 'net/client');

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log('PASS', name);
  } catch (err) {
    results.push({ name, ok: false, err });
    console.log('FAIL', name, '-', err && err.message);
  }
}

function labelStats(label) {
  return metrics.snapshot()[label];
}

(async () => {
  await test('classify: 网络错误 → E_NET', () => {
    const e = errors.classify(Object.assign(new Error('reset'), { code: 'ECONNRESET' }));
    assert.strictEqual(e.code, 'E_NET');
  });

  await test('classify: 超时 → E_NET_TIMEOUT', () => {
    const t = new Error('timed out');
    t.name = 'TimeoutError';
    assert.strictEqual(errors.classify(t).code, 'E_NET_TIMEOUT');
  });

  await test('classify: 已有业务错误码原样保留', () => {
    const e = Object.assign(new Error('x'), { code: 'E_BRIDGE_TIMEOUT' });
    assert.strictEqual(errors.classify(e), e);
    assert.strictEqual(errors.isRetryable(e), true);
  });

  await test('publicFetch: 走 persist:steam 分区并记录指标', async () => {
    fetchCalls.length = 0;
    fetchImpl = async () => ({ status: 200, ok: true });
    const res = await client.publicFetch('https://example.test/a', { label: 'public.ok' });
    assert.strictEqual(res.status, 200);
    assert.strictEqual(fetchCalls.length, 1);
    assert.strictEqual(fetchCalls[0].init.session.partition, 'persist:steam');
    assert.ok(fetchCalls[0].init.signal, '应带 AbortSignal');
    const s = labelStats('public.ok');
    assert.strictEqual(s.count, 1);
    assert.strictEqual(s.ok, 1);
  });

  await test('publicFetch: session:false 时不带分区', async () => {
    fetchCalls.length = 0;
    await client.publicFetch('https://example.test/b', { session: false });
    assert.strictEqual(fetchCalls[0].init.session, undefined);
  });

  await test('publicFetch: 网络异常归类并记录失败', async () => {
    fetchImpl = async () => {
      throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
    };
    await assert.rejects(
      () => client.publicFetch('https://example.test/c', { label: 'public.fail', nodeFallback: false }),
      (err) => err.code === 'E_NET'
    );
    const s = labelStats('public.fail');
    assert.strictEqual(s.count, 1);
    assert.strictEqual(s.fail, 1);
    assert.strictEqual(s.lastCode, 'E_NET');
  });

  await test('publicFetch: 超时归类为 E_NET_TIMEOUT', async () => {
    fetchImpl = async () => {
      const t = new Error('The operation was aborted due to timeout');
      t.name = 'TimeoutError';
      throw t;
    };
    await assert.rejects(
      () => client.publicFetch('https://example.test/d', { label: 'public.timeout', nodeFallback: false }),
      (err) => err.code === 'E_NET_TIMEOUT'
    );
  });

  await test('publicFetch: Chromium 失败时 Node 直连兜底成功', async () => {
    fetchCalls.length = 0;
    fetchImpl = async () => {
      throw Object.assign(new Error('net::ERR_CONNECTION_TIMED_OUT'), { code: 'ERR_CONNECTION_TIMED_OUT' });
    };
    const origFetch = global.fetch;
    let directCalls = 0;
    global.fetch = async (url, init) => {
      directCalls += 1;
      assert.strictEqual(url, 'https://store.steampowered.com/api/featuredcategories');
      assert.strictEqual(init.method, 'GET');
      assert.ok(init.signal, '直连也应带超时 signal');
      return new Response('{"ok":1}', {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };
    try {
      const res = await client.publicFetch(
        'https://store.steampowered.com/api/featuredcategories',
        { label: 'public.direct' }
      );
      assert.strictEqual(res.status, 200);
      assert.strictEqual(await res.json().then((j) => j.ok), 1);
      assert.strictEqual(directCalls, 1, '应直连一次');
      assert.strictEqual(fetchCalls.length, 1, 'Chromium 只尝试一次，成功后不再重试');
      assert.strictEqual(labelStats('public.direct').ok, 1);
    } finally {
      global.fetch = origFetch;
    }
  });

  await test('publicFetch: 直连也失败时保留 Chromium 原始错误', async () => {
    fetchImpl = async () => {
      throw Object.assign(new Error('net::ERR_CONNECTION_RESET'), { code: 'ERR_CONNECTION_RESET' });
    };
    const origFetch = global.fetch;
    let directCalls = 0;
    global.fetch = async () => {
      directCalls += 1;
      throw new Error('getaddrinfo ENOTFOUND store.steampowered.com');
    };
    try {
      await assert.rejects(
        () =>
          client.publicFetch('https://store.steampowered.com/api/appdetails', {
            label: 'public.directfail',
            retries: 0,
          }),
        (err) =>
          err.code === 'E_NET' &&
          /ERR_CONNECTION_RESET/.test(err.message) &&
          !/ENOTFOUND/.test(err.message)
      );
      assert.strictEqual(directCalls, 1, '直连应尝试一次');
      assert.strictEqual(labelStats('public.directfail').lastCode, 'E_NET');
    } finally {
      global.fetch = origFetch;
    }
  });

  await test('publicFetch: 社区域名 / POST / 显式关闭 都不直连兜底', async () => {
    fetchImpl = async () => {
      throw Object.assign(new Error('net::ERR_CONNECTION_RESET'), { code: 'ERR_CONNECTION_RESET' });
    };
    const origFetch = global.fetch;
    let directCalls = 0;
    global.fetch = async () => {
      directCalls += 1;
      return new Response('x', { status: 200 });
    };
    try {
      await assert.rejects(
        () =>
          client.publicFetch('https://steamcommunity.com/market/priceoverview/', {
            label: 'public.communityfail',
            retries: 0,
          }),
        (err) => err.code === 'E_NET'
      );
      await assert.rejects(
        () =>
          client.publicFetch('https://store.steampowered.com/checkout/addfreelicense', {
            label: 'public.postfail',
            method: 'POST',
            body: 'a=1',
            retries: 0,
          }),
        (err) => err.code === 'E_NET'
      );
      await assert.rejects(
        () =>
          client.publicFetch('https://store.steampowered.com/api/appdetails', {
            label: 'public.offfail',
            nodeFallback: false,
            retries: 0,
          }),
        (err) => err.code === 'E_NET'
      );
      assert.strictEqual(directCalls, 0, '以上三种都不应直连');
    } finally {
      global.fetch = origFetch;
    }
  });

  await test('communityGet: 透传参数并由桥接发出', async () => {
    const seen = [];
    bridge.request = async (url, opts) => {
      seen.push({ url, opts });
      return { status: 200, ok: true, url };
    };
    const res = await client.communityGet('https://steamcommunity.com/x', {
      label: 'community.test',
      headers: { Accept: 'json' },
      timeoutMs: 1234,
    });
    assert.strictEqual(res.status, 200);
    assert.strictEqual(seen.length, 1);
    assert.strictEqual(seen[0].opts.headers.Accept, 'json');
    assert.strictEqual(seen[0].opts.timeoutMs, 1234);
    assert.strictEqual(labelStats('community.test').ok, 1);
  });

  await test('communityForm: 表单字段透传', async () => {
    let seen = null;
    bridge.postForm = async (url, fields, opts) => {
      seen = { url, fields, opts };
      return { status: 200, ok: true };
    };
    await client.communityForm('https://steamcommunity.com/market/sellitem/', { amount: '1' }, { label: 'form.test' });
    assert.deepStrictEqual(seen.fields, { amount: '1' });
    assert.strictEqual(seen.opts.label, undefined, 'label 不应透传给桥接');
  });

  await test('communityGet: 429 触发限速器处罚并抛出 E_RATE_LIMIT', async () => {
    bridge.request = async () => ({
      status: 429,
      ok: false,
      url: '',
      headers: { 'retry-after': '7' },
    });
    const before = limiter.snapshot().price.penalties;
    await assert.rejects(
      () => client.communityGet('https://steamcommunity.com/y', { label: 'community.429', limit: 'price' }),
      (err) => err.code === 'E_RATE_LIMIT' && err.status === 429
    );
    const after = limiter.snapshot().price;
    assert.strictEqual(after.penalties, before + 1);
    assert.ok(after.pausedMs > 0, '应进入暂停');
    assert.ok(after.pausedMs <= 7000, `应按 Retry-After 暂停，实际 ${after.pausedMs}ms`);
  });

  await test('communityGet: 桥接异常原样抛出，指标记录错误码', async () => {
    bridge.request = async () => {
      throw Object.assign(new Error('bridge timeout'), { code: 'E_BRIDGE_TIMEOUT' });
    };
    await assert.rejects(
      () => client.communityGet('https://steamcommunity.com/z', { label: 'community.bridgefail' }),
      (err) => err.code === 'E_BRIDGE_TIMEOUT'
    );
    assert.strictEqual(labelStats('community.bridgefail').lastCode, 'E_BRIDGE_TIMEOUT');
  });

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length ? 1 : 0);
})();
