// Loon 抓京东 Cookie（配合 Scripting 的京东价格监控、京东京豆小组件用）
// 拦截京东 App 的请求，把请求头里的 Cookie 存到 $persistentStore（BoxJs 的读接口
// 底层就是读这里，所以 key 用 jd_cookie 就能被小组件读到），不用在小组件里手动填。
//
// 【重要】改完这个文件要传到 GitHub 覆盖 raw 地址那份，Loon 才会用到新代码。
//
// 拦哪些地址（见 Jd.lpx）：查价 p.3.cn / item.m.jd.com，
//   以及京东 App 登录态接口 api.m.jd.com / me-api.jd.com / bean.m.jd.com / wq.jd.com。
//
// —— 2026-12-10 第二轮：把「验票」搬到 Loon 里做 ——
// 之前一直在两项猜测之间打转：
//   A) 票本身失效/被风控  B) 票是好的，但没送到小组件手里
// 两者在小组件里长得一模一样（都是 retcode=1001），所以光看小组件永远分不清。
// 现在抓到 Cookie 后，**在 Loon 里直接用这串票打一次 me-api**，把 retcode 写进通知：
//   retcode=0    → 票是好的，问题 100% 在「票没送到小组件」这条路上
//   retcode=1001 → 票确实不被认，去京东 App 退出重新登录，别再折腾插件了
// 这一步不依赖 Scripting、不依赖 BoxJs，直接把两种可能劈开。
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

// 验票接口：和小组件用的是同一个（isLogin=1 那版）。
// 请求头照抄青龙 jd_checkCookie 那套（Accept: */* + Accept-Language: zh-cn + 完整 Referer），
// 这是社区实测 app_open 票能过 me-api 的组合。
const PROBE_URL = 'https://me-api.jd.com/user_new/info/GetJDUserInfoUnion?isLogin=1'
const PROBE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148'
const PROBE_REFERER = 'https://home.m.jd.com/myJd/newhome.action?sceneval=2&ufc=&'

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

// 验票：用这串 Cookie 打一次 me-api，回 retcode。
// 8 秒没回就当测不了，绝不因为探测失败而不弹通知。
function probeLogin(cookie, cb) {
  let done = false
  const finish = (line) => {
    if (done) return
    done = true
    cb(line)
  }
  try {
    if (typeof setTimeout === 'function') {
      setTimeout(() => finish('验证：⏱ 超时（8 秒没响应，不代表票有问题）'), 8000)
    }
  } catch (e) {}
  try {
    $httpClient.get(
      {
        url: PROBE_URL,
        headers: {
          Accept: '*/*',
          'Accept-Language': 'zh-cn',
          'User-Agent': PROBE_UA,
          Referer: PROBE_REFERER,
          Cookie: cookie,
        },
      },
      function (error, response, data) {
        if (error) return finish('验证：⚠️ 请求失败（' + String(error).slice(0, 40) + '）')
        const text = String(data || '')
        const m = text.match(/"retcode"\s*:\s*"?(-?\d+)/)
        const rc = m ? m[1] : ''
        const status = response && response.status ? response.status : ''
        if (!rc) {
          // 回的不是 JSON（多半是 403/风控页），把状态码和开头一点正文带出来
          return finish('验证：⚠️ 没拿到 retcode（HTTP' + status + '，返回 ' + text.slice(0, 40).replace(/\s+/g, ' ') + '）')
        }
        let line
        if (rc === '0') line = '验证：✅ 这串票现在能登录（retcode=0）'
        else if (rc === '1001') line = '验证：❌ 服务器明确说未登录（1001），这串票已失效，请去京东 App 退出重登'
        else line = '验证：⚠️ retcode=' + rc
        // 顺手记一下，方便以后对比
        $persistentStore.write(new Date().toISOString() + ' ' + rc, KEY_LAST_PROBE)
        finish(line)
      },
    )
  } catch (e) {
    finish('验证：⚠️ 探测没发出去（' + String(e).slice(0, 40) + '）')
  }
}

if (typeof $request !== 'undefined' && $request.headers) {
  const cookie = $request.headers.Cookie || $request.headers.cookie
  const url = $request.url || ''

  if (cookie && cookie.length > 20 && hasLogin(cookie)) {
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
      // 双保险：BoxJs 的 /query/data 底层读的就是上面那行写入的 key，
      // 一般够了；但个别 BoxJs/插件配置下两处不在同一空间，这里再显式存一次。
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

    // 每次抓到都反馈（20 秒节流）；通知里写清诊断信息 + 验票结果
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
      const head =
        '来源：' + sourceName(url) + '\n' +
        '账号：' + (pin || '未知') + '\n' +
        'pt_key：' + ptKeyKind(cookie) + '，' + (newPk ? newPk.length : 0) + ' 字符\n' +
        '字段：' + fields + '\n' +
        '状态：' + status
      // 验票用「实际存下来的那串」：写了就用新的，没写说明旧的更好，验旧的
      const probeTarget = wrote || !old ? cookie : old
      probeLogin(probeTarget, function (line) {
        $notification.post('京东 Cookie 已抓取', '', head + '\n' + line)
      })
    }
  }
}
$done({})
