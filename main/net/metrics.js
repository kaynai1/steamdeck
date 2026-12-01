'use strict';

/**
 * 接口指标（阶段二·第一批）
 *
 * 按 label 记录：调用次数、成功/失败、错误码分布、P50/P95 耗时、429 次数。
 * 只留最近 300 个样本，内存占用可以忽略。
 *
 * 由 net/client 统一写入（查价、订单簿、历史行情、库存、挂单、
 * 社区确认、体检、商店公开接口等），通过 IPC `net:stats` 读取。
 */

const MAX_SAMPLES = 1000;
const WINDOW_MS = 60 * 60 * 1000; // 与界面文案「最近 1 小时」保持一致
const buckets = new Map();

function bucketOf(label) {
  let b = buckets.get(label);
  if (!b) {
    b = {
      label,
      count: 0,
      ok: 0,
      fail: 0,
      status429: 0,
      byCode: {},
      samples: [],
      totalMs: 0,
      maxMs: 0,
      lastAt: 0,
      lastCode: '',
      lastError: '',
    };
    buckets.set(label, b);
  }
  return b;
}

function record(label, info = {}) {
  const b = bucketOf(label);
  const ms = Math.max(0, Number(info.ms) || 0);
  b.count += 1;
  b.totalMs += ms;
  b.maxMs = Math.max(b.maxMs, ms);
  b.lastAt = Date.now();
  if (info.status === 429) b.status429 += 1;

  if (info.ok) {
    b.ok += 1;
  } else {
    b.fail += 1;
    const code = String(info.code || 'E_UNKNOWN');
    b.byCode[code] = (b.byCode[code] || 0) + 1;
    b.lastCode = code;
    b.lastError = String(info.message || '').slice(0, 200);
  }

  b.samples.push({ ms, at: Date.now() });
  while (b.samples.length > MAX_SAMPLES) b.samples.shift();
}

function recentSamples(b, now = Date.now()) {
  const cutoff = now - WINDOW_MS;
  b.samples = b.samples.filter((s) => s && s.at >= cutoff);
  return b.samples;
}

function percentile(samples, p) {
  if (!samples.length) return 0;
  const sorted = [...samples].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p));
  return sorted[idx];
}

function snapshot() {
  const out = {};
  const now = Date.now();
  for (const [label, b] of buckets) {
    const samples = recentSamples(b, now).map((s) => s.ms);
    out[label] = {
      count: b.count,
      ok: b.ok,
      fail: b.fail,
      status429: b.status429,
      byCode: { ...b.byCode },
      avgMs: samples.length ? Math.round(samples.reduce((s, n) => s + n, 0) / samples.length) : 0,
      p50Ms: percentile(samples, 0.5),
      p95Ms: percentile(samples, 0.95),
      maxMs: b.maxMs,
      windowSamples: samples.length,
      lastAt: b.lastAt,
      lastCode: b.lastCode,
      lastError: b.lastError,
    };
  }
  return out;
}

function reset() {
  buckets.clear();
  return { ok: true };
}

module.exports = { record, snapshot, reset };
