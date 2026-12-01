'use strict';

/**
 * steamBridge 阶段一冒烟测试（纯 Node，不需要 Electron）
 *
 * 用假的 BrowserWindow 模拟三种情况：
 *   1. executeJavaScript 永久挂起 → 必须在超时后重建窗口并重试成功；
 *   2. 连续两次挂起 → 必须按超时拒绝，而不是永远挂着；
 *   3. 前一个任务失败后，队列必须继续处理下一个请求。
 */

const EventEmitter = require('events');
const Module = require('module');

const SCRIPT_TIMEOUT_MS = 300;
process.env.STEAMDESK_BRIDGE_SCRIPT_TIMEOUT_MS = String(SCRIPT_TIMEOUT_MS);
process.env.STEAMDESK_BRIDGE_LOAD_TIMEOUT_MS = '2000';
process.env.STEAMDESK_BRIDGE_FETCH_TIMEOUT_MS = '1000';

let calls = 0;
let behaviors = [];
let windowsCreated = 0;
const createdPartitions = [];

class FakeWebContents extends EventEmitter {
  constructor(win) {
    super();
    this.win = win;
  }
  getURL() {
    return 'https://steamcommunity.com/';
  }
  isDestroyed() {
    return this.win.destroyed;
  }
  isCrashed() {
    return false;
  }
  executeJavaScript() {
    calls += 1;
    const behavior = behaviors[calls - 1];
    if (behavior === 'hang') return new Promise(() => {});
    return Promise.resolve({
      ok: true,
      status: 200,
      url: 'https://steamcommunity.com/my/',
      redirected: false,
      headers: {},
      body: '{"success":true}',
    });
  }
}

class FakeBrowserWindow extends EventEmitter {
  constructor(options = {}) {
    super();
    windowsCreated += 1;
    createdPartitions.push(
      options && options.webPreferences ? options.webPreferences.partition : ''
    );
    this.destroyed = false;
    this.webContents = new FakeWebContents(this);
  }
  loadURL() {
    setTimeout(() => {
      if (!this.destroyed) this.webContents.emit('did-finish-load');
    }, 0);
    return Promise.resolve();
  }
  isDestroyed() {
    return this.destroyed;
  }
  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.emit('closed');
  }
  setSkipTaskbar() {}
  show() {}
  hide() {}
  focus() {}
}

const fakeSession = {
  cookies: { get: async () => [], set: async () => {}, remove: async () => {} },
  setProxy: async () => {},
  fetch: async () => {
    throw new Error('not used in smoke test');
  },
};

const fakeElectron = {
  BrowserWindow: FakeBrowserWindow,
  Menu: { buildFromTemplate: () => ({}) },
  session: { fromPartition: () => fakeSession },
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: () => Buffer.from(''),
    decryptString: () => '',
  },
  app: { getPath: () => require('os').tmpdir(), getVersion: () => '0.0.0' },
};

const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'electron') return fakeElectron;
  return origLoad.apply(this, arguments);
};

const bridge = require('../main/steamBridge.js');

function assert(cond, message) {
  if (!cond) throw new Error(`断言失败：${message}`);
}

(async () => {
  // 1) 第一次执行永久挂起，重试成功
  behaviors = ['hang', 'ok'];
  const t0 = Date.now();
  const r1 = await bridge.request('/my/profile');
  const elapsed = Date.now() - t0;
  assert(r1.status === 200, '重建后的重试应该成功');
  assert(elapsed >= SCRIPT_TIMEOUT_MS - 50, `应该等到超时再重试，实际 ${elapsed}ms`);
  assert(elapsed < 3000, `不能等太久，实际 ${elapsed}ms`);
  assert(windowsCreated >= 2, '超时后应该重建窗口');
  console.log(`PASS 1：任务挂起 ${elapsed}ms 后超时、重建窗口并重试成功（窗口数 ${windowsCreated}）`);

  // 2) 两次都永久挂起 → 必须拒绝，而不是永远挂着
  behaviors.push('hang', 'hang');
  const t1 = Date.now();
  let failure = null;
  try {
    await bridge.request('/my/profile');
  } catch (err) {
    failure = err;
  }
  const failMs = Date.now() - t1;
  assert(failure, '两次都挂起时必须抛错');
  assert(failure.code === 'E_BRIDGE_TIMEOUT', `错误码应为 E_BRIDGE_TIMEOUT，实际 ${failure.code}`);
  assert(failMs < 3000, `拒绝不能拖延，实际 ${failMs}ms`);
  console.log(`PASS 2：连续挂起 ${failMs}ms 后按 ${failure.code} 拒绝，没有永久阻塞`);

  // 3) 上一个任务失败后，队列继续工作
  behaviors.push('ok');
  const r3 = await bridge.request('/my/profile');
  assert(r3.status === 200, '失败任务之后的请求应该正常执行');
  assert(bridge.queueStats().busy === false, '队列应回到空闲');
  console.log('PASS 3：失败任务释放后，队列继续处理后续请求');

  // 4) 不同账号走不同通道与分区
  const A = '76561198000000001';
  const B = '76561198000000002';
  const beforeWindows = windowsCreated;
  behaviors.push('ok', 'ok');
  const [ra, rb] = await Promise.all([
    bridge.request('/my/profile', { steamId: A }),
    bridge.request('/my/profile', { steamId: B }),
  ]);
  assert(ra.status === 200 && rb.status === 200, '两个账号的请求都应成功');
  const made = createdPartitions.slice(beforeWindows);
  assert(made.includes(`persist:steam:${A}`), `应创建 A 的分区窗口，实际 ${JSON.stringify(made)}`);
  assert(made.includes(`persist:steam:${B}`), `应创建 B 的分区窗口，实际 ${JSON.stringify(made)}`);
  assert(bridge.queueStats(A).partition === `persist:steam:${A}`, 'A 的队列应绑定 A 的分区');
  assert(bridge.queueStats(B).partition === `persist:steam:${B}`, 'B 的队列应绑定 B 的分区');
  assert(bridge.queueStats(A).channels.length >= 2, '应能看到多条通道');
  console.log('PASS 4：A / B 账号各自使用独立通道与分区');

  // 5) 同一账号的读 / 写通道分离（写接口不排在读队列后面）
  const beforeWriteWindow = windowsCreated;
  behaviors.push('ok');
  const rw = await bridge.postForm('/market/sellitem/', { amount: '1' }, { steamId: A });
  assert(rw.status === 200, '写通道请求应成功');
  const writeMade = createdPartitions.slice(beforeWriteWindow);
  assert(
    writeMade.includes(`persist:steam:${A}`),
    `写通道应复用 A 的分区但新建窗口，实际 ${JSON.stringify(writeMade)}`
  );
  const writeStats = bridge.queueStats(A, 'write');
  assert(writeStats.role === 'write', '写通道的 role 应为 write');
  assert(bridge.queueStats(A).role === 'read', '默认通道仍应是读通道');
  const channelRoles = bridge.queueStats(A).channels.map((c) => `${c.partition}:${c.role}`);
  assert(channelRoles.includes(`persist:steam:${A}:write`), '通道列表里应有写通道');
  console.log('PASS 5：同账号读 / 写通道分离，共享分区、互不排队');

  console.log(`\n全部通过（executeJavaScript 调用 ${calls} 次，创建窗口 ${windowsCreated} 个）`);
  process.exit(0);
})().catch((err) => {
  console.error('FAIL：', err && err.message ? err.message : err);
  process.exit(1);
});
