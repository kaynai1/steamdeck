'use strict';

/**
 * 图片代理 URL 单测（不需要真实 Electron / 网络）
 *
 * 验证：
 *   1. 外部图片只代理 https，且域名在白名单内
 *   2. 不在白名单 / 非 https 的地址返回 null（不会把代理变成任意 URL 抓取器）
 *   3. 本地 sdimg:// 图片地址格式不变（eco / app）
 */

const assert = require('assert');
const Module = require('module');
const os = require('os');

const fakeElectron = {
  app: { getPath: () => os.tmpdir(), getVersion: () => '2.7.2' },
  safeStorage: { isEncryptionAvailable: () => false },
  session: { fromPartition: () => ({ setProxy: async () => {}, cookies: { get: async () => [], set: async () => {} } }) },
  net: { fetch: async () => { throw new Error('no network in test'); } },
  protocol: { registerSchemesAsPrivileged: () => {}, handle: () => {} },
  shell: {},
};

const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'electron') return fakeElectron;
  return origLoad.call(this, request, parent, isMain);
};

const ROOT = require('path').join(__dirname, '..', 'main') + require('path').sep;
const imageProxy = require(ROOT + 'imageProxy');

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

test('Epic 封面 → sdimg://ext 编码地址', () => {
  const url = 'https://cdn1.epicgames.com/offer/x/EGS_Cover_1200x1600.jpg';
  const got = imageProxy.extUrl(url);
  assert.ok(got && got.startsWith('sdimg://ext/'));
  assert.strictEqual(decodeURIComponent(got.slice('sdimg://ext/'.length)), url);
});

test('Steam / GamerPower / GOG 图片域名允许', () => {
  for (const url of [
    'https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/730/header.jpg',
    'https://www.gamerpower.com/offers/1b/test.jpg',
    'https://images.gog-statics.com/abc.jpg',
    'https://cdn2.unrealengine.com/egs-test.jpg',
  ]) {
    assert.ok(imageProxy.extUrl(url), url);
  }
});

test('非白名单域名与 http 一律拒绝', () => {
  assert.strictEqual(imageProxy.extUrl('https://evil.example.com/x.jpg'), null);
  assert.strictEqual(imageProxy.extUrl('http://cdn1.epicgames.com/x.jpg'), null);
  assert.strictEqual(imageProxy.extUrl('file:///C:/Windows/win.ini'), null);
  assert.strictEqual(imageProxy.extUrl(''), null);
});

test('防后缀伪造：notepicgames.com 不应通过', () => {
  assert.strictEqual(imageProxy.extUrl('https://notepicgames.com/x.jpg'), null);
  assert.strictEqual(imageProxy.extUrl('https://epicgames.com.evil.test/x.jpg'), null);
});

test('本地图片地址保持原样', () => {
  assert.strictEqual(imageProxy.ecoUrl('abc123'), 'sdimg://eco/abc123');
  assert.strictEqual(imageProxy.appUrl(730), 'sdimg://app/730/header.jpg');
  assert.strictEqual(imageProxy.appUrl(0), null);
});

test('GOG 封面优先用缩放图（原图 2MB 会拖死队列）', () => {
  const hash = 'a'.repeat(64);
  const got = imageProxy.extCandidates(new URL(`https://images.gog-statics.com/${hash}.png`));
  assert.ok(got.length >= 3);
  assert.ok(/_product_card_v2_mobile_slider_639\.webp$/.test(got[0].url), got[0].url);
  assert.ok(/_product_card_v2_mobile_slider_639\.jpg$/.test(got[1].url), got[1].url);
  assert.strictEqual(got[got.length - 1].url, `https://images.gog-statics.com/${hash}.png`);
  // 三个候选的 file 标记不同，404 时不会把后面的原图一起跳过
  assert.strictEqual(new Set(got.map((c) => c.file)).size, 3);
});

test('Steam 外部封面改写为国内 CDN / shared 镜像', () => {
  const plain = imageProxy.extCandidates(
    new URL('https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/730/header.jpg')
  );
  assert.ok(plain[0].url.startsWith('https://media.st.dl.eccdnx.com/steam/apps/730/'), plain[0].url);
  assert.ok(plain.some((c) => c.url.includes('steamcdn-a.akamaihd.net')));

  const hashed = imageProxy.extCandidates(
    new URL(
      'https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/4115450/' +
        '40b2044606b59e0cdd9fb89738895fea8a22067c/header_schinese.jpg'
    )
  );
  // 带 hash 的新素材先降级到 Steam 中国 CDN 的裸文件名
  assert.ok(
    hashed[0].url.startsWith('https://media.st.dl.eccdnx.com/steam/apps/4115450/header_schinese.jpg'),
    hashed[0].url
  );
  // 裸文件也没有时再试带 hash 的 shared 地址
  assert.ok(
    hashed.some((c) =>
      c.url.startsWith('https://shared.akamai.steamstatic.com/store_item_assets/steam/apps/4115450/')
    )
  );
  // 原地址保留为兜底
  assert.ok(hashed.some((c) => c.host === 'shared.fastly.steamstatic.com'));
});

test('游戏封面候选把 Steam 中国 CDN 排在第一位', () => {
  const got = imageProxy.appCandidates(730, 'header.jpg');
  assert.ok(got[0].url.startsWith('https://media.st.dl.eccdnx.com/steam/apps/730/'), got[0].url);
});

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
