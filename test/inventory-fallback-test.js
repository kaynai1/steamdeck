'use strict';

const assert = require('assert');
const { legacyInventoryUrl, legacyToModern } = require('../main/net/inventoryFallback');

let passed = 0;
function pass(name) {
  passed += 1;
  console.log('PASS：' + name);
}

// 1. URL 形态
{
  const u = new URL(legacyInventoryUrl('76561198000000001', 730, 2, { lang: 'english' }));
  assert.strictEqual(u.host, 'steamcommunity.com');
  assert.strictEqual(u.pathname, '/profiles/76561198000000001/inventory/json/730/2/');
  assert.strictEqual(u.searchParams.get('l'), 'english');
  pass('老接口 URL 形态正确');
}

// 2. rgInventory / rgDescriptions 转 assets / descriptions
{
  const modern = legacyToModern(
    {
      success: true,
      rgInventory: {
        '111': { id: '111', classid: '222', instanceid: '0', amount: '2', pos: 1 },
        '333': { id: '333', classid: '444', instanceid: '5', amount: '1', pos: 2 },
      },
      rgDescriptions: {
        '222_0': { name: '箱子', market_hash_name: 'Case', marketable: 1, tradable: 1 },
        '444_5': { name: '贴纸', market_hash_name: 'Sticker', marketable: 1, tradable: 0 },
      },
      more: false,
    },
    730,
    2
  );
  assert.ok(modern);
  assert.strictEqual(modern.success, 1);
  assert.strictEqual(modern.assets.length, 2);
  assert.strictEqual(modern.descriptions.length, 2);
  assert.strictEqual(modern.total_inventory_count, 3);
  assert.strictEqual(modern.assets[0].appid, 730);
  assert.strictEqual(modern.assets[0].contextid, '2');
  assert.strictEqual(modern.descriptions[0].market_hash_name, 'Case');
  pass('老接口结构转换正确');
}

// 3. success 不为 true → null
{
  assert.strictEqual(legacyToModern({ success: false }, 730, 2), null);
  assert.strictEqual(legacyToModern(null, 730, 2), null);
  pass('失败响应安全返回 null');
}

// 4. 空库存 → null（让调用方继续按失败处理）
{
  assert.strictEqual(legacyToModern({ success: true, rgInventory: {}, rgDescriptions: {} }, 730, 2), null);
  pass('空库存不误判为成功');
}

// 5. 非法 contextId / appId 回落到默认值
{
  const u = new URL(legacyInventoryUrl('1', 'abc', 'xyz'));
  assert.strictEqual(u.pathname, '/profiles/1/inventory/json/730/2/');
  pass('非法 appid/contextid 回落默认值');
}

console.log(`\n${passed}/5 passed`);
