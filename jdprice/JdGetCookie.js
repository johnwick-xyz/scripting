// Loon 抓京东 Cookie（配合 Scripting 的京东价格监控、京东京豆小组件用）
// 拦截京东 App 的请求，把请求头里的 Cookie 存到 $persistentStore / BoxJs，
// 小组件从这里读 Cookie，不用在小组件里手动填。
//
// 【重要】改完这个文件要传到 GitHub 覆盖 raw 地址那份，Loon 才会用到新代码。
//
// 拦哪些地址（见 Jd.lpx）：查价 p.3.cn / item.m.jd.com，
//   以及京东 App 登录态接口 api.m.jd.com / me-api.jd.com / bean.m.jd.com / wq.jd.com。
//
// —— 2026-12-10 诊断增强 ——
// 关键疑问：Loon 明明报「抓取成功」，小组件用这串打 me-api 却一直 1001。
// 已知事实：青龙面板只用 pt_key=app_open…; pt_pin=… 两个字段（没有 thor/wskey）
// 就能让 me-api 返回 0 —— 所以「缺 thor/wskey」不是 1001 的原因。
// 差别只可能在 pt_key 本身：是不是有效票据、是不是 p.3.cn 的游客态串。
// 因此通知里直接写出：来源域名 / 账号 / pt_key 前缀和长度 / 有哪些登录字段 / 是否覆盖，
// 一眼就能看出抓到的到底是什么串，不用再猜。
//
// 保存策略（简单、以「新鲜 pt_key 优先」为准，不再用 thor/wskey 当门槛）：
//  - 没存过 → 存
//  - pt_key 变了（重新登录/换了新票）→ 存，最新的优先
//  - pt_key 一样、但这次来自更「登录态」的域名（api/me/bean/wq）→ 存（补全字段）
//  - 其余情况不覆盖，但仍弹通知说「已确认」

const KEY = 'jd_cookie'
const KEY_BOXJS = '@JD.cookie'
const KEY_LAST_TIP = 'jd_cookie_last_tip'
const KEY_SOURCE = 'jd_cookie_source'

function field(cookie, name) {
  const m = cookie.match(new RegExp('(?:^|;\\s*)' + name + '=([^;]+)'))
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
  const m = url.match(/https?:\/\/([^\/]+)/)
  return m ? m[1] : '未知'
}

// pt_key 前缀决定签发端：app_open = App 登录（青龙验证可用）；AAJ = 网页版
function ptKeyKind(cookie) {
  const k = field(cookie, 'pt_key')
  if (!k) return '无 pt_key'
  if (/^app_open/.test(k)) return 'app_open（App签发）'
  if (/^AAJ/.test(k)) return 'AAJ（网页签发）'
  return '其他(' + k.slice(0, 6) + ')'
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
    const shouldSave =
      !old ||
      (newPk && newPk !== oldPk) ||
      (newRank > oldRank)
    if (shouldSave && old !== cookie) {
      $persistentStore.write(cookie, KEY)
      $persistentStore.write(cookie, KEY_BOXJS)
      // 记住这次的来源，供下次比较
      $persistentStore.write(url, KEY_SOURCE)
    }

    // 每次抓到都反馈（20 秒节流）；通知里写清诊断信息
    const now = Date.now()
    const last = parseInt($persistentStore.read(KEY_LAST_TIP) || '0', 10)
    if (now - last > 20000) {
      $persistentStore.write(String(now), KEY_LAST_TIP)
      let pin = field(cookie, 'pt_pin') || field(cookie, 'pin') || ''
      try { pin = decodeURIComponent(pin) } catch (e) {}
      const fields = ['pt_key', 'pt_pin', 'pin', 'thor', 'wskey']
        .filter((f) => field(cookie, f)).join(', ')
      const status = !old ? '首次抓取，已写入'
        : !shouldSave ? '已有更新的一票，本次未覆盖'
          : old !== cookie ? '已写入（新票/更可信来源）' : '已确认（未变动）'
      const tip =
        '来源：' + sourceName(url) + '\n' +
        '账号：' + (pin || '未知') + '\n' +
        'pt_key：' + ptKeyKind(cookie) + '，' + (newPk ? newPk.length : 0) + ' 字符\n' +
        '字段：' + fields + '\n' +
        '状态：' + status
      $notification.post('京东 Cookie 已抓取', '', tip)
    }
  }
}
$done({})
