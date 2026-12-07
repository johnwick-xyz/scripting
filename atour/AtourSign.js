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
var SCRIPT_VER = 'v8'; // 通知里会带这个版本号，用来确认 Loon 有没有拉到新脚本

// 抓不到请求时，把最近经过亚朵域名的请求打出来，方便反查签到接口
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
  var list = [o.msg, o.message, o.errmsg, o.errMsg, o.tips, o.desc];
  var d = o.data;
  if (d && typeof d === 'object') {
    list = list.concat([d.msg, d.message, d.errmsg, d.errMsg, d.tips]);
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
function replay(acc, urlOverride) {
  return new Promise(function (resolve) {
    var target = fixUrl(urlOverride || acc.url);
    // 逐跳头 + 所有大小写的 cookie 都剔除，后面统一设一个
    // transfer-encoding / content-encoding 也必须去掉：
    // 抓到的 body 要么为空、要么已被 Loon 解压，留着这两个头服务端会解析失败
    var drop = [
      'host', 'content-length', 'connection', 'accept-encoding', 'cookie',
      'transfer-encoding', 'content-encoding', 'expect', 'keep-alive', 'proxy-connection'
    ];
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

    if (acc.cookie) headers['Cookie'] = acc.cookie;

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

      var snippet = cut(text, 80);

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

  lines.push((r.hint ? r.hint + ' · ' : '') + metaLine(acc));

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
        var r = await withTimeout(replay(t.acc), 25000, {
          ok: false, msg: '发送失败', status: 0, body: '', hint: '', errShort: '整体超时 25 秒'
        });
        var altNote = '';

        // 第一次失败：去掉 timestamp / sign 这类一次性参数再试一次
        if (!r.ok) {
          var altUrl = cleanUrl(t.acc.url);
          if (altUrl !== t.acc.url) {
            var r2 = await withTimeout(replay(cloneAcc(t.acc, altUrl), altUrl), 25000, {
              ok: false, msg: '发送失败', status: 0, body: '', hint: '', errShort: '整体超时 25 秒'
            });
            if (r2.ok) {
              r = { ok: true, msg: r2.msg + '（去参数后成功）', status: r2.status, body: r2.body, hint: '' };
            } else {
              altNote = '去参数重试: ' + cut(r2.body || r2.errShort || r2.msg, 40);
            }
          }
        }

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
