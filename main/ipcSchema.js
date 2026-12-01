'use strict';

/**
 * IPC 参数校验
 *
 * 渲染进程不是安全边界：页面被 XSS 或调试工具注入时，IPC 就是唯一入口。
 * 这里给全部通道加一层通用边界（类型 / 深度 / 节点数 / 字符串长度），
 * 再对高风险通道（外链、文件、网络参数、上架计划、账号切换）加显式 schema。
 *
 * 校验失败统一返回 { ok:false, error:{ code:'E_BAD_ARGS' } }，
 * 不会进入业务函数。
 */

const MAX_DEPTH = 12;
const MAX_NODES = 300000;
const MAX_STRING = 2 * 1024 * 1024;
const MAX_TOTAL_CHARS = 32 * 1024 * 1024;
const MAX_KEYS = 50000;
const MAX_ARRAY = 200000;

const BAD_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function isPlain(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function checkValue(v, where, depth, budget) {
  budget.nodes += 1;
  if (budget.nodes > MAX_NODES) return '参数节点数超过上限';
  if (v === null || v === undefined) return '';
  const t = typeof v;
  if (t === 'string') {
    if (v.length > MAX_STRING) return `${where} 字符串超过 2MB`;
    budget.chars += v.length;
    if (budget.chars > MAX_TOTAL_CHARS) return '参数总长度超过上限';
    return '';
  }
  if (t === 'number') return Number.isFinite(v) ? '' : `${where} 不是有效数字`;
  if (t === 'boolean') return '';
  if (t !== 'object') return `${where} 类型不允许（${t}）`;
  if (depth >= MAX_DEPTH) return `${where} 嵌套过深`;

  if (Array.isArray(v)) {
    if (v.length > MAX_ARRAY) return `${where} 数组过长`;
    for (let i = 0; i < v.length; i++) {
      const err = checkValue(v[i], `${where}[${i}]`, depth + 1, budget);
      if (err) return err;
    }
    return '';
  }

  if (!isPlain(v)) return `${where} 必须是普通对象`;
  const keys = Object.keys(v);
  if (keys.length > MAX_KEYS) return `${where} 字段过多`;
  for (const k of keys) {
    if (BAD_KEYS.has(k)) return `${where} 含非法字段 ${k}`;
    if (k.length > 200) return `${where} 含超长字段名`;
    const err = checkValue(v[k], `${where}.${k}`, depth + 1, budget);
    if (err) return err;
  }
  return '';
}

function validateArgs(channel, args) {
  const list = Array.isArray(args) ? args : [];
  if (list.length > 12) return '参数个数过多';
  const budget = { nodes: 0, chars: 0 };
  for (let i = 0; i < list.length; i++) {
    const err = checkValue(list[i], `args[${i}]`, 0, budget);
    if (err) return err;
  }
  const schema = SCHEMAS[channel];
  if (schema) return schema(list) || '';
  return '';
}

/* --------------------------------- 小工具 --------------------------------- */

function bad(msg) {
  return msg;
}

function str(v, min, max, name) {
  if (typeof v !== 'string') return `${name} 必须是字符串`;
  if (v.length < min) return `${name} 太短`;
  if (v.length > max) return `${name} 太长`;
  return '';
}

function optionalStr(v, max, name) {
  if (v === undefined || v === null || v === '') return '';
  return str(v, 0, max, name);
}

function idStr(v, name) {
  if (typeof v === 'number' && Number.isFinite(v)) v = String(v);
  if (typeof v !== 'string') return `${name} 必须是字符串或数字`;
  if (!/^\d{0,20}$/.test(v)) return `${name} 格式不正确`;
  return '';
}

function int(v, min, max, name) {
  if (typeof v === 'number' && Number.isFinite(v) && Number.isInteger(v)) {
    if (v < min || v > max) return `${name} 超出范围`;
    return '';
  }
  if (typeof v === 'string' && /^-?\d+$/.test(v)) {
    const n = Number(v);
    if (n < min || n > max) return `${name} 超出范围`;
    return '';
  }
  return `${name} 必须是整数`;
}

function urlStr(v, name, allowSteam) {
  const e = str(v, 1, 4096, name);
  if (e) return e;
  try {
    const u = new URL(v);
    const ok = u.protocol === 'http:' || u.protocol === 'https:' || (allowSteam && u.protocol === 'steam:');
    return ok ? '' : `${name} 协议不允许`;
  } catch {
    return `${name} 不是有效 URL`;
  }
}

function obj(v, name) {
  return isPlain(v) ? '' : `${name} 必须是对象`;
}

/* -------------------------------- 显式 schema ------------------------------- */

const SCHEMAS = {
  'app:openExternal': (a) => urlStr(a[0], 'url', true),

  'update:open': (a) => urlStr(a[0], 'url', false),
  'update:download': (a) => urlStr(a[0], 'url', false),

  'net:setLimits': (a) => {
    const p = a[0];
    if (!isPlain(p)) return '限速参数必须是对象';
    const allowed = new Set(['price', 'orderbook', 'history', 'community']);
    for (const k of Object.keys(p)) {
      if (!allowed.has(k)) return `未知令牌桶 ${k}`;
      const row = p[k];
      if (!isPlain(row)) return `${k} 必须是对象`;
      for (const f of Object.keys(row)) {
        if (f !== 'ratePerMin' && f !== 'burst') return `${k} 含未知字段 ${f}`;
      }
      if (row.ratePerMin !== undefined) {
        const e = int(row.ratePerMin, 1, 1000, `${k}.ratePerMin`);
        if (e) return e;
      }
      if (row.burst !== undefined) {
        const e = int(row.burst, 1, 200, `${k}.burst`);
        if (e) return e;
      }
    }
    return '';
  },

  'ui:setZoom': (a) => {
    const v = Number(a[0]);
    if (!Number.isFinite(v) || v < 0.5 || v > 2) return '缩放比例必须在 0.5–2 之间';
    return '';
  },

  'reports:get': (a) => (a[0] === undefined ? '' : int(a[0], 1, 365, 'days')),
  'errors:recent': (a) => (a[0] === undefined ? '' : int(a[0], 1, 500, 'limit')),

  'inventory:fetch': (a) => {
    const e = idStr(a[0], 'steamId');
    if (e) return e;
    if (a[1] !== undefined && a[1] !== null && a[1] !== '') {
      const e2 = int(a[1], 1, 99999999, 'appId');
      if (e2) return e2;
    }
    if (a[2] !== undefined && a[2] !== null && a[2] !== '') {
      if (!/^\d{1,6}$/.test(String(a[2]))) return 'contextId 格式不正确';
    }
    return '';
  },

  'inventory:discover': (a) => {
    const e = idStr(a[0], 'steamId');
    if (e) return e;
    if (!Array.isArray(a[1])) return 'appIds 必须是数组';
    if (a[1].length > 2000) return 'appIds 过多';
    for (const id of a[1]) {
      const e2 = int(id, 1, 99999999, 'appId');
      if (e2) return e2;
    }
    if (a[2] !== undefined) return obj(a[2], 'opts');
    return '';
  },

  'inventory:fetchMany': (a) => {
    const e = idStr(a[0], 'steamId');
    if (e) return e;
    if (!Array.isArray(a[1])) return 'appIds 必须是数组';
    if (a[1].length > 2000) return 'appIds 过多';
    for (const id of a[1]) {
      const e2 = int(id, 1, 99999999, 'appId');
      if (e2) return e2;
    }
    if (a[2] !== undefined) return obj(a[2], 'opts');
    return '';
  },

  'market:quote': (a) => {
    const e = int(a[0], 1, 99999999, 'appId');
    if (e) return e;
    if (!Array.isArray(a[1])) return 'hashNames 必须是数组';
    if (a[1].length > 5000) return '一次查价条目过多';
    for (const h of a[1]) {
      const e2 = str(h, 1, 256, 'marketHashName');
      if (e2) return e2;
    }
    return '';
  },

  'market:quoteOne': (a) => {
    const e = int(a[0], 1, 99999999, 'appId');
    if (e) return e;
    return str(a[1], 1, 256, 'marketHashName');
  },

  'sell:plan': (a) => validateSellPayload(a[0]),
  'sell:run': (a) => validateSellPayload(a[0]),

  'sell:remove': (a) => {
    const e = idStr(a[0], 'steamId');
    if (e) return e;
    const v = String(a[1] === undefined ? '' : a[1]);
    return /^\d{1,32}$/.test(v) ? '' : 'listingId 格式不正确';
  },

  'sell:listings': (a) => {
    const e = idStr(a[0], 'steamId');
    if (e) return e;
    if (a[1] === undefined || a[1] === null || a[1] === '') return '';
    return int(a[1], 1, 99999999, 'appId');
  },

  'clip:write': (a) => str(a[0], 0, 2 * 1024 * 1024, 'text'),

  'guard:confirm': (a) => {
    const p = a[0];
    if (p === undefined) return '';
    if (!isPlain(p)) return 'opts 必须是对象';
    if (p.creators !== undefined) {
      if (!Array.isArray(p.creators)) return 'creators 必须是数组';
      if (p.creators.length > 10000) return 'creators 过多';
      for (const c of p.creators) {
        if (!/^\d{1,32}$/.test(String(c))) return 'creators 含非法 id';
      }
    }
    return '';
  },

  'accounts:switch': (a) => optionalStr(a[0], 128, 'account'),
  'session:login': (a) => optionalStr(a[0], 128, 'steamId'),
  'session:restore': (a) => optionalStr(a[0], 128, 'steamId'),
  'session:logout': (a) => optionalStr(a[0], 128, 'steamId'),
  'library:owned': (a) => optionalStr(a[0], 128, 'steamId'),
  'library:marketApps': (a) => optionalStr(a[0], 128, 'steamId'),
  'watch:run': (a) => (a[0] === undefined || typeof a[0] === 'boolean' ? '' : 'force 必须是布尔值'),
  'watch:setEnabled': (a) => (typeof a[0] === 'boolean' ? '' : 'enabled 必须是布尔值'),
  'health:setWatch': (a) => (typeof a[0] === 'boolean' ? '' : 'on 必须是布尔值'),
  'restock:setEnabled': (a) => (typeof a[0] === 'boolean' ? '' : 'on 必须是布尔值'),
  'ladder:setEnabled': (a) => (typeof a[0] === 'boolean' ? '' : 'on 必须是布尔值'),
  'automation:pause': (a) => (typeof a[0] === 'boolean' ? '' : 'on 必须是布尔值'),

  'steam:claim': (a) => {
    const e = obj(a[0], 'item');
    if (e) return e;
    if (a[0].url !== undefined) return urlStr(a[0].url, 'item.url', false);
    return '';
  },

  'epic:claim': (a) => {
    if (!Array.isArray(a[0])) return 'offers 必须是数组';
    if (a[0].length > 5000) return 'offers 过多';
    if (a[1] !== undefined) return obj(a[1], 'opts');
    return '';
  },
  'epic:setEnabled': (a) => {
    const e = optionalStr(a[0], 128, 'id');
    if (e) return e;
    return typeof a[1] === 'boolean' ? '' : 'enabled 必须是布尔值';
  },
  'epic:remove': (a) => optionalStr(a[0], 128, 'id'),

  'license:activate': (a) => str(a[0], 1, 512, 'key'),
  'store:itadKey': (a) => optionalStr(a[0], 256, 'key'),
  'ai:ask': (a) => str(a[0], 1, 100000, 'question'),
  'ai:report': (a) => (a[0] === undefined ? '' : int(a[0], 1, 365, 'days')),

  'ubi:login': (a) => {
    const e = obj(a[0], 'payload');
    if (e) return e;
    const email = str(a[0].email, 1, 512, 'email');
    if (email) return email;
    return str(a[0].password, 1, 512, 'password');
  },
  'ubi:loginFromUrl': (a) => {
    const e = obj(a[0], 'payload');
    if (e) return e;
    return urlStr(a[0].url, 'url', false);
  },
  'ubi:login2fa': (a) => {
    const e = obj(a[0], 'payload');
    if (e) return e;
    return str(a[0].code, 1, 32, 'code');
  },

  'plat:deals': (a) => {
    const e = optionalStr(a[0], 32, 'platform');
    if (e) return e;
    return a[1] === undefined ? '' : '';
  },
  'plat:statusOne': (a) => str(a[0], 1, 32, 'platform'),
  'plat:login': (a) => str(a[0], 1, 32, 'platform'),
  'plat:logout': (a) => str(a[0], 1, 32, 'platform'),

  'store:price': (a) => {
    if (typeof a[0] === 'number') return int(a[0], 1, 99999999, 'appId');
    return str(a[0], 1, 256, 'appIdOrName');
  },
  'store:regionPrices': (a) => {
    if (typeof a[0] === 'number') return int(a[0], 1, 99999999, 'appId');
    return str(a[0], 1, 256, 'appIdOrName');
  },
  'stats:lookup': (a) => str(a[0], 1, 256, 'term'),

  'archive:trades': (a) => {
    const e = idStr(a[0], 'steamId');
    if (e) return e;
    return a[1] === undefined ? '' : obj(a[1], 'opts');
  },
  'archive:series': (a) => {
    const e = int(a[0], 1, 99999999, 'appId');
    if (e) return e;
    const e2 = str(a[1], 1, 256, 'marketHashName');
    if (e2) return e2;
    return a[2] === undefined ? '' : int(a[2], 1, 3650, 'days');
  },
  'archive:today': (a) => {
    const e = idStr(a[0], 'steamId');
    if (e) return e;
    return a[1] === undefined ? '' : int(a[1], 0, Number.MAX_SAFE_INTEGER, 'ts');
  },
  'archive:export': (a) => idStr(a[0], 'steamId'),

  'alerts:save': (a) => obj(a[0], 'alert'),
  'alerts:remove': (a) => str(a[0], 0, 128, 'id'),

  'notify:set': (a) => obj(a[0], 'patch'),
  'notify:qqUnbind': (a) => str(a[0], 1, 32, 'kind'),

  'priceGuard:set': (a) => obj(a[0], 'patch'),
  'priceGuard:run': (a) =>
    a[0] === undefined || typeof a[0] === 'boolean' ? '' : 'force 必须是布尔值',

  'store:wishlistPrices': (a) => {
    if (!Array.isArray(a[0])) return 'items 必须是数组';
    if (a[0].length > 5000) return 'items 过多';
    return '';
  },
  'storeAlerts:addMany': (a) => {
    if (!Array.isArray(a[0])) return 'items 必须是数组';
    if (a[0].length > 5000) return 'items 过多';
    return '';
  },
};

function validateSellPayload(payload) {
  const e = obj(payload, 'payload');
  if (e) return e;
  if (!Array.isArray(payload.items)) return 'items 必须是数组';
  if (payload.items.length > 10000) return '一次上架条目过多';
  for (const it of payload.items) {
    if (!isPlain(it)) return 'items 含非对象条目';
    if (it.assetId === undefined || it.assetId === null || String(it.assetId) === '') {
      return 'items 含缺少 assetId 的条目';
    }
    if (String(it.assetId).length > 64) return 'assetId 过长';
    if (it.marketHashName !== undefined) {
      const h = str(it.marketHashName, 0, 256, 'marketHashName');
      if (h) return h;
    }
    if (it.priceYuan !== undefined && !Number.isFinite(Number(it.priceYuan))) {
      return 'priceYuan 不是有效数字';
    }
  }
  return '';
}

module.exports = { validateArgs, _internals: { checkValue, isPlain } };
