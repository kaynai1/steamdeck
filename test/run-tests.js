'use strict';

/** 顺序运行全部单测；任意一个失败则以非零码退出（CI 用） */

const { spawnSync } = require('child_process');
const path = require('path');

const files = [
  'limiter-test.js',
  'circuit-test.js',
  'endpoints-test.js',
  'inventory-fallback-test.js',
  'scheduler-test.js',
  'ipc-schema-test.js',
  'migration-backup-test.js',
  'updater-download-test.js',
  'updater-resume-test.js',
  'image-proxy-test.js',
  'partition-test.js',
  'proxy-fallback-test.js',
  'bridge-smoke.js',
  'net-client-test.js',
  'fault-injection.js',
];

let failed = 0;
for (const file of files) {
  const full = path.join(__dirname, file);
  console.log(`\n=== ${file} ===`);
  const r = spawnSync(process.execPath, [full], { stdio: 'inherit' });
  if (r.status !== 0) failed += 1;
}

console.log(`\n${files.length - failed}/${files.length} 个测试文件通过`);
process.exit(failed ? 1 : 0);
