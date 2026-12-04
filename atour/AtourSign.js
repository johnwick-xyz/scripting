// AtourSign.js
// 亚朵每日自动签到（Loon cron 脚本）
//
// 参考 Sakura 樱花交流会 / Sliverkiss 的模板：
//   - 多账号串行重放，最后汇总成一条通知（├ / └ 树形）
//   - 每个账号独立成败，一个失败不影响其他
//   - Cookie 用最新抓到的替换，剔除重复的 cookie 头
//
// 单个账号时，通知保持原样，不再套树形。

var ACCOUNTS_KEY = 'atour_accounts';
var RECENT_KEY = 'atour_recent';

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

// 重放一个账号的请求，返回 { ok, msg }
function replay(acc) {
  return new Promise(function (resolve) {
    // 逐跳头 + 所有大小写的 cookie 都剔除，后面统一设一个
    var drop = ['host', 'content-length', 'connection', 'accept-encoding', 'cookie'];
    var headers = {};
    var src = acc.headers || {};
    Object.keys(src).forEach(function (k) {
      if (drop.indexOf(k.toLowerCase()) !== -1) return;
      headers[k] = src[k];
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
    var opts = { url: acc.url, headers: headers, timeout: 30 };
    if (method !== 'GET' && acc.body) opts.body = acc.body;

    var cb = function (err, resp, data) {
      if (err) {
        resolve({ ok: false, msg: '请求失败: ' + describeErr(err) });
        return;
      }

      var status = resp && resp.status;
      var text = typeof data === 'string' ? data : '';
      var parsed = null;
      try {
        parsed = JSON.parse(text);
      } catch (e) {
        parsed = null;
      }

      if (!parsed) {
        if (status === 200) resolve({ ok: true, msg: 'HTTP 200' });
        else resolve({ ok: false, msg: 'HTTP ' + status });
        return;
      }

      var flat = JSON.stringify(parsed);
      var msg = pickMsg(parsed);

      if (/已签到|already\s*(sign|check)|repeat|今日已/i.test(flat)) {
        resolve({ ok: true, msg: msg || '今日已签到' });
        return;
      }

      var code = parsed.code;
      var ok =
        code === 0 || code === 200 || code === '0' || code === '200' ||
        code === '0000' || code === '000000' ||
        parsed.success === true ||
        parsed.retCode === 0 || parsed.retcode === 0 ||
        parsed.errno === 0 || parsed.errCode === 0;

      resolve({ ok: ok, msg: msg || ('HTTP ' + status) });
    };

    try {
      if (method === 'GET') $httpClient.get(opts, cb);
      else $httpClient.post(opts, cb);
    } catch (e) {
      resolve({ ok: false, msg: '调用失败 ' + String(e).slice(0, 60) });
    }
  });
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
        var r = await replay(t.acc);
        results.push({ idx: t.idx, ok: r.ok, msg: r.msg, url: t.acc.url });
      } catch (e) {
        results.push({ idx: t.idx, ok: false, msg: String(e).slice(0, 80), url: t.acc.url });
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
      var detail = one.msg;
      if (!one.ok && one.url) {
        var shortUrl = one.url.length > 90 ? one.url.slice(0, 90) + '…' : one.url;
        detail = shortUrl + '\n' + detail;
      }
      $notification.post(
        one.ok ? '亚朵签到成功' : '亚朵签到失败',
        '账号 ' + one.idx,
        detail
      );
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
      '共 ' + results.length + ' 个账号，成功 ' + okCount + '，失败 ' + (results.length - okCount),
      lines.join('\n')
    );
    $done();
  })();
})();
