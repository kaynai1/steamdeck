'use strict';

/**
 * 后台任务调度器
 *
 * 各模块自己的定时器只负责「什么时候该跑」，真正执行统一排到这里：
 *   · 同名任务去重：上一轮还没跑完时，定时器再次触发不会叠起来；
 *   · 全局并发上限（默认 2）：避免守价、补货、掉落监控同时打满网络；
 *   · 统一记录运行次数、耗时、最后错误，设置页 → 接口健康可查看。
 *
 * 不接管前台请求，也不改变各模块的业务顺序。
 */

const logger = require('./logger');

const MAX_CONCURRENT = 2;

let running = 0;
const queue = [];
const active = new Map(); // name → promise（用于同名去重）
const stats = new Map(); // name → { runs, ok, fail, queued, running, lastAt, lastMs, lastError }

function statOf(name) {
  let s = stats.get(name);
  if (!s) {
    s = { name, runs: 0, ok: 0, fail: 0, queued: 0, running: false, lastAt: 0, lastMs: 0, lastError: '' };
    stats.set(name, s);
  }
  return s;
}

function withTimeout(fn, ms) {
  const p = Promise.resolve().then(fn);
  if (!ms || !Number.isFinite(ms)) return p;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      const err = Object.assign(new Error(`后台任务超时（${ms}ms）`), { code: 'E_TASK_TIMEOUT' });
      reject(err);
    }, ms);
    if (typeof timer.unref === 'function') timer.unref();
    p.then(
      (v) => { clearTimeout(timer); resolve(v); },
      (e) => { clearTimeout(timer); reject(e); }
    );
  });
}

function pump() {
  while (running < MAX_CONCURRENT && queue.length) {
    const task = queue.shift();
    const st = statOf(task.name);
    st.queued = Math.max(0, st.queued - 1);
    st.running = true;
    st.runs += 1;
    running += 1;
    const started = Date.now();

    withTimeout(task.fn, task.opts.timeoutMs)
      .then(
        (value) => {
          st.ok += 1;
          st.lastAt = Date.now();
          st.lastMs = st.lastAt - started;
          st.lastError = '';
          task.resolve(value);
        },
        (err) => {
          st.fail += 1;
          st.lastAt = Date.now();
          st.lastMs = st.lastAt - started;
          st.lastError = (err && err.message) || String(err);
          try {
            logger.warn('后台任务失败', {
              task: task.name,
              message: String(st.lastError).slice(0, 300),
            });
          } catch { /* ignore */ }
          task.reject(err);
        }
      )
      .finally(() => {
        running -= 1;
        st.running = false;
        pump();
      });
  }
}

/**
 * 排队执行一个后台任务。
 * 同名任务在排队或运行期间再次 enqueue，会直接返回同一个 Promise。
 */
function enqueue(name, fn, opts = {}) {
  const key = String(name || 'task');
  const existing = active.get(key);
  if (existing) return existing;

  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  // 后台任务常常没人 await；挂一个空 catch，避免未处理拒绝刷屏，
  // 同时保留原 promise 的 reject 语义，调用方仍可 await 到错误。
  promise.catch(() => {});
  active.set(key, promise);
  promise.then(
    () => active.delete(key),
    () => active.delete(key)
  );

  statOf(key).queued += 1;
  queue.push({ name: key, fn, opts, resolve, reject });
  pump();
  return promise;
}

/** 当前队列与历史统计（给健康页/诊断包用） */
function snapshot() {
  const tasks = [...stats.values()]
    .map((s) => ({
      name: s.name,
      runs: s.runs,
      ok: s.ok,
      fail: s.fail,
      queued: s.queued,
      running: s.running,
      lastAt: s.lastAt,
      lastMs: s.lastMs,
      lastError: s.lastError,
    }))
    .sort((a, b) => b.lastAt - a.lastAt || a.name.localeCompare(b.name));
  return {
    maxConcurrent: MAX_CONCURRENT,
    running,
    queued: queue.length,
    active: active.size,
    tasks,
  };
}

module.exports = { enqueue, snapshot };
