// Loon 抓京东 Cookie（配合 Scripting 的京东价格监控、京东京豆小组件用）
// 拦截京东 App 的请求，把请求头里的 Cookie 存到 $persistentStore。
// BoxJs 的读接口 /query/data/{key} 在 Loon 环境下底层就是 $persistentStore.read(key)，
// 所以小组件问 http://boxjs.com/query/data/jd_cookie 就能拿到这串。
//
// 【重要】改完要传到 GitHub 覆盖 raw 地址那份；Loon 对脚本有缓存，
// 插件里 script-path 后面加个 ?v=4 之类的时间戳，否则手机上还是旧代码。
//
// —— 2026-12-10 第三轮：修「一条通知都没有」 ——
// 上一版把 $notification.post 挪进了 $httpClient 的回调，而那个回调在 $done({}) 之后才执行。
// Loon 执行完 $done 会回收这次脚本的上下文，回调里的通知就没了——
// 表现就是「点了京豆，什么提示都没有」。这是我的问题。
// 现在拆成两条通知，互不依赖：
//   1) 主通知：同步发，抓到那一瞬间就发出去，绝不等网络。
//   2) 验票通知：单独一条，结果回来再发；它丢了也不影响主通知。
//
// 验票（第二条通知）回答那个一直分不清的问题：
//   retcode=0    → 票是好的，问题 100% 在「票没送到小组件」
//   retcode=1001 → 票确实不被认，去京东 App 退出重新登录，别再折腾插件
//
// 保存策略（以「新鲜 pt_key 优先」为准）：
//  - 没存过 → 存
//  - pt_key 变了（重新登录/换了新票）→ 存，最新的优先
//  - pt_key 一样、但这次来自更「登录态」的域名（api/me/bean/wq）→ 存（补全字段）
//  - 其余情况不覆盖，但仍弹通知说「已确认」

const KEY = 'jd_cookie'
const KEY_SOURCE = 'jd_cookie_source'
const KEY_LAST_TIP = 'jd_cookie_last_tip'
const KEY_LAST_PROBE = 'jd_cookie_last_probe'

// 验票接口：和小组件用的是同一个（isLogin=1 那版），
// 请求头照抄青龙 jd_checkCookie 那套（Accept: */* + Accept-Language: zh-cn + 完整 Referer）。
const PROBE_URL = 'https://me-api.jd.com/user_new/info/GetJDUserInfoUnion?isLogin=1'
const PROBE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148'
const PROBE_REFERER = 'https://home.m.jd.com/myJd/newhome.action?sceneval=2&ufc=&'

// 自己发的探测请求打的是 me-api.jd.com —— 正好被本插件自己的规则拦到，
// 不带标记就会再进来一次（递归）。带个标记头，一进来就放行。
const PROBE_HEADER = 'X-Jd-Probe'

function field(cookie, name) {
  const m = String(cookie || '').match(new RegExp('(?:^|;\\s*)' + name + '=([^;]+)'))
  return m ? m[1] : ''
}

// 任意一个登录字段存在就算「登录 Cookie」，不要用 pt_key 当硬门槛
function hasLogin(cookie) {
  return !!(
    field(cookie, 'pt_key') || field(cookie, 'pt_pin') ||
    field(cookie, 'pin') || field(cookie, 'thor') || field(cookie, 'wskey')
  )
}

// 来源可信度：App 的业务/登录接口 >> 商品页 >> 公开查价接口
function sourceRank(url) {
  if (/(api\.m\.jd\.com|me-api\.jd\.com|bean\.m\.jd\.com|plogin\.m\.jd\.com|wq\.jd\.com)/.test(url)) return 3
  if (/item\.m\.jd\.com/.test(url)) return 2
  return 1
}
function sourceName(url) {
  const m = String(url || '').match(/https?:\/\/([^\/]+)/)
  return m ? m[1] : '未知'
}

// pt_key 前缀决定签发端：app_open = App 登录；AAJ = 网页版
function ptKeyKind(cookie) {
  const k = field(cookie, 'pt_key')
  if (!k) return '无 pt_key'
  if (/^app_open/.test(k)) return 'app_open（App签发）'
  if (/^AAJ/.test(k)) return 'AAJ（网页签发）'
  return '其他(' + k.slice(0, 6) + ')'
}

// 验票：结果回来就单独发一条通知。丢了也不影响主通知。
function probeLogin(cookie) {
  let fired = false
  const report = (line) => {
    if (fired) return
    fired = true
    try {
      $notification.post('京东 Cookie 验票结果', '', line)
    } catch (e) {}
  }
  try {
    if (typeof setTimeout === 'function') {
      setTimeout(() => report('⏱ 8 秒没响应，测不了（不代表票有问题）'), 8000)
    }
  } catch (e) {}
  try {
    const headers = {
      Accept: '*/*',
      'Accept-Language': 'zh-cn',
      'User-Agent': PROBE_UA,
      Referer: PROBE_REFERER,
      Cookie: cookie,
    }
    headers[PROBE_HEADER] = '1'
    $httpClient.get(
      { url: PROBE_URL, headers: headers, timeout: 8000 },
      function (error, response, data) {
        if (error) return report('⚠️ 探测请求失败：' + String(error).slice(0, 40))
        const text = String(data || '')
        const m = text.match(/"retcode"\s*:\s*"?(-?\d+)/)
        const rc = m ? m[1] : ''
        const status = response && response.status ? response.status : ''
        if (!rc) {
          return report(
            '⚠️ 没拿到 retcode（HTTP' + status + '）：' + text.slice(0, 60).replace(/\s+/g, ' '),
          )
        }
        try {
          $persistentStore.write(new Date().toISOString() + ' ' + rc, KEY_LAST_PROBE)
        } catch (e) {}
        if (rc === '0') return report('✅ retcode=0：这串票现在能登录，问题在「送礼」不在「票」')
        if (rc === '1001') return report('❌ retcode=1001：服务器明确不认这串票，请去京东 App 退出重新登录')
        report('⚠️ retcode=' + rc + '：' + text.slice(0, 60).replace(/\s+/g, ' '))
      },
    )
  } catch (e) {
    report('⚠️ 探测没发出去：' + String(e).slice(0, 40))
  }
}

if (typeof $request !== 'undefined' && $request.headers) {
  const hdrs = $request.headers
  const cookie = hdrs.Cookie || hdrs.cookie
  const url = $request.url || ''

  // 自己发的验票请求：原样放行，不重复处理
  if (hdrs[PROBE_HEADER] || hdrs[PROBE_HEADER.toLowerCase()]) {
    $done({})
  } else if (cookie && cookie.length > 20 && hasLogin(cookie)) {
    const old = $persistentStore.read(KEY) || ''
    const newPk = field(cookie, 'pt_key')
    const oldPk = field(old, 'pt_key')
    const newRank = sourceRank(url)
    const oldRank = old ? sourceRank($persistentStore.read(KEY_SOURCE) || '') : 0

    // 新鲜 pt_key 优先；同票则来源更「登录态」的覆盖
    const shouldSave = !old || (newPk && newPk !== oldPk) || newRank > oldRank
    let wrote = false
    if (shouldSave && old !== cookie) {
      $persistentStore.write(cookie, KEY)
      $persistentStore.write(url, KEY_SOURCE)
      wrote = true
      // 双保险：BoxJs 的 /query/data 底层读的就是上面那行，一般够了；
      // 个别 BoxJs/插件配置下两处不在同一空间，再用官方写接口存一次。
      // 失败无所谓，不影响主流程。
      try {
        $httpClient.post(
          {
            url: 'http://boxjs.com/api/saveData',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ key: KEY, val: cookie }),
          },
          function () {},
        )
      } catch (e) {}
    }

    // ---------- 主通知：同步发，绝不等网络 ----------
    // 20 秒节流，避免京东 App 一个页面打几十个请求刷屏。
    const now = Date.now()
    const last = parseInt($persistentStore.read(KEY_LAST_TIP) || '0', 10)
    if (now - last > 20000) {
      $persistentStore.write(String(now), KEY_LAST_TIP)
      let pin = field(cookie, 'pt_pin') || field(cookie, 'pin') || ''
      try {
        pin = decodeURIComponent(pin)
      } catch (e) {}
      const fields = ['pt_key', 'pt_pin', 'pin', 'thor', 'wskey']
        .filter((f) => field(cookie, f))
        .join(', ')
      const status = !old
        ? '首次抓取，已写入'
        : !wrote
          ? '已有更新的一票，本次未覆盖'
          : '已写入（新票/更可信来源）'
      const body =
        '来源：' + sourceName(url) + '\n' +
        '账号：' + (pin || '未知') + '\n' +
        'pt_key：' + ptKeyKind(cookie) + '，' + (newPk ? newPk.length : 0) + ' 字符\n' +
        '字段：' + fields + '\n' +
        '状态：' + status + '\n' +
        '（正在验票，结果稍后单独通知）'
      $notification.post('京东 Cookie 已抓取', '', body)

      // ---------- 验票通知：第二条，异步，丢了也不影响上面那条 ----------
      // 验「实际存下来的那串」：写了就用新的，没写说明旧的更好，验旧的。
      probeLogin(wrote || !old ? cookie : old)
    }
  }
}
$done({})
