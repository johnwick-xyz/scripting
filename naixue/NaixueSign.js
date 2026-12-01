// NaixueSign.js
// 奈雪点单小程序每日签到（Loon cron 脚本）
//
// 为什么重写：旧版是「抓一次签到请求，第二天原样重放」。
// 奈雪的 /user/sign/save 要求每次请求都带动态签名：
//   message   = encodeURI("nonce=<nonce>&openId=<openId>&timestamp=<timestamp>")
//   signature = Base64(HMAC-SHA1(message, key))
// 抓包里的 timestamp 几分钟后就被服务端判为过期，所以重放必然失败。
// 现在按官方前端逻辑现算签名，不再依赖抓包时那一刻。
//
// 另外重复签到时 /user/sign/save 的返回码并不固定：有时是 code:0 + flag:true（幂等），
// 有时是别的错误码（小程序自己只会弹一句「请求失败」，看不出真实原因）。
// 所以不能凭 save 的返回判成败，必须查 records 确认。
//
// 流程：读凭证 → 查 records 状态 → 未签则 save（网络失败重试一次）
//       → 复查 records → 按复查结果通知

var STATE_KEY = 'naixue_state';

var ORIGIN = 'https://tm-web.pin-dao.cn';
var PATH_SAVE = '/user/sign/save';
var PATH_CONDITION = '/user/sign/condition';
var PATH_RECORDS = '/user/sign/records';

// Loon 的 $httpClient timeout 单位是「毫秒」，默认 5000。
// 千万别按秒写：写 12 就是 12ms，请求 100% 报 Request timeout。
var TIMEOUT_QUERY_MS = 8000;
var TIMEOUT_SAVE_MS = 10000;

// 小程序前端公开常量（不是账号凭证）
var OPEN_ID_DEFAULT = 'QL6ZOftGzbziPlZwfiXM';
var SIGN_KEY_NAIXUE = 'sArMTldQ9tqU19XIRDMWz7BO5WaeBnrezA';
var SIGN_KEY_DEFAULT = 'iYkcDMF8Eti255hti5M629RQTQ4Z2XihG';
var NAIXUE_BRANDS = [26000252, 26000254];

var DEFAULT_COMMON = {
  platform: 'wxapp',
  version: '6.0.86',
  imei: '',
  osn: '',
  sv: '',
  lat: '',
  lng: '',
  lang: 'zh_CN',
  currency: 'CNY',
  timeZone: '',
};

var DEFAULT_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 ' +
  '(KHTML, like Gecko) Mobile/15E148 MicroMessenger/8.0.79(0x18004f2e) ' +
  'NetType/WIFI Language/zh_CN miniProgram/wxab7430e6e8b9a4ab';

var ALREADY_SIGNED = /已签到|已经签到|重复签到|今日已签|already\s*sign/i;
var TOKEN_INVALID = /未登录|请登录|登录已|token|sign is not valid|expired|授权|is not valid/i;

var finished = false;
function finish(title, subtitle, body) {
  if (finished) return;
  finished = true;
  if (title) $notification.post(title, subtitle || '', body || '');
  $done();
}

function log(msg) {
  console.log('[奈雪] ' + msg);
}

/* ------------------------------ 编解码 ------------------------------ */

var B64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function utf8Bytes(str) {
  var bytes = [];
  for (var i = 0; i < str.length; i++) {
    var c = str.charCodeAt(i);
    if (c < 0x80) {
      bytes.push(c);
    } else if (c < 0x800) {
      bytes.push(0xc0 | (c >> 6), 0x80 | (c & 63));
    } else if (c >= 0xd800 && c <= 0xdbff && i + 1 < str.length) {
      var c2 = str.charCodeAt(i + 1);
      if (c2 >= 0xdc00 && c2 <= 0xdfff) {
        var cp = 0x10000 + ((c - 0xd800) << 10) + (c2 - 0xdc00);
        bytes.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 63), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63));
        i++;
      } else {
        bytes.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
      }
    } else {
      bytes.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
    }
  }
  return bytes;
}

function base64Encode(bytes) {
  var out = '';
  for (var i = 0; i < bytes.length; i += 3) {
    var b0 = bytes[i];
    var b1 = i + 1 < bytes.length ? bytes[i + 1] : 0;
    var b2 = i + 2 < bytes.length ? bytes[i + 2] : 0;
    out += B64_ALPHABET.charAt(b0 >> 2);
    out += B64_ALPHABET.charAt(((b0 & 3) << 4) | (b1 >> 4));
    out += i + 1 < bytes.length ? B64_ALPHABET.charAt(((b1 & 15) << 2) | (b2 >> 6)) : '=';
    out += i + 2 < bytes.length ? B64_ALPHABET.charAt(b2 & 63) : '=';
  }
  return out;
}

function sha1(bytes) {
  var len = bytes.length;
  var total = ((len + 8) >> 6) * 64 + 64; // 留出 0x80 + 8 字节长度，向上取整到 64
  var msg = [];
  var i;
  for (i = 0; i < total; i++) msg.push(0);
  for (i = 0; i < len; i++) msg[i] = bytes[i] & 0xff;
  msg[len] = 0x80;

  var hi = Math.floor(len / 536870912); // 高 32 位（超过 512MB 才非 0）
  var lo = (len * 8) >>> 0;
  msg[total - 8] = (hi >>> 24) & 0xff;
  msg[total - 7] = (hi >>> 16) & 0xff;
  msg[total - 6] = (hi >>> 8) & 0xff;
  msg[total - 5] = hi & 0xff;
  msg[total - 4] = (lo >>> 24) & 0xff;
  msg[total - 3] = (lo >>> 16) & 0xff;
  msg[total - 2] = (lo >>> 8) & 0xff;
  msg[total - 1] = lo & 0xff;

  var h0 = 0x67452301;
  var h1 = 0xefcdab89;
  var h2 = 0x98badcfe;
  var h3 = 0x10325476;
  var h4 = 0xc3d2e1f0;
  var w = [];

  for (var off = 0; off < total; off += 64) {
    for (i = 0; i < 16; i++) {
      w[i] =
        ((msg[off + i * 4] << 24) |
          (msg[off + i * 4 + 1] << 16) |
          (msg[off + i * 4 + 2] << 8) |
          msg[off + i * 4 + 3]) | 0;
    }
    for (i = 16; i < 80; i++) {
      var x = w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16];
      w[i] = (x << 1) | (x >>> 31);
    }

    var a = h0;
    var b = h1;
    var c = h2;
    var d = h3;
    var e = h4;
    for (i = 0; i < 80; i++) {
      var f;
      var k;
      if (i < 20) {
        f = (b & c) | (~b & d);
        k = 0x5a827999;
      } else if (i < 40) {
        f = b ^ c ^ d;
        k = 0x6ed9eba1;
      } else if (i < 60) {
        f = (b & c) | (b & d) | (c & d);
        k = 0x8f1bbcdc;
      } else {
        f = b ^ c ^ d;
        k = 0xca62c1d6;
      }
      var t = (((a << 5) | (a >>> 27)) + f + e + k + w[i]) | 0;
      e = d;
      d = c;
      c = ((b << 30) | (b >>> 2)) | 0;
      b = a;
      a = t;
    }
    h0 = (h0 + a) | 0;
    h1 = (h1 + b) | 0;
    h2 = (h2 + c) | 0;
    h3 = (h3 + d) | 0;
    h4 = (h4 + e) | 0;
  }

  var out = [];
  [h0, h1, h2, h3, h4].forEach(function (v) {
    out.push((v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff);
  });
  return out;
}

function hmacSha1(keyBytes, msgBytes) {
  var block = 64;
  var key = keyBytes.slice();
  if (key.length > block) key = sha1(key);
  while (key.length < block) key.push(0);
  var inner = [];
  var outer = [];
  for (var i = 0; i < block; i++) {
    inner.push(key[i] ^ 0x36);
    outer.push(key[i] ^ 0x5c);
  }
  return sha1(outer.concat(sha1(inner.concat(msgBytes))));
}

/* ------------------------------ 时间 ------------------------------ */

function pad2(n) {
  return n < 10 ? '0' + n : '' + n;
}

// 签到日期按北京时间算，设备时区不影响
function bjParts() {
  var d = new Date(Date.now() + 8 * 3600 * 1000);
  return { y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, d: d.getUTCDate() };
}

function signDateStr() {
  var p = bjParts();
  return p.y + '-' + p.m + '-' + p.d; // YYYY-M-D，月日不补零（跟小程序一致）
}

function todayStr() {
  var p = bjParts();
  return p.y + '-' + pad2(p.m) + '-' + pad2(p.d); // 跟 records[].date 对齐，补零
}

function monthStartStr() {
  var p = bjParts();
  return p.y + '-' + pad2(p.m); // YYYY-MM
}

/* ------------------------------ 状态 ------------------------------ */

function readState() {
  var raw = $persistentStore.read(STATE_KEY);
  if (!raw) return null;
  try {
    var s = JSON.parse(raw);
    return s && typeof s === 'object' ? s : null;
  } catch (e) {
    return null;
  }
}

function writeState(patch) {
  var base = readState() || {};
  var next = {};
  var k;
  for (k in base) if (Object.prototype.hasOwnProperty.call(base, k)) next[k] = base[k];
  for (k in patch) if (Object.prototype.hasOwnProperty.call(patch, k)) next[k] = patch[k];
  $persistentStore.write(JSON.stringify(next), STATE_KEY);
  return next;
}

/* ------------------------------ 签名 ------------------------------ */

function pickSignKey(common, params) {
  var override = $persistentStore.read('naixue_sign_key');
  if (override && String(override).trim()) return String(override).trim();

  var brand = params ? Number(params.brand) : NaN;
  var platform = (common && common.platform) || '';
  var parts = String((common && common.version) || '').split('.');
  var major = Number(parts[0]);
  var minor = Number(parts[1]);
  // 前端逻辑：version >= 4.2 且 platform=wxapp 且是奈雪品牌，用奈雪 key
  var versionOk = major > 4 || (major === 4 && minor >= 2) || (major === 4 && !parts[1]);
  if (NAIXUE_BRANDS.indexOf(brand) >= 0 && versionOk && platform === 'wxapp') return SIGN_KEY_NAIXUE;
  return SIGN_KEY_DEFAULT;
}

function signRequest(common, params, nonce, timestamp) {
  var openId = String((common && common.openId) || OPEN_ID_DEFAULT);
  var message = 'nonce=' + nonce + '&openId=' + openId + '&timestamp=' + timestamp;
  // 这几个字符 encodeURI 不会转义，等价于直接对 message 签名；仍保留一层以防 openId 变化
  var encoded = encodeURI(message);
  return base64Encode(hmacSha1(utf8Bytes(pickSignKey(common, params)), utf8Bytes(encoded)));
}

/* ------------------------------ 请求 ------------------------------ */

// 记录哪条线路能用：null = 跟 Loon 路由规则走，'DIRECT' = 强制直连。
// 第一次失败会自动换另一条重试，成功后记住它，后面的请求直接用。
var NODE_HINT = null;

// 发请求。失败会换线路再试一次（默认规则 ⇄ 直连），避免路由把请求卡死。
function send(path, state, extraParams, timeoutMs, callback) {
  requestOnce(path, state, extraParams, timeoutMs, NODE_HINT, function (r) {
    if (!r.error) {
      callback(r);
      return;
    }
    var alt = NODE_HINT ? null : 'DIRECT';
    log('线路失败(' + r.error.slice(0, 60) + ')，' + (NODE_HINT || '默认规则') + ' → ' + (alt || '默认规则') + ' 重试');
    requestOnce(path, state, extraParams, timeoutMs, alt, function (r2) {
      if (!r2.error) NODE_HINT = alt;
      callback(r2);
    });
  });
}

function requestOnce(path, state, extraParams, timeoutMs, node, callback) {
  var stored = state.common || {};
  var common = {};
  var k;
  for (k in DEFAULT_COMMON) if (Object.prototype.hasOwnProperty.call(DEFAULT_COMMON, k)) common[k] = DEFAULT_COMMON[k];
  for (k in stored) if (Object.prototype.hasOwnProperty.call(stored, k) && stored[k] !== '' && stored[k] != null) common[k] = stored[k];
  if (!common.openId) common.openId = state.openId || OPEN_ID_DEFAULT;

  var params = {};
  var sp = state.params || {};
  for (k in sp) if (Object.prototype.hasOwnProperty.call(sp, k)) params[k] = sp[k];
  delete params.signDate;
  delete params.startDate;
  for (k in extraParams) if (Object.prototype.hasOwnProperty.call(extraParams, k)) params[k] = extraParams[k];

  var timestamp = Math.floor(Date.now() / 1000);
  var nonce = Math.floor(Math.random() * 1000000);
  var signature = signRequest(common, params, nonce, timestamp);

  var body = {
    common: {
      platform: common.platform,
      version: common.version,
      imei: common.imei,
      osn: common.osn,
      sv: common.sv,
      lat: common.lat,
      lng: common.lng,
      lang: common.lang,
      currency: common.currency,
      timeZone: common.timeZone,
      openId: common.openId,
      timestamp: timestamp,
      nonce: nonce,
      signature: signature,
    },
    params: params,
  };

  var headers = {
    Accept: 'application/json, text/plain, */*',
    'Accept-Language': 'zh-CN,zh-Hans;q=0.9',
    'Content-Type': 'application/json',
    Origin: ORIGIN,
    Referer: ORIGIN + '/naixue/sign-in',
    'User-Agent': (state.headers && state.headers['User-Agent']) || DEFAULT_UA,
    Authorization: 'Bearer ' + state.token,
  };

  var options = {
    url: ORIGIN + path,
    headers: headers,
    body: JSON.stringify(body),
    // ⚠️ Loon 的 $httpClient timeout 单位是「毫秒」，默认才 5000。
    //    写成秒（比如 12）就等于 12 毫秒超时，请求必报
    //    「Request timeout (LNHHTTPClientDomain Code=1)」。
    timeout: timeoutMs,
  };

  // node 不填 = 跟 Loon 的路由规则；填 'DIRECT' = 强制直连
  if (node) options.node = node;

  var startedAt = Date.now();
  log('POST ' + path + ' timeout=' + timeoutMs + 'ms node=' + (node || '默认') + ' params=' + JSON.stringify(params));

  $httpClient.post(options, function (error, response, data) {
    var cost = Date.now() - startedAt;
    var status = response ? Number(response.status || response.statusCode || 0) : 0;
    var text = typeof data === 'string' ? data : data == null ? '' : String(data);
    var json = null;
    try {
      json = JSON.parse(text);
    } catch (e) {}
    log('响应 ' + path + ' 耗时=' + cost + 'ms status=' + status + ' error=' + (error ? String(error) : '无'));
    callback({ error: error ? String(error) : '', status: status, text: text, json: json, cost: cost });
  });
}

// 查今日是否已签：true / false / null(无法判定)
function parseSigned(json) {
  if (!json || typeof json !== 'object' || !json.data) return null;
  var data = json.data;
  var st = data.status;
  if (typeof st === 'boolean') return st;
  if (typeof st === 'number') return st !== 0;
  if (typeof st === 'string') {
    var s = st.toLowerCase();
    if (s === 'true' || s === '1') return true;
    if (s === 'false' || s === '0' || s === '') return false;
  }
  if (data.records && data.records.length) {
    var today = todayStr();
    for (var i = 0; i < data.records.length; i++) {
      var it = data.records[i];
      if (it && String(it.date) === today) {
        if (it.status === true || it.status === 1 || it.status === 'true' || it.status === '1') return true;
        if (it.status === false || it.status === 0 || it.status === 'false' || it.status === '0') return false;
      }
    }
  }
  return null;
}

function signCountOf(json) {
  if (!json || !json.data) return '';
  var n = json.data.signCount;
  return n == null ? '' : String(n);
}

function check(state, callback) {
  send(PATH_RECORDS, state, { startDate: monthStartStr() }, TIMEOUT_QUERY_MS, function (r) {
    var signed = parseSigned(r.json);
    log('查询状态: HTTP ' + r.status + ' signed=' + signed + ' count=' + signCountOf(r.json));
    if (r.json) {
      writeState({ lastCheckAt: Date.now(), lastRecordsRaw: r.text.slice(0, 800) });
    }
    callback(signed, r);
  });
}

/* ------------------------------ 主流程 ------------------------------ */

function main() {
  var state = readState();
  if (!state || !state.token) {
    finish('奈雪签到失败', '还没抓到凭证', '打开微信 → 奈雪点单小程序 → 我的 → 签到页面，进一次即可');
    return;
  }

  var params = state.params || {};
  if (params.brand == null) {
    finish(
      '奈雪签到失败',
      '缺少门店参数',
      '在小程序里进一次签到页或点单页，让抓取脚本存下 brand/storeId'
    );
    return;
  }

  log('开始签到，signDate=' + signDateStr());

  check(state, function (signed, first) {
    // 明确已签 → 不再提交
    if (signed === true) {
      var c1 = signCountOf(first.json);
      finish('奈雪签到', '今日已签到', c1 ? '已连续签到 ' + c1 + ' 天' : '不用重复提交');
      return;
    }

    // 未签或无法判定 → 提交（宁可多签一次也不漏签）
    submit(state);
  });
}

// 提交签到。网络抖动很常见，失败先重试一次再判死。
function submit(state) {
  // send 内部已经带一次换线路重试，这里不再叠加，免得一次失败打四五个请求
  send(PATH_SAVE, state, { signDate: signDateStr() }, TIMEOUT_SAVE_MS, function (s) {
    handleSubmit(state, s);
  });
}

// 处理提交结果。
// 关键：/user/sign/save 拒绝「重复签到」时返回码不固定（1、1001、-1 都见过），
// 小程序自己也只是弹一句「请求失败」。所以任何看不懂的失败都不能直接判死，
// 必须先复查 records：已签就当成功，没签才报错。
function handleSubmit(state, s) {
  if (s.error) {
    log('提交失败: ' + s.error);
    verifyBeforeFail(state, '网络请求失败', s.error);
    return;
  }

  var code = s.json ? s.json.code : undefined;
  var msg = s.json ? String(s.json.message || s.json.msg || '') : '';
  log('提交签到: HTTP ' + s.status + ' code=' + code + ' msg=' + msg);

  if (s.json && code === 0) {
    // 幂等接口，必须复查才知道是不是今天刚签上
    verifySigned(state);
    return;
  }

  if (ALREADY_SIGNED.test(msg) || ALREADY_SIGNED.test(s.text)) {
    finish('奈雪签到', '今日已签到', msg);
    return;
  }

  // 凭证问题就别浪费一次查询了，直接提示重抓
  if (code === 1500000 || s.status === 401 || s.status === 403 || TOKEN_INVALID.test(msg)) {
    finish('奈雪签到失败', '凭证已失效', '重新打开小程序进签到页，让脚本抓一次新 token');
    return;
  }

  verifyBeforeFail(
    state,
    'HTTP ' + s.status + (code != null ? ' code ' + code : ''),
    msg || s.text.slice(0, 120)
  );
}

// 提交报错了，但真相可能是「其实已经签上了」（重复签到被服务端拒绝）。
// 复查一次再决定报成功还是失败，避免误报。
function verifyBeforeFail(state, reason, detail) {
  check(state, function (signed, r) {
    if (signed === true) {
      var n = signCountOf(r.json);
      finish('奈雪签到', '今日已签到', n ? '已连续签到 ' + n + ' 天' : '服务端已记录签到，不用重试');
      return;
    }
    finish('奈雪签到失败', reason, detail);
  });
}

// 提交返回成功 → 复查确认。只有复查确认才报「签到成功」。
function verifySigned(state) {
  check(state, function (signed, second) {
    if (signed === true) {
      var n = signCountOf(second.json);
      finish('奈雪签到成功', n ? '已连续签到 ' + n + ' 天' : '签到完成', '');
      return;
    }
    finish('奈雪签到未确认', '已提交但复查没查到', '多为服务端延迟，稍后可在小程序里确认');
  });
}

try {
  main();
} catch (e) {
  finish('奈雪签到失败', '脚本异常', String((e && e.message) || e));
}
