// Loon 抓京东 Cookie（配合 Scripting 的京东价格监控、京东京豆小组件用）
// 拦截京东 App 的请求，把请求头里的 Cookie 存到 $persistentStore。
// BoxJs 的读接口 /query/data/{key} 在 Loon 环境下底层就是 $persistentStore.read(key)，
// 所以小组件问 http://boxjs.com/query/data/jd_cookie 就能拿到这串。
//
// 【重要】改完要传到 GitHub 覆盖 raw 地址那份；Loon 对脚本有缓存，
// 插件里 script-path 后面加个 ?v=6 之类的时间戳，否则手机上还是旧代码。
//
// —— 2026-12-10 第四轮：修「永远不覆盖」的死锁 ——
// 用户实测：通知里连续三条都是「已有更新的一票，本次未覆盖」，来源分别是
// wq.jd.com / me-api.jd.com / mars.jd.com，pt_key 全是同一个 app_open（83 字符），
// 而小组件拿库存那串打 me-api 一直 1001。
//
// 原来判据是「pt_key 变了才覆盖」。可现实是：**京东这一版下发的 pt_key 一直是同一个**，
// 于是每次都判定「不用覆盖」——库存里那串哪怕残缺、哪怕少字段，也永远改不掉。
// 这就是「明明抓到了新票，服务器却一直不认」的真凶：救命的更新被自己的判据挡在门外。
//
// 现在放宽为「新的不比旧的差、且明显更完整（长 20 字符以上）就覆盖」：
//  - 来源一样或更可信（rank >= 旧的）
//  - 新串比旧串长 20 字符以上
// 两个条件同时满足才覆盖，所以 p.3.cn 那种「很长但缺登录态」的串（rank 只有 1）
// 依然进不来。
//
// —— 同时删掉了「验票探测」 ——
// 上一版想在脚本里打一次 me-api 验票，但 $done({}) 之后 Loon 会回收脚本上下文，
// 异步回调活不下来，那条通知一次都没弹出来过（用户截图里只有三条「已抓取」）。
// 而 App 里的「检查 Cookie」本来就在做同一件事，而且做得更好，所以那段是废代码，
// 连「正在验票，结果稍后通知」这句一起删掉，不留假承诺。

const KEY = 'jd_cookie'
const KEY_SOURCE = 'jd_cookie_source'
const KEY_LAST_TIP = 'jd_cookie_last_tip'
// App 真实请求特征：UA 里带 App 版本和设备 uuid，京东会拿它跟 Cookie 里的
// 设备指纹（__jda / whwswswws）对。对不上就判未登录 —— 见下面 capture 段的注释。
const KEY_UA = 'jd_app_ua'
const KEY_EID = 'jd_app_eid'

// 写一个 key：先写 Loon 的存储（BoxJs 读接口底层就是读这里），
// 再走一次 BoxJs 官方写接口做双保险，失败也不管。
function storeKey(k, v) {
  try {
    $persistentStore.write(v, k)
  } catch (e) {}
  try {
    $httpClient.post(
      {
        url: 'http://boxjs.com/api/saveData',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key: k, val: v }),
      },
      function () {},
    )
  } catch (e) {}
}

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

// 设备指纹类字段：me-api 判定「是不是同一个客户端」时会看这些。
// 抓到的串里没有它们，往往就是「票看着是新的、服务器却不认」的原因。
const DEVICE_FIELDS = ['__jda', '__jdv', 'shshshfpb', 'whwswswws', 'shshshfp', '__jdb']

if (typeof $request !== 'undefined' && $request.headers) {
  const hdrs = $request.headers
  const cookie = hdrs.Cookie || hdrs.cookie
  const url = $request.url || ''

  // ---------- 顺手记录 App 真实的请求特征 ----------
  // 为什么需要：同一串 Cookie，京东 App 自己在用（通知里「来源：me-api.jd.com」
  // 就是 App 发的请求），我们从 Scripting 发过去却一直 retcode=1001。
  // 串完整、设备字段齐全、请求头也确认送达了 —— 那差别只能出在「请求特征」上。
  // 最典型的是 UA：京东 App 的 UA 长这样
  //   jdapp;iPhone;13.2.0;15.0;network/wifi;...;uuid_xxx;...
  // 里面带 App 版本和设备 uuid，服务器会把它跟 Cookie 里的设备指纹对。
  // 我们之前一直用写死的 `jdapp;iPhone;10.1.2;...`，版本和设备都对不上。
  // 这里把真实的 UA（以及 x-api-eid-token）存下来，给小组件抄。
  const appUa = hdrs['User-Agent'] || hdrs['user-agent'] || ''
  if (appUa && /jdapp/i.test(appUa) && appUa !== ($persistentStore.read(KEY_UA) || '')) {
    storeKey(KEY_UA, appUa)
  }
  const eid = hdrs['x-api-eid-token'] || hdrs['X-Api-Eid-Token'] || ''
  if (eid && eid !== ($persistentStore.read(KEY_EID) || '')) {
    storeKey(KEY_EID, eid)
  }
  // 接口地址里带不带签名参数，决定「要不要 h5st」这个方向成不成立
  const hasH5st = /[?&]h5st=/.test(url)

  if (cookie && cookie.length > 20 && hasLogin(cookie)) {
    const old = $persistentStore.read(KEY) || ''
    const newPk = field(cookie, 'pt_key')
    const oldPk = field(old, 'pt_key')
    const newRank = sourceRank(url)
    const oldRank = old ? sourceRank($persistentStore.read(KEY_SOURCE) || '') : 0

    // 什么时候覆盖（按优先级）：
    //   1. 没存过
    //   2. pt_key 变了 —— 重新登录/换了新票，最新的一定是对的
    //   3. 来源更可信 —— 从商品页/查价接口升级到 App 业务接口
    //   4. 同票但明显更完整 —— 这是本轮补的，专门治「同一个 pt_key 永远写不进去」
    const pkChanged = !!(newPk && newPk !== oldPk)
    const rankBetter = newRank > oldRank
    const moreComplete = newRank >= oldRank && cookie.length > old.length + 20
    const shouldSave = !old || pkChanged || rankBetter || moreComplete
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

    // ---------- 通知：同步发，绝不等网络 ----------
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
      const dev = DEVICE_FIELDS.filter((f) => field(cookie, f))
      const status = !old
        ? '首次抓取，已写入'
        : !wrote
          ? '存着的那串更完整，本次未覆盖'
          : pkChanged
            ? '已写入（换了新票）'
            : rankBetter
              ? '已写入（来源更可信）'
              : '已写入（同票但本次更完整）'
      const body =
        '来源：' + sourceName(url) + '\n' +
        '账号：' + (pin || '未知') + '\n' +
        'pt_key：' + ptKeyKind(cookie) + '，' + (newPk ? newPk.length : 0) + ' 字符\n' +
        '字段：' + fields + '\n' +
        '长度：本次 ' + cookie.length + ' / 已存 ' + (old ? old.length : 0) + ' 字符\n' +
        '设备字段：' + (dev.length
          ? dev.join(', ')
          : newRank === 3
            ? '无（正常：App 调 me-api 只带 pt_key/pt_pin）'
            : '没有（⚠️ 缺 __jda 这类，可能不认）') + '\n' +
        'pt_key 指纹：' + (newPk ? newPk.slice(0, 10) + '…' + newPk.slice(-4) : '无') +
        '｜已存 ' + (oldPk ? oldPk.slice(0, 10) + '…' + oldPk.slice(-4) : '无') + '\n' +
        'App 特征：UA=' + (appUa ? appUa.split(';').slice(0, 3).join(';') : '无') +
        '｜eid=' + (eid ? '有' : '无') +
        '｜h5st=' + (hasH5st ? '有' : '无') + '\n' +
        '状态：' + status
      $notification.post('京东 Cookie 已抓取', '', body)
    }
  }
}
$done({})
