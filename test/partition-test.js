'use strict';

/**
 * 每账号分区单测（不需要真实 Electron）
 *
 * 验证：
 *   1. 分区名按 steamId 隔离，没有 steamId 时回落到 persist:steam
 *   2. applyCookies 只写入指定账号的分区
 *   3. getSession(steamId) 读的是该账号分区，不会串到别的账号
 *   4. dropSession 只清该账号分区
 */

const assert = require('assert');
const Module = require('module');

const jars = new Map();

function jarFor(partition) {
  let jar = jars.get(partition);
  if (!jar) {
    const store = new Map();
    jar = {
      partition,
      setProxy: async () => {},
      cookies: {
        async get(filter = {}) {
          return [...store.values()].filter(
            (c) => !filter.domain || String(c.domain).includes(filter.domain)
          );
        },
        async set(c) {
          store.set(c.name, {
            name: c.name,
            value: String(c.value),
            domain: 'steamcommunity.com',
            path: '/',
          });
        },
        async remove(_url, name) {
          store.delete(name);
        },
      },
      __store: store,
    };
    jars.set(partition, jar);
  }
  return jar;
}

const fakeElectron = {
  BrowserWindow: class {},
  Menu: {},
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: (s) => Buffer.from(String(s)),
    decryptString: (b) => b.toString(),
  },
  session: {
    fromPartition: (p) => jarFor(p),
  },
  net: { fetch: async () => ({ status: 200, ok: true }) },
};

const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'electron') return fakeElectron;
  return origLoad.call(this, request, parent, isMain);
};

const ROOT = require('path').join(__dirname, '..', 'main') + require('path').sep;
const session = require(ROOT + 'session');

const A = '76561198000000001';
const B = '76561198000000002';
const cookieA = { steamLoginSecure: `${A}%7C%7CtokenA`, sessionid: 'sidA' };
const cookieB = { steamLoginSecure: `${B}%7C%7CtokenB`, sessionid: 'sidB' };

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
  await test('分区名：有 steamId 独立，无 steamId 回落到旧分区', () => {
    assert.strictEqual(session.partitionFor(A), `persist:steam:${A}`);
    assert.strictEqual(session.partitionFor(''), 'persist:steam');
    assert.strictEqual(session.partitionFor(null), 'persist:steam');
  });

  await test('applyCookies 只写入指定账号分区', async () => {
    await session.applyCookies(cookieA, A);
    const a = await session.readCookies(A);
    const b = await session.readCookies(B);
    assert.strictEqual(a.steamLoginSecure, cookieA.steamLoginSecure);
    assert.strictEqual(b.steamLoginSecure, undefined);
  });

  await test('getSession(steamId) 读对应分区并解析出账号', async () => {
    const sa = await session.getSession(A);
    assert.ok(sa);
    assert.strictEqual(sa.steamId, A);
    assert.strictEqual(sa.source, 'partition');
    assert.strictEqual(sa.cookies.sessionid, 'sidA');
    const sb = await session.getSession(B);
    assert.strictEqual(sb, null, 'B 没有会话时不能拿到 A 的会话');
  });

  await test('两个账号互不影响', async () => {
    await session.applyCookies(cookieB, B);
    const a = await session.readCookies(A);
    const b = await session.readCookies(B);
    assert.strictEqual(a.sessionid, 'sidA');
    assert.strictEqual(b.sessionid, 'sidB');
  });

  await test('dropSession 只清目标账号分区', async () => {
    await session.dropSession(A);
    const a = await session.readCookies(A);
    const b = await session.readCookies(B);
    assert.strictEqual(a.steamLoginSecure, undefined);
    assert.strictEqual(b.steamLoginSecure, cookieB.steamLoginSecure);
  });

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length ? 1 : 0);
})();
