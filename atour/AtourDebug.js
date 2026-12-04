// AtourDebug.js
// 亚朵插件自检（Loon generic 脚本，手动点一下运行）
//
// 会告诉你两件事：
//   1. 账号数据里有没有"可重放的签到请求"
//   2. 最近经过 yaduo.com 的请求路径，用来反查签到到底走了哪个接口

var ACC_KEY = 'atour_accounts';
var REC_KEY = 'atour_recent';

function readArr(k) {
  try {
    var a = JSON.parse($persistentStore.read(k) || '[]');
    return Array.isArray(a) ? a : [];
  } catch (e) {
    return [];
  }
}

var accs = readArr(ACC_KEY);
var recs = readArr(REC_KEY);

var lines = [];
lines.push('账号 ' + accs.length + ' 个 / 记录请求 ' + recs.length + ' 条');

accs.slice(0, 5).forEach(function (a, i) {
  if (a && a.url) {
    var p = (a.url || '').replace(/^https?:\/\/[^/]+/i, '').split('?')[0];
    lines.push('[' + i + '] ✅ ' + (a.method || '') + ' ' + (a.host || '') + p);
  } else {
    lines.push('[' + i + '] ❌ 只有 Cookie，没有签到请求');
  }
});

lines.push('— 最近请求 —');
if (!recs.length) {
  lines.push('空：一条 yaduo.com 请求都没抓到');
  lines.push('先查 MITM 证书和域名');
} else {
  recs.slice(-12).forEach(function (r) {
    lines.push(r.m + ' ' + r.h + r.p);
  });
}

$notification.post('亚朵自检', accs.length + ' 账号 / ' + recs.length + ' 请求', lines.join('\n'));
$done();
