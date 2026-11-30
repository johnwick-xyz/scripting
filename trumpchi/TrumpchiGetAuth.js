// TrumpchiGetAuth.js
// 广汽传祺 App 凭证抓取（Loon http-request / http-response 脚本）
//
// 为什么要改：传祺的 accessToken 只有 7 天有效期，而且签到接口要带一堆
// 每次都变的签名头（timestamp / nonce / sig / api-sign）。
// 旧版只存 Cookie + 一条签到请求、第二天原样重放——签名是昨天的，
// 服务端直接拒掉，所以「第一天抓到、第二天签不了」。
// 现在要抓的是「能长期续期的 refreshToken」+ 设备参数，
// 签到脚本每天用 refreshToken 换新的 accessToken，再实时算签名去签。
//
// 这个脚本同时挂在 request 和 response 规则上，靠 $response 是否存在区分：
//  - request 阶段：抓请求头里的 token / 设备号 / 版本号
//  - response 阶段：从登录、刷新接口的响应体里抓 accessToken / refreshToken
//
// 只在本机 $persistentStore 存，不上传。

var COOKIE_KEY = 'trumpchi_cookie';
var TOKEN_KEY = 'trumpchi_token';          // accessToken（7 天）
var REFRESH_KEY = 'trumpchi_refresh_token'; // refreshToken（可续期）
var CONFIG_KEY = 'trumpchi_config';        // 设备参数 / 版本号 / 请求头模板
var SIGN_REQ_KEY = 'trumpchi_sign_req';    // 老版签到请求，留着做兜底和排查

function save(key, value, title, subtitle, notifyAlways) {
  if (!value) return false;
  var old = $persistentStore.read(key);
  if (old === value) return false;
  $persistentStore.write(String(value), key);
  if (notifyAlways || !old) $notification.post(title, subtitle || '', '');
  return true;
}

var url = $request && $request.url ? $request.url : '';
var headers = ($request && $request.headers) || {};
var method = (($request && $request.method) || 'GET').toUpperCase();

// ---------- 1. request 阶段：token + 设备参数 ----------
// 传祺的鉴权主要靠 header，不是 Cookie。这几个字段都要留着。
var headerToken =
  headers['appToken'] || headers['apptoken'] ||
  headers['token'] || headers['Token'] ||
  headers['Authorization'] || headers['authorization'] || '';
// Bearer xxx 去掉前缀，存纯 token，避免和刷新出来的 accessToken 对不上
if (/^bearer\s+/i.test(headerToken)) headerToken = headerToken.replace(/^bearer\s+/i, '');
if (headerToken) save(TOKEN_KEY, headerToken, '传祺 Token 已抓取', 'accessToken（7 天有效）', false);

var cookie = headers['Cookie'] || headers['cookie'];
if (cookie) save(COOKIE_KEY, cookie, '传祺 Cookie 已抓取', '', false);

// 设备参数来自 App 请求头。抓到一份就用它当模板，
// 这样签到时的 deviceCode / registrationID / version 跟 App 一致，不容易被风控。
var config = {};
try {
  config = JSON.parse($persistentStore.read(CONFIG_KEY) || '{}');
} catch (e) {
  config = {};
}
var pick = function (name) {
  return headers[name] || headers[name.toLowerCase()] || headers[name.toUpperCase()] || '';
};
[
  'appId', 'deviceCode', 'deviceId', 'registrationID', 'version',
  'platformNo', 'osVersion', 'operateSystem', 'deviceModel',
  'User-Agent', 'user-agent'
].forEach(function (k) {
  var v = pick(k);
  if (v) config[k] = v;
});
if (Object.keys(config).length) {
  $persistentStore.write(JSON.stringify(config), CONFIG_KEY);
}

// 每次抓包都打一行状态，方便在 Loon 日志里直接确认凭证是否落库
console.log(
  '[传祺抓包] 状态 token=' + ($persistentStore.read(TOKEN_KEY) || '').length +
  ' refresh=' + ($persistentStore.read(REFRESH_KEY) || '').length +
  ' config设备参数=' + Object.keys(config).length +
  ' 当前接口=' + url.split('?')[0],
);

// 老版签到请求仍然存一份：一是排查用，二是万一新版签名算法变了还能退回去。
if (/sign|check[-_]?in/i.test(url)) {
  var req = { url: url, method: method, headers: headers, body: ($request && $request.body) || '' };
  save(SIGN_REQ_KEY, JSON.stringify(req), '传祺签到请求已记录', '排查用', false);
}

// ---------- 2. response 阶段：抓 refreshToken ----------
// 关键：refreshToken 出现在「短信验证码登录」那一步的响应里，
// 参考脚本里明确的接口是 /app/app-api/sms/sendSmsCodeV2。
// 手动签到、打开 App 都不会产生它——必须退出登录、重新登录一次。
// 只有 http-response 规则 + requires-body=true 才拿得到 $response.body。
var body = ($response && $response.body) || '';
if (typeof body !== 'string') {
  try { body = String(body); } catch (e) { body = ''; }
}

// 递归找字段：token 有时在 data 下，有时再套一层，别只认 j.data.xxx
function findField(obj, names, depth) {
  if (!obj || typeof obj !== 'object' || depth > 6) return '';
  for (var i = 0; i < names.length; i++) {
    var v = obj[names[i]];
    if (typeof v === 'string' && v.length > 8) return v;
  }
  for (var k in obj) {
    if (!Object.prototype.hasOwnProperty.call(obj, k)) continue;
    var found = findField(obj[k], names, depth + 1);
    if (found) return found;
  }
  return '';
}

// 诊断用：把最近一次登录响应存下来，脱敏后只留结构，方便排查字段改名
function maskSecrets(s) {
  return String(s).replace(
    /"(accessToken|refreshToken|refresh_token|access_token|token|appToken|Authorization)"\s*:\s*"[^"]*"/gi,
    '"$1":"***"'
  );
}
var isAuthApi = /(sms|login|auth|user\/getLogin)/i.test(url);
if (isAuthApi || /refreshToken|accessToken/i.test(body)) {
  try {
    $persistentStore.write(JSON.stringify({
      time: new Date().toISOString(),
      url: url,
      status: ($response && $response.status) || 0,
      bodyLen: body.length,
      bodyHead: maskSecrets(body.slice(0, 800))
    }), 'trumpchi_last_auth_resp');
  } catch (e) {}
}

if (body && /app-api\//i.test(url)) {
  var j = null;
  try {
    j = JSON.parse(body);
  } catch (e) {}
  if (j) {
    var at = findField(j, ['accessToken', 'access_token'], 0);
    var rt = findField(j, ['refreshToken', 'refresh_token', 'refreshTokenValue'], 0);
    if (/^bearer\s+/i.test(at)) at = at.replace(/^bearer\s+/i, '');
    if (at) {
      save(TOKEN_KEY, at, '传祺 accessToken 已更新', '', false);
      console.log('[传祺抓包] accessToken len=' + at.length);
    }
    if (rt) {
      var oldRt = $persistentStore.read(REFRESH_KEY);
      if (oldRt !== rt) {
        $persistentStore.write(rt, REFRESH_KEY);
        $notification.post('传祺 refreshToken 已抓取', '可以长期自动续期了', '来自登录响应');
        console.log('[传祺抓包] refreshToken saved, len=' + rt.length);
      } else {
        // 值没变也通知一次，让你确认这条抓包链路是通的
        $notification.post('传祺 refreshToken 已就位', '与上次相同', '抓包链路正常');
        console.log('[传祺抓包] refreshToken 已存在, len=' + rt.length);
      }
    } else if (isAuthApi) {
      console.log('[传祺抓包] 没找到 refreshToken，响应存于 trumpchi_last_auth_resp');
    }
  } else if (isAuthApi) {
    console.log('[传祺抓包] 响应不是 JSON，body 前 200 字: ' + body.slice(0, 200));
  }
}

$done({});
