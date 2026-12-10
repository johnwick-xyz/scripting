// 拦截京东 App 自己的「京豆总数」响应，把数字存进 BoxJs。
//
// 【为什么需要这个文件】
// 2026-12-10：小组件直连 me-api 取京豆总数一直失败。已经排除到这一步——
//   · Cookie 抓取正常（pt_key=app_open，App 原生形态 114 字符，pt_key+pt_pin）
//   · 请求头确认送达（httpbin 回显 2875 字符）
//   · 三种端点全 retcode=1001，精简版（只留 pt_key/pt_pin）也拒
//   · 跟 me-api 无关的 plogin islogin 也回 0
//   · **退出登录重新登录之后仍然 1001**
// 也就是说：对方不接受「我们」这个客户端发的请求（风控/签名/指纹），
// 而不是这张票有问题。再怎么换 Cookie、换请求头都是白费。
//
// 但有个现成的事实可用：**京东 App 自己会调这个接口拿京豆数**（Loon 通知里
// 「来源：me-api.jd.com」就是 App 发的）。它拿到的响应里就有真实的 beanNum。
// 所以这里不跟服务器认证了，直接把它已经拿到的那份数据截下来，
// 写进 BoxJs 的 jdbean_total，小组件读这个就行。
//
// 代价：只有当用户打开京东 App（进「我的」）时才会更新。
// 京豆数量本来也不会自己在半夜变，对小组件来说完全够用。
//
// 【配置】见 Jd.lpx：
//   http-response ^https://me-api\.jd\.com/user_new/info/GetJDUserInfoUnion ...
//   requires-body = true（必须，否则拿不到响应正文）

const KEY_TOTAL = 'jdbean_total'
const KEY_NICK = 'jdbean_nick'
const KEY_AT = 'jdbean_total_at'

function storeKey(k, v) {
  try {
    $persistentStore.write(String(v), k)
  } catch (e) {}
  // BoxJs 的读接口底层就是 $persistentStore.read，所以上面那行一般够；
  // 这里再走一次官方写接口做双保险（个别 BoxJs 配置下两者不在同一空间）。
  try {
    $httpClient.post(
      {
        url: 'http://boxjs.com/api/saveData',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key: k, val: String(v) }),
      },
      function () {},
    )
  } catch (e) {}
}

function pick(body, name) {
  const m = String(body || '').match(new RegExp('"' + name + '"\\s*:\\s*"?([^",}\\]]*)"?'))
  return m ? m[1] : ''
}

try {
  const body = $response && $response.body ? String($response.body) : ''
  if (body) {
    const rc = pick(body, 'retcode')
    const beanNum = pick(body, 'beanNum')
    // retcode=0 且拿到了数字才写：未登录/被风控时 beanNum 不会出现，
    // 这时候写进去只会把上一次的好数据覆盖成空。
    if ((rc === '0' || rc === '') && /^\d+$/.test(beanNum)) {
      storeKey(KEY_TOTAL, beanNum)
      const nick = pick(body, 'nickname') || pick(body, 'curPin')
      if (nick) storeKey(KEY_NICK, nick)
      storeKey(KEY_AT, new Date().toISOString())
    }
  }
} catch (e) {}

// 不改响应：App 该怎么用还怎么用
$done({})
