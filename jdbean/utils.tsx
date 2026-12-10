import { FileManager, Notification, Path, Script, Storage, Widget, fetch } from 'scripting'

export const vmin = (num: number) => {
  const { width, height } = Widget.displaySize
  return (num * Math.min(width, height)) / 100
}

export const rpt = (n: number) => vmin((n * 100) / 155)

// 默认更新时间点：9:00、15:00、21:00
export const DEFAULT_SLOTS = [9, 15, 21]

// 解析用户填的更新时间点："9,15,21"、"9:00,15:00"、"9，15，21" 都行，
// 只取整点小时（分钟忽略），0–23，去重排序；填错、填空就回默认。
export function parseSlots(raw: any): number[] {
  let parts: string[] = []
  if (Array.isArray(raw)) parts = raw.map((x) => String(x))
  else if (typeof raw === 'string') parts = raw.split(/[,，、；;\s]+/)
  else if (typeof raw === 'number') parts = [String(raw)]
  const out: number[] = []
  for (const p of parts) {
    const s = p.trim()
    if (!s) continue
    const h = parseInt(s.split(':')[0], 10)
    if (!isNaN(h) && h >= 0 && h <= 23 && out.indexOf(h) === -1) out.push(h)
  }
  out.sort((a, b) => a - b)
  return out.length ? out : DEFAULT_SLOTS.slice()
}

// 显示用："9:00、15:00、21:00"
export function slotsLabel(slots: number[]): string {
  return slots.map((h) => `${h}:00`).join('、')
}

// ---- 京东 Cookie 过期检查 + 通知（京豆和价格两个小组件共用） ----

// 判断是不是 Cookie 过期（不是网络问题）：
//  - 没拿到 Cookie
//  - 用户信息接口 retcode 不是 0（报错里带“Cookie 可能过期了”）
//  - 明细接口返回了非 0 的 code（如 code=3），服务器明确拒绝了。
// “请求失败”（超时/断网）、“第1页0条”（没明细）不算过期。
export function isCookieExpired(errMsg: string, detailError: string): boolean {
  const m = `${errMsg || ''} ${detailError || ''}`
  if (/还没拿到 Cookie/.test(m)) return true
  if (/Cookie 可能过期/.test(m)) return true
  if (/code=[1-9]/.test(m)) return true
  // 补丁八曾把「APP 态的 Cookie」算作过期（好让 fetchBeanAuto 别再试别的候选）。
  // 补丁九纠正：APP 态不是失效，只是要走带 sceneval=2 的 APP 场景接口，
  // 所以**不能**在这里拦——拦了就把唯一能走通的那条路也堵死了。
  return false
}

// Cookie 过期只通知一次：存在共享域，两边（App 和小组件）共用，
// 通知过就不再重复发；Cookie 修好、拉取成功后再清掉标记，
// 下次再过期才会再发。
const COOKIE_EXPIRED_KEY = 'jd_cookie_expired_notified'
export async function notifyCookieExpired(): Promise<void> {
  try {
    const v: any = Storage.get(COOKIE_EXPIRED_KEY, { shared: true })
    if (v) return
  } catch (e) {}
  try {
    await Notification.schedule({
      title: '京东 Cookie 过期了',
      body: '京豆小组件拉不到数据了，Cookie 可能过期了。打开 Loon 重新抓一次 Cookie 就好。',
      threadIdentifier: 'jd_cookie',
      trigger: { timeInterval: 1, repeats: false } as any,
    })
  } catch (e) {}
  try {
    Storage.set(COOKIE_EXPIRED_KEY, Date.now(), { shared: true })
  } catch (e) {}
}

export function clearCookieExpiredFlag(): void {
  try {
    Storage.set(COOKIE_EXPIRED_KEY, 0, { shared: true })
  } catch (e) {}
}

// ---- Cookie 读取 / 指纹 / 回写 ----
//
// 这里以前有个真问题：小组件读 Cookie 的顺序是「共享域 → preference.json →
// BoxJs」，共享域里存的永远是上一次用过的那串。Cookie 过期后用户在 Loon
// 里重新抓了一串（BoxJs 里已经是新的），小组件到点还是先拿共享域里那串旧的
// 去请求，一直失败、一直显示缓存——表现就是「重新抓了 Cookie，到点还是不更新」。
// 现在共享域/preference 里的只当「本地候选」，一旦它被判为过期，就去 BoxJs
// 拿新抓的再试一次，成功就把新的写回共享域（价格那个 App 下次也直接能用）。

// 京东登录态的核心是 pt_key，换号 / 重新登录它一定变。
// 拿不到 pt_key 时退回「长度 + 首尾片段」，也足够区分是不是同一串。
export function cookieSig(cookie: string): string {
  const s = normalizeCookie(cookie)
  if (!s) return ''
  const m = s.match(/(?:^|;\s*)pt_key=([^;]+)/)
  const key = m ? m[1] : s
  return `${key.length}:${key.slice(0, 10)}:${key.slice(-6)}`
}

// ---- Cookie 整理 ----
//
// 2026-12-09 遇到的真实情况：用户粘进来的「Cookie」有 2881 字符，
// 京东回 `retcode=1001 not login`。正常京东登录 Cookie 也就三四百字符，
// 这么长基本是从别处整段复制带进来的：`Cookie:` 前缀、换行、首尾引号、
// JSON 转义（\" \\n）、甚至同一段里两个 pt_key 拼在一起。
// 这些杂质会让请求头变形，服务器解析不到有效的 pt_key，就当成没登录。
//
// 这里做的是「洗」而不是「猜」：只做格式上的归一，绝不改动 pt_key 的值。
//   · 去掉 Cookie: 前缀、包裹的引号、反斜杠转义
//   · 换行 / 制表符 → 分隔符（一整段多行文本本来就是这么断的）
//   · 只有空格没有分号时（`a=1 b=2`），在 ` xxx=` 前面再断一刀
//   · 等号两边空格去掉，空段丢掉
//   · 同名 key 只留最后一个（浏览器/App 里重复的通常是新值在后面）
//
// 空值（`key=`）直接丢掉：京东的 Cookie 里 `key=` 这种空串是有的，
// 留着不会更有用，反而让长度虚高。
export function normalizeCookie(raw: string): string {
  let s = String(raw || '').trim()
  if (!s) return ''
  s = s.replace(/^\s*cookie\s*:\s*/i, '')
  s = s.replace(/^["'`]+|["'`]+$/g, '')
  s = s.replace(/\\r|\\n|\\t/g, '; ')
  s = s.replace(/[\r\n\t]+/g, '; ')
  s = s.replace(/\\"/g, '"').replace(/\\\\/g, '\\')
  const map = new Map<string, string>()
  const take = (part: string) => {
    // 一段里可能挤着好几个 key（粘贴时把 ";" 弄丢了，只剩空格）
    for (const piece of part.split(/\s+(?=[A-Za-z_$][\w.$\-]*\s*=)/)) {
      const p = piece.trim()
      if (!p) continue
      const i = p.indexOf('=')
      if (i <= 0) continue
      const k = p.slice(0, i).trim()
      const v = p.slice(i + 1).trim()
      if (!k || !v) continue
      // 只在 key 不像 cookie 名（含空格/引号）时放弃，别把 pt_key 洗坏
      if (/[\s;"]/.test(k)) continue
      map.set(k, v)
    }
  }
  for (const part of s.split(';')) take(part)
  return Array.from(map.entries())
    .map(([k, v]) => `${k}=${v}`)
    .join('; ')
}

// 精简版：只留京豆接口真正认的字段。
//
// 为什么需要：京东全量 Cookie（带 __jda、shshshfpb、__jdv…）两三千字符是正常的，
// 但一旦里面混了两个不同的 pt_key（旧的和新的一起复制进来），服务器取哪个不好说，
// 取到旧的就回 retcode=1001 not login——看起来完全像「Cookie 过期了」。
// 归一的时候已经按 key 去重（留最后一个），这里再退一步：只发 pt_key / pt_pin，
// 让服务器没有第二个 pt_key 可选。只有在整串被拒之后才试，正常情况不多花一次请求。
export function slimCookie(raw: string): string {
  const c = normalizeCookie(raw)
  if (!c) return ''
  const pick = (k: string) => {
    const m = c.match(new RegExp('(?:^|; )' + k + '=([^;]*)'))
    return m ? m[1] : ''
  }
  const key = pick('pt_key')
  const pin = pick('pt_pin')
  if (!key || !pin) return ''
  // **补丁十**：必须保留 thor / wskey。
  // 旧版只留 pt_key/pt_pin（外加 wskey），把 **thor 删掉了** ——
  // 而 thor 恰恰是京东登录态真正认的字段之一，删了它精简版必然 1001，
  // 等于白打一次请求。精简的目的是「去掉两个 pt_key 的干扰」，
  // 不是「删掉登录态」，所以登录态字段一个都不能少。
  const parts = [`pt_key=${key}`, `pt_pin=${pin}`]
  const thor = pick('thor')
  if (thor) parts.push(`thor=${thor}`)
  const wskey = pick('wskey')
  if (wskey) parts.push(`wskey=${wskey}`)
  const pin2 = pick('pin')
  if (pin2 && pin2 !== pin) parts.push(`pin=${pin2}`)
  return parts.join('; ')
}

// 一眼看清这串 Cookie 到底是什么：整理前后多长、有没有 pt_key/pt_pin、
// 有几个重复字段、重复的是同值还是不同值。App 的自检和 probeCookie 都用它输出。
//
// 「两个不同的 pt_key」很关键：这说明粘进来的其实是两串 Cookie 拼在一起
// （常见于「旧的 + 新的」一起复制），洗的时候只能留一个，留错了就还是没登录。
function countKey(raw: string, key: string): { n: number; distinct: number } {
  const needle = key + '='
  const vals = new Set<string>()
  let n = 0
  let i = raw.indexOf(needle)
  while (i !== -1) {
    const prev = i > 0 ? raw[i - 1] : ''
    // 前面不能还是字段名字符，否则匹配到的是 xxxpt_key=
    if (!prev || !/[A-Za-z0-9_.\-]/.test(prev)) {
      n++
      let v = ''
      let j = i + needle.length
      while (j < raw.length && !/[;\s"&]/.test(raw[j])) {
        v += raw[j]
        j++
      }
      vals.add(v)
    }
    i = raw.indexOf(needle, i + needle.length)
  }
  return { n, distinct: vals.size }
}

// 判断这串 Cookie 是「APP 态」还是「网页态」。
//
// **2026-12-09 补丁九纠正**：补丁八在这里下的结论（「APP 态 pt_key 网页版接口不认，
// 重抓一百遍也没用」）是**错的**——青龙那一整套京东脚本的 Cookie 全是 APP 抓的，
// 调的就是同一个 me-api 接口；实测 APP 态 CK 平均存活 67.2 小时，比网页态的 18.3 小时还耐用。
// 真正的问题在**请求参数**：我们只带了 `?isLogin=1`，没带 `sceneval=2`（APP 场景标记）。
//
// 所以这个函数现在的用途**不是判死刑**，而是**决定先试哪个端点**：
//   APP 态 → 先试带 sceneval=2 的 APP 场景 URL，再退回普通 URL；
//   网页态 → 先试普通 URL，再试 APP 场景 URL。
// 两种都试过还不行，才轮到「Cookie 可能真失效了」的结论。
export type CookieFlavor = 'app' | 'web' | 'unknown'
export function cookieFlavor(raw: string): { kind: CookieFlavor; why: string } {
  const ck = normalizeCookie(String(raw || ''))
  if (!ck) return { kind: 'unknown', why: '' }
  const key = (ck.match(/(?:^|;\s*)pt_key=([^;]*)/) || [])[1] || ''
  if (!key) return { kind: 'unknown', why: '没有 pt_key' }
  const hasWskey = /(?:^|;\s*)wskey=/.test(ck)
  // app_open 前缀是 APP 抓包最典型的特征
  if (/^app_open/i.test(key)) {
    return { kind: 'app', why: 'pt_key 以 app_open 开头（APP 态）' }
  }
  // wskey 只在京东 APP 里登录才会产生，网页版永远没有
  if (hasWskey) return { kind: 'app', why: '带 wskey（只有京东 APP 登录才会产生）' }
  // 网页版 pt_key 一律是 AAJ 开头
  if (/^AAJ/i.test(key)) return { kind: 'web', why: 'pt_key 以 AAJ 开头（网页态）' }
  return { kind: 'unknown', why: `pt_key 开头是 ${key.slice(0, 8)}…（既不是 app_open 也不是 AAJ）` }
}

// 按 Cookie 形态排出「先试哪个端点」。
// APP 态优先走带 sceneval=2 的 APP 场景 URL（青龙脚本验证过的写法），网页态反过来。
// 两个都会试到，所以猜错形态也不会漏——只是多花一次请求。
export function infoUrlOrder(raw: string): { url: string; label: string }[] {
  const fl = cookieFlavor(raw)
  const web = { url: INFO_URL, label: 'me-api' }
  const app = { url: INFO_URL_APP, label: 'me-api(APP场景)' }
  const app2 = { url: INFO_URL_APP2, label: 'me-api(APP场景2)' }
  return fl.kind === 'app' ? [app, app2, web] : [web, app, app2]
}

export function cookieInfo(raw: string): string {
  const before = String(raw || '').trim()
  const after = normalizeCookie(before)
  if (!before) return '没有'
  const k = countKey(before, 'pt_key')
  const p = countKey(before, 'pt_pin')
  const pick = (s: string, key: string) => {
    const m = s.match(new RegExp('(?:^|; )' + key + '=([^;]*)'))
    return m ? m[1] : ''
  }
  const keyVal = pick(after, 'pt_key')
  const pinVal = pick(after, 'pt_pin')
  const flags: string[] = []
  if (!keyVal) flags.push('缺 pt_key')
  if (!pinVal) flags.push('缺 pt_pin')
  if (k.n > 1) flags.push(`pt_key 有 ${k.n} 个${k.distinct > 1 ? '不同值（只能用最后一个）' : ''}`)
  if (p.n > 1) flags.push(`pt_pin 有 ${p.n} 个${p.distinct > 1 ? '不同值' : ''}`)
  // pt_key 正常七八十字符（实测样例 75 字符）。太短基本是复制时被截断；
  // 带 % 说明被 URL 编码过——这两种都会被京东判成没登录，但改法完全不同（重抓 vs 解码）。
  if (keyVal && keyVal.length < 60) flags.push('pt_key 偏短（可能没复制全）')
  if (/%[0-9A-Fa-f]{2}/.test(keyVal)) flags.push('pt_key 含 %（可能被 URL 编码）')
  if (/%[0-9A-Fa-f]{2}/.test(pinVal)) flags.push('pt_pin 含 %（可能被 URL 编码）')
  if (/[\r\n]/.test(before)) flags.push('含换行')
  if (/^\s*cookie\s*:/i.test(before)) flags.push('含 Cookie: 前缀')
  if (/\\["nr]/.test(before)) flags.push('含转义字符')
  const size = before.length === after.length ? `${after.length} 字符` : `${before.length}→${after.length} 字符（已整理）`
  const parts = [size]
  // 报出 pt_key 的实际长度：用户对着 Loon 里那串看一眼就知道有没有少
  if (keyVal) parts.push(`pt_key ${keyVal.length} 字符`)
  // pt_pin 就是账号名。把它摆出来，用户能立刻确认「这串到底是不是我的号」——
  // 抓错账号 / 抓到别人分享的那串，是「换了新 Cookie 还是 1001」的常见原因。
  if (pinVal) parts.push(`pt_pin=${pinVal}`)
  // APP 态 / 网页态：只用来决定先试哪个端点（见补丁九），不是「不能用」的判据
  const fl = cookieFlavor(before)
  if (fl.kind === 'app') parts.push('APP态 Cookie（先试 APP 场景接口）')
  else if (fl.kind === 'web') parts.push('网页态 Cookie')
  else if (fl.why) parts.push(fl.why)
  // 登录票诊断：看 pt_key 前缀判断是不是有效票（见函数注释，2026-12-10 纠正）
  parts.push(cookieCompletenessNote(before))
  if (flags.length) parts.push(flags.join('、'))
  return parts.join('，')
}

// 请求头自检：找一个会原样回显请求头的服务，看我们塞进去的 Cookie 有没有真的发出去。
//
// 为什么需要：iOS 的 URLSession 在 httpShouldSetCookies 为真时，会用 cookie 存储里的
// Cookie **覆盖**手动设置的 Cookie 头（京东那边一旦回过 Set-Cookie，存储里就有了东西）。
// 这要是真的，那我们传什么 Cookie 都没用，京东永远回 not login——
// 这种情况必须先排除，否则再怎么重抓都是白费劲。
export async function echoHeader(ck: string, timeoutMs = 6000): Promise<string> {
  const urls = ['https://httpbin.org/get', 'https://postman-echo.com/get']
  for (const u of urls) {
    try {
      const res = await fetchWithTimeout(
        u,
        { method: 'GET', headers: { Cookie: ck, 'X-Probe': 'jdbean' } },
        timeoutMs,
      )
      const text = await res.text()
      const j = JSON.parse(text)
      const raw = JSON.stringify((j && (j.headers || j)) || {})
      const m = raw.match(/"cookie"\s*:\s*"([^"]*)"/i)
      if (m) return `已送达（对方收到 ${m[1].length} 字符，我们发的是 ${ck.length} 字符）`
      return `没送达：对方回显的请求头里没有 Cookie（${raw.slice(0, 60)}）`
    } catch (e) {
      // 这个服务连不上就试下一个
    }
  }
  return '测不了（回显服务连不上，不影响其它结论）'
}

// 本地能拿到的 Cookie（都不走网络，小组件里最快）：
// 1) Storage 共享域（价格 App / 本 App 写进去的）
// 2) 本项目的 preference.json
//
// 共享域里那串顺手做一次「自愈」：早先版本是原样落盘的，可能带着换行/引号/
// 两个 pt_key。读的时候洗一遍就已经能用了，但把洗干净的写回去更好——
// 不然 App 的自检、小组件的诊断里永远显示 2881 字符，看着还是像没修好。
export function getStoredCookie(): string {
  try {
    const v: any = Storage.get('jd_cookie', { shared: true })
    if (typeof v === 'string' && v.trim()) {
      const clean = normalizeCookie(v)
      if (clean && clean !== v.trim()) {
        try {
          Storage.set('jd_cookie', clean, { shared: true })
        } catch (e) {}
      }
      return clean
    }
  } catch (e) {}
  try {
    const root = Path.join(FileManager.appGroupDocumentsDirectory, Script.name)
    const prefPath = Path.join(root, 'preference.json')
    if (FileManager.existsSync(prefPath)) {
      const pref = JSON.parse(FileManager.readAsStringSync(prefPath) || '{}')
      if (pref.cookie) return normalizeCookie(String(pref.cookie))
    }
  } catch (e) {}
  return ''
}

// ---- Cookie 完整度 ----
//
// **2026-12-09 补丁十：这是「初版能通、现在不通」的真正原因。**
//
// 用户确认：初版（上个月中）是能正常拉京豆的，而且 Cookie 一直是 APP 抓的、没换过来源。
// 也就是说「APP 态 Cookie 不能用」「少了 sceneval=2」这些推断**全都不成立**——
// 初版和现在用的是**同一个 URL、同一套 headers**（`?isLogin=1` + H5 UA + Cookie）。
//
// 真凶是 Loon 抓取插件 `JdGetCookie.js` 的覆盖逻辑：它拦了 5 个域名
// （p.3.cn / item.m.jd.com / bean.m.jd.com / me-api.jd.com / api.m.jd.com），
// 存不存的判据是「pt_key 变了 / 新的更长 / 新的有 thor 而旧的没有」。
// 而用户实际抓到的是 **p.3.cn（查价接口）** —— 那个域的 Cookie 统计字段特别多
// （__jda / __jdv / shshshfpb / shshshs / __jdb …），**长度反而更长，但缺登录态字段**
// （thor / wskey）。于是「新的更长」这条判据成立，**残缺的 p.3.cn Cookie 把完整的盖掉了**。
//
// 京东登录态真正认的是 thor / wskey / pin 这几个字段（`pt_key` 只是其中一环）。
// 缺了它们，me-api 就回 `retcode=1001 not login` —— 和「Cookie 过期了」长得一模一样。
//
// 所以这里给 Cookie 打一个「登录态完整度」分，优先用完整的那串；
// 判据不是长度，而是**有没有登录态字段**。
const LOGIN_FIELDS = ['thor', 'wskey', 'pin', 'pt_pin', 'pt_key'] as const

export function cookieCompleteness(raw: string): { score: number; missing: string[]; has: string[] } {
  const c = normalizeCookie(String(raw || ''))
  if (!c) return { score: 0, missing: [...LOGIN_FIELDS], has: [] }
  const has: string[] = []
  const missing: string[] = []
  for (const f of LOGIN_FIELDS) {
    // pin 和 pt_pin 是同一个东西的两种写法，算一个
    if (new RegExp('(?:^|; )' + f + '=[^;]+').test(c)) has.push(f)
    else missing.push(f)
  }
  // pt_key/pt_pin 是基础（缺了根本没法用），thor/wskey 才是登录态强弱的关键
  let score = 0
  if (has.includes('pt_key')) score += 2
  if (has.includes('pt_pin') || has.includes('pin')) score += 1
  if (has.includes('thor')) score += 3
  if (has.includes('wskey')) score += 3
  return { score, missing, has }
}

// 一句话说明这串 Cookie 到底是什么票，给自检和报错用。
// 2026-12-10 纠正：不再说「缺 thor/wskey 才是 1001 真因」——
// 青龙只用 pt_key=app_open…; pt_pin=…（无 thor/wskey）就能让 me-api 返回 0。
// 关键是看 pt_key 前缀：app_open=App登录票、AAJ=网页登录票、其他=多半是 p.3.cn 游客废票。
export function cookieCompletenessNote(raw: string): string {
  const { has } = cookieCompleteness(raw)
  if (!has.includes('pt_key')) return '缺 pt_key'
  const pk = (String(raw || '').match(/(?:^|;\s*)pt_key=([^;]+)/) || [])[1] || ''
  const kind = /^app_open/.test(pk) ? 'app_open（App登录票）'
    : /^AAJ/.test(pk) ? 'AAJ（网页登录票）'
      : '⚠️ 前缀异常(' + pk.slice(0, 6) + ')，可能是 p.3.cn 游客废票'
  return `pt_key=${kind}，${pk.length}字符；字段有 ${has.join('/')}`
}

// 抓到新的就写回共享域，价格那个小组件/App 也跟着用新的。
//
// **补丁十**：不能无脑覆盖。Loon 抓到的可能是 p.3.cn 那种「更长但缺 thor/wskey」的残缺串，
// 盖掉完整的就等于把登录态弄丢了。这里只在**新串不比旧串差**时才写。
export function saveSharedCookie(cookie: string): void {
  const s = normalizeCookie(cookie)
  if (!s) return
  try {
    const old = String(Storage.get('jd_cookie', { shared: true }) || '')
    if (old) {
      const a = cookieCompleteness(old)
      const b = cookieCompleteness(s)
      // 新的完整度更低 → 不写（宁可留着旧的完整串）
      if (b.score < a.score) return
      // 完整度一样但旧串更长 → 多半是 p.3.cn 那种统计字段堆出来的，不写
      if (b.score === a.score && s.length < old.length) return
    }
    Storage.set('jd_cookie', s, { shared: true })
  } catch (e) {}
}

// ---- 取数（App 和小组件共用一份，别再各写一份） ----
//
// 以前 widget.tsx 和 index.tsx 各抄了一份 200 行的取数逻辑，
// 改一边忘一边就会出现「App 拉到 7 天数据、小组件只有一个点」这种怪事。
// 现在只有这一份：两边都调 fetchBean()。

export interface DayBean {
  date: string // YYYY-MM-DD
  income: number
  expense: number // 负数
}

export interface BeanResult {
  total: number
  nickname: string
  avatarUrl: string
  days: DayBean[]
  // 明细那一步为什么没拿到数（'' = 拿到了）：
  // '请求失败' = 这一页请求本身抛错，'非JSON' = 返回的不是 JSON
  // （Cookie 对 bean.m.jd.com 不生效时常是 302 的 HTML），
  // 'code=X' = 接口返回了非 0 的 code，'第1页0条' = 第 1 页就是空的。
  detailError: string
  // 明细返回非 JSON 时服务器到底回了什么（状态码 + 正文前 80 字）。
  detailDebug: string
}

export function fmtDate(d: Date): string {
  const pad = (n: number) => (n < 10 ? '0' + n : '' + n)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

export function fmtTime(d: Date): string {
  const pad = (n: number) => (n < 10 ? '0' + n : '' + n)
  return `${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

// 明细接口返回的 date 可能是 "2026-11-22 10:00:00"，也可能是 ISO 串，
// 都先归一成 YYYY-MM-DD 再比对。
function toDayStr(v: any): string {
  const s = String(v || '')
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10)
  const d = new Date(s)
  return isNaN(d.getTime()) ? '' : fmtDate(d)
}

export async function fetchWithTimeout(url: string, options: any, ms: number): Promise<any> {
  return fetch(url, { ...options, signal: AbortSignal.timeout(ms) })
}

// AbortSignal.timeout 未必能断开 Scripting 的 fetch（价格小组件 2026-11-26
// 就是这么一直转圈的），所以外面再加一层 Promise.race 硬超时。
// setTimeout 在小组件里不一定准，但有它比没有强；不存在就退回原 promise。
export function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  if (typeof setTimeout !== 'function') return p
  return Promise.race([
    p,
    new Promise<T>((_, reject) => {
      setTimeout(() => reject(new Error('超时')), ms)
    }),
  ])
}

const BOXJS_URLS = ['http://boxjs.com/query/data/jd_cookie', 'http://boxjs.com/query/data/@JD.cookie']

async function readBoxJs(url: string, ms: number): Promise<string> {
  try {
    // 先读文本再解析：BoxJs 里没有这个 key、或 BoxJs 没起来时，
    // 返回的可能不是 JSON（比如 "file not found" 之类的纯文本），
    // 直接 res.json() 会抛 SyntaxError: Unexpected identifier "file"，
    // 整个刷新就崩了。不是 JSON 就当这个 key 没有。
    const res = await fetchWithTimeout(
      url,
      {
        method: 'GET',
        // BoxJs 的 /query/* 会检查 Referer：不是 boxjs.com 就给你弹一条
        // 「❗️发现有脚本或人正在读取你的数据」的告警（数据还是会返回）。
        // 带上它，日志和通知栏就干净了。
        headers: { Referer: 'http://boxjs.com/', 'User-Agent': UA_H5 },
      },
      ms,
    )
    const text = await res.text()
    if (!text || !text.trim()) return ''
    let j: any
    try {
      j = JSON.parse(text)
    } catch (e) {
      return ''
    }
    const v = j && (j.val || j.data || j.value)
    if (typeof v === 'string' && v.trim()) return v.trim()
    if (typeof j === 'string' && j.trim()) return j.trim()
    return ''
  } catch (e) {
    return ''
  }
}

// 两个 BoxJs 地址并行问，谁先给有效值就用谁。
// 以前是串行的：第一个不通要等满 3 秒才试第二个，光这一步就吃掉 6 秒，
// 小组件总共才 20 秒预算，明细经常因此被砍。
export function getBoxJsCookie(ms = 1500): Promise<string> {
  return new Promise((resolve) => {
    let settled = false
    const finish = (v: string) => {
      if (settled) return
      settled = true
      resolve(v)
    }
    let pending = BOXJS_URLS.length
    for (const url of BOXJS_URLS) {
      void (async () => {
        const v = await readBoxJs(url, ms)
        if (v) finish(v)
        pending--
        if (pending === 0) finish('')
      })()
    }
  })
}

// Loon 拦下来的京豆总数（见 jdprice/JdCaptureBean.js）。
//
// 2026-12-10：me-api 直连已经被证实走不通——Cookie 正常、请求头送达、三种端点全 1001、
// 精简版也拒、连跟 me-api 无关的 plogin islogin 都回 0，而且**退出重登之后仍然 1001**。
// 也就是说对方不接受「我们这个客户端」，不是票的问题，再怎么改代码都换不来一个 200。
//
// 但京东 App 自己调这个接口是好的（Loon 通知里「来源：me-api.jd.com」就是它发的），
// 响应里就有真实的 beanNum。所以让 Loon 把那一下截下来写进 BoxJs，这里读出来用。
// 代价：只有打开京东 App 时才更新——京豆本来也不会自己在半夜变，对小组件够用。
export interface CapturedBean {
  total: number
  nick: string
  at: string
}

export async function getBoxJsBeanTotal(ms = 1500): Promise<CapturedBean | null> {
  try {
    const [t, n, a] = await Promise.all([
      readBoxJs('http://boxjs.com/query/data/jdbean_total', ms),
      readBoxJs('http://boxjs.com/query/data/jdbean_nick', ms),
      readBoxJs('http://boxjs.com/query/data/jdbean_total_at', ms),
    ])
    const total = parseInt(String(t || '').trim(), 10)
    if (!isFinite(total) || total < 0) return null
    return { total, nick: String(n || '').trim(), at: String(a || '').trim() }
  } catch (e) {
    return null
  }
}

// 一个跟 me-api 无关的登录态判据。
//
// 为什么需要：me-api 回 1001 有两种可能——票真死了，或者京东对这个接口加了风控/签名。
// 两者在 App 里长得一模一样，光看 me-api 永远分不开（我们已经在这上面绕了好几轮）。
// plogin 的 islogin 只回答一个问题：这串 pt_key 还认不认。它不需要签名、
// 不校验 UA 和 Referer，是最便宜的一次判别：
//   islogin=1 → 票是活的 → 问题在 me-api 这个接口，该换接口而不是重登
//   islogin=0 → 服务器不认这票 → 直接去京东 App 退出重登，别再改代码
// 注意：这个接口本来是给网页票（AAJ 开头）用的，App 票（app_open）回 0 有可能是误报。
export async function probeIsLogin(cookie: string, ms = 5000): Promise<string> {
  const ck = normalizeCookie(cookie)
  if (!ck) return '没有 Cookie，跳过'
  try {
    const res = await fetchWithTimeout(
      'https://plogin.m.jd.com/cgi-bin/ml/islogin',
      {
        method: 'GET',
        headers: {
          Cookie: ck,
          Accept: '*/*',
          'User-Agent': UA_H5,
          Referer: 'https://home.m.jd.com/',
        },
      },
      ms,
    )
    const text = await res.text()
    const m = text.match(/"islogin"\s*:\s*"?(\d)"?/)
    if (!m) {
      const head = text.slice(0, 40).replace(/\s+/g, ' ')
      return `测不了（HTTP${res.status}${head ? '，返回 ' + head : ''}）`
    }
    return m[1] === '1'
      ? '1（票是活的 → 问题在 me-api 接口，不在票）'
      : '0（服务器不认这票 → 需要重新登录）'
  } catch (e) {
    return '测不了（请求没发出去）'
  }
}

// ---- App 真实请求特征（UA / x-api-eid-token） ----
//
// 2026-12-10，拿到关键对照之后加的。
// 同一串 Cookie：京东 App 自己调 me-api.jd.com 是正常的（Loon 通知里「来源：me-api.jd.com」
// 就是 App 发出的请求），我们拿同一串从 Scripting 发过去却一直 retcode=1001。
// 而串是完整的（2875 字符）、设备字段 __jda/__jdv/shshshfpb 都在、请求头也确认送达了，
// 那差别只剩「请求特征」这一项。
//
// 最可能是 UA：App 的 UA 长这样
//   jdapp;iPhone;13.2.0;15.0;network/wifi;...;uuid_xxx;...
// 里面带 App 版本号和设备 uuid，服务器会拿它跟 Cookie 里的设备指纹对，
// 对不上就判未登录——和「票过期」长得一模一样。
// 我们之前一直用写死的 `jdapp;iPhone;10.1.2;...`，版本和设备都对不上。
//
// 现在由 Loon 抓取脚本把 App 真实的 UA / eid 写进 BoxJs（key: jd_app_ua / jd_app_eid），
// 这里读出来，优先用这套「真头」去请求。
let APP_UA = ''
let APP_EID = ''

export async function loadAppProfile(ms = 1200): Promise<void> {
  if (APP_UA) return
  try {
    const [u, e] = await Promise.all([
      readBoxJs('http://boxjs.com/query/data/jd_app_ua', ms),
      readBoxJs('http://boxjs.com/query/data/jd_app_eid', ms),
    ])
    if (u && /jdapp/i.test(u)) APP_UA = u.trim()
    if (e) APP_EID = e.trim()
  } catch (e) {}
  // 存本地一份：BoxJs 一时问不到时，还能用上一次抄下来的
  try {
    if (APP_UA) Storage.set('jd_app_ua_local', APP_UA, { shared: true })
    if (APP_EID) Storage.set('jd_app_eid_local', APP_EID, { shared: true })
  } catch (e) {}
  if (!APP_UA) {
    try {
      const u: any = Storage.get('jd_app_ua_local', { shared: true })
      if (typeof u === 'string' && /jdapp/i.test(u)) APP_UA = u
      const e: any = Storage.get('jd_app_eid_local', { shared: true })
      if (typeof e === 'string') APP_EID = e
    } catch (e) {}
  }
}

// 自检里显示用：只取 UA 前三段（jdapp;iPhone;13.2.0）
export function appProfileLabel(): string {
  return APP_UA ? APP_UA.split(';').slice(0, 3).join(';') : ''
}

// 取用户信息（京豆总数）的主接口。
//
// **2026-12-09 补丁九（纠正补丁八的错误结论）**：
// 补丁八断言「APP 态 pt_key（app_open 开头 / 带 wskey）网页版接口不认」，据此让代码
// 在 APP 态时一个请求都不发就判死刑。这个结论是**错的**，依据如下：
//
//   1. 青龙面板那一整套京东脚本（faker3 / jd_beans_7days 等）的 Cookie **全是从京东 App 抓的**
//      （`pt_key=app_openxxxxx`），它们就是拿这个 me-api 接口读 `assetInfo.beanNum` 的。
//      如果 APP 态真的不认，这些脚本一个都跑不起来。
//   2. 有实测对照：同一账号，APP 抓的 CK 平均存活 67.2 小时，网页抓的 18.3 小时。
//      **APP 态反而更耐用**，和补丁八说的「TTL 只有几分钟」正好相反。
//   3. 我们的明细接口 `api.m.jd.com/client.action` 本来就是 APP 侧接口，一直带着 APP 态 Cookie 在跑。
//
// 真正的原因很可能是**参数**：青龙脚本调 me-api 时带的是一整套
// `orgFlag=JD_PinGou_New&callSource=mainorder&channel=4&isHomewhite=0&sceneval=2&callback=`，
// 其中 `sceneval=2` 是「APP 场景」标记；而我们只带了 `?isLogin=1`。
// 不带 sceneval=2，服务器可能就按网页场景校验，APP 态 pt_key 于是被判未登录。
//
// 这正好能解释用户看到的全部现象：四套请求头全 1001（问题不在头）、换头没用、
// 基准请求（不带 Cookie）也回 1001（不带 Cookie 时 1001 本来就是正常的）。
const INFO_URL = 'https://me-api.jd.com/user_new/info/GetJDUserInfoUnion?isLogin=1'
// APP 场景版：带上 sceneval=2 等一整套参数。这是青龙脚本验证过、APP 态 Cookie 能用的写法。
const INFO_URL_APP =
  'https://me-api.jd.com/user_new/info/GetJDUserInfoUnion' +
  '?orgFlag=JD_PinGou_New&callSource=mainorder&channel=4&isHomewhite=0&sceneval=2&callback='
const INFO_URL_APP2 = 'https://me-api.jd.com/user_new/info/GetJDUserInfoUnion?sceneval=2&g_login_type=1&isLogin=1'
// 备用「取用户信息」接口。2026-12-09 遇到一种情况：Cookie 格式干净、精简版
// （只发 pt_key + pt_pin）也被拒，me-api 一律回 retcode=1001。
// 这时候要么 Cookie 真死了，要么是这个接口不认了——用另一个登录态接口对照一次，
// 就能把「Cookie 的问题」和「接口的问题」分开。它真能用时也能直接拿京豆总数。
const ALT_URL = 'https://wq.jd.com/user/info/QueryJDUserInfo?sceneval=2&g_login_type=1'
const DETAIL_API = 'https://api.m.jd.com/client.action?functionId=getJingBeanBalanceDetail'
const DETAIL_H5 = 'https://bean.m.jd.com/beanDetail/detail.json'

// ---- 请求头变体 ----
//
// 2026-12-09 用户自检里出现了一个我之前没解释通的现象：me-api 回 retcode=1001，
// wq.jd.com 回 HTTP403，**两个接口同时不正常**。而京东对 UA / Referer / Origin
// 是敏感的——同一个 pt_key，主流脚本用 `jdapp;iPhone;...` + `Referer: h5.m.jd.com`
// 能过，用 Safari UA + `Origin: home.m.jd.com` 就可能被 WAF 挡掉（403）或被判未登录。
//
// 也就是说：**403 完全可能只是「我们的请求头被挡了」，跟 Cookie 死没死无关**。
// 所以每个接口都准备几套头，全试一遍再下结论，别再拿 403 当证据。
const UA_H5 =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148'
const UA_APP =
  'jdapp;iPhone;10.1.2;15.0;network/wifi;Mozilla/5.0 (iPhone; CPU iPhone OS 15_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148;supportJDSHWK/1'
const UA_PC =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'

// 青龙验证过的完整 Referer。jd_checkCookie.ts / faker3 都用这一串，
// 配合只有 pt_key/pt_pin 的 App 票能让 me-api 返回 retcode=0。
// 我们之前只发 `https://home.m.jd.com/`（短），是没跑通的原因之一。
const REFERER_ME =
  'https://home.m.jd.com/myJd/newhome.action?sceneval=2&ufc=&'

function headerSets(cookie: string, referer: string, origin?: string): { label: string; headers: any }[] {
  const base: any = {
    Accept: 'application/json, text/plain, */*',
    'Accept-Language': 'zh-CN,zh;q=0.9',
  }
  if (cookie) base.Cookie = cookie
  // App 真头排第一：如果 Loon 记到了 App 真实的 UA（带版本 + 设备 uuid），
  // 这套头最可能被服务器认——因为京东自己就是这个 App 在调接口。
  const real: { label: string; headers: any } | null = APP_UA
    ? {
        label: 'App真头',
        headers: {
          Accept: '*/*',
          'Accept-Language': 'zh-cn',
          'User-Agent': APP_UA,
          Referer: REFERER_ME,
          ...(APP_EID ? { 'x-api-eid-token': APP_EID } : {}),
          ...(cookie ? { Cookie: cookie } : {}),
        },
      }
    : null
  return [
    ...(real ? [real] : []),
    {
      // 2026-12-10：第一套直接用青龙逐字相同的配置（zh-cn + 完整 Referer）。
      // 这是社区脚本实测能让 app_open 票通过 me-api 的唯一组合。
      label: '青龙头',
      headers: {
        Accept: '*/*',
        'Accept-Language': 'zh-cn',
        'User-Agent': UA_H5,
        Referer: REFERER_ME,
        ...(cookie ? { Cookie: cookie } : {}),
      },
    },
    {
      label: 'H5头',
      headers: { ...base, 'User-Agent': UA_H5, Referer: referer, ...(origin ? { Origin: origin } : {}) },
    },
    // 京东 App 自己的 UA：很多接口只认这个，Safari UA 会被判成爬虫
    { label: 'App头', headers: { ...base, 'User-Agent': UA_APP, Referer: 'https://h5.m.jd.com/' } },
    { label: 'PC头', headers: { ...base, 'User-Agent': UA_PC, Referer: referer } },
    // 最后试一次「什么多余头都不带」：有些 WAF 恰恰是因为多余的 Origin/Referer 才拦的
    { label: '裸头', headers: { 'User-Agent': UA_H5, Accept: base.Accept, ...(cookie ? { Cookie: cookie } : {}) } },
  ]
}

// 把响应里的 Set-Cookie 抠出来（各种实现都试一遍，拿不到就返回空串）。
//
// 为什么值得看：京东在会话失效时会明确回 `pt_key=;` 或 `Max-Age=0` 把会话注销掉，
// 这是**服务器亲口说「这串 pt_key 死了」**，比「基准请求也回 1001」这种推理硬得多；
// 反过来如果它回了一串新的 pt_key，说明服务器认了并给我们续期——那直接用新的就行。
function readSetCookie(res: any): string {
  try {
    const h = res && res.headers
    if (h) {
      if (typeof h.getSetCookie === 'function') {
        const arr = h.getSetCookie()
        if (arr && arr.length) return arr.join(' | ')
      }
      if (typeof h.get === 'function') {
        const v = h.get('set-cookie') || h.get('Set-Cookie')
        if (v) return String(v)
      }
      for (const k of Object.keys(h)) {
        if (/^set-cookie$/i.test(k)) {
          const v = h[k]
          return Array.isArray(v) ? v.join(' | ') : String(v)
        }
      }
    }
    if (res && res.headersString) return String(res.headersString)
  } catch (e) {}
  return ''
}

// 解释 Set-Cookie 里的 pt_key：'dead'（服务器注销了）/ 'fresh'（给了新的）/ ''（没提）
export function judgeSetCookie(raw: string): { kind: 'dead' | 'fresh' | ''; key: string } {
  const s = String(raw || '')
  if (!s) return { kind: '', key: '' }
  const m = s.match(/pt_key=([^;]*)/i)
  if (!m) return { kind: '', key: '' }
  const v = (m[1] || '').trim()
  if (!v || v === '""' || /max-age=0/i.test(s) || /expires=thu,\s*01 jan 1970/i.test(s)) {
    return { kind: 'dead', key: '' }
  }
  return { kind: 'fresh', key: v }
}

// 请求「用户信息」类接口并解析 JSON，失败不抛、只带回原因，方便换下一个接口再试。
async function loadInfo(
  url: string,
  headers: any,
  ms: number,
): Promise<{ j: any; err?: string; setCookie?: string }> {
  const res = await fetchWithTimeout(url, { method: 'GET', headers }, ms)
  const setCookie = readSetCookie(res)
  const text = await res.text()
  if (!text || !text.trim()) return { j: null, err: `空响应（HTTP${res.status}）`, setCookie }
  try {
    return { j: JSON.parse(text), setCookie }
  } catch (e) {
    // 403 Forbidden 之类的 HTML 页面从这儿进来。别把整页 HTML 塞进错误信息里，
    // 只留状态码和 <title>，不然小组件底行和 App 状态栏全被它占满。
    const title = (text.match(/<title>([^<]*)<\/title>/i) || [])[1] || ''
    return { j: null, err: `打不开（HTTP${res.status}${title ? ' ' + title.trim() : ''}）`, setCookie }
  }
}

// 用几套请求头依次试同一个接口。
//   ok       = 拿到 retcode=0 且带 assetInfo（真能取到京豆数）
//   accepted = 至少有一套头被认了（retcode=0），哪怕没给资产
//   j        = 最有参考价值的那次响应（优先 accepted 的）
//   err      = 每一套头各自的失败原因，拼起来——「H5头 打不开（HTTP403）/ App头 retcode=1001」
//   summary  = err 的压缩版：所有头都明确拒且 retcode 一致时压成一句，
//              混着 403/超时才逐条列。错误信息是要给用户看的，不能刷屏。
//   used     = 成功/被认时是哪一套头，说明「换头就好了」
async function tryInfo(
  url: string,
  cookie: string,
  ms: number,
  referer: string,
  origin?: string,
  maxSets = 4,
  variantMs = 3000,
): Promise<{
  j: any
  ok: boolean
  accepted: boolean
  err: string
  summary: string
  used: string
  notes: string[]
  // 每一套头都是「请求本身挂了」（超时/断网），不是服务器给了答复。
  // 这时候不能说「Cookie 不行」——网络都没通，压根没问到人。
  netFail: boolean
  // 服务器在 Set-Cookie 里对 pt_key 说了什么：'dead' = 明确注销了，'fresh' = 给了新的
  setCookieKind: 'dead' | 'fresh' | ''
  freshKey: string
}> {
  const all = headerSets(cookie, referer, origin)
  const sets = all.slice(0, Math.max(1, maxSets))
  const notes: string[] = []
  const rejectRcs: string[] = []
  let fallback: any = null
  let fallbackLabel = ''
  let threw = 0
  let setCookieKind: 'dead' | 'fresh' | '' = ''
  let freshKey = ''
  const started = Date.now()
  // 换头重试的总预算：第一套用完整超时，后面每套给 variantMs。
  // 真实被拒（1001/403）都是几百毫秒就回来，四套头加起来也就一两秒；
  // 只有网络本身慢才会吃满——所以再设一道总闸，别把小组件的 25 秒全耗在这儿。
  const budget = ms + variantMs * (sets.length - 1)
  for (let i = 0; i < sets.length; i++) {
    const set = sets[i]
    if (i > 0 && Date.now() - started + 800 > budget) break
    const t = i === 0 ? ms : Math.min(ms, variantMs)
    let r: { j: any; err?: string; setCookie?: string }
    try {
      r = await loadInfo(url, set.headers, t)
    } catch (e) {
      threw++
      notes.push(`${set.label} 请求失败`)
      continue
    }
    const sc = judgeSetCookie(r.setCookie || '')
    if (sc.kind === 'dead') setCookieKind = 'dead'
    else if (sc.kind === 'fresh' && !freshKey) {
      setCookieKind = 'fresh'
      freshKey = sc.key
    }
    if (!r.j) {
      // 被挡了（403 / 非 JSON / 空响应）：这才是「请求头的问题」，换下一套头试
      notes.push(`${set.label} ${r.err}`)
      continue
    }
    const j = r.j
    const accepted = String(j && j.retcode) === '0'
    const asset = (j && j.data && j.data.assetInfo) || (j && j.assetInfo) || null
    if (accepted && asset) {
      return { j, ok: true, accepted: true, err: '', summary: '', used: set.label, notes, netFail: false, setCookieKind, freshKey }
    }
    if (accepted) {
      // 认了但没给京豆数：服务器已经认这串了，同样是明确答复，别再换头多打请求
      if (!fallback || String(fallback.retcode) !== '0') {
        fallback = j
        fallbackLabel = set.label
      }
      notes.push(`${set.label} retcode=0 但没给京豆数`)
      break
    }
    if (!fallback) {
      fallback = j
      fallbackLabel = set.label
    }
    const rcText = `retcode=${j && j.retcode == null ? '无' : j.retcode}${j && j.msg ? ' ' + j.msg : ''}`
    rejectRcs.push(rcText)
    notes.push(`${set.label} ${rcText}`)
    // 拿到干净的 JSON 就是**服务器的最终答复**了：换请求头不会改变它。
    //
    // 上一版我在这里继续试剩下三套头，结果每次取数从 1 个请求变成 4 个，
    // 4 个候选 Cookie × 4 套头 ≈ 19 个请求，小组件失败后每 10 分钟再来一轮。
    // 而京东对同一 pt_key 的高频请求是有风控的——「并发请求过高会被当成
    // 单设备多线程模拟机器人，直接封禁」。也就是说**多打的这些请求本身
    // 就可能把 pt_key 打死**，越失败越打，越打越失败。
    // 所以：被挡（403/非 JSON）才换头，服务器明确答复了就停。
    break
  }
  const accepted = !!(fallback && String(fallback.retcode) === '0')
  // 摘要：所有试过的头都是同一个 retcode 拒 → 压成一句（多套头时才补「N 套一致」）；
  // 混着 403 / 超时 / retcode 不一致 → 逐条列出来，这种才是真需要人看的。
  // 只试了一套头时不能带「H5头」这种前缀，否则错误信息变成「me-api H5头 retcode=…」。
  let summary = notes.join(' / ')
  if (rejectRcs.length > 0 && rejectRcs.length === notes.length && new Set(rejectRcs).size === 1) {
    summary = rejectRcs[0]
    if (rejectRcs.length > 1) summary += `（${rejectRcs.length} 套请求头一致）`
  }
  // 试过的每一套头都是「请求本身挂了」→ 这是断网/超时，不是服务器不认 Cookie
  const netFail = threw > 0 && threw === notes.length
  return {
    j: fallback,
    ok: false,
    accepted,
    err: notes.join(' / '),
    summary,
    used: fallbackLabel,
    notes,
    netFail,
    setCookieKind,
    freshKey,
  }
}

// 明细先走京东 App 自己的接口（detailList[]），不行再走 H5 接口
// （jingDetailList[]）。bean.m.jd.com 现在直接回 403 "file-no.2 conf not found"，
// 不是 Cookie 的问题，是京东那边不给走了，所以只当备用。
// 第一次哪边通了，这次就固定走哪边，不要每页都重试两条路。
async function fetchDetailPage(
  page: number,
  source: string,
  headers: { api: any; h5: any },
  timeoutMs: number,
): Promise<{ list: any[] | null; source: string; error: string; debug: string }> {
  if (source !== 'bean') {
    try {
      const res = await fetchWithTimeout(
        DETAIL_API,
        {
          method: 'POST',
          headers: headers.api,
          body: `body=${encodeURIComponent(JSON.stringify({ pageSize: '20', page: String(page) }))}&appid=ld`,
        },
        timeoutMs,
      )
      const text = await res.text()
      let j: any = null
      try {
        j = text && text.trim() ? JSON.parse(text) : null
      } catch (e) {
        return { list: null, source: '', error: '非JSON', debug: `App接口 HTTP${res.status}` }
      }
      if (j && Array.isArray(j.detailList)) return { list: j.detailList, source: 'api', error: '', debug: '' }
      return {
        list: null,
        source: '',
        error: j && j.code != null ? `code=${j.code}` : '无明细',
        debug: `App接口 HTTP${res.status}`,
      }
    } catch (e) {
      // App 接口请求本身挂了（超时/断网），往下试 H5 接口
    }
    if (source === 'api') return { list: null, source: '', error: '请求失败', debug: '' }
  }
  try {
    const res = await fetchWithTimeout(DETAIL_H5, { method: 'POST', headers: headers.h5, body: `page=${page}` }, timeoutMs)
    const status = res.status
    const text = await res.text()
    let j: any = null
    try {
      j = text && text.trim() ? JSON.parse(text) : null
    } catch (e) {
      const snippet = (text || '')
        .replace(/<[^>]*>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 80)
      return { list: null, source: '', error: '非JSON', debug: `H5接口 HTTP${status} ${snippet || '（空内容）'}` }
    }
    if (j && j.code === '0' && Array.isArray(j.jingDetailList))
      return { list: j.jingDetailList, source: 'bean', error: '', debug: '' }
    return {
      list: null,
      source: '',
      error: j && j.code != null ? `code=${j.code}` : '无返回',
      debug: `H5接口 HTTP${status}`,
    }
  } catch (e) {
    return { list: null, source: '', error: '请求失败', debug: '' }
  }
}

export async function fetchBean(
  cookie: string,
  opts?: {
    infoTimeoutMs?: number
    pageTimeoutMs?: number
    maxPages?: number
    tryAlt?: boolean
    // 换几套请求头试（默认 4：H5/App/PC/裸）。小组件时间紧，可以传小一点。
    maxHeaderSets?: number
    // 换头重试时每套头的超时（默认 3000）
    variantMs?: number
    // 试几个端点（默认 3）。补丁九加了 APP 场景端点，但**不能每个候选都试全部端点**：
    // 4 个候选 × 3 端点 = 12 个请求，正是补丁七警告的「多打请求把 pt_key 打死」。
    // 所以 fetchBeanAuto 只给第一串候选传 3，后面的候选传 1。
    maxEndpoints?: number
  },
): Promise<BeanResult> {
  const infoTimeoutMs = (opts && opts.infoTimeoutMs) || 8000
  const pageTimeoutMs = (opts && opts.pageTimeoutMs) || 5000
  const maxPages = (opts && opts.maxPages) || 8
  const maxHeaderSets = (opts && opts.maxHeaderSets) || 4
  const variantMs = (opts && opts.variantMs) || 3000
  const maxEndpoints = (opts && opts.maxEndpoints) || 3
  // 默认允许换备用接口；fetchBeanAuto 会把它设成「整轮只试一次」，
  // 免得 4 个候选 Cookie 各多打一个接口、把小组件的时间预算吃光。
  const tryAlt = !opts || opts.tryAlt !== false

  // 所有请求都从这里过，所以在这里统一洗一次：用户在 App 输入框里粘的、
  // 共享域里早先存下的、BoxJs 里 Loon 抓的，都可能带换行/引号/Cookie: 前缀。
  // 带换行的 Cookie 塞进请求头会变形，服务器解析不到 pt_key，就回
  // `retcode=1001 not login`——看起来像「Cookie 过期」，其实是格式脏了。
  cookie = normalizeCookie(cookie)
  if (!cookie) throw new Error('还没拿到 Cookie：打开 App 填一次，或者用 Loon 抓一次。')

  // 补丁九：APP 态**不再判死刑**。
  // 补丁八断言「APP 态 pt_key 网页版接口不认」，那是错的（青龙脚本全用 APP 态 CK 调这个接口）。
  // 真正的问题在参数：没带 `sceneval=2`（APP 场景标记），服务器按网页场景校验 → 1001。
  // 所以这里按 Cookie 形态排好端点顺序，逐个试；每个端点内部仍按「拿到干净 JSON 就停」的纪律，
  // 避免补丁六那种「4 候选 × 4 套头 ≈ 19 个请求」把 pt_key 打进风控。
  const urls = infoUrlOrder(cookie).slice(0, Math.max(1, maxEndpoints))
  let first: Awaited<ReturnType<typeof tryInfo>> | null = null
  let firstLabel = ''
  let info: any = null
  let usedLabel = ''
  const triedNotes: string[] = []
  for (let i = 0; i < urls.length; i++) {
    const u = urls[i]
    // 端点之间要克制：APP 场景没通就换下一个端点，但每个端点只试 1 套头（App头/H5头由 tryInfo 内部轮）
    const r = await tryInfo(
      u.url,
      cookie,
      i === 0 ? infoTimeoutMs : Math.min(infoTimeoutMs, variantMs),
      'https://home.m.jd.com/',
      'https://home.m.jd.com',
      i === 0 ? maxHeaderSets : 1,
      variantMs,
    )
    if (!first) {
      first = r
      firstLabel = u.label
    }
    if (r.ok) {
      info = r.j
      usedLabel = u.label + (r.used ? `+${r.used}` : '')
      break
    }
    triedNotes.push(`${u.label} ${r.summary || r.err || '没通'}`)
    // 拿到干净 JSON 且被明确拒（不是被挡/超时）→ 换端点才有意义，接着试下一个
    if (r.netFail) break
  }
  if (!first) first = await tryInfo(INFO_URL, cookie, infoTimeoutMs, 'https://home.m.jd.com/', 'https://home.m.jd.com', 1, variantMs)
  let altNote = ''
  const okInfo = (x: any) => !!(x && String(x.retcode) === '0' && x.data && x.data.assetInfo)
  if (info && okInfo(info) && usedLabel && usedLabel !== 'me-api+H5头') {
    altNote = `（走的是 ${usedLabel}）`
  }

  // 京东在 Set-Cookie 里回了一串**新的 pt_key**：说明它认了这次会话并给我们续期，
  // 那就用新的再问一次——这种情况重抓是白费劲，服务器已经给了。
  let freshNote = ''
  if (!okInfo(info) && first && first.freshKey) {
    const pin = (cookie.match(/(?:^|;\s*)pt_pin=([^;]*)/) || [])[1] || ''
    const next = `pt_key=${first.freshKey}` + (pin ? `; pt_pin=${pin}` : '')
    if (next !== cookie) {
      const retry = await tryInfo(
        urls[0].url,
        next,
        infoTimeoutMs,
        'https://home.m.jd.com/',
        'https://home.m.jd.com',
        1,
        variantMs,
      )
      if (okInfo(retry.j)) {
        info = retry.j
        freshNote = '（用的是京东在 Set-Cookie 里续期的那串新 pt_key）'
      }
    }
  }

  // me-api 不认这串时，拿 wq.jd.com 那个老接口再问一次：能拿到就照用（兜底），
  // 拿不到就把两个接口的结论一起写进错误信息，别让用户继续猜。
  // 注意「拿不到」分两种：明确拒（retcode 非 0）才能当证据；
  // 403 / 非 JSON 是**这个接口用不了**，不能拿来证明 Cookie 失效。
  if (!okInfo(info) && tryAlt) {
    const alt = await tryInfo(
      ALT_URL,
      cookie,
      infoTimeoutMs,
      'https://wq.jd.com/',
      undefined,
      Math.min(maxHeaderSets, 3),
      variantMs,
    )
    if (alt.ok) {
      info = {
        retcode: '0',
        data: {
          assetInfo: alt.j.assetInfo || alt.j.data.assetInfo,
          userInfo: { baseInfo: alt.j.baseInfo || {} },
        },
      }
      altNote = `（me-api 不认这串，改用 wq.jd.com + ${alt.used} 拿到的）`
    } else if (alt.accepted) {
      altNote = '；wq.jd.com 认这串但没给京豆数'
    } else if (alt.j) {
      const rc = alt.j.retcode == null ? '无' : alt.j.retcode
      altNote = `；wq.jd.com 也拒（retcode=${rc}${alt.j.msg ? ' ' + alt.j.msg : ''}）`
    } else {
      // 一套头都没拿到 JSON（403 之类）：这是「接口用不了」，不是 Cookie 失效的证据
      altNote = `；wq.jd.com ${alt.summary}，没法对照`
    }
  }

  if (!okInfo(info)) {
    const f = first!
    // 断网/超时不能算成「Cookie 不行」：网络没通，压根没问到人。
    // fetchBeanAuto 靠 isCookieExpired() 决定要不要换下一串候选——
    // 把超时误报成被拒，会让它白试一整轮，还把真因（网络）藏起来。
    if (f.netFail && !(info && String(info.retcode) === '0')) {
      throw new Error('请求超时：京东接口连不上（' + f.summary + '）')
    }
    // 摘要优先：所有头都被同一个 retcode 拒 → 一句话说完；
    // 混着 403/超时 → 逐条列。旧代码在这里把整页 HTML 都塞进错误里，刷屏又没信息量。
    const meNote = f.accepted
      ? `me-api 认这串但没给京豆数（${f.summary}）`
      : `me-api ${f.summary}`
    // Set-Cookie 是**服务器亲口说的**，比任何推理都硬：
    //   dead  → 京东明确把这串会话注销了，重抓是唯一出路
    //   fresh → 服务器认了并给了新的 pt_key，那是我们该用的那串
    const scNote =
      f.setCookieKind === 'dead'
        ? '；京东在 Set-Cookie 里把 pt_key 注销了（服务器亲口说它失效了），必须重新抓'
        : f.setCookieKind === 'fresh'
          ? '；京东在 Set-Cookie 里回了一串新的 pt_key（服务器认了并续期），用它再试一次'
          : ''
    // 补丁九：把「试过哪些端点」摆出来。上一轮就是因为只试了一个端点、
    // 又把 APP 态判死刑，才让人以为「重抓一百遍也没用」。
    const epNote = triedNotes.length > 1 ? `；试过端点：${triedNotes.join(' / ')}` : ''
    // 2026-12-10 纠正：删掉「缺 thor/wskey 是 1001 真因」那段错误诊断。
    // 青龙只用 pt_key=app_open…; pt_pin=… 两个字段（无 thor/wskey）就能让 me-api 返回 0。
    // 改成报 pt_key 前缀 —— 是有效登录票(app_open/AAJ)却仍 1001，就是票过期/被风控，
    // 要在京东 App 里退出重登换一张新票；前缀异常才多半是 p.3.cn 游客废票。
    const comp = cookieCompleteness(cookie)
    const pkVal = (String(cookie || '').match(/(?:^|;\s*)pt_key=([^;]+)/) || [])[1] || ''
    const pkKind = !pkVal ? '无 pt_key'
      : /^app_open/.test(pkVal) ? 'app_open（App登录票）'
        : /^AAJ/.test(pkVal) ? 'AAJ（网页登录票）'
          : '前缀异常(' + pkVal.slice(0, 6) + ')'
    const compNote =
      `；Cookie 诊断：pt_key=${pkKind}${pkVal ? '，' + pkVal.length + ' 字符' : ''}，字段有 ${comp.has.join('/') || '无'}` +
      (/^(app_open|AAJ)/.test(pkVal)
        ? ' → 这是有效登录票格式却仍 1001，说明票已过期/被风控，请在京东 App 退出重新登录后再抓'
        : ' → 票格式可疑，多半抓到了 p.3.cn 的游客态串，进「我的」→ 点京豆栏重抓')
    throw new Error(
      '京豆总数拉取失败：' +
        meNote +
        scNote +
        compNote +
        epNote +
        altNote +
        '。注意：京豆接口必须登录才能拉，和价格那个不一样，价格不用 Cookie 也能拉。',
    )
  }
  const total = Number(info.data.assetInfo.beanNum) || 0
  const baseInfo = (info.data.userInfo && info.data.userInfo.baseInfo) || {}
  const nickname = baseInfo.nickname || ''
  let avatarUrl = baseInfo.headImageUrl || ''
  if (avatarUrl) avatarUrl = avatarUrl.replace(/\/big\//, '/mid/').replace(/big/, 'mid')

  const days: DayBean[] = []
  const today = new Date()
  for (let i = 6; i >= 0; i--) {
    const d = new Date(today)
    d.setDate(d.getDate() - i)
    days.push({ date: fmtDate(d), income: 0, expense: 0 })
  }
  const startDate = days[0].date

  const detailHeaders = {
    api: {
      Host: 'api.m.jd.com',
      'Content-Type': 'application/x-www-form-urlencoded',
      'User-Agent':
        'jdapp;iPhone;9.4.4;14.3;network/4g;Mozilla/5.0 (iPhone; CPU iPhone OS 14_3 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148;supportJDSHWK/1',
      Cookie: cookie,
    },
    h5: {
      'X-Requested-With': 'XMLHttpRequest',
      Connection: 'keep-alive',
      'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
      Origin: 'https://bean.m.jd.com',
      'User-Agent':
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_6) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/14.0.1 Safari/605.1.15',
      Cookie: cookie,
      Host: 'bean.m.jd.com',
      Referer: 'https://bean.m.jd.com/beanDetail/index.action?resourceValue=bean',
      'Accept-Language': 'zh-cn',
      Accept: 'application/json, text/javascript, */*; q=0.01',
    },
  }

  // 明细失败不抛错：总数已经拿到了，能显示多少是多少，
  // 失败原因记在 detailError 里（小组件底行和 App 状态栏都会显示）。
  let page = 1
  let stop = false
  let detailError = ''
  let detailDebug = ''
  let detailSource = ''
  while (!stop && page <= maxPages) {
    const r = await fetchDetailPage(page, detailSource, detailHeaders, pageTimeoutMs)
    if (!r.list) {
      if (!detailError) detailError = r.error
      if (!detailDebug) detailDebug = r.debug
      break
    }
    if (!detailSource) detailSource = r.source
    if (r.list.length === 0) {
      if (page === 1 && !detailError) detailError = '第1页0条'
      break
    }
    for (const item of r.list) {
      const dateStr = toDayStr(item.date)
      if (!dateStr || dateStr < startDate) {
        stop = true
        break
      }
      const day = days.find((x) => x.date === dateStr)
      if (!day) continue
      const amount = Number(item.amount) || 0
      if (amount > 0) day.income += amount
      else day.expense += amount
    }
    page++
  }

  return {
    total,
    nickname,
    avatarUrl,
    days,
    detailError,
    detailDebug: freshNote ? freshNote + (detailDebug ? '；' + detailDebug : '') : detailDebug,
  }
}

// 带「过期自动换新 Cookie 重试」的取数。
//
// 这是这次修的核心：Cookie 过期 → 用户在 Loon 里重新抓了一串 → 共享域里
// 还是旧的那串 → 小组件到点仍然拿旧的去请求 → 失败 → 显示缓存，
// 看起来就是「重新抓了 Cookie，到点不自动更新」。
// 现在：先用本地那串（不花网络时间），一旦被判为过期，就去 BoxJs 拿 Loon
// 新抓的那串比对指纹，不一样就再试一次；成功就把新的写回共享域。
//
// App 里可以传 preferBoxJs：先问 BoxJs（Loon 刚抓的就是最新的），
// 不行再用本地存的——换了京东账号重新登录时，这样才会立刻切到新账号。
export interface BeanAutoResult {
  bean: BeanResult
  cookie: string
  // true = 这次用的不是本地存的那串（说明换过 Cookie）
  refreshed: boolean
}

export async function fetchBeanAuto(opts?: {
  boxjsMs?: number
  pageTimeoutMs?: number
  preferBoxJs?: boolean
  infoTimeoutMs?: number
  maxHeaderSets?: number
  variantMs?: number
  // App 输入框里刚粘贴的 Cookie：优先级最高。
  // 以前这里只读「共享域 / preference / BoxJs」，输入框里的值要等
  // 800ms 防抖写盘之后才算数——粘完立刻点“刷新京豆”就会拿旧 Cookie 去请求，
  // 报「拉取失败」，看起来就像「明明更新了 Cookie 还是失败」。
  extraCookie?: string
}): Promise<BeanAutoResult> {
  const boxjsMs = (opts && opts.boxjsMs) || 2000
  const pageTimeoutMs = (opts && opts.pageTimeoutMs) || 5000
  const infoTimeoutMs = (opts && opts.infoTimeoutMs) || 8000
  const maxHeaderSets = (opts && opts.maxHeaderSets) || 4
  const variantMs = (opts && opts.variantMs) || 3000
  const preferBoxJs = !!(opts && opts.preferBoxJs)
  const extra = normalizeCookie(String((opts && opts.extraCookie) || ''))

  // 先把 App 真实的 UA 抄过来（BoxJs 里有「jd_app_ua」才会生效）。
  // 上限 1.2 秒，拿不到就算了，退回写死的那几下头。
  await loadAppProfile(Math.min(boxjsMs, 1200))

  const local = getStoredCookie()
  let boxjsCookie = ''
  let boxjsAsked = false
  let partial: BeanAutoResult | null = null
  let lastErr: any = null
  // 试过哪几串、各自为什么不行：失败时拼到错误信息里，
  // 小组件/App 都能看到「到底是哪一串、多少字符、被拒还是超时」。
  const triedLog: string[] = []
  // 「换备用接口问一次」整轮只做一次：第一串 Cookie 是最可能有效的，
  // 它都不行基本就能定性了，后面的精简版/BoxJs 没必要每个都多打一个接口。
  let altTried = false
  // 每串候选都带一个来源标签：输入框 / 共享域 / BoxJs，
  // 精简重试再加「(精简)」。
  // 注意这里按「整串」而不是按指纹记：精简版和整串是同一个 pt_key，
  // 指纹一样，按指纹记会把精简版标成整串，也会把精简版当成重复项丢掉。
  const labelByCookie = new Map<string, string>()
  const labelOf = (c: string) => labelByCookie.get(c) || '其他'

  const askBoxJs = async (ms: number): Promise<string> => {
    if (boxjsAsked) return boxjsCookie
    boxjsAsked = true
    boxjsCookie = normalizeCookie(await getBoxJsCookie(ms))
    return boxjsCookie
  }

  // 试一串 Cookie：完整成功返回结果；被服务器拒（过期/code=非0）返回 null
  // 并留下 partial；网络错误（超时/断网）直接抛，不要误判成 Cookie 问题。
  const tryCookie = async (cookie: string): Promise<BeanAutoResult | null> => {
    if (!cookie) return null
    const tag = `${labelOf(cookie)} ${cookie.length}字符`
    // 和「本地存的那串」按整串比，不按指纹：精简版和整串指纹相同，
    // 按指纹比会认为「没换」，成功之后就不写回共享域，下次又得重试两枪。
    const isLocal = cookie === local
    try {
      const useAlt = !altTried
      altTried = true
      // 端点预算：只有第一串候选试全部端点（它最可能有效，且它的报错信息最全），
      // 后面的候选只试首选端点——4 个候选 × 3 端点 = 12 个请求会把 pt_key 打进风控。
      const useEndpoints = triedLog.length === 0 ? 3 : 1
      const bean = await fetchBean(cookie, {
        pageTimeoutMs,
        tryAlt: useAlt,
        infoTimeoutMs,
        maxHeaderSets,
        variantMs,
        maxEndpoints: useEndpoints,
      })
      const out: BeanAutoResult = { bean, cookie, refreshed: !isLocal }
      if (!bean.detailError) {
        if (!isLocal) saveSharedCookie(cookie)
        return out
      }
      // 总数拿到了、明细被拒：留作后备，继续试下一串
      triedLog.push(`${tag} → 明细${bean.detailError}`)
      if (!partial) partial = out
      return null
    } catch (e) {
      // 只留第一个错误：第一串候选的报错信息最全（带了备用接口的结论），
      // 后面的精简版/BoxJs 是「再试试」，不该把它覆盖成一句干巴巴的 retcode。
      if (!lastErr) lastErr = e
      triedLog.push(`${tag} → ${/超时|timeout/i.test(String(e)) ? '超时' : '被拒'}`)
      if (!isCookieExpired(String(e), '')) throw e
      return null
    }
  }

  // 候选队列（按指纹去重）：
  //   输入框（用户刚粘的，最可信）→ BoxJs（Loon 刚抓的）/ 本地共享域 → 另一串
  // 小组件没有输入框，就是「本地先试，失败再问 BoxJs」，不多花预算。
  const queue: string[] = []
  const push = (c: string, label: string) => {
    const s = normalizeCookie(String(c || ''))
    if (!s) return
    // 按整串去重：同一个字符串才叫重复，指纹相同但内容不同（精简版）要试
    if (queue.indexOf(s) !== -1) return
    if (!labelByCookie.has(s)) labelByCookie.set(s, label)
    queue.push(s)
  }
  // 一串候选后面跟着它的精简版：整串被拒时，用「只留 pt_key/pt_pin」再试一次。
  // 脏串里两个不同 pt_key 的情况，这一步能救回来；正常串根本走不到。
  const pushPair = (c: string, label: string) => {
    const s = normalizeCookie(String(c || ''))
    if (!s) return
    push(s, label)
    const slim = slimCookie(s)
    if (slim && slim !== s) push(slim, label + '(精简)')
  }

  // 第一批：优先的那串（有输入框就用输入框，不去先等 BoxJs 那 1.5 秒）
  //
  // **补丁十**：本地那串如果是残缺的（缺 thor/wskey，Loon 从 p.3.cn 抓的），
  // 就别拿它当第一枪 —— 注定 1001，白打一次还烧风控额度。
  // 这种情况下**一开始就问 BoxJs**（那里可能有完整的），让完整度排序真正起作用。
  const localComp = cookieCompleteness(local)
  const localIsWeak = !!local && localComp.score < 6
  if (extra) pushPair(extra, '输入框')
  if ((preferBoxJs && !extra) || (localIsWeak && !extra)) {
    pushPair(await askBoxJs(boxjsMs), 'BoxJs')
    pushPair(local, '共享域')
  }
  if (!preferBoxJs && !localIsWeak) {
    pushPair(local, '共享域')
    if (!queue.length) pushPair(await askBoxJs(boxjsMs + 500), 'BoxJs')
  }

  // 补丁十：候选按「登录态完整度」排序，而不是按来源。
  // 缺 thor/wskey 的串（多半是 Loon 从 p.3.cn 抓的）注定 1001，
  // 排在前面只会白打一次请求、还烧风控额度。
  //
  // 用「已试过」集合驱动循环，而不是下标 i：这样补进新候选后重排，
  // 已试过的不会被重复打，没试过的按完整度从高到低试。
  const sortQueue = () => {
    queue.sort((x, y) => cookieCompleteness(y).score - cookieCompleteness(x).score)
  }
  const triedSet = new Set<string>()
  let refilled = false
  while (true) {
    sortQueue()
    const next = queue.find((c) => !triedSet.has(c))
    if (!next) {
      // 第一批都不行，才补第二批（BoxJs + 本地），指纹重复的不会重复进队
      if (refilled) break
      refilled = true
      if (!boxjsAsked) pushPair(await askBoxJs(boxjsMs), 'BoxJs')
      pushPair(local, '共享域')
      if (!queue.some((c) => !triedSet.has(c))) break
      continue
    }
    triedSet.add(next)
    const r = await tryCookie(next)
    if (r) return r
  }

  // 都不完整：有总数就先显示总数（明细下次再说）
  if (partial) return partial
  // 最后一条路：Loon 截下来的京豆数（见 jdprice/JdCaptureBean.js）。
  // 直连已经被证实走不通了（Cookie 正常、头送达、三种端点 1001、退出重登仍 1001），
  // 但这个数是京东 App 自己从服务器拿到的真实值，比显示「拉取失败」有用得多。
  const cap = await getBoxJsBeanTotal(boxjsMs)
  if (cap) {
    const at = cap.at ? cap.at.slice(5, 16).replace('T', ' ') : ''
    return {
      bean: {
        total: cap.total,
        nickname: cap.nick || '',
        avatarUrl: '',
        days: [],
        detailError: '来自 Loon 拦截（打开京东 App 时更新' + (at ? '，' + at : '') + '）',
        detailDebug: '',
      },
      cookie: '',
      refreshed: false,
    }
  }

  // String(err) 自带一个 "Error: " 前缀，外面还会再拼一次「拉取失败：」，
  // 不去掉就会出现「拉取失败：Error: Error: 京豆总数…」这种双层前缀。
  const why = lastErr ? String(lastErr).replace(/^Error:\s*/, '') : 'Cookie 可能过期了'
  const tried = triedLog.length ? `｜试过：${triedLog.join('；')}` : '｜试过：没有可用的 Cookie'
  throw new Error(why + tried)
}

// ---- Cookie 自检（App 里的「检查 Cookie」按钮用） ----
//
// 只打「用户信息」这一个接口，回答一个问题：这串 Cookie 现在到底能不能登录。
// 为什么需要它：拉取失败时，App 以前只显示一句「拉取失败：京豆总数拉取失败：…」，
// 分不清是「Cookie 没存进去」「Cookie 缺 pt_key」还是「Cookie 真过期了」，
// 只能靠猜。这里把三处来源挨个试一遍，把 retcode / 长度 / 有没有 pt_key 都摆出来。
//
// 先洗再试：以前是拿用户粘进来的原文直接请求，带着换行的那串进请求头会变形，
// 服务器回 retcode=1001，看起来像「Cookie 过期」，其实洗一下就好。
// 洗完还是 1001，就再拿精简版（只留 pt_key/pt_pin）试一次——
// 那是「一串里两个不同 pt_key」的典型症状。
//
// 精简版也被拒时，下结论之前必须先证明**接口本身没问题**，否则会把
// 「接口抽风 / 被 403 挡住」误判成「Cookie 失效」，让用户白抓一遍 Cookie。
// 所以再发一次不带 Cookie 的基准请求：它也回同样的 retcode，才说明接口正常、锅在 pt_key。
// 打一个登录态接口并解析。只做「解析 + 归类」，不下结论。
//   accepted = 服务器认这串（retcode 0）。**retcode 0 就是认**，哪怕它没给京豆数；
//              以前我把「没给 assetInfo」和「被拒」混在一起，会把 retcode=0 说成「也拒」。
//   ok       = accepted 且带了资产信息（只有这种才拿得到京豆数）
//   rc       = 服务器明确不认（retcode 非 0）
//   note     = **没法判断**：403、非 JSON、空响应——这类回答既不能证明 Cookie 有效，
//              也不能证明它失效。以前我把它当「被拒」用，结果把「备用接口被 403 挡住」
//              说成了「两个接口都不认，这串确实失效了」，是错的。
type ProbeResult = {
  ok: boolean
  accepted?: boolean
  rc?: any
  msg?: string
  body?: any
  note?: string
  status?: number
  // 成功/被认时是靠哪一套请求头通的（H5头 / App头 / PC头 / 裸头）
  used?: string
  // 每一套头都是请求本身挂了（超时/断网）——这时候不该去讨论 Cookie
  netFail?: boolean
  // 京东在 Set-Cookie 里对 pt_key 的表态：'dead' = 明确注销，'fresh' = 给了新的
  setCookie?: 'dead' | 'fresh' | ''
}

// 把 tryInfo 的结果翻译成探测结论。
// 关键点：**403 / 非 JSON / 空响应一律算「没法判断」**，不能当 Cookie 失效的证据。
function toProbe(r: {
  j: any
  ok: boolean
  accepted: boolean
  err: string
  summary: string
  used: string
  netFail: boolean
  setCookieKind: 'dead' | 'fresh' | ''
  freshKey: string
}): ProbeResult {
  const sc = r.setCookieKind
  if (r.ok) {
    const j = r.j
    const asset = (j && j.data && j.data.assetInfo) || (j && j.assetInfo) || {}
    return { ok: true, accepted: true, rc: '0', body: asset, used: r.used, setCookie: sc }
  }
  if (r.accepted) return { ok: false, accepted: true, rc: '0', body: {}, used: r.used, setCookie: sc }
  if (r.j) return { ok: false, accepted: false, rc: r.j.retcode, msg: r.j.msg, note: r.summary, setCookie: sc }
  // 一套头都没拿到 JSON：403 之类。这是「没法判断」，note 里带每套头各自的原因
  return { ok: false, note: r.summary, netFail: r.netFail, setCookie: sc }
}

export async function probeCookie(cookie: string, timeoutMs = 8000): Promise<string> {
  const raw = String(cookie || '').trim()
  if (!raw) return '没有这串'
  const info = cookieInfo(raw)
  const ck = normalizeCookie(raw)
  if (!/(?:^|;\s*)pt_key=/.test(ck)) {
    // 缺 pt_key 就别浪费一次网络请求，直接把问题说出来
    return `缺 pt_key（${info}，可能没复制全）`
  }
  const tag = raw.length === ck.length ? `${ck.length} 字符` : info
  // 补丁九：APP 态**不再直接判死刑**（补丁八那个结论是错的，见 cookieFlavor 注释）。
  // 改成按形态排端点顺序：APP 态先试带 sceneval=2 的 APP 场景 URL。
  const urls = infoUrlOrder(raw)
  try {
    let r: ProbeResult | null = null
    let rLabel = ''
    const epNotes: string[] = []
    for (let i = 0; i < urls.length; i++) {
      const u = urls[i]
      const rr = toProbe(
        await tryInfo(u.url, ck, timeoutMs, 'https://home.m.jd.com/', 'https://home.m.jd.com', i === 0 ? 3 : 1),
      )
      if (!r) {
        r = rr
        rLabel = u.label
      }
      if (rr.ok) {
        const via = u.label !== 'me-api' ? `，靠${u.label}才通` : ''
        const headNote = rr.used && rr.used !== 'H5头' ? `，靠${rr.used}才通` : ''
        return `正常（京豆 ${rr.body.beanNum}，${tag}${via}${headNote}）`
      }
      epNotes.push(`${u.label} ${rr.note || (rr.rc != null ? `retcode=${rr.rc}` : '没通')}`)
      if (rr.netFail) break
    }
    if (!r) r = toProbe(await tryInfo(INFO_URL, ck, timeoutMs, 'https://home.m.jd.com/', 'https://home.m.jd.com', 1))
    // 断网/超时：连服务器都没问到，别把后面那一堆「基准请求」「备用接口」也跑一遍
    // （全是白等），直接说网络不通。
    if (r.netFail) return `请求失败：京东接口连不上（${tag}）`
    if (r.accepted) return `登录正常，但接口没给京豆数（${tag}）`

    // 整串被判 not login：拿精简版再试一次，能过就说明是串里有多余/重复字段
    const slim = slimCookie(ck)
    if (slim && slim !== ck) {
      const r2 = toProbe(await tryInfo(urls[0].url, slim, timeoutMs, 'https://home.m.jd.com/', 'https://home.m.jd.com', 3))
      if (r2.ok) return `正常（京豆 ${r2.body.beanNum}，${tag}，但只认精简版：整串里有干扰字段）`
    }

    // **Set-Cookie 是服务器亲口说的，比下面那一堆推理都硬**，所以先看它：
    //   dead  → 京东明确把 pt_key 注销了。不用再打基准请求和备用接口（省请求、也省风控额度）
    //   fresh → 服务器认了并续期了一串新的 pt_key，那这串 Cookie 其实没死
    if (r.setCookie === 'dead') {
      return `pt_key 已被京东注销：服务器在 Set-Cookie 里明确清掉了 pt_key（${tag}）→ 这串确实失效了，必须重新抓（这是服务器亲口说的，不是推测）`
    }
    if (r.setCookie === 'fresh') {
      return `pt_key 被京东续期了：服务器在 Set-Cookie 里回了一串新的 pt_key（${tag}）→ 这串没死，点一次「刷新京豆」让它用新的再试`
    }

    // 到了这里只知道「me-api 不认这串」。要下「Cookie 失效」的结论，
    // 还得证明接口本身是正常的——所以再发一次**不带 Cookie** 的请求当基准：
    //   基准也回 1001 → 接口正常，问题在这串 pt_key，可以放心说「要重新抓」；
    //   基准回别的 → 接口本身状态不对，不能怪 Cookie，结论待定。
    const base = toProbe(await tryInfo(INFO_URL, '', timeoutMs, 'https://home.m.jd.com/', 'https://home.m.jd.com', 1))
    const alt = toProbe(await tryInfo(ALT_URL, ck, timeoutMs, 'https://wq.jd.com/', undefined, 3))

    const parts: string[] = []
    if (r.rc == null) parts.push(`me-api 三套头都没通：${r.note}（${tag}）`)
    else parts.push(`me-api 被拒：retcode=${r.rc}${r.msg ? ' ' + r.msg : ''}（${tag}）`)
    // 补丁九：把试过的端点都摆出来，避免再出现「只试了一个端点就下结论」
    if (epNotes.length > 1) parts.push(`试过端点：${epNotes.join(' / ')}`)

    // 2026-12-10 纠正补丁十：缺 thor/wskey **不是** 1001 的原因。
    // 硬证据：青龙面板的 jd_checkCookie.ts 只用 pt_key=app_open…; pt_pin=…
    // 两个字段（没有 thor/wskey）打 me-api 就返回 retcode=0。
    // 真正相关的是 pt_key 本身：签发端（app_open=App票 / AAJ=网页票）、新鲜度。
    // p.3.cn 是公开查价接口，未登录也会吐一堆统计 Cookie 和 pt_key，
    // 那种 pt_key 是游客态/无效的 —— 缺 thor/wskey 只是「这不像登录态」的标志，
    // 不是因果。诊断改为看 pt_key 前缀和字段组合，并给出可靠改法。
    const comp = cookieCompleteness(raw)
    const pkVal = (String(raw || '').match(/(?:^|;\s*)pt_key=([^;]+)/) || [])[1] || ''
    const pkKind = !pkVal ? '无 pt_key'
      : /^app_open/.test(pkVal) ? 'app_open（App 登录票）'
        : /^AAJ/.test(pkVal) ? 'AAJ（网页登录票）'
          : '其他前缀(' + pkVal.slice(0, 6) + ')'
    const pkVague = pkVal && !/^(app_open|AAJ)/.test(pkVal)
    const lack = comp.missing.filter((f) => f === 'thor' || f === 'wskey')
    parts.push(
      `Cookie 诊断：pt_key=${pkKind}${pkVal ? '，' + pkVal.length + ' 字符' : ''}；` +
        `字段有 ${comp.has.join('/') || '无'}${lack.length ? '，缺 ' + lack.join('、') : ''}`,
    )
    if (!pkVal) {
      parts.push(`这串没有 pt_key → me-api 必然 1001。请在京东 App 登录状态下重新抓（确认 App 里是已登录的）`)
    } else if (pkVague) {
      parts.push(
        `pt_key 前缀不像有效登录票（既非 app_open 也非 AAJ）→ 多半是 Loon 抓到了 p.3.cn 查价接口的游客态串。` +
          `改法：在京东 App 里进「我的」→ 点京豆那一栏，让 Loon 抓 api.m.jd.com 的请求头`,
      )
    } else {
      parts.push(
        `pt_key 是登录票格式但仍 1001 → 大概率是这张票已过期/被风控，或在 App 里退出登录后抓到了旧串。` +
          `改法：在京东 App 里退出再重新登录一次，然后进「我的」→ 点京豆栏重新抓`,
      )
    }

    if (base.rc == null) {
      parts.push(`基准请求（不带 Cookie）${base.note} → 接口状态不明，结论待定，先别急着重抓`)
    } else if (!base.ok && String(base.rc) === String(r.rc)) {
      parts.push(`基准请求（不带 Cookie）也回 retcode=${base.rc} → 接口本身正常，是这串 pt_key 不被接受，需要重新抓`)
    } else if (base.ok) {
      parts.push('基准请求（不带 Cookie）居然也登录成功 → 接口行为异常，结论待定，先别急着重抓')
    } else {
      parts.push(`基准请求（不带 Cookie）回 retcode=${base.rc} → 接口行为和带 Cookie 时不一致，结论待定`)
    }

    if (alt.accepted) parts.push('wq.jd.com 认这串 → Cookie 还有效，是查京豆这个接口不认')
    else if (alt.rc == null) parts.push(`wq.jd.com 三套头都没通（${alt.note}），没法用它对照`)
    else parts.push(`wq.jd.com 也拒（retcode=${alt.rc}）`)

    return parts.join('；')
  } catch (e) {
    return '请求失败：' + String(e).slice(0, 50) + `（${tag}）`
  }
}
