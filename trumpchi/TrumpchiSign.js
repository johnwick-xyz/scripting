// TrumpchiSign.js
// 广汽传祺每日自动签到（Loon cron 脚本）
//
// 为什么重写：旧版是把昨天手动签到那一下的请求原样重放。传祺的接口带
// 动态签名（timestamp / nonce / sig / api-sign），昨天的签名今天就失效；
// 而且 accessToken 只有 7 天。所以「第一天抓到、第二天开始就签不了」。
// 现在照樱花佬那套青龙脚本的思路做：
//   1. 有 refreshToken 就先调 login/refreshAt 换新 accessToken（可长期续期）
//   2. 每次请求现算 timestamp/nonce/sig/api-sign，不再重放旧签名
//   3. 先查签到状态，已签就跳过；未签先取风控参数再 submitHc 签到
//
// 每天 9:00–9:45 随机一个时间点签一次；失败在 9:45 前每个触发点重试，
// 同一更新点连续失败最多 3 次，不把系统额度打爆。

var REFRESH_KEY = 'trumpchi_refresh_token';
var TOKEN_KEY = 'trumpchi_token';
var COOKIE_KEY = 'trumpchi_cookie';
var CONFIG_KEY = 'trumpchi_config';
var SIGN_REQ_KEY = 'trumpchi_sign_req';   // 兜底用：老版抓到的请求
var SIGN_DATE_KEY = 'trumpchi_sign_date';
var TARGET_KEY = 'trumpchi_sign_target';
var FAIL_KEY = 'trumpchi_sign_fail';

var APPID = '8c4131ff-e326-43ea-b333-decb23936673';
var APP_KEY = '46856407-b211-4a10-9cb2-5a9b94361614';   // sig 用
var API_SIGN_KEY = 'a361588rt20dpol';                     // api-sign 用
var DEFAULT_VERSION = '5.1.12';
var BASE = 'https://next.gacmotor.com';

var md5 = (function makeMd5(){  function safeAdd(x, y) {
    var lsw = (x & 0xffff) + (y & 0xffff)
    var msw = (x >> 16) + (y >> 16) + (lsw >> 16)
    return (msw << 16) | (lsw & 0xffff)
  }
  function bitRotateLeft(num, cnt) {
    return (num << cnt) | (num >>> (32 - cnt))
  }
  function md5cmn(q, a, b, x, s, t) {
    return safeAdd(bitRotateLeft(safeAdd(safeAdd(a, q), safeAdd(x, t)), s), b)
  }
  function md5ff(a, b, c, d, x, s, t) {
    return md5cmn((b & c) | (~b & d), a, b, x, s, t)
  }
  function md5gg(a, b, c, d, x, s, t) {
    return md5cmn((b & d) | (c & ~d), a, b, x, s, t)
  }
  function md5hh(a, b, c, d, x, s, t) {
    return md5cmn(b ^ c ^ d, a, b, x, s, t)
  }
  function md5ii(a, b, c, d, x, s, t) {
    return md5cmn(c ^ (b | ~d), a, b, x, s, t)
  }
  function binlMD5(x, len) {
    x[len >> 5] |= 0x80 << len % 32
    x[(((len + 64) >>> 9) << 4) + 14] = len
    var i
    var olda
    var oldb
    var oldc
    var oldd
    var a = 1732584193
    var b = -271733879
    var c = -1732584194
    var d = 271733878
    for (i = 0; i < x.length; i += 16) {
      olda = a
      oldb = b
      oldc = c
      oldd = d
      a = md5ff(a, b, c, d, x[i], 7, -680876936)
      d = md5ff(d, a, b, c, x[i + 1], 12, -389564586)
      c = md5ff(c, d, a, b, x[i + 2], 17, 606105819)
      b = md5ff(b, c, d, a, x[i + 3], 22, -1044525330)
      a = md5ff(a, b, c, d, x[i + 4], 7, -176418897)
      d = md5ff(d, a, b, c, x[i + 5], 12, 1200080426)
      c = md5ff(c, d, a, b, x[i + 6], 17, -1473231341)
      b = md5ff(b, c, d, a, x[i + 7], 22, -45705983)
      a = md5ff(a, b, c, d, x[i + 8], 7, 1770035416)
      d = md5ff(d, a, b, c, x[i + 9], 12, -1958414417)
      c = md5ff(c, d, a, b, x[i + 10], 17, -42063)
      b = md5ff(b, c, d, a, x[i + 11], 22, -1990404162)
      a = md5ff(a, b, c, d, x[i + 12], 7, 1804603682)
      d = md5ff(d, a, b, c, x[i + 13], 12, -40341101)
      c = md5ff(c, d, a, b, x[i + 14], 17, -1502002290)
      b = md5ff(b, c, d, a, x[i + 15], 22, 1236535329)
      a = md5gg(a, b, c, d, x[i + 1], 5, -165796510)
      d = md5gg(d, a, b, c, x[i + 6], 9, -1069501632)
      c = md5gg(c, d, a, b, x[i + 11], 14, 643717713)
      b = md5gg(b, c, d, a, x[i], 20, -373897302)
      a = md5gg(a, b, c, d, x[i + 5], 5, -701558691)
      d = md5gg(d, a, b, c, x[i + 10], 9, 38016083)
      c = md5gg(c, d, a, b, x[i + 15], 14, -660478335)
      b = md5gg(b, c, d, a, x[i + 4], 20, -405537848)
      a = md5gg(a, b, c, d, x[i + 9], 5, 568446438)
      d = md5gg(d, a, b, c, x[i + 14], 9, -1019803690)
      c = md5gg(c, d, a, b, x[i + 3], 14, -187363961)
      b = md5gg(b, c, d, a, x[i + 8], 20, 1163531501)
      a = md5gg(a, b, c, d, x[i + 13], 5, -1444681467)
      d = md5gg(d, a, b, c, x[i + 2], 9, -51403784)
      c = md5gg(c, d, a, b, x[i + 7], 14, 1735328473)
      b = md5gg(b, c, d, a, x[i + 12], 20, -1926607734)
      a = md5hh(a, b, c, d, x[i + 5], 4, -378558)
      d = md5hh(d, a, b, c, x[i + 8], 11, -2022574463)
      c = md5hh(c, d, a, b, x[i + 11], 16, 1839030562)
      b = md5hh(b, c, d, a, x[i + 14], 23, -35309556)
      a = md5hh(a, b, c, d, x[i + 1], 4, -1530992060)
      d = md5hh(d, a, b, c, x[i + 4], 11, 1272893353)
      c = md5hh(c, d, a, b, x[i + 7], 16, -155497632)
      b = md5hh(b, c, d, a, x[i + 10], 23, -1094730640)
      a = md5hh(a, b, c, d, x[i + 13], 4, 681279174)
      d = md5hh(d, a, b, c, x[i], 11, -358537222)
      c = md5hh(c, d, a, b, x[i + 3], 16, -722521979)
      b = md5hh(b, c, d, a, x[i + 6], 23, 76029189)
      a = md5hh(a, b, c, d, x[i + 9], 4, -640364487)
      d = md5hh(d, a, b, c, x[i + 12], 11, -421815835)
      c = md5hh(c, d, a, b, x[i + 15], 16, 530742520)
      b = md5hh(b, c, d, a, x[i + 2], 23, -995338651)
      a = md5ii(a, b, c, d, x[i], 6, -198630844)
      d = md5ii(d, a, b, c, x[i + 7], 10, 1126891415)
      c = md5ii(c, d, a, b, x[i + 14], 15, -1416354905)
      b = md5ii(b, c, d, a, x[i + 5], 21, -57434055)
      a = md5ii(a, b, c, d, x[i + 12], 6, 1700485571)
      d = md5ii(d, a, b, c, x[i + 3], 10, -1894986606)
      c = md5ii(c, d, a, b, x[i + 10], 15, -1051523)
      b = md5ii(b, c, d, a, x[i + 1], 21, -2054922799)
      a = md5ii(a, b, c, d, x[i + 8], 6, 1873313359)
      d = md5ii(d, a, b, c, x[i + 15], 10, -30611744)
      c = md5ii(c, d, a, b, x[i + 6], 15, -1560198380)
      b = md5ii(b, c, d, a, x[i + 13], 21, 1309151649)
      a = md5ii(a, b, c, d, x[i + 4], 6, -145523070)
      d = md5ii(d, a, b, c, x[i + 11], 10, -1120210379)
      c = md5ii(c, d, a, b, x[i + 2], 15, 718787259)
      b = md5ii(b, c, d, a, x[i + 9], 21, -343485551)
      a = safeAdd(a, olda)
      b = safeAdd(b, oldb)
      c = safeAdd(c, oldc)
      d = safeAdd(d, oldd)
    }
    return [a, b, c, d]
  }
  function binl2rstr(input) {
    var i
    var output = ''
    var length32 = input.length * 32
    for (i = 0; i < length32; i += 8) {
      output += String.fromCharCode((input[i >> 5] >>> i % 32) & 0xff)
    }
    return output
  }
  function rstr2binl(input) {
    var i
    var output = []
    output[(input.length >> 2) - 1] = undefined
    for (i = 0; i < output.length; i += 1) {
      output[i] = 0
    }
    var length8 = input.length * 8
    for (i = 0; i < length8; i += 8) {
      output[i >> 5] |= (input.charCodeAt(i / 8) & 0xff) << i % 32
    }
    return output
  }
  function rstrMD5(s) {
    return binl2rstr(binlMD5(rstr2binl(s), s.length * 8))
  }
  function rstrHMACMD5(key, data) {
    var i
    var bkey = rstr2binl(key)
    var ipad = []
    var opad = []
    var hash
    ipad[15] = opad[15] = undefined
    if (bkey.length > 16) {
      bkey = binlMD5(bkey, key.length * 8)
    }
    for (i = 0; i < 16; i += 1) {
      ipad[i] = bkey[i] ^ 0x36363636
      opad[i] = bkey[i] ^ 0x5c5c5c5c
    }
    hash = binlMD5(ipad.concat(rstr2binl(data)), 512 + data.length * 8)
    return binl2rstr(binlMD5(opad.concat(hash), 512 + 128))
  }
  function rstr2hex(input) {
    var hexTab = '0123456789abcdef'
    var output = ''
    var x
    var i
    for (i = 0; i < input.length; i += 1) {
      x = input.charCodeAt(i)
      output += hexTab.charAt((x >>> 4) & 0x0f) + hexTab.charAt(x & 0x0f)
    }
    return output
  }
  function str2rstrUTF8(input) {
    return unescape(encodeURIComponent(input))
  }
  function rawMD5(s) {
    return rstrMD5(str2rstrUTF8(s))
  }
  function hexMD5(s) {
    return rstr2hex(rawMD5(s))
  }
  function rawHMACMD5(k, d) {
    return rstrHMACMD5(str2rstrUTF8(k), str2rstrUTF8(d))
  }
  function hexHMACMD5(k, d) {
    return rstr2hex(rawHMACMD5(k, d))
  }
  function md5(string, key, raw) {
    if (!key) {
      if (!raw) {
        return hexMD5(string)
      }
      return rawMD5(string)
    }
    if (!raw) {
      return hexHMACMD5(key, string)
    }
    return rawHMACMD5(key, string)
  }
return md5
})();


function md5Upper(s) {
  return md5(s).toUpperCase();
}

function notify(title, subtitle, body) {
  $notification.post(title, subtitle || '', body || '');
  $done();
}

function todayStr(d) {
  return d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate();
}

var now = new Date();
var today = todayStr(now);

// 今天已经签过就直接退出，不打扰
if ($persistentStore.read(SIGN_DATE_KEY) === today) {
  $done();
  return;
}

// 当天第一次跑时抽一个目标时间：9:00 + 0~45 分钟
var target = 0;
try {
  var saved = JSON.parse($persistentStore.read(TARGET_KEY) || 'null');
  if (saved && saved.date === today && saved.ts) target = saved.ts;
} catch (e) {}
if (!target) {
  var base = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 9, 0, 0, 0).getTime();
  target = base + Math.floor(Math.random() * 45 * 60 * 1000);
  $persistentStore.write(JSON.stringify({ date: today, ts: target }), TARGET_KEY);
}
if (now.getTime() < target) {
  $done();
  return;
}

function markSigned() {
  $persistentStore.write(today, SIGN_DATE_KEY);
  $persistentStore.write(JSON.stringify({ date: today, count: 0 }), FAIL_KEY);
}

// 失败先不报，等下一个触发点重试；9:45 是最后一个点，再失败才通知
function fail(title, subtitle, body) {
  var f = { date: today, count: 0 };
  try { f = JSON.parse($persistentStore.read(FAIL_KEY) || 'null') || f; } catch (e) {}
  if (f.date !== today) f = { date: today, count: 0 };
  f.count = (f.count || 0) + 1;
  $persistentStore.write(JSON.stringify(f), FAIL_KEY);
  // 9:45 是最后一个触发点。手动运行可能落在别的时间，那就看是不是已经试满。
  var lastChance = (now.getHours() === 9 && now.getMinutes() >= 45) &&
    (f.count >= 3 || $persistentStore.read(TARGET_KEY) !== '');
  if (lastChance || f.count >= 3) {
    notify(title, subtitle, body + '（已尝试 ' + f.count + ' 次）');
  } else {
    $done();
  }
}

// 读设备参数（抓包脚本从 App 请求头里存的）
var cfg = {};
try { cfg = JSON.parse($persistentStore.read(CONFIG_KEY) || '{}') || {}; } catch (e) {}
var token = $persistentStore.read(TOKEN_KEY) || '';
var refreshToken = $persistentStore.read(REFRESH_KEY) || '';
var cookie = $persistentStore.read(COOKIE_KEY) || '';

if (!token && !refreshToken) {
  notify('传祺签到失败', '还没抓到凭证', '打开传祺 App 登录一次，让 Loon 抓到 accessToken / refreshToken');
  return;
}

// 每次请求都现算签名头——这是这次修复的核心
function buildHeaders(method) {
  var t1 = Date.now();
  var t2 = Date.now();
  var nonce = Math.floor(100000 + Math.random() * 900000);
  var sig = md5('' + t1 + nonce + APPID + APP_KEY);
  var apiSign = md5Upper('' + t2 + API_SIGN_KEY);
  var deviceId = cfg.registrationID || cfg.deviceId || '';
  var h = {
    'Accept': 'application/json',
    'appToken': token,
    'token': token,
    'Authorization': 'Bearer ' + token,
    'current-time': String(t2),
    'deviceId': deviceId,
    'registrationID': deviceId,
    'deviceCode': cfg.deviceCode || '',
    'version': cfg.version || DEFAULT_VERSION,
    'nonce': String(nonce),
    'sig': sig,
    'appId': APPID,
    'platformNo': cfg.platformNo || 'Android',
    'osVersion': cfg.osVersion || '10',
    'operateSystem': cfg.operateSystem || 'android',
    'deviceModel': cfg.deviceModel || 'IQOO 10',
    'api-sign': apiSign,
    'timestamp': String(t1),
    'User-Agent': cfg['User-Agent'] || cfg['user-agent'] || 'okhttp/4.8.1'
  };
  if (cookie) h['Cookie'] = cookie;
  if (method === 'POST') h['Content-Type'] = 'application/json; charset=UTF-8';
  return h;
}

function parseBody(data) {
  if (data == null) return null;
  if (typeof data === 'object') return data;
  try { return JSON.parse(data); } catch (e) { return null; }
}

// 第 1 步：用 refreshToken 换新 token（不成功就用现存的继续试）
function refreshTokenIfNeeded(cb) {
  if (!refreshToken) {
    cb();
    return;
  }
  var opts = {
    url: BASE + '/app/app-api/login/refreshAt',
    headers: buildHeaders('POST'),
    body: JSON.stringify({ refreshToken: refreshToken })
  };
  $httpClient.post(opts, function (err, resp, data) {
    var j = parseBody(data);
    if (!err && j && j.resultCode === '0' && j.data) {
      var at = j.data.accessToken || '';
      var rt = j.data.refreshToken || '';
      if (at) {
        token = at;
        $persistentStore.write(at, TOKEN_KEY);
      }
      if (rt) $persistentStore.write(rt, REFRESH_KEY);
    } else {
      console.log('refreshAt failed: ' + String((j && j.resultMsg) || err || ''));
      // 刷新失败不一定是致命的：token 可能还在 7 天内，继续签
    }
    cb();
  });
}

refreshTokenIfNeeded(function () {
  // 第 2 步：查今天签没签
  var statusOpts = {
    url: BASE + '/app/app-api/sign/signStatus',
    headers: buildHeaders('GET')
  };
  $httpClient.get(statusOpts, function (err1, resp1, data1) {
    var j1 = parseBody(data1);
    if (!err1 && j1 && j1.resultCode === '0' && j1.data === true) {
      markSigned();
      notify('传祺签到', '今天已经签过了', '');
      return;
    }
    // 风控接口拿 captchaId / requestId，签到要带
    var riskOpts = {
      url: BASE + '/app/app-api/common/hcRiskControl/getRiskLevelCommon?eventId=signIn',
      headers: buildHeaders('GET')
    };
    $httpClient.get(riskOpts, function (err2, resp2, data2) {
      var j2 = parseBody(data2);
      var captchaId = (j2 && j2.data && j2.data.captchaId) || '';
      var requestId = (j2 && j2.data && j2.data.requestId) || '';
      var signOpts = {
        url: BASE + '/app/app-api/sign/submitHc',
        headers: buildHeaders('POST'),
        body: JSON.stringify({ captchaId: captchaId, lastReq: requestId })
      };
      $httpClient.post(signOpts, function (err3, resp3, data3) {
        var j3 = parseBody(data3);
        var msg = (j3 && j3.resultMsg) || '';
        var code = j3 && j3.resultCode;
        if (!err3 && code === '0') {
          markSigned();
          notify('传祺签到成功', '', msg || 'G 豆已到账');
          return;
        }
        if (/已签到|already/i.test(JSON.stringify(j3 || data3 || ''))) {
          markSigned();
          notify('传祺签到', '今天已经签过了', msg);
          return;
        }
        $persistentStore.write(String(data3 || err3 || ''), 'trumpchi_last_resp');
        fail('传祺签到失败', 'HTTP ' + ((resp3 && resp3.status) || ''),
          'resultCode=' + code + ' msg=' + (msg || '无'));
      });
    });
  });
});
