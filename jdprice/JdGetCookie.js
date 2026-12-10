// Loon 抓京东 Cookie（配合 Scripting 的京东价格监控、京东京豆小组件用）
// 拦截京东 App 的请求，把请求头里的 Cookie 存到 $persistentStore，
// 小组件会从 BoxJs 读这个 Cookie，不用在小组件里填账号密码。
// 用法：把这个文件传到 GitHub，拿到 raw 地址，填到
// Jd.lpx 的 script-path 里；Loon 里启用插件后，
// 打开京东 App 刷一次商品页，就会收到抓取成功的通知。
//
// 注意：通知只在 Cookie 变了的时候才弹一次，没变就不弹，
// 没提示不等于插件没工作。
//
// 拦哪些地址（见 Jd.lpx）：
//   p.3.cn / item.m.jd.com —— 查价的请求（原来就有的）
//   bean.m.jd.com —— 京豆明细页（京豆明细接口只认这个域发过去的 Cookie）
//   me-api.jd.com —— 京豆总数接口
//   api.m.jd.com/client.action —— 京东 App 的主接口，
//     京豆明细页新版可能走这里而不是 bean.m.jd.com，
//     所以也拦上，App 里随便刷刷就能抓到。
//
// **2026-12-09 修了一个把京豆小组件弄坏的 bug**：
// 旧版判「要不要覆盖」的条件里有 `cookie.length > old.length`（新的更长就存）。
// 但 **p.3.cn（查价接口）的 Cookie 统计字段特别多**（__jda / __jdv / shshshfpb /
// shshshs / __jdb / __jdc …），长度反而更长，**却不带登录态字段 thor / wskey**。
// 于是打开一次 App 刷个商品页，残缺的 p.3.cn Cookie 就把完整的盖掉了 ——
// 京豆接口（me-api）立刻回 `retcode=1001 not login`，和「Cookie 过期了」一模一样。
// 用户当时的症状是「初版能用，改了很多版本后就不行了」，实际就是这个覆盖逻辑干的。
//
// 现在改成按**登录态完整度**判断，不再看长度：
// 缺 thor / wskey 的串一律不覆盖已有的完整串。

const KEY = 'jd_cookie'
const KEY_BOXJS = '@JD.cookie'

function ptKey(cookie) {
  const m = cookie.match(/(?:^|;\s*)pt_key=([^;]+)/)
  return m ? m[1] : ''
}

// 登录态完整度：thor / wskey 是京东登录态真正认的字段，pt_key/pt_pin 只是基础。
// 缺了 thor/wskey，me-api 会回 1001 not login —— 看起来像过期，其实是串不完整。
function completeness(cookie) {
  let score = 0
  if (/(?:^|;\s*)pt_key=[^;]+/.test(cookie)) score += 2
  if (/(?:^|;\s*)(?:pt_pin|pin)=[^;]+/.test(cookie)) score += 1
  if (/(?:^|;\s*)thor=[^;]+/.test(cookie)) score += 3
  if (/(?:^|;\s*)wskey=[^;]+/.test(cookie)) score += 3
  return score
}

if (typeof $request !== 'undefined' && $request.headers) {
  const cookie = $request.headers.Cookie || $request.headers.cookie
  // 京东登录后的 Cookie 里一般有 pin= 或 thor=，只存这种，
  // 避免把没登录的空 Cookie 存进去
  if (
    cookie &&
    cookie.length > 20 &&
    (cookie.indexOf('pin=') > -1 || cookie.indexOf('thor=') > -1)
  ) {
    const old = $persistentStore.read(KEY) || ''
    const newScore = completeness(cookie)
    const oldScore = old ? completeness(old) : -1
    // 别拿不完整的 Cookie 把好的盖掉（这是 2026-12-09 修的核心）：
    //   没存过 → 存；
    //   换号/重新登录了（pt_key 变了）→ 存；
    //   新的登录态字段更全（分数更高）→ 存。
    // **不再看长度** —— p.3.cn 的 Cookie 更长但缺 thor/wskey，
    // 按长度判会把完整的盖掉，京豆接口就再也拉不到了。
    const shouldSave =
      !old ||
      ptKey(cookie) !== ptKey(old) ||
      newScore > oldScore
    if (shouldSave && old !== cookie) {
      $persistentStore.write(cookie, KEY)
      $persistentStore.write(cookie, KEY_BOXJS)
      // 抓到的串缺登录态字段时提醒一下：这种串京豆接口不认，
      // 但用户可能以为「抓到了就好了」，白等一整天。
      const lack = []
      if (!/(?:^|;\s*)thor=[^;]+/.test(cookie)) lack.push('thor')
      if (!/(?:^|;\s*)wskey=[^;]+/.test(cookie)) lack.push('wskey')
      const tip = lack.length
        ? '（缺 ' + lack.join('、') + '，京豆接口可能不认：进「我的」点京豆那一栏重抓）'
        : '小组件下次刷新就能用了'
      $notification.post('京东 Cookie 已抓取', '', tip)
    }
  }
}
$done({})
