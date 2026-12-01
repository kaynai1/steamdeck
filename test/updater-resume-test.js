'use strict';

/**
 * 更新包分段下载的「弱网续传」单测（不需要真实 Electron / 网络）
 *
 * 背景：用户反馈下载百分比在 23% / 73% 之间来回跳。
 * 原因之一是分片失败后只重试两轮就放弃，且没有续传推进；
 * 另一原因是重复点按钮会并行跑两个下载流程写同一批分片。
 * 这里验证：
 *   1. 前几轮连接中途断开时，会从已下载位置继续，而不是重新来过；
 *   2. 进度总量只增不减（不会倒退）；
 *   3. runChunks 在超过两轮后仍然成功。
 */

process.env.STEAMDESK_UPDATE_RETRY_BASE_MS = '5';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

const TOTAL = 64 * 1024;
const bytesSent = new Map(); // url -> 已发送字节（跨尝试累计）

function makeResponse(from, end, { breakAfter } = {}) {
  let pos = from;
  let sentThisAttempt = 0;
  const body = {
    getReader() {
      return {
        async read() {
          if (breakAfter !== undefined && sentThisAttempt >= breakAfter) {
            throw new Error('连接被重置');
          }
          if (pos > end) return { done: true, value: undefined };
          const len = Math.min(4096, end - pos + 1);
          const value = Buffer.alloc(len, 0x41);
          pos += len;
          sentThisAttempt += len;
          return { done: false, value };
        },
        async cancel() {},
      };
    },
  };
  return { status: 206, ok: true, headers: { get: () => null }, body };
}

const attempts = new Map();
const fakeElectron = {
  app: { getPath: () => os.tmpdir(), getVersion: () => '2.7.3' },
  safeStorage: { isEncryptionAvailable: () => false },
  session: { fromPartition: () => ({ setProxy: async () => {} }) },
  net: {
    async fetch(url, opts) {
      const m = /bytes=(\d+)-(\d+)/.exec(String((opts.headers || {}).Range || ''));
      const from = Number(m[1]);
      const end = Number(m[2]);
      attempts.set(url, (attempts.get(url) || 0) + 1);
      // 每次都只发 4KB 就断开：模拟极不稳定的链路。
      // 旧实现「两轮就放弃」必然失败；新实现会一直续传到完成。
      return makeResponse(from, end, { breakAfter: 4096 });
    },
  },
  shell: {},
};

const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'electron') return fakeElectron;
  return origLoad.call(this, request, parent, isMain);
};

const ROOT = path.join(__dirname, '..', 'main') + path.sep;
const updater = require(ROOT + 'updater');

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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'steamdesk-resume-'));
  const parts = updater._planChunks(TOTAL, 2);
  parts.forEach((p, i) => {
    p.file = path.join(dir, `part${i}`);
    p.done = 0;
  });

  const progress = [];
  let active = 0;

  await test('连接反复断开时从已下载位置续传并最终完成', async () => {
    await updater._runChunks(
      parts,
      [{ url: 'https://mirror.test/pkg.exe', ranges: true }],
      (n) => progress.push(n),
      (n) => {
        active = n;
      }
    );
    for (const p of parts) {
      const len = p.end - p.start + 1;
      assert.strictEqual(p.done, len, `分片 ${p.index} 未下完`);
      assert.strictEqual(fs.statSync(p.file).size, len);
    }
  });

  await test('进度只增不减（不会在 23% / 73% 之间来回跳）', () => {
    let sum = 0;
    for (const n of progress) {
      assert.ok(n > 0, '每次回调都应是新数据');
      sum += n;
    }
    assert.strictEqual(sum, TOTAL, '累计字节应正好等于文件大小');
    assert.strictEqual(active, 0, '结束后活动连接数归零');
  });

  await test('总尝试次数超过两轮（旧实现只重试两轮就失败）', () => {
    const totalAttempts = [...attempts.values()].reduce((a, b) => a + b, 0);
    assert.ok(totalAttempts > 6, `实际尝试 ${totalAttempts} 次`);
  });

  fs.rmSync(dir, { recursive: true, force: true });
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length ? 1 : 0);
})();
