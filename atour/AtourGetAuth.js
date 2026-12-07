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
var RECENT_KEY = 'atour_recent';
var MAX_BODY = 64 * 1024;
var MAX_RECENT = 25;
var DEBUG_RECENT = true; // 排查完可以改成 false，省掉每次写记录的开销

// 记录最近经过亚朵域名的请求（只存 方法+域名+路径），
// 用来在"抓不到签到请求"时反查 App 真正调了哪些接口
function pushRecent(host, path, method) {
  if (!DEBUG_RECENT) return;
  // 日志 / 错误上报这类噪音不记，免得把真正的业务请求挤掉
  if (/snssdk|sentry|monitor|track|analytic/i.test(host)) return;
  try {
    var arr = [];
    var s = $persistentStore.read(RECENT_KEY);
    if (s) {
      var p = JSON.parse(s);
      if (Array.isArray(p)) arr = p;
    }
    var sig = method + ' ' + host + path;
    arr = arr.filter(function (x) {
      return (x.m + ' ' + x.h + x.p) !== sig;
    });
    arr.push({ m: method, h: host, p: path });
    if (arr.length > MAX_RECENT) arr = arr.slice(arr.length - MAX_RECENT);
    $persistentStore.write(JSON.stringify(arr), RECENT_KEY);
  } catch (e) {}
}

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
var host = (url.match(/^https?:\/\/([^/]+)/i) || [])[1] || '';
var path = url.replace(/^https?:\/\/[^/]+/i, '');
path = path.split('?')[0].split('#')[0].toLowerCase();

// checkin 系列直接认；sign 要排除 design / assign / signature 这类误伤词
var hasCheckin = /check[-_]?in/.test(path);
var hasSign = /sign/.test(path) && !/(design|assign|consign|signature|resign|signal)/.test(path);
var isSignPath = hasCheckin || hasSign;

// 查询类接口（拉签到状态、会员信息）不当作签到动作，避免把"看状态"重放成"签到"
var QUERY_LIKE = /(indexinfo|getmemberinfo|getuserinfo|status|query|detail|list|\/info)/i;

// 只认接口网关。mobile / qiniu / cdn 这些是 H5 页面和静态资源，
// 它们的路径里也常带 Sign（如 /subpacks/Activity/SignEveryDay），重放必然失败。
var isApiHost = /^(api\d*|miniapp|gateway)\.yaduo\.com$/i.test(host);

// 页面路径兜底：H5 分包、静态目录
var isPagePath = /^\/(hyd|subpacks|static|assets|web|h5)\//i.test(path);

var isSignAction =
  isApiHost &&
  isSignPath &&
  !QUERY_LIKE.test(path) &&
  !isPagePath &&
  (method === 'POST' || method === 'GET');

var list = readAccounts();
var account = list[idx] || {};

// 清掉之前误存的页面 / CDN 地址（mobile、qiniu 等），只保留 API 网关的请求
if (account.url && !/^https?:\/\/(api\d*|miniapp|gateway)\.yaduo\.com\//i.test(account.url)) {
  delete account.url;
  delete account.method;
  delete account.headers;
  delete account.body;
  delete account.host;
}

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

var urlChanged = false;

// 2. 签到请求：POST 优先；没有 POST 时用 GET 兜底（有些签到是 GET 带参）
if (isSignAction) {
  var keepPost = account.method === 'POST';
  if (method === 'POST' || !account.url || !keepPost) {
    var nb = safeBody($request.body);
    var sameUrl = account.url === url;
    account.url = url;
    account.method = method;
    account.headers = headers;
    // body 只在真的抓到内容时才覆盖。
    // 同一个签到请求可能被两条规则各跑一次，其中"抓凭证"那条不缓冲 body，
    // 无条件覆盖会把刚存好的 body 清成空字符串，重放就变成"空 body POST"。
    if (nb) account.body = nb;
    else if (!sameUrl) account.body = '';
    account.ts = Date.now();
    account.host = host;
    urlChanged = !sameUrl;
  }
}

if (before !== stable(account)) {
  list[idx] = account;
  var ok = $persistentStore.write(JSON.stringify(list), ACCOUNTS_KEY);

  if (ok === false) {
    $notification.post('亚朵抓取失败', '写入本地存储失败', '账号 ' + idx);
  } else if (urlChanged) {
    $notification.post('亚朵签到请求已记录', '账号 ' + idx + ' · ' + method + ' ' + path, '');
  } else if (cookie || token) {
    $notification.post('亚朵凭证已更新', '账号 ' + idx, '');
  }
}

// 不管匹配不匹配，都留一条最近请求记录，方便反查
pushRecent(host, path, method);

$done({});
