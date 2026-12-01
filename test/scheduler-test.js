'use strict';

const assert = require('assert');
const scheduler = require('../main/scheduler');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let passed = 0;
function pass(name) {
  passed += 1;
  console.log('PASS：' + name);
}

(async () => {
  // 1. 同名去重：排队/运行期间重复 enqueue 只执行一次
  let runs = 0;
  const first = scheduler.enqueue('dedupe', async () => {
    runs += 1;
    await sleep(30);
    return 'ok';
  });
  const second = scheduler.enqueue('dedupe', async () => {
    runs += 1;
    return 'should-not-run';
  });
  assert.strictEqual(first, second);
  assert.strictEqual(await first, 'ok');
  assert.strictEqual(runs, 1);
  pass('同名任务去重');

  // 2. 全局并发不超过 2
  let active = 0;
  let maxActive = 0;
  const job = () =>
    scheduler.enqueue('conc-' + Math.random(), async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await sleep(25);
      active -= 1;
    });
  await Promise.all([job(), job(), job(), job(), job()]);
  assert.ok(maxActive <= 2, `maxActive=${maxActive}`);
  pass('并发上限 2');

  // 3. 失败会记录，且调用方仍能拿到拒绝
  await assert.rejects(
    scheduler.enqueue('fail', async () => {
      throw new Error('boom');
    }),
    /boom/
  );
  const snap = scheduler.snapshot();
  const fail = snap.tasks.find((t) => t.name === 'fail');
  assert.ok(fail);
  assert.strictEqual(fail.fail, 1);
  assert.match(fail.lastError, /boom/);
  pass('失败记录到统计');

  // 4. 快照结构
  assert.strictEqual(snap.maxConcurrent, 2);
  assert.ok(Array.isArray(snap.tasks));
  assert.strictEqual(snap.queued, 0);
  assert.strictEqual(snap.running, 0);
  pass('快照结构正确');

  // 5. 超时任务释放并发名额，不堵死后续任务
  await assert.rejects(
    scheduler.enqueue('slow', () => sleep(500), { timeoutMs: 40 }),
    /超时/
  );
  const after = await scheduler.enqueue('after-slow', async () => 'done');
  assert.strictEqual(after, 'done');
  pass('超时后队列继续');

  console.log(`\n${passed}/5 passed`);
})().catch((err) => {
  console.error('FAILED', err && err.message);
  process.exit(1);
});
