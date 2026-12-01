// NaixueGetAuth.js
// 奈雪点单小程序凭证抓取（Loon http-request / http-response 脚本）
//
// 为什么不能只抓 Cookie：奈雪的鉴权靠请求头 Authorization: Bearer xxx（accessToken），
// 签到接口还要用 openId + 门店参数算签名。所以这里抓四样：
//   1. token        —— Authorization 头（去掉 Bearer）
//   2. openId       —— 请求体 common.openId（签名要用，优先级高于脚本里的默认常量）
//   3. common       —— platform/version/imei/osn/sv/lat/lng/lang/currency/timeZone
//   4. params       —— brand/storeId/stallType/cityId 等门店参数（没有 brand 签不了）
//
// token 只在变化时通知；门店参数变化单独通知一次。
// 响应阶段只把 records/condition 的原始响应截断存下来，方便核对字段，不改写响应。

var STATE_KEY = 'naixue_state';
var RAW_LIMIT = 800;

var COMMON_KEYS = ['platform', 'version', 'imei', 'osn', 'sv', 'lat', 'lng', 'lang', 'currency', 'timeZone'];
var PARAM_KEYS = ['brand', 'storeId', 'stallType', 'cityId', 'shopId', 'storeCode', 'orderType'];

var finished = false;
function doneOnce() {
  if (finished) return;
  finished = true;
  $done({});
}

function log(msg) {
  console.log('[奈雪抓包] ' + msg);
}

function safeParse(text) {
  if (!text || typeof text !== 'string') return null;
  try {
    return JSON.parse(text);
  } catch (e) {
    return null;
  }
}

function readState() {
  var raw = $persistentStore.read(STATE_KEY);
  if (!raw) return null;
  var s = safeParse(raw);
  return s && typeof s === 'object' ? s : null;
}

function writeState(next) {
  return $persistentStore.write(JSON.stringify(next), STATE_KEY) !== false;
}

function getHeader(headers, name) {
  if (!headers) return '';
  var lower = name.toLowerCase();
  var keys = Object.keys(headers);
  for (var i = 0; i < keys.length; i++) {
    if (String(keys[i]).toLowerCase() === lower) return headers[keys[i]];
  }
  return '';
}

function pickCommon(source, previous) {
  var out = {};
  var i;
  var k;
  for (i = 0; i < COMMON_KEYS.length; i++) {
    k = COMMON_KEYS[i];
    if (source && source[k] !== undefined && source[k] !== null && source[k] !== '') out[k] = source[k];
  }
  // 之前抓到过、这次没带的字段沿用旧值（比如 lat/lng 不是每个请求都带）
  if (previous) {
    for (i = 0; i < COMMON_KEYS.length; i++) {
      k = COMMON_KEYS[i];
      if (out[k] === undefined && previous[k] !== undefined && previous[k] !== '') out[k] = previous[k];
    }
  }
  return out;
}

function pickParams(source, previous) {
  var out = {};
  var i;
  var k;
  if (previous) {
    for (k in previous) if (Object.prototype.hasOwnProperty.call(previous, k)) out[k] = previous[k];
  }
  if (source) {
    for (i = 0; i < PARAM_KEYS.length; i++) {
      k = PARAM_KEYS[i];
      if (source[k] !== undefined && source[k] !== null && source[k] !== '') out[k] = source[k];
    }
    // 其它数字型参数也留着（服务端可能还要，多带不影响）
    for (k in source) {
      if (!Object.prototype.hasOwnProperty.call(source, k)) continue;
      var v = source[k];
      if (typeof v === 'number' || typeof v === 'string') {
        if (out[k] === undefined) out[k] = v;
      }
    }
  }
  delete out.signDate;
  delete out.startDate;
  return out;
}

function describeParams(p) {
  if (!p) return '';
  var parts = [];
  if (p.brand != null) parts.push('brand=' + p.brand);
  if (p.storeId != null) parts.push('storeId=' + p.storeId);
  if (p.stallType) parts.push('stallType=' + p.stallType);
  if (p.cityId != null) parts.push('cityId=' + p.cityId);
  return parts.join(' ');
}

/* ------------------------------ 响应阶段：只记录，不改写 ------------------------------ */

function captureResponse() {
  try {
    var text = typeof $response.body === 'string' ? $response.body : '';
    var url = String(($request && $request.url) || '');
    var json = safeParse(text);
    if (json) {
      var isRecords = url.indexOf('/user/sign/records') >= 0;
      var isCondition = url.indexOf('/user/sign/condition') >= 0;
      if (isRecords || isCondition) {
        var base = readState() || {};
        if (isRecords) {
          base.lastRecordsRaw = text.slice(0, RAW_LIMIT);
          base.lastRecordsAt = new Date().toISOString();
        } else {
          base.lastConditionRaw = text.slice(0, RAW_LIMIT);
          base.lastConditionAt = new Date().toISOString();
        }
        writeState(base);
        log((isRecords ? 'records' : 'condition') + ' 响应已记录');
      }
    }
  } catch (e) {
    log('记录响应失败: ' + String((e && e.message) || e));
  } finally {
    doneOnce();
  }
}

/* ------------------------------ 请求阶段：抓凭证与参数 ------------------------------ */

function captureRequest() {
  try {
    var headers = ($request && $request.headers) || {};
    var url = String(($request && $request.url) || '');

    // token 也可能出现在 URL 的 accessToken 参数里
    var token = String(getHeader(headers, 'Authorization') || '').trim();
    if (/^bearer\s+/i.test(token)) token = token.replace(/^bearer\s+/i, '').trim();
    if (!token) {
      var m = /[?&]accessToken=([^&\s]+)/.exec(url);
      if (m) {
        try {
          token = decodeURIComponent(m[1]);
        } catch (e) {
          token = m[1];
        }
      }
    }

    log(
      '状态 token=' + (token ? token.length : 0) +
      ' 接口=' + url.split('?')[0]
    );

    if (!token) {
      // 未登录的请求没有凭证，直接放行
      doneOnce();
      return;
    }

    var body = safeParse(typeof ($request.body) === 'string' ? $request.body : '');
    var prev = readState() || {};

    var next = {};
    var k;
    for (k in prev) if (Object.prototype.hasOwnProperty.call(prev, k)) next[k] = prev[k];

    next.token = token;
    next.capturedAt = new Date().toISOString();
    next.common = pickCommon((body && body.common) || null, prev.common);
    next.params = pickParams((body && body.params) || null, prev.params);

    // openId：请求体里有就用真实的，比脚本里的默认常量可靠
    var openId = (body && body.common && body.common.openId) || '';
    if (!openId) {
      var mo = /[?&]openId=([^&\s]+)/.exec(url);
      if (mo) openId = decodeURIComponent(mo[1]);
    }
    if (openId) next.openId = String(openId);

    var ua = getHeader(headers, 'User-Agent') || (prev.headers && prev.headers['User-Agent']) || '';
    var referer = getHeader(headers, 'Referer') || (prev.headers && prev.headers.Referer) || '';
    next.headers = {};
    if (ua) next.headers['User-Agent'] = ua;
    if (referer) next.headers.Referer = String(referer).split('?')[0];

    if (!writeState(next)) {
      log('写入 state 失败');
      doneOnce();
      return;
    }

    var tokenChanged = !prev.token || prev.token !== token;
    var paramsChanged = JSON.stringify(prev.params || {}) !== JSON.stringify(next.params || {});

    if (tokenChanged) {
      log('已保存 accessToken, len=' + token.length);
      $notification.post('奈雪凭证已抓取', 'accessToken 已更新', '定时签到可以用了');
    } else if (paramsChanged) {
      log('已更新门店参数: ' + describeParams(next.params));
      $notification.post('奈雪签到参数已更新', describeParams(next.params) || '门店信息已保存', '');
    } else {
      log('凭证与参数无变化');
    }

    if (next.params && next.params.brand != null) {
      log('门店参数齐全, brand=' + next.params.brand);
    } else {
      log('缺少 brand，请再进一次签到页或点单页');
    }
  } catch (e) {
    log('抓取失败: ' + String((e && e.message) || e));
  } finally {
    doneOnce();
  }
}

/* ------------------------------ 入口 ------------------------------ */

if (typeof $response !== 'undefined') {
  captureResponse();
} else if (typeof $request !== 'undefined') {
  captureRequest();
} else {
  // 被手动运行时（没有请求上下文），只提示，不报错
  $notification.post('奈雪抓包', '这个脚本要在请求里自动运行', '打开小程序进签到页即可');
  $done({});
}
