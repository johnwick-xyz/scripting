// AtourGetAuth.js
// 亚朵 App 凭证 + 签到请求抓取（Loon http-request 脚本）
//
// 参考 Sakura 樱花交流会 / Sliverkiss 的签到模板，吸收了三个做法：
//   1. 多账号用数组 + 下标，抓包前指定存到第几个号（Loon Argument 里的"账号下标"）
//   2. 每个账号存一份"可重放的完整请求"，签到脚本直接拿来重放
//   3. 内容没变化就不重复写、不重复通知
//
// 保留上一版的防误抓设计：
//   - 只在 URL 的 path 里找 sign / checkin，不碰 ?sign= 这类签名参数
//   - 二进制 / 超大 body 不落盘

var ACCOUNTS_KEY = 'atour_accounts';
var MAX_BODY = 64 * 1024;

function stable(o) {
  if (o === null || typeof o !== 'object') return JSON.stringify(o);
  if (Array.isArray(o)) {
    return '[' + o.map(stable).join(',') + ']';
  }
  var keys = Object.keys(o).sort();
  return '{' + keys.map(function (k) {
    return JSON.stringify(k) + ':' + stable(o[k]);
  }).join(',') + '}';
}

function readAccounts() {
  var s = $persistentStore.read(ACCOUNTS_KEY);
  if (!s) return [];
  try {
    var a = JSON.parse(s);
    return Array.isArray(a) ? a : [];
  } catch (e) {
    return [];
  }
}

// body 只接受可打印文本，二进制和超大内容丢弃
function safeBody(body) {
  if (!body) return '';
  if (typeof body === 'string') {
    return body.length > MAX_BODY ? '' : body;
  }
  var len = body.byteLength || body.length || 0;
  if (!len || len > MAX_BODY) return '';
  var s = '';
  for (var i = 0; i < len; i++) s += String.fromCharCode(body[i]);
  if (/[\x00-\x08\x0e-\x1f]/.test(s)) return '';
  return s;
}

var url = $request.url || '';
var headers = $request.headers || {};
var method = ($request.method || 'GET').toUpperCase();

// 账号下标由 .lpx 的 argument={Atour-Index} 传入
var idx = parseInt(typeof $argument === 'string' ? $argument : '', 10);
if (isNaN(idx) || idx < 0) idx = 0;

// 只看 path：去掉 协议+域名、query、hash
var path = url.replace(/^https?:\/\/[^/]+/i, '');
path = path.split('?')[0].split('#')[0].toLowerCase();

// checkin 系列直接认；sign 要排除 design / assign / signature 这类误伤词
var hasCheckin = /check[-_]?in/.test(path);
var hasSign = /sign/.test(path) && !/(design|assign|consign|signature|resign|signal)/.test(path);
var isSignPath = hasCheckin || hasSign;

var list = readAccounts();
var account = list[idx] || {};
var before = stable(account);

// 1. 凭证：任何请求都更新（遍历所有头，大小写不敏感）
var cookie = '';
var token = '';
Object.keys(headers).forEach(function (k) {
  var v = headers[k];
  if (!v || typeof v !== 'string') return;
  var lk = k.toLowerCase();
  if (!cookie && lk === 'cookie') cookie = v;
  if (!token && (lk === 'authorization' || /token/.test(lk))) token = v;
});
if (cookie) account.cookie = cookie;
if (token) account.token = token;

// 2. 签到请求：只在签到路径 + POST 时更新
if (isSignPath && method === 'POST') {
  account.url = url;
  account.method = method;
  account.headers = headers;
  account.body = safeBody($request.body);
  account.ts = Date.now();
  account.host = (url.match(/^https?:\/\/([^/]+)/i) || [])[1] || '';
}

if (before !== stable(account)) {
  list[idx] = account;
  var ok = $persistentStore.write(JSON.stringify(list), ACCOUNTS_KEY);

  if (ok === false) {
    $notification.post('亚朵抓取失败', '写入本地存储失败', '账号 ' + idx);
  } else if (isSignPath && method === 'POST') {
    $notification.post('亚朵签到请求已记录', '账号 ' + idx + ' · POST ' + path, '');
  } else if (cookie || token) {
    $notification.post('亚朵凭证已更新', '账号 ' + idx, '');
  }
}

$done({});
