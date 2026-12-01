'use strict';

/**
 * 备用接口解析单测（纯 Node，用固定夹具）
 * 覆盖：搜索 render、挂单片段、item_nameid、订单簿直方图。
 */

const assert = require('assert');
const endpoints = require('../main/net/endpoints');

let pass = 0;
function ok(name) {
  pass += 1;
  console.log(`PASS ${pass}：${name}`);
}

// 1) 搜索结果：取精确 hash_name，价格单位从分换算成元
{
  const json = {
    success: true,
    results: [
      { hash_name: 'Other Item', sell_price: 999, sell_price_text: '¥ 9.99' },
      {
        hash_name: 'AK-47 | Redline (Field-Tested)',
        sell_price: 12345,
        sell_price_text: '¥ 123.45',
        sell_listings: 88,
        asset_description: { appid: 730 },
      },
    ],
  };
  const row = endpoints.lowestFromSearch(json, 'AK-47 | Redline (Field-Tested)');
  assert(row && row.lowest === 123.45, `精确匹配价格应为 123.45，实际 ${row && row.lowest}`);
  assert(row.appId === 730, 'appid 应解析为 730');
  ok('搜索结果按 hash_name 精确匹配并换算价格');
}

// 2) 搜索没有精确匹配时退回第一条
{
  const json = { results: [{ hash_name: 'X', sell_price: 250 }] };
  const row = endpoints.lowestFromSearch(json, 'Y');
  assert(row && row.lowest === 2.5, '没有精确匹配时应使用第一条');
  ok('搜索结果缺精确匹配时退回第一条');
}

// 3) 挂单片段：多个价格取最小值
{
  const json = {
    results_html:
      '<span class="market_listing_price market_listing_price_with_fee">¥ 12.00</span>' +
      '<span class="market_listing_price market_listing_price_with_fee">¥ 9.80</span>',
  };
  const row = endpoints.lowestFromRender(json);
  assert(row && row.lowest === 9.8, `应取最低 9.80，实际 ${row && row.lowest}`);
  ok('挂单片段从 HTML 中取最低价');
}

// 4) item_nameid
{
  const html = '... Market_LoadOrderSpread( 176192695 ) ...';
  assert(endpoints.itemNameIdOf(html) === '176192695', 'item_nameid 解析失败');
  ok('从挂单页解析 item_nameid');
}

// 5) 订单簿直方图
{
  const json = {
    success: 1,
    lowest_sell_order: '5678',
    highest_buy_order: '1234',
    sell_order_graph: [[56.78, 2, '']],
    buy_order_graph: [[12.34, 1, '']],
  };
  const row = endpoints.parseHistogram(json);
  assert(row && row.sell === 56.78 && row.buy === 12.34, '直方图价格换算失败');
  assert(row.sellCount === 1 && row.buyCount === 1, '挂单数解析失败');
  ok('订单簿直方图价格与挂单数解析');
}

// 6) 无效响应返回 null，不抛异常
{
  assert(endpoints.lowestFromSearch(null, 'X') === null, '空响应应返回 null');
  assert(endpoints.lowestFromRender({}) === null, '空 HTML 应返回 null');
  assert(endpoints.parseHistogram({ success: 0 }) === null, '失败响应应返回 null');
  ok('无效响应安全返回 null');
}

console.log(`\n全部通过（${pass} 项）`);
