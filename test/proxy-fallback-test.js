'use strict';

/**
 * 代理诊断 + 直连兜底单测（不需要真实 Electron）
 *
 * 背景：Clash / v2rayN 退出后，Windows 的系统代理开关已经关掉，
 * 但 Chromium 仍缓存启动时的 127.0.0.1:7890，请求报 -130
 * ERR_PROXY_CONNECTION_FAILED。这里验证：
 *   1. diagnoseProxy 能解析 PROXY 规则并探测端口连通性；
 *   2. 代理凭证（user:pass@）不会出现在返回的 proxy 字段里；
 *   3. forceDirect 让分区临时改直连，后续 preparePartition 不会改回；
 *   4. applyProxy（用户主动改设置）会撤销直连兜底。
 */

const assert = require('assert');
const net = require('net');
const Module = require('module');

const calls = [];
const jars = new Map();

function jarFor(partition) {
  let jar = jars.get(partition);
  if (!jar) {
    jar = {
      partition,
      proxyMode: null,
      proxyRules: '',
      resolveValue: 'DIRECT',
      setProxyCalls: [],
      async setProxy(cfg) {
        this.proxyMode = cfg.mode;
        this.proxyRules = cfg.proxyRules || '';
        this.setProxyCalls.push({ ...cfg });
        calls.push({ partition, ...cfg });
      },
      async resolveProxy() {
        return this.resolveValue;
      },
      cookies: {
        async get() {
          return [];
        },
        async set() {},
        async remove() {},
      },
    };
    jars.set(partition, jar);
  }
  return jar;
}

const fakeStore = {
  loginProxy: '',
  getSettings() {
    return { loginProxy: fakeStore.loginProxy };
  },
  setSettings() {},
};

const fakeElectron = {
  BrowserWindow: class {},
  Menu: {},
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: (s) => Buffer.from(String(s)),
    decryptString: (b) => b.toString(),
  },
  session: { fromPartition: (p) => jarFor(p) },
  net: { fetch: async () => ({ status: 200, ok: true }) },
};

const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'electron') return fakeElectron;
  if (request === './store' && parent && /main[\\/]session\.js$/.test(parent.filename)) {
    return fakeStore;
  }
  return origLoad.call(this, request, parent, isMain);
};

const session = require(require('path').join(__dirname, '..', 'main') + require('path').sep + 'session');
const A = '76561198000000011';

function listen() {
  return new Promise((resolve) => {
    const srv = net.createServer((sock) => sock.end());
    srv.listen(0, '127.0.0.1', () => resolve(srv));
  });
}

function closedPort() {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log('PASS', name);
  } catch (err) {
    results.push({ name, ok: false });
    console.log('FAIL', name, '-', err && err.message);
  }
}

(async () => {
  const open = await listen();
  const openPort = open.address().port;
  const deadPort = await closedPort();
  const jar = jarFor(session.partitionFor(A));
  jar.__partition = session.partitionFor(A);

  await test('diagnoseProxy 识别在监听的本机代理', async () => {
    jar.resolveValue = `PROXY 127.0.0.1:${openPort}`;
    const info = await session.diagnoseProxy(A);
    assert.strictEqual(info.proxy, `127.0.0.1:${openPort}`);
    assert.strictEqual(info.reachable, true);
  });

  await test('diagnoseProxy 识别端口未监听', async () => {
    jar.resolveValue = `PROXY 127.0.0.1:${deadPort}`;
    const info = await session.diagnoseProxy(A);
    assert.strictEqual(info.proxy, `127.0.0.1:${deadPort}`);
    assert.strictEqual(info.reachable, false);
  });

  await test('diagnoseProxy 不返回代理凭证', async () => {
    jar.resolveValue = `PROXY user:secret@127.0.0.1:${openPort}`;
    const info = await session.diagnoseProxy(A);
    assert.strictEqual(info.proxy, `127.0.0.1:${openPort}`);
    assert.ok(!info.proxy.includes('secret'));
  });

  await test('直连时不误报代理不可达', async () => {
    jar.resolveValue = 'DIRECT';
    const info = await session.diagnoseProxy(A);
    assert.strictEqual(info.proxy, '');
    assert.strictEqual(info.reachable, null);
  });

  await test('forceDirect 临时切直连，后续准备分区保持直连', async () => {
    fakeStore.loginProxy = `127.0.0.1:${openPort}`;
    await session.applyProxy();
    await session.preparePartition(A);
    assert.strictEqual(jar.proxyMode, 'fixed_servers');

    await session.forceDirect(A);
    assert.strictEqual(jar.proxyMode, 'direct');

    // 下一次请求前会再次 ensureProxy，不能又改回 fixed
    await session.preparePartition(A);
    assert.strictEqual(jar.proxyMode, 'direct');
  });

  await test('用户重新应用代理后撤销直连兜底', async () => {
    await session.applyProxy();
    assert.strictEqual(jar.proxyMode, 'fixed_servers');
    assert.strictEqual(jar.proxyRules, `127.0.0.1:${openPort}`);
  });

  open.close();
  await new Promise((r) => setTimeout(r, 50));

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length ? 1 : 0);
})();
