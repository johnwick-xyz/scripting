// Loon 抓京东 Cookie（配合 Scripting 的京东价格监控、京东京豆小组件用）
// 拦截京东 App 的请求，把请求头里的 Cookie 存到 $persistentStore，
// 小组件会从 BoxJs 读这个 Cookie，不用在小组件里填账号密码。
//
// 【重要】这个文件必须传到 GitHub，覆盖 raw 地址指向的那份，
// Loon 插件才会用到新代码。只改本地文件不会生效！
//
// 拦哪些地址（见 Jd.lpx）：
//   p.3.cn / item.m.jd.com —— 查价的请求
//   bean.m.jd.com / me-api.jd.com / api.m.jd.com / wq.jd.com
//     —— 京东 App 里点「我的」→「京豆」时走的地址，都拦上。
//
// —— 2026-12-10 这次改了什么 ——
// 上一版犯了两个错，导致「在 App 里点京豆那一栏，一点提示都没有」：
//  1. 加了 `pt_key=` 作为硬门槛。但京东 App 原生请求的 Cookie 里
//     带的是 thor / wskey / pin，pt_key 是网页版登录态，
//     App 请求往往没有 —— 结果整个脚本被过滤掉，静默不执行。
//  2. 通知绑在「分数变高」上，抓到的串不比旧串完整就一声不吭。
//     用户在 App 里点京豆栏，要的就是一句「抓到了」的确认。
//
// 现在：
//  - 识别放宽：pt_key / pt_pin / pin / thor / wskey 有任意一个就算登录 Cookie
//  - 保存策略：带 thor / wskey 的（App 登录态）优先；
//    p.3.cn 那种又长又没登录字段的统计串不覆盖完整串
//  - 每次抓到都给一条通知（20 秒节流防刷屏），串没变也提示「已确认」
//    并在通知里写明这次抓到的串缺什么字段，方便判断京豆能不能用。

const KEY = 'jd_cookie'
const KEY_BOXJS = '@JD.cookie'
const KEY_LAST_TIP = 'jd_cookie_last_tip'

function field(cookie, name) {
  const m = cookie.match(new RegExp('(?:^|;\\s*)' + name + '=([^;]+)'))
  return m ? m[1] : ''
}

// 登录 Cookie 识别：任意一个登录态字段存在就算。
// 千万别用 pt_key 当硬门槛 —— App 的原生请求没有它。
function hasLogin(cookie) {
  return !!(
    field(cookie, 'pt_key') ||
    field(cookie, 'pt_pin') ||
    field(cookie, 'pin') ||
    field(cookie, 'thor') ||
    field(cookie, 'wskey')
  )
}

// 京豆接口（me-api）真正认的是 App 登录态 thor / wskey。
// p.3.cn 查价接口抓到的串统计字段一大堆（__jda/__jdv/shshshfpb…），
// 长度很长却没有 thor/wskey，让它覆盖完整串京豆就会回 1001 not login。
function isAppSession(cookie) {
  return !!(field(cookie, 'thor') || field(cookie, 'wskey'))
}

if (typeof $request !== 'undefined' && $request.headers) {
  const cookie = $request.headers.Cookie || $request.headers.cookie

  if (cookie && cookie.length > 20 && hasLogin(cookie)) {
    const old = $persistentStore.read(KEY) || ''
    const account = field(cookie, 'pt_pin') || field(cookie, 'pin') || ''
    const oldAccount = old ? (field(old, 'pt_pin') || field(old, 'pin')) : ''
    const newIsApp = isAppSession(cookie)
    const oldIsApp = old ? isAppSession(old) : false

    // 要不要覆盖：
    //  没存过 / 换号了 / 新串带 thor|wskey / 旧串本来就不是 App 登录态 → 存
    //  只有一种情况不存：旧串已是 App 登录态，新串却不带 thor/wskey
    //  （典型的就是 p.3.cn 的统计串，绝不能让它盖掉完整登录态）
    const shouldSave =
      !old ||
      account !== oldAccount ||
      newIsApp ||
      !oldIsApp
    if (shouldSave && old !== cookie) {
      $persistentStore.write(cookie, KEY)
      $persistentStore.write(cookie, KEY_BOXJS)
    }

    // 每次抓到登录 Cookie 都反馈一次，串没变也说「已确认」。
    // 20 秒节流，避免刷商品页时通知轰炸。
    const now = Date.now()
    const last = parseInt($persistentStore.read(KEY_LAST_TIP) || '0', 10)
    if (now - last > 20000) {
      $persistentStore.write(String(now), KEY_LAST_TIP)
      const lack = []
      if (!field(cookie, 'thor')) lack.push('thor')
      if (!field(cookie, 'wskey')) lack.push('wskey')
      let pin = account
      try { pin = decodeURIComponent(account) } catch (e) {}
      const status = !old
        ? '首次抓取，已写入'
        : !shouldSave
          ? '已有完整登录态，本次未覆盖'
          : old !== cookie
            ? '新 Cookie 已写入'
            : 'Cookie 已确认（未变动）'
      const tip =
        (pin ? '账号：' + pin + '\n' : '') +
        '状态：' + status + '\n' +
        (lack.length
          ? '缺 ' + lack.join('、') + '，京豆若失败请在 App 里多点几下京豆页'
          : '登录态完整，京豆小组件可以刷新了')
      $notification.post('京东 Cookie 已抓取', '', tip)
    }
  }
}
$done({})
