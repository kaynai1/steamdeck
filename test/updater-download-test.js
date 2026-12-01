'use strict';

/**
 * 更新包下载策略单测（不需要真实 Electron / 网络）
 *
 * 验证：
 *   1. 镜像地址拼接（前缀 / {url} 占位符）
 *   2. 只有官方 GitHub 资产才加镜像，自定义源只用直连
 *   3. 分段计划覆盖全文件、条数受连接数限制
 *   4. 选源：最快优先；直连达到最快源 70% 时优先直连
 *   5. SHA256SUMS 比对用原始资产名
 */

const assert = require('assert');
const Module = require('module');
const os = require('os');

const fakeElectron = {
  app: { getPath: () => os.tmpdir(), getVersion: () => '2.7.1' },
  safeStorage: { isEncryptionAvailable: () => false },
  session: { fromPartition: () => ({ setProxy: async () => {} }) },
  net: { fetch: async () => { throw new Error('no network in test'); } },
  shell: {},
};

const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'electron') return fakeElectron;
  return origLoad.call(this, request, parent, isMain);
};

const ROOT = require('path').join(__dirname, '..', 'main') + require('path').sep;
const updater = require(ROOT + 'updater');

const GH = 'https://github.com/kaynai1/steamdeck/releases/download/v2.7.0/SteamDesk-2.7.0-setup.exe';

const results = [];
function test(name, fn) {
  try {
    fn();
    results.push({ name, ok: true });
    console.log('PASS', name);
  } catch (err) {
    results.push({ name, ok: false });
    console.log('FAIL', name, '-', err && err.message);
  }
}

test('镜像前缀直接拼接', () => {
  assert.strictEqual(
    updater._applyMirror('https://hk.gh-proxy.com/', GH),
    'https://hk.gh-proxy.com/' + GH
  );
  assert.strictEqual(
    updater._applyMirror('https://x.test/raw?u={url}', GH),
    'https://x.test/raw?u=' + GH
  );
  assert.strictEqual(updater._applyMirror('', GH), '');
});

test('官方资产包含直连与内置镜像', () => {
  const list = updater._downloadCandidates(GH);
  assert.strictEqual(list[0].kind, 'direct');
  assert.ok(list.length >= 3, '至少要有几个镜像候选');
  assert.ok(list.some((c) => c.url === 'https://hk.gh-proxy.com/' + GH));
  for (const c of list.slice(1)) {
    assert.strictEqual(c.kind, 'mirror');
    assert.ok(c.url.startsWith('https://'));
  }
});

test('自定义更新源不加镜像', () => {
  const list = updater._downloadCandidates('https://example.com/SteamDesk-setup.exe');
  assert.strictEqual(list.length, 1);
  assert.strictEqual(list[0].kind, 'direct');
  // 非 kaynai1/steamdeck 的 GitHub 地址也不算官方
  const other = 'https://github.com/someone/other/releases/download/v1/a.exe';
  assert.strictEqual(updater._downloadCandidates(other).length, 1);
});

test('分段计划连续覆盖整个文件', () => {
  const total = 100 * 1024 * 1024 + 12345;
  const parts = updater._planChunks(total, 4);
  assert.strictEqual(parts.length, 4);
  let pos = 0;
  for (const p of parts) {
    assert.strictEqual(p.start, pos);
    assert.ok(p.end >= p.start);
    pos = p.end + 1;
  }
  assert.strictEqual(pos, total);
});

test('小文件只用一段，总量未知不分段', () => {
  const small = updater._planChunks(1024 * 1024, 4);
  assert.strictEqual(small.length, 1);
  assert.strictEqual(small[0].start, 0);
  assert.strictEqual(small[0].end, 1024 * 1024 - 1);
  assert.deepStrictEqual(updater._planChunks(0, 4), []);
});

test('选源：最快优先，直连不慢时优先直连', () => {
  const direct = { kind: 'direct', speed: 800 };
  const mirror = { kind: 'mirror', speed: 2000 };
  assert.strictEqual(updater._orderProbes([direct, mirror])[0].kind, 'mirror');

  const directFast = { kind: 'direct', speed: 1600 };
  assert.strictEqual(updater._orderProbes([directFast, mirror])[0].kind, 'direct');

  // 失败候选被忽略
  const failed = { kind: 'mirror', ok: false, speed: 9999 };
  assert.strictEqual(updater._orderProbes([failed, direct])[0].kind, 'direct');
  assert.strictEqual(updater._orderProbes([failed]).length, 0);
});

test('SHA256SUMS 使用原始资产名', () => {
  assert.strictEqual(updater._assetNameOf(GH), 'SteamDesk-2.7.0-setup.exe');
  assert.strictEqual(
    updater._assetNameOf('https://x.test/a%20b.exe'),
    'a b.exe'
  );
});

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
