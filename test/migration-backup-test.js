'use strict';

/**
 * 分区迁移前整目录备份单测（不需要真实 Electron）
 * 验证：小文件与分区目录被复制，缓存/日志/旧备份被跳过，标记只做一次。
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

const fakeElectron = {
  BrowserWindow: class {},
  Menu: {},
  safeStorage: {
    isEncryptionAvailable: () => false,
    encryptString: (s) => Buffer.from(String(s)),
    decryptString: (b) => b.toString(),
  },
  session: { fromPartition: () => ({ setProxy: async () => {}, cookies: {} }) },
};

const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'electron') return fakeElectron;
  return origLoad.apply(this, arguments);
};

const store = require('../main/store');
const session = require('../main/session');

let passed = 0;
function pass(name) {
  passed += 1;
  console.log('PASS：' + name);
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sd-migration-'));

function write(rel, text) {
  const full = path.join(dir, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, text);
}

try {
  write('settings.json', '{"theme":"light"}');
  write('cache.json', '{}');
  write('cookies76561198000000001.json', '{}');
  write('Sub/Partitions/steam/Cookies', 'cookie-db');
  write('Sub/notes.txt', 'keep');
  write('Cache/big.bin', 'x'.repeat(1000));
  write('logs/app.log', 'log');
  write('backup/2020-01-01/old.txt', 'old');
  store.init(dir);

  const r = session._backupBeforeMigration();
  assert.strictEqual(r.ok, true, r.error || 'should ok');
  assert.ok(fs.existsSync(path.join(r.target, 'settings.json')));
  assert.ok(fs.existsSync(path.join(r.target, 'Sub', 'Partitions', 'steam', 'Cookies')));
  assert.ok(fs.existsSync(path.join(r.target, 'Sub', 'notes.txt')));
  assert.ok(!fs.existsSync(path.join(r.target, 'Cache')));
  assert.ok(!fs.existsSync(path.join(r.target, 'logs')));
  assert.ok(!fs.existsSync(path.join(r.target, 'backup')));
  pass('整目录快照包含配置与分区，跳过缓存/日志/旧备份');

  const marker = store.getSettings().partitionMigrationBackupAt;
  assert.ok(marker, '应写入标记');
  const again = session._backupBeforeMigration();
  assert.strictEqual(again.skipped, true);
  pass('迁移快照只做一次');

  const n = fs.readdirSync(path.join(dir, 'backup')).filter((x) => x.startsWith('pre-migration-')).length;
  assert.strictEqual(n, 1);
  pass('快照目录唯一');
} finally {
  Module._load = origLoad;
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch { /* ignore */ }
}

console.log(`\n${passed}/3 passed`);
