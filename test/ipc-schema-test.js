'use strict';

const assert = require('assert');
const { validateArgs } = require('../main/ipcSchema');

let passed = 0;
function pass(name) {
  passed += 1;
  console.log('PASS：' + name);
}
function ok(channel, ...args) {
  assert.strictEqual(validateArgs(channel, args), '', `${channel} 应通过`);
}
function bad(channel, ...args) {
  assert.notStrictEqual(validateArgs(channel, args), '', `${channel} 应被拒绝`);
}

// 1. 外链协议
ok('app:openExternal', 'https://steamcommunity.com/market/');
ok('app:openExternal', 'steam://run/730');
bad('app:openExternal', 'javascript:alert(1)');
bad('app:openExternal', 'file:///C:/Windows/System32/calc.exe');
pass('外链协议白名单');

// 2. 限速参数
ok('net:setLimits', { price: { ratePerMin: 20 }, community: { ratePerMin: 30, burst: 8 } });
bad('net:setLimits', { unknown: { ratePerMin: 20 } });
bad('net:setLimits', { price: { ratePerMin: 'abc' } });
bad('net:setLimits', { price: { ratePerMin: 20, hack: 1 } });
pass('限速参数 schema');

// 3. 库存 appIds
ok('inventory:discover', '76561198000000001', [730, 570]);
bad('inventory:discover', '76561198000000001', ['abc']);
bad('inventory:discover', '76561198000000001', 'not-array');
pass('库存 appIds 校验');

// 4. 上架计划
ok('sell:run', {
  items: [{ assetId: '123', priceYuan: 1.5, marketHashName: 'Case' }],
  strategy: 'low-1',
});
bad('sell:run', { items: 'no' });
bad('sell:run', { items: [{ priceYuan: 1 }] });
bad('sell:run', { items: [{ assetId: '1', priceYuan: 'abc' }] });
pass('上架计划 schema');

// 5. 原型污染字段
bad('settings:set', JSON.parse('{"__proto__":{"polluted":1}}'));
pass('拒绝 __proto__ 字段');

// 6. 深度与类型边界
let deep = {};
let cur = deep;
for (let i = 0; i < 20; i++) {
  cur.next = {};
  cur = cur.next;
}
bad('settings:set', deep);
bad('settings:set', { fn: () => 1 });
bad('net:setLimits', { price: { ratePerMin: NaN } });
pass('深度 / 函数 / NaN 边界');

// 7. 未显式登记的低风险通道，仍受通用边界保护
ok('notices:list', 20);
bad('notices:list', NaN);
pass('通用边界覆盖未登记通道');

console.log(`\n${passed}/7 passed`);
