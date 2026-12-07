// AtourSign.js
// 亚朵每日自动签到（Loon cron 脚本）
//
// 参考 Sakura 樱花交流会 / Sliverkiss 的模板：
//   - 多账号串行重放，最后汇总成一条通知（├ / └ 树形）
//   - 每个账号独立成败，一个失败不影响其他
//   - Cookie 用最新抓到的替换，剔除重复的 cookie 头
//
// 单个账号时，通知保持原样，不再套树形。
//
// v5 的重点是"把失败原因摊开"：
//   失败通知里依次给出 服务器返回 / 一次性参数 / 抓包时间，
//   用来判断到底是登录态过期、参数过期，还是压根缺 body。

var ACCOUNTS_KEY = 'atour_accounts';
var RECENT_KEY = 'atour_recent';
var SCRIPT_VER = 'v11'; // 通知里会带这个版本号，用来确认 Loon 有没有拉到新脚本

// 抓不到请求时，把最近经过亚朵域名的请求打出来，方便反查签到接口
// 把最近经过接口网关的路径去重列出来。
// 用途：确认 signIn/signIn 到底是不是签到接口 ——
// signIn 这个词"登录"和"签到"都可能是，如果 App 实际调的是别的路径，
// 这一行能直接看出来。
function recentPaths(n) {
  try {
    var arr = JSON.parse($persistentStore.read(RECENT_KEY) || '[]');
    if (!Array.isArray(arr) || !arr.length) return '';
    var seen = {};
    var out = [];
    arr.forEach(function (r) {
      if (!/^(api\d*|miniapp|gateway)\.yaduo\.com$/i.test(r.h)) return;
      if (!r.p || seen[r.p]) return;
      seen[r.p] = 1;
      out.push(r.p);
    });
    if (!out.length) return '';
    return cut(out.slice(-n).join(' '), 64);
  } catch (e) {
    return '';
  }
}

function recentLines(n) {
  try {
    var arr = JSON.parse($persistentStore.read(RECENT_KEY) || '[]');
    if (!Array.isArray(arr) || !arr.length) {
      return ['（无记录：一条 yaduo.com 请求都没抓到，检查 MITM）'];
    }
    return arr.slice(-n).map(function (r) {
      return r.m + ' ' + r.h + r.p;
    });
  } catch (e) {
    return ['（最近请求读取失败）'];
  }
}

// 把 Loon 的错误对象/字符串整理成可读文本，不提前截断
function describeErr(err) {
  if (!err) return '未知错误';
  if (typeof err === 'string') return err;
  var s = [];
  if (err.domain) s.push('Domain=' + err.domain);
  if (err.code !== undefined) s.push('Code=' + err.code);
  if (err.localizedDescription) s.push(err.localizedDescription);
  if (err.message) s.push(err.message);
  if (!s.length) {
    try {
      return JSON.stringify(err);
    } catch (e) {
      return String(err);
    }
  }
  return s.join(' ');
}

// 只取 query 的参数名，用来看请求带了哪些参数
function queryKeys(url) {
  var q = (url || '').split('?')[1];
  if (!q) return '无参数';
  return q.split('&').map(function (kv) {
    return kv.split('=')[0];
  }).join(',');
}

// 找出"一次性"的 query 参数：timestamp / nonce / sign 这类
// 一旦命中，说明服务端大概率校验时效或签名，原样重放基本不可能成功
function volatileQuery(url) {
  var q = (url || '').split('?')[1];
  if (!q) return [];
  var hits = [];
  q.split('&').forEach(function (kv) {
    var k = (kv.split('=')[0] || '').toLowerCase();
    if (/^(t|ts|_t|time|timestamp|nonce|sign|signature|reqid|requestid|traceid|sid)$/.test(k)) {
      hits.push(k);
    }
  });
  return hits;
}

// 找出"一次性"的请求头，逻辑同上
function volatileHeader(headers) {
  var hits = [];
  Object.keys(headers || {}).forEach(function (k) {
    var lk = k.toLowerCase();
    if (/(sign|timestamp|nonce|^ts$|^t$|trace)/.test(lk)) hits.push(k);
  });
  return hits;
}

// 登录态失效的特征词，命中就提示重新抓包
var AUTH_HINT = /(登录|登陆|未授权|鉴权|认证|过期|失效|重新授权|unauthor|forbidden|invalid.*token|token.*invalid)/i;

// 签名校验失败的特征词。亚朵请求头带 at-client-sign，
// 一旦服务端回这个，说明重放这条路在原理上就不成立
var SIGN_HINT = /(签名|验签|sign\s*(check|invalid|error|fail)|invalid\s*sign|signature)/i;

// 去掉一次性参数后的 URL，作为第二次尝试
// 不少接口只是把 timestamp/sign 当"客户端信息"收着，并不真校验，
// 去掉它们照样能签到；万一原样重放因为参数过期失败，这一手能救回来
function cleanUrl(url) {
  var parts = String(url || '').split('?');
  if (!parts[1]) return url;
  var keep = parts[1].split('&').filter(function (kv) {
    var k = (kv.split('=')[0] || '').toLowerCase();
    return !/^(t|ts|_t|time|timestamp|nonce|sign|signature|reqid|requestid|traceid|sid)$/.test(k);
  });
  return parts[0] + (keep.length ? '?' + keep.join('&') : '');
}

// 去掉所有签名类请求头再试一次。
// 有些接口把签名当"可选的客户端信息"，缺失时会降级成只校验 token；
// 如果服务端强制要求签名，这一步也会失败，但成本只有一次请求。
function stripSignHeaders(acc, url) {
  var c = cloneAcc(acc, url);
  var h = {};
  Object.keys(acc.headers || {}).forEach(function (k) {
    if (/sign/i.test(k)) return;
    h[k] = acc.headers[k];
  });
  c.headers = h;
  return c;
}

function cloneAcc(acc, url) {
  return {
    url: url,
    method: acc.method,
    headers: acc.headers,
    body: acc.body,
    cookie: acc.cookie,
    token: acc.token,
    ts: acc.ts
  };
}

function pickMsg(o) {
  if (!o || typeof o !== 'object') return '';
  // retmsg 是亚朵的字段名，别漏
  var list = [o.retmsg, o.retMsg, o.msg, o.message, o.errmsg, o.errMsg, o.tips, o.desc, o.retInfo];
  var d = o.data;
  if (d && typeof d === 'object') {
    list = list.concat([d.retmsg, d.retMsg, d.msg, d.message, d.errmsg, d.errMsg, d.tips]);
  }
  for (var i = 0; i < list.length; i++) {
    if (list[i] && typeof list[i] === 'string') return list[i];
  }
  return '';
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

// 抓包时间，显示成 12-07 09:20，方便判断登录态是不是放太久了
function tsText(ts) {
  if (!ts) return '未知';
  var d = new Date(ts);
  var p = function (n) { return n < 10 ? '0' + n : '' + n; };
  return (d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
}

// 换一个新的 traceid。
// 很多接口按 traceid 做幂等去重，原样重放会被当成重复请求挡掉，
// 但参数又必须存在，所以只能换值、不能删。
function newId() {
  var s = '';
  for (var i = 0; i < 32; i++) s += '0123456789abcdef'.charAt(Math.floor(Math.random() * 16));
  return s;
}

function refreshTrace(url) {
  var parts = String(url || '').split('?');
  if (!parts[1]) return url;
  var changed = false;
  var q = parts[1].split('&').map(function (kv) {
    var k = kv.split('=')[0] || '';
    if (!/^(traceid|traceId|requestId|reqId|nonce)$/i.test(k)) return kv;
    changed = true;
    return k + '=' + newId();
  });
  return changed ? parts[0] + '?' + q.join('&') : url;
}

// 只报告签名头的"形状"，不打印具体值：
// md5 / sha256 / base64 / 普通文本，以及里面有没有时间戳。
// 判断签名性质用这个就够了，不需要把凭证写进日志。
function signProbe(acc) {
  var h = acc.headers || {};
  var out = [];
  Object.keys(h).forEach(function (k) {
    if (!/sign/i.test(k)) return;
    var v = String(h[k] || '');
    var kind = /^[0-9a-f]{32}$/i.test(v) ? 'md5'
      : /^[0-9a-f]{64}$/i.test(v) ? 'sha256'
      : /^[A-Za-z0-9+/=]{20,}$/.test(v) ? 'base64'
      : 'text';
    var ts = (v.match(/\d{10,13}/g) || []).join(',');
    out.push(k + ' len=' + v.length + ' ' + kind + (ts ? ' ts=' + ts : ''));
  });
  return out.join(' | ') || '无签名头';
}

// 从签名类请求头里找时间戳。
// 如果签名里嵌了抓包那一刻的时间，说明它是按时间算的一次性签名，
// 隔一天再重放必然失效 —— 这比等明天再试一次快得多。
function signStamp(acc) {
  var h = acc.headers || {};
  var hit = null;
  Object.keys(h).forEach(function (k) {
    if (hit || !/sign/i.test(k)) return;
    var m = String(h[k]).match(/\d{10,13}/g);
    if (!m) return;
    for (var i = 0; i < m.length; i++) {
      var n = parseInt(m[i], 10);
      if (m[i].length === 10) n = n * 1000;
      // 只有和抓包时间对得上（1 小时内）才算真时间戳，
      // 否则可能只是哈希里碰巧出现的数字串
      if (acc.ts && Math.abs(n - acc.ts) < 3600 * 1000) {
        hit = m[i];
        break;
      }
    }
  });
  return hit ? ('签名含时间戳 ' + hit + '，隔天必然失效') : '';
}

// 服务端返回压成一行，别让一整串 JSON 占满通知：
// {"result":null,"retcode":1000,"retmsg":"服务正忙"} → retcode 1000 · 服务正忙
function formatBody(text) {
  if (!text) return '';
  var o = null;
  try {
    o = JSON.parse(text);
  } catch (e) {
    o = null;
  }
  if (!o || typeof o !== 'object') return cut(text, 70);

  var code;
  if (o.retcode !== undefined) code = o.retcode;
  else if (o.code !== undefined) code = o.code;
  else if (o.errno !== undefined) code = o.errno;

  var msg = pickMsg(o);
  var head = code !== undefined ? 'retcode ' + code : '';
  var s = head + (msg ? (head ? ' · ' : '') + msg : '');
  return cut(s || JSON.stringify(o), 70);
}

function cut(s, n) {
  s = String(s || '').replace(/\s+/g, ' ').trim();
  return s.length > n ? s.slice(0, n) + '…' : s;
}

// iOS 的 NSURL 遇到孤立的 % 、裸空格、中文、引号会直接解析失败，
// Loon 拿不到合法 URL 就抛 LNHTTPClientDomain —— 请求根本没发出去。
// 这里逐字符修：保留已有的合法 %XX，其余非法字符统一编码。
function fixUrl(url) {
  var s = String(url || '');
  var out = '';
  for (var i = 0; i < s.length; i++) {
    var ch = s.charAt(i);
    var code = s.charCodeAt(i);
    if (ch === '%') {
      out += /^[0-9A-Fa-f]{2}$/.test(s.substr(i + 1, 2)) ? '%' : '%25';
      continue;
    }
    if (code > 127 || /[\s"'<>\\^`{|}]/.test(ch)) {
      out += encodeURIComponent(ch);
      continue;
    }
    out += ch;
  }
  return out;
}

// 错误压成一行：LNHTTPClientDomain -1003 · 原因
// Loon 会把内层 NSError 拼成字符串塞进 message，
// 所以 domain / code 只能从字符串里抠，不能直接读属性。
function shortErr(err) {
  if (!err) return '未知错误';
  var raw = typeof err === 'string' ? err : describeErr(err);
  var d = (/Domain=([A-Za-z0-9_.]+)/.exec(raw) || [])[1] || '';
  var c = (/Code=(-?\d+)/.exec(raw) || [])[1];
  var q = (/"([^"]{2,60})"/.exec(raw) || [])[1] || '';

  var parts = [];
  if (d || c !== undefined) {
    parts.push((d || 'NSError') + (c !== undefined ? ' ' + c : ''));
  }
  if (q) parts.push(q);
  if (!parts.length) parts.push(cut(raw, 70));
  return parts.join(' · ');
}

// 抓包距今多久，用来看登录态是不是放太久了
function ageText(ts) {
  if (!ts) return '';
  var h = (Date.now() - ts) / 3600000;
  if (h < 1) return '刚抓';
  if (h < 24) return '已 ' + Math.round(h) + ' 小时';
  return '已 ' + Math.round(h / 24) + ' 天';
}

// 方法 + 有没有 body + 抓包时间
function metaLine(acc) {
  var m = (acc.method || 'POST').toUpperCase();
  var age = ageText(acc.ts);
  return m + ' ' + (acc.body ? '有body' : '无body') +
    ' · 抓包 ' + tsText(acc.ts) + (age ? '（' + age + '）' : '');
}

// 给任意 Promise 套一个硬超时，保证脚本一定能在 Loon 掐掉之前发出通知
function withTimeout(p, ms, fallback) {
  return new Promise(function (resolve) {
    var done = false;
    var timer = setTimeout(function () {
      if (done) return;
      done = true;
      resolve(fallback);
    }, ms);
    p.then(function (v) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(v);
    });
  });
}

// 连通性探针：只发一个最轻的 GET，看这个域名到底通不通
function probe(url) {
  return new Promise(function (resolve) {
    try {
      $httpClient.get({ url: url, timeout: 8 }, function (err, resp) {
        if (err) resolve('不通 ' + shortErr(err));
        else resolve('通 ' + ((resp && resp.status) || ''));
      });
    } catch (e) {
      resolve('异常');
    }
  });
}

// 重放一个账号的请求，返回 { ok, msg, status, body, hint }
function replay(acc, urlOverride, keepRawCookie) {
  return new Promise(function (resolve) {
    var target = fixUrl(urlOverride || acc.url);
    // 逐跳头 + 所有大小写的 cookie 都剔除，后面统一设一个
    // transfer-encoding / content-encoding 也必须去掉：
    // 抓到的 body 要么为空、要么已被 Loon 解压，留着这两个头服务端会解析失败
    var drop = [
      'host', 'content-length', 'connection', 'accept-encoding', 'cookie',
      'transfer-encoding', 'content-encoding', 'expect', 'keep-alive', 'proxy-connection'
    ];
    // keepRawCookie：保留抓包时的原始 Cookie，不换成最新的。
    // 签名可能是按"当时那个会话"算的，换 Cookie 反而会让签名对不上。
    if (keepRawCookie) drop = drop.filter(function (x) { return x !== 'cookie'; });

    var headers = {};
    var src = acc.headers || {};
    Object.keys(src).forEach(function (k) {
      // HTTP/2 的伪头（:authority / :path / :method 等）不是合法请求头，
      // 带进去会让 Loon 构造请求失败，直接跳过
      if (!k || k.charAt(0) === ':') return;
      if (drop.indexOf(k.toLowerCase()) !== -1) return;
      var v = src[k];
      if (v === null || v === undefined) return;
      // 头值里夹了换行会让请求构造失败，压成单行
      headers[k] = String(v).replace(/[\r\n]+/g, ' ').trim();
    });

    if (!keepRawCookie && acc.cookie) headers['Cookie'] = acc.cookie;

    if (acc.token) {
      var hasAuth = false;
      Object.keys(headers).forEach(function (k) {
        if (k.toLowerCase() === 'authorization') hasAuth = true;
      });
      if (!hasAuth) headers['Authorization'] = acc.token;
    }

    var method = (acc.method || 'POST').toUpperCase();
    // 不传 timeout：Loon 各家版本对 timeout 的单位（秒 / 毫秒）理解不一致，
    // 传 30 有可能被当成 30 毫秒直接掐断。超时保护交给外层的 withTimeout。
    var opts = { url: target, headers: headers };
    if (method !== 'GET' && acc.body) opts.body = acc.body;

    var cb = function (err, resp, data) {
      if (err) {
        var full = describeErr(err);
        // 通知会截断，完整信息打到 Loon 日志里
        console.log('[' + SCRIPT_VER + '] replay err | ' + target + ' | ' + full);
        resolve({
          ok: false,
          msg: '发送失败',
          status: 0,
          body: '',
          hint: '',
          errShort: shortErr(err)
        });
        return;
      }

      var status = resp && resp.status;
      var text = typeof data === 'string' ? data : '';
      console.log('[' + SCRIPT_VER + '] replay resp | status=' + status + ' | ' + cut(text, 600));

      var parsed = null;
      try {
        parsed = JSON.parse(text);
      } catch (e) {
        parsed = null;
      }

      var snippet = formatBody(text);

      // 非 JSON：空 body 的 200 当作成功，其余一律按失败暴露原文
      if (!parsed) {
        if (status === 200 && !text) {
          resolve({ ok: true, msg: 'HTTP 200', status: status, body: '', hint: '' });
          return;
        }
        if (status === 200 && /success|ok|已签到|重复/i.test(text)) {
          resolve({ ok: true, msg: cut(text, 20), status: status, body: snippet, hint: '' });
          return;
        }
        resolve({
          ok: false,
          msg: 'HTTP ' + status,
          status: status,
          body: snippet,
          hint: AUTH_HINT.test(text) ? '登录态可能过期' : '返回不是 JSON'
        });
        return;
      }

      var flat = JSON.stringify(parsed);
      var msg = pickMsg(parsed);

      if (/已签到|already\s*(sign|check)|repeat|今日已/i.test(flat)) {
        resolve({ ok: true, msg: msg || '今日已签到', status: status, body: snippet, hint: '' });
        return;
      }

      var code = parsed.code;
      var ok =
        code === 0 || code === 200 || code === '0' || code === '200' ||
        code === '0000' || code === '000000' ||
        parsed.success === true ||
        parsed.retCode === 0 || parsed.retcode === 0 ||
        parsed.errno === 0 || parsed.errCode === 0;

      resolve({
        ok: ok,
        msg: msg || ('HTTP ' + status),
        status: status,
        body: snippet,
        hint: ok ? '' : (SIGN_HINT.test(flat) ? '签名校验失败，重放走不通' : (AUTH_HINT.test(flat) ? '登录态可能过期' : ''))
      });
    };

    try {
      if (method === 'GET') $httpClient.get(opts, cb);
      else $httpClient.post(opts, cb);
    } catch (e) {
      resolve({ ok: false, msg: '调用失败 ' + cut(e, 60), status: 0, body: '', hint: '' });
    }
  });
}

// 拼失败详情：服务器说了什么 → 有没有一次性参数 → 什么时候抓的
function failDetail(acc, r, altNote) {
  var lines = [];

  // 网络层就失败了：请求没出去，别谈服务端返回，直接把 Loon 的错误摊出来
  if (r.errShort) {
    lines.push('没发出去: ' + r.errShort);
    if (r.probe) lines.push(r.probe);
    lines.push(metaLine(acc));
    return lines.join('\n');
  }

  if (r.body) lines.push('返回: ' + r.body);
  else lines.push(r.msg);

  var vq = volatileQuery(acc.url);
  var vh = volatileHeader(acc.headers);
  if (vq.length || vh.length) {
    var parts = [];
    if (vq.length) parts.push('参数[' + vq.join(',') + ']');
    if (vh.length) parts.push('头[' + vh.join(',') + ']');
    lines.push('⚠ 一次性: ' + parts.join(' '));
  } else {
    lines.push('一次性参数: 无');
  }

  var stamp = signStamp(acc);
  if (stamp) lines.push('⏱ ' + stamp);

  lines.push((r.hint ? r.hint + ' · ' : '') + metaLine(acc));

  var rp = recentPaths(6);
  if (rp) lines.push('近期接口: ' + rp);

  if (altNote) lines.push(altNote);

  return lines.join('\n');
}

(function main() {
  var list = readAccounts();

  if (!list.length) {
    $notification.post('亚朵签到', '还没抓到签到请求', recentLines(6).join('\n'));
    $done();
    return;
  }

  var tasks = list.map(function (acc, i) {
    return { idx: i, acc: acc };
  });

  (async function () {
    var results = [];

    // 串行，避免多账号同时请求触发风控
    for (var i = 0; i < tasks.length; i++) {
      var t = tasks[i];
      if (!t.acc || !t.acc.url) {
        results.push({ idx: t.idx, ok: false, msg: '没有可重放的签到请求' });
        continue;
      }
      try {
        console.log('[' + SCRIPT_VER + '] sign probe | ' + signProbe(t.acc));

        // 依次尝试：原样 → 原始Cookie → 换新 traceid → 去一次性参数 → 去签名头
        var plans = [{ url: t.acc.url, tag: '', strip: false, raw: false }];

        // 签名很可能是按"当时那个会话"算的，Cookie 换成最新的反而对不上，
        // 所以第二步就把原始 Cookie 原封不动发一次
        var hasRawCookie = Object.keys(t.acc.headers || {}).some(function (k) {
          return k.toLowerCase() === 'cookie';
        });
        if (hasRawCookie) {
          plans.push({ url: t.acc.url, tag: '原始Cookie', strip: false, raw: true });
        }

        var u2 = refreshTrace(t.acc.url);
        if (u2 !== t.acc.url) plans.push({ url: u2, tag: '换新traceid', strip: false, raw: false });
        var u3 = cleanUrl(t.acc.url);
        if (u3 !== t.acc.url && u3 !== u2) plans.push({ url: u3, tag: '去一次性参数', strip: false, raw: false });
        plans.push({ url: t.acc.url, tag: '去签名头', strip: true, raw: false });

        var r = null;
        var notes = [];
        var bodies = [];

        for (var pi = 0; pi < plans.length; pi++) {
          var plan = plans[pi];
          var acc2 = plan.strip ? stripSignHeaders(t.acc, plan.url) : cloneAcc(t.acc, plan.url);
          var one = await withTimeout(replay(acc2, plan.url, plan.raw), 12000, {
            ok: false, msg: '发送失败', status: 0, body: '', hint: '', errShort: '整体超时 12 秒'
          });

          if (one.ok) {
            if (pi > 0) one.msg = one.msg + '（' + plan.tag + '后成功）';
            r = one;
            break;
          }

          r = one;
          var b = one.body || one.errShort || one.msg;
          bodies.push(b);
          if (pi > 0) notes.push(plan.tag + ': ' + cut(b, 22));

          // 网络层就失败了，换参数重试没有意义，直接停，省时间
          if (one.errShort) break;
        }

        // 几次尝试返回的内容一模一样，就不必多占一行
        var same = bodies.length > 1 && bodies.every(function (x) { return x === bodies[0]; });
        var altNote = same ? '' : notes.join(' / ');

        // 连不出去时做一次对照：外网通不通 / 亚朵通不通
        // 用来区分"Loon 整体出不去"和"只有这个域名出不去"
        if (!r.ok && r.errShort) {
          var pOut = await withTimeout(probe('https://www.baidu.com/'), 12000, '超时未响应');
          var pYd = await withTimeout(probe('https://miniapp.yaduo.com/'), 12000, '超时未响应');
          r.probe = '外网 ' + pOut + ' / 亚朵 ' + pYd;
        }

        results.push({
          idx: t.idx,
          ok: r.ok,
          msg: r.msg,
          url: t.acc.url,
          detail: r.ok ? '' : failDetail(t.acc, r, altNote)
        });
      } catch (e) {
        results.push({ idx: t.idx, ok: false, msg: cut(e, 80), url: t.acc.url, detail: '' });
      }
    }

    // 全部账号都没有可重放请求时，直接给最近请求清单
    var noUrl = results.filter(function (r) {
      return !r.ok && r.msg === '没有可重放的签到请求';
    }).length;
    if (noUrl && noUrl === results.length) {
      $notification.post('亚朵签到', '没有可重放的签到请求', recentLines(6).join('\n'));
      $done();
      return;
    }

    if (results.length === 1) {
      var one = results[0];
      if (one.ok) {
        $notification.post('亚朵签到成功', '账号 ' + one.idx + ' · ' + SCRIPT_VER, one.msg);
      } else {
        $notification.post(
          '亚朵签到失败',
          '账号 ' + one.idx + ' · ' + SCRIPT_VER,
          one.detail || one.msg
        );
      }
      $done();
      return;
    }

    var okCount = results.filter(function (r) { return r.ok; }).length;
    var lines = results.map(function (r, i) {
      var prefix = i === results.length - 1 ? '└' : '├';
      return prefix + ' [' + r.idx + '] ' + (r.ok ? '✅' : '❌') + ' ' + r.msg;
    });

    $notification.post(
      '亚朵签到',
      '共 ' + results.length + ' 个账号，成功 ' + okCount + '，失败 ' + (results.length - okCount) + ' · ' + SCRIPT_VER,
      lines.join('\n')
    );
    $done();
  })();
})();
