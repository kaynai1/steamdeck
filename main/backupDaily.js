'use strict';

/**
 * 每日数据快照
 *
 * 只备份「丢了会疼」的小文件：设置、行情缓存、加密凭证、会话备份。
 * 不备份日志、图片缓存等可重建内容。
 *
 * 目录：<userData>/backup/YYYY-MM-DD/
 * 保留最近 7 份，写入失败只记日志，绝不影响启动。
 */

const fs = require('fs');
const path = require('path');
const logger = require('./logger');
const scheduler = require('./scheduler');

const KEEP = 7;
const FILES = ['settings.json', 'cache.json', 'secrets.bin', 'session-watch.json'];
const PATTERNS = [/^cookies.*\.json$/i, /^sessions?.*\.json$/i, /^steam.*\.json$/i];

let timer = null;
let baseDir = '';

function dayStamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function collect() {
  const out = new Set();
  for (const name of FILES) {
    const full = path.join(baseDir, name);
    if (fs.existsSync(full)) out.add(full);
  }
  try {
    for (const name of fs.readdirSync(baseDir)) {
      if (!PATTERNS.some((re) => re.test(name))) continue;
      const full = path.join(baseDir, name);
      try {
        if (fs.statSync(full).isFile()) out.add(full);
      } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
  return [...out];
}

function runOnce() {
  if (!baseDir) return { skipped: 'not initialized' };
  const root = path.join(baseDir, 'backup');
  const target = path.join(root, dayStamp());
  if (fs.existsSync(target)) return { skipped: 'already backed up today', target };
  try {
    fs.mkdirSync(target, { recursive: true });
    let copied = 0;
    for (const file of collect()) {
      try {
        fs.copyFileSync(file, path.join(target, path.basename(file)));
        copied += 1;
      } catch (err) {
        logger.warn('备份单个文件失败', { file: path.basename(file), message: err && err.message });
      }
    }
    // 轮转：只留最近 KEEP 份
    const dirs = fs
      .readdirSync(root)
      .filter((n) => /^\d{4}-\d{2}-\d{2}$/.test(n))
      .sort();
    for (const old of dirs.slice(0, Math.max(0, dirs.length - KEEP))) {
      fs.rmSync(path.join(root, old), { recursive: true, force: true });
    }
    logger.info('每日数据快照完成', { target, files: copied });
    return { ok: true, target, files: copied };
  } catch (err) {
    logger.warn('每日数据快照失败', { message: err && err.message });
    return { error: err.message };
  }
}

function start(dir) {
  baseDir = dir || '';
  if (!baseDir || timer) return;
  // 启动 15 秒后跑一次（避开启动高峰），之后每 24 小时检查一次
  const first = setTimeout(() => scheduler.enqueue('backup.daily', runOnce), 15 * 1000);
  if (typeof first.unref === 'function') first.unref();
  timer = setInterval(() => scheduler.enqueue('backup.daily', runOnce), 24 * 60 * 60 * 1000);
  if (typeof timer.unref === 'function') timer.unref();
}

function stop() {
  if (timer) clearInterval(timer);
  timer = null;
}

module.exports = { start, stop, runOnce };
