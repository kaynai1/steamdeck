'use strict';

/**
 * 库存接口的备用形态
 *
 * 主接口：GET /inventory/{steamid}/{appid}/{contextid}?l=&count=&start_assetid=
 *   返回 { success:1, assets:[], descriptions:[], more_items, last_assetid }
 *
 * 备用接口（老版本页面一直在用）：
 *   GET /profiles/{steamid}/inventory/json/{appid}/{contextid}/?l=
 *   返回 { success:true, rgInventory:{assetid:...}, rgDescriptions:{"classid_instanceid":...}, more:bool }
 *
 * Steam 偶尔会让主接口返回 500 或 success!=1，但老接口仍然可用；
 * 这里只做「结构转换」，网络请求仍由 inventory.js 走统一客户端。
 */

function toInt(v, fallback) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

function legacyInventoryUrl(steamId, appId, contextId, opts = {}) {
  const u = new URL(
    `https://steamcommunity.com/profiles/${encodeURIComponent(String(steamId))}/inventory/json/${toInt(appId, 730)}/${toInt(contextId, 2)}/`
  );
  u.searchParams.set('l', opts.lang || 'schinese');
  return u.toString();
}

/**
 * 把老接口的 rgInventory / rgDescriptions 转成主接口的 assets / descriptions。
 * 无效响应返回 null，调用方继续按失败处理。
 */
function legacyToModern(json, appId, contextId) {
  if (!json || json.success !== true) return null;
  const defApp = toInt(appId, 730);
  const defCtx = toInt(contextId, 2);
  const rgInv = json.rgInventory && typeof json.rgInventory === 'object' ? json.rgInventory : {};
  const rgDesc = json.rgDescriptions && typeof json.rgDescriptions === 'object' ? json.rgDescriptions : {};

  const assets = [];
  for (const [key, v] of Object.entries(rgInv)) {
    if (!v || typeof v !== 'object') continue;
    assets.push({
      assetid: String(v.id || key),
      appid: toInt(v.appid, defApp),
      contextid: String(v.contextid || defCtx),
      classid: String(v.classid || ''),
      instanceid: String(v.instanceid || '0'),
      amount: String(v.amount || '1'),
    });
  }

  const descriptions = [];
  for (const [key, d] of Object.entries(rgDesc)) {
    if (!d || typeof d !== 'object') continue;
    descriptions.push({
      ...d,
      appid: toInt(d.appid, defApp),
      contextid: String(d.contextid || defCtx),
      classid: String(d.classid || key.split('_')[0] || ''),
      instanceid: String(d.instanceid || key.split('_')[1] || '0'),
    });
  }

  if (!assets.length && !descriptions.length) return null;

  const total = assets.reduce((sum, a) => sum + (Number(a.amount) || 1), 0);
  return {
    success: 1,
    assets,
    descriptions,
    total_inventory_count: total,
    more_items: false,
    last_assetid: null,
    // 给诊断/测试看的标记，不参与业务
    __legacy: true,
  };
}

module.exports = { legacyInventoryUrl, legacyToModern };
