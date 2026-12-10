import {
  Button,
  HStack,
  Image,
  List,
  Navigation,
  NavigationStack,
  Path,
  Script,
  Section,
  SecureField,
  Text,
  TextField,
  Widget,
  fetch,
  useEffect,
  useState,
} from 'scripting'
import {
  parseSlots,
  slotsLabel,
  isCookieExpired,
  notifyCookieExpired,
  clearCookieExpiredFlag,
  fetchBeanAuto,
  probeCookie,
  getStoredCookie,
  getBoxJsCookie,
  cookieSig,
  cookieCompleteness,
  loadAppProfile,
  appProfileLabel,
  probeIsLogin,
  getBoxJsBeanTotal,
  normalizeCookie,
  cookieInfo,
  cookieFlavor,
  echoHeader,
  type DayBean,
} from './utils'

const root = Path.join(FileManager.appGroupDocumentsDirectory, Script.name)
const prefPath = Path.join(root, 'preference.json')
const cachePath = Path.join(root, 'cache.json')
const avatarPath = Path.join(root, 'avatar.jpg')

// 上次真正写盘的设置内容，用来避免每敲一个字就 reloadAll 一次。
let lastSavedPref = ''

// ---- 本地存储：写要看得见失败 ----
//
// 2026-12-09 用户截图里「共享域：没有」「小组件读到 Cookie 0 字符」，
// 说明 App 存进去的 Cookie 小组件压根没读到。但以前写盘全是
// `try { 共享域 + preference.json } catch {}` 一把包住：只要其中一步抛错
// （比如建目录失败），**两处都写不进去，而且没有任何提示**——
// 表现就是「我明明填了 Cookie，小组件还是读不到」，只能靠猜。
// 现在两处各写各的，谁失败谁报错，错误留到自检里显示。

let lastWriteError = ''
// 输入框里的值是从哪来的：共享域 / preference.json / 手动粘贴
let cookieOrigin = '手动粘贴'

function ensureDir(p: string) {
  // Scripting 的 createDirectorySync 第二参数是「是否建中间目录」，有的版本签名不同，
  // 两种都试一遍，别因为一个签名问题把整次保存废掉
  try {
    if (!FileManager.existsSync(p)) FileManager.createDirectorySync(p, true)
  } catch (e) {}
  try {
    if (!FileManager.existsSync(p)) FileManager.createDirectorySync(p)
  } catch (e) {}
}

// 写本地 Cookie：共享域和 preference.json 互相独立，返回空串 = 全成功
function saveCookieLocal(ck: string, slotsText: string): string {
  let err = ''
  try {
    Storage.set('jd_cookie', ck, { shared: true })
  } catch (e) {
    err += '共享域写入失败：' + String(e).slice(0, 60) + '；'
  }
  try {
    ensureDir(root)
    FileManager.writeAsStringSync(prefPath, JSON.stringify({ cookie: ck, slots: slotsText }))
  } catch (e) {
    err += 'preference.json 写入失败：' + String(e).slice(0, 60) + '；'
  }
  return err
}

// 本地存储体检：共享域能不能写、能不能读回来；preference.json 在不在、有没有 Cookie。
// 「能写」和「写成功」是两回事——只有真写进去再读回来，才说明小组件那边读得到。
function storageReport(): string[] {
  const rows: string[] = []
  const probe = 'probe-' + Date.now()
  try {
    Storage.set('jdbean_storage_probe', probe, { shared: true })
    const back: any = Storage.get('jdbean_storage_probe', { shared: true })
    try {
      Storage.remove('jdbean_storage_probe', { shared: true })
    } catch (e) {}
    rows.push(
      back === probe
        ? '共享域读写：正常（写进去读得回来）'
        : `共享域读写：异常（写进去读出来是 ${JSON.stringify(back)}）`,
    )
  } catch (e) {
    rows.push('共享域读写：失败 ' + String(e).slice(0, 60))
  }
  try {
    if (!FileManager.existsSync(prefPath)) {
      rows.push('preference.json：不存在（App 一次都没存成功过）')
    } else {
      const raw = FileManager.readAsStringSync(prefPath) || ''
      let pref: any = null
      try {
        pref = JSON.parse(raw)
      } catch (e) {}
      const ck = pref && pref.cookie ? String(pref.cookie) : ''
      rows.push(`preference.json：可读，${ck ? `有 Cookie ${ck.length} 字符` : '里面没有 Cookie'}`)
    }
  } catch (e) {
    rows.push('preference.json：读取失败 ' + String(e).slice(0, 60))
  }
  if (lastWriteError) rows.push('上次保存出错：' + lastWriteError)
  return rows
}

// 更新时间点是用户在 App 里填的（默认 9:00、15:00、21:00），
// 存在共享域 'jd_refresh_slots'，两个京东小组件共用。
function nextSlot(now: Date, slots: number[]): Date {
  for (const h of slots) {
    const d = new Date(now)
    d.setHours(h, 0, 0, 0)
    if (d.getTime() > now.getTime()) return d
  }
  const d = new Date(now)
  d.setDate(d.getDate() + 1)
  d.setHours(slots[0], 0, 0, 0)
  return d
}

function fmtSlot(d: Date): string {
  const pad = (n: number) => (n < 10 ? '0' + n : '' + n)
  return `${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

// 当前这个更新点：最近过去的那个。
function currentSlot(now: Date, slots: number[]): Date {
  let slot = -1
  for (const h of slots) {
    if (now.getHours() >= h) slot = h
  }
  const d = new Date(now)
  if (slot === -1) d.setDate(d.getDate() - 1)
  d.setHours(slot === -1 ? slots[slots.length - 1] : slot, 0, 0, 0)
  return d
}

function fmtTime(d: Date): string {
  const pad = (n: number) => (n < 10 ? '0' + n : '' + n)
  return `${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

// 头像下载到本地文件，小组件里远程图经常加载失败，本地文件才稳。
async function downloadAvatar(url: string): Promise<string> {
  if (!url) return ''
  try {
    const res = await fetch(url, { method: 'GET' })
    const buf: ArrayBuffer = await res.arrayBuffer()
    if (!buf || buf.byteLength < 500) return ''
    FileManager.writeAsBytesSync(avatarPath, new Uint8Array(buf))
    return avatarPath
  } catch (e) {}
  return ''
}

// 取数逻辑（用户信息 + 京豆明细翻页汇总）和小组件共用 utils.tsx 的
// fetchBean()，这里不再单独维护一份，避免两边逻辑不一致。

function App() {
  const [cookie, setCookie] = useState<string>('')
  const [slotsText, setSlotsText] = useState<string>('9,15,21')
  const [loaded, setLoaded] = useState(false)
  const [total, setTotal] = useState<string>('')
  const [nickname, setNickname] = useState<string>('')
  const [avatarUrl, setAvatarUrl] = useState<string>('')
  const [avatarLocal, setAvatarLocal] = useState<string>('')
  const [days, setDays] = useState<DayBean[]>([])
  const [status, setStatus] = useState<string>('打开 App 后自动拉取…')
  // 「检查 Cookie」的结果，一行一处来源
  const [diag, setDiag] = useState<string>('')

  // auto=true 是打开 App 时自动拉，manual（点“刷新京豆”）永远拉。
  // 自动拉只在「最近过去的那个更新点还没有数据」时拉，和小组件用同一条规则。
  // 不能用“6 小时内已拉过”来判断——手动点一次刷新，
  // updatedTs 就刷成现在，小组件到下一个更新点一看“才过 4 小时”
  // 就直接跳过，自动更新就永远不跑（价格那个 2026-11-22 15:00
  // 就是这么错过的，这里是同一个问题，一起改掉）。
  // 也不再限定“9-22 点窗口”：晚上 23 点打开 App 时，如果 21 点那次
  // 没拉成（小组件被系统延后唤醒很常见），这时候正好补上。
  async function refresh(auto = false) {
    const now0 = new Date()
    const slots = parseSlots(slotsText)
    if (auto) {
      try {
        const cached: any = Storage.get('jdbean_cache', { shared: true })
        let ts = null
        try {
          ts = cached
            ? typeof cached === 'string'
              ? JSON.parse(cached).updatedTs
              : cached.updatedTs
            : null
        } catch (e) {
          ts = null
        }
        if (ts && ts >= currentSlot(now0, slots).getTime()) {
          setStatus(`这个更新点已经拉过，下次：${fmtSlot(nextSlot(now0, slots))}`)
          return
        }
      } catch (e) {}
    }
    setStatus('正在拉取…')
    try {
      // Cookie 优先用 BoxJs 里 Loon 新抓的（最新），再退回本地存的那串。
      // 以前这里先问 BoxJs 但小组件那边是反过来的（先读共享域里旧的），
      // 所以「重新抓了 Cookie，到点还是不更新」。现在两边统一走
      // utils 的 fetchBeanAuto：过期就换另一串重试，成功就把新的写回共享域，
      // 小组件下一次唤醒直接用新的。
      const r = await fetchBeanAuto({ boxjsMs: 1500, preferBoxJs: true, extraCookie: cookie })
      const bean = r.bean
      const ck = r.cookie
      const cookieSource = r.refreshed ? '新抓的 Cookie' : '本地存的 Cookie'
      // 用进去的那串是洗干净的（原样粘进来可能带换行/引号），
      // 回填到输入框也回填干净的，免得用户看着 2881 字符以为是好的。
      if (ck && ck !== cookie) setCookie(normalizeCookie(ck))
      let local = ''
      if (bean.avatarUrl) local = await downloadAvatar(bean.avatarUrl)
      if (!local && FileManager.existsSync(avatarPath)) local = avatarPath
      setTotal(String(bean.total))
      setNickname(bean.nickname)
      setAvatarUrl(bean.avatarUrl)
      setAvatarLocal(local)
      setDays(bean.days)
      const now = Date.now()
      const data = {
        total: bean.total,
        nickname: bean.nickname,
        avatarUrl: bean.avatarUrl,
        avatarPath: local,
        days: bean.days,
        updatedAt: fmtTime(new Date()),
        updatedTs: now,
        fromCache: false,
        error: '',
        detailError: bean.detailError,
        detailDebug: bean.detailDebug,
        // 记下这串 Cookie 的指纹，小组件据此判断「用户换了 Cookie」，
        // 换了就立刻重试，不用等下一个更新点。
        cookieSig: cookieSig(ck),
      }
      // 缓存和 Cookie 各写各的：缓存写失败不该让 Cookie 也存不上（反之亦然），
      // 以前它们挤在一个 try 里，一处抛错后面全都不执行，还没有任何提示。
      try {
        ensureDir(root)
        FileManager.writeAsStringSync(cachePath, JSON.stringify(data))
      } catch (e) {
        lastWriteError = '缓存写入失败：' + String(e).slice(0, 60) + '；'
      }
      try {
        Storage.set('jdbean_cache', data, { shared: true })
      } catch (e) {
        lastWriteError += '缓存写入共享域失败：' + String(e).slice(0, 60) + '；'
      }
      if (ck) lastWriteError = saveCookieLocal(normalizeCookie(ck), slotsText) || lastWriteError
      // Cookie 过期检查：总数拉到了但明细报了非 0 的 code（如 code=3），
      // 发一次通知提醒重抓；没过期就把上次的通知标记清掉。
      if (isCookieExpired('', bean.detailError || '')) {
        void notifyCookieExpired()
      } else {
        clearCookieExpiredFlag()
      }
      setStatus(
        `已更新：${fmtTime(new Date())}，下次：${fmtSlot(nextSlot(new Date(), slots))}` +
          (bean.detailError ? `；明细：${bean.detailError}` : '') +
          (bean.detailDebug ? `（${bean.detailDebug}）` : '') +
          `；Cookie来源：${cookieSource}`,
      )
      Widget.reloadAll()
    } catch (e) {
      // 是 Cookie 过期的话发一次通知提醒重抓（只发一次，修好后才再发）。
      if (isCookieExpired(String(e), '')) {
        void notifyCookieExpired()
      }
      // String(err) 自带「Error: 」前缀，去掉再显示，别出现双层前缀
      setStatus(
        '拉取失败：' +
          String(e).replace(/^Error:\s*/, '') +
          '\n已自动检查三处 Cookie，结果见下面「Cookie 自检」。',
      )
      // 失败就不用等用户再点按钮了，直接查一遍：
      // 输入框 / 共享域 / BoxJs 各是多少字符、能不能登录、小组件上次读到什么。
      void checkCookies()
    }
  }

  // 三处 Cookie 挨个自检：输入框 / 共享域 / BoxJs。
  // 拉取失败时用来分清是「没存进去」「格式脏」「缺 pt_key」还是「真过期了」。
  async function checkCookies() {
    setDiag('检查中…')
    const rows: string[] = []
    // 登录态鉴别结果（1=票活 / 0=票死 / 其它=测不了），最后用来生成顶部结论
    let islogin = ''
    // 先抄 App 真实 UA：有它才有「App真头」这一套请求头可试。
    await loadAppProfile(1500)
    rows.push(
      `App 真头：${appProfileLabel() || '没记到（Loon 通知里「App 特征：UA=…」有值才说明记到了）'}`,
    )
    let input = String(cookie || '').trim()
    const stored = getStoredCookie()
    const fromBoxJs = await getBoxJsCookie(2000)

    // 2026-12-10：这里有个能把人绕死的陷阱。
    // Loon 已经把新抓的、更完整的串写进 BoxJs 了，但输入框 / preference.json 里
    // 还留着上次手动粘贴的旧串。自检如果一直拿旧串去问，就永远 retcode=1001，
    // 看起来像「改了代码也没用」——其实新票压根没被测到。
    // 所以：BoxJs 那串更完整（登录字段更多，或字段一样但明显更长）就自动换上并落盘。
    let adopted = ''
    try {
      const cand = normalizeCookie(fromBoxJs)
      const cur = normalizeCookie(input || stored)
      if (cand && cand !== cur) {
        const a = cookieCompleteness(cur)
        const b = cookieCompleteness(cand)
        if (b.score > a.score || (b.score === a.score && cand.length > cur.length + 20)) {
          setCookie(cand)
          lastWriteError = saveCookieLocal(cand, slotsText) || lastWriteError
          cookieOrigin = 'BoxJs（Loon 抓的，已自动采用）'
          input = cand
          adopted = cand
        }
      }
    } catch (e) {}

    const sources = [
      { name: '输入框', v: input },
      { name: '共享域', v: stored },
      { name: 'BoxJs', v: adopted || fromBoxJs },
    ]
    if (adopted) {
      rows.push('⚠️ 输入框里原来是旧的，已自动换成 BoxJs 里 Loon 抓的那串（更完整）')
    }
    // 三处经常是**同一串**（用户截图里输入框和 BoxJs 都是 2875 字符）。
    // 同一串只探一次：京东对同一 pt_key 的高频请求有风控，
    // 「并发请求过高会被当成单设备多线程模拟机器人，直接封禁」——
    // 自检本来是帮忙的，不能因为多打几次请求把 pt_key 打死。
    const probeCache = new Map<string, string>()
    for (const s of sources) {
      if (!s.v) {
        rows.push(`${s.name}：没有`)
        continue
      }
      // 先报「这串长什么样」（多少字符、整理掉多少、有没有重复 pt_key），
      // 再报「能不能登录」。分开看才知道是格式问题还是真过期。
      const sig = cookieSig(s.v)
      let verdict = probeCache.get(sig)
      if (verdict == null) {
        verdict = await probeCookie(s.v)
        probeCache.set(sig, verdict)
      } else {
        verdict = `${verdict}（和上面同一串，不重复探测）`
      }
      rows.push(`${s.name}：${cookieInfo(s.v)}｜${verdict}`)
    }
    if (input && stored) {
      rows.push(`输入框和共享域：${cookieSig(input) === cookieSig(stored) ? '同一串' : '不是同一串'}`)
    }
    if (input && fromBoxJs) {
      // 截图里输入框和 BoxJs 是同一串 2875 字符，说明「重新抓的」其实就是同一份，
      // 写出来比让用户自己比长度靠谱
      rows.push(`输入框和 BoxJs：${cookieSig(input) === cookieSig(fromBoxJs) ? '同一串（不是新抓的）' : '不是同一串'}`)
    }
    rows.push(`输入框的值来自：${cookieOrigin}`)

    // Cookie 形态：只影响「先试哪个端点」，不是能不能用的判据。
    // 补丁九纠正了补丁八的错判：APP 态 Cookie 是能用的（青龙脚本全靠它），
    // 之前失败是因为请求没带 sceneval=2（APP 场景标记），不是「登录态分端」。
    const flavor = cookieFlavor(input || stored || fromBoxJs)
    if (flavor.kind === 'app') {
      rows.push(`Cookie 形态：APP 态（${flavor.why}）→ 会先试带 sceneval=2 的 APP 场景接口`)
    } else if (flavor.kind === 'web') {
      rows.push('Cookie 形态：网页态（AAJ 开头）→ 先试普通接口')
    } else if (flavor.why) {
      rows.push(`Cookie 形态：认不出（${flavor.why}）`)
    }

    // 本地存储到底能不能写——「共享域：没有」+「小组件读到 0 字符」时，
    // 十有八九是这里出了问题，以前被 try/catch 吞掉了。
    rows.push(...storageReport())

    // 请求头自检：手动塞进 headers 的 Cookie 到底有没有真的发出去。
    // iOS 的 URLSession 在 httpShouldSetCookies 为真时会用 cookie 存储里的值
    // **覆盖**手动设置的 Cookie 头——要真是这样，那传什么 Cookie 都没用，
    // 再怎么重抓都是 1001。这一行就是用来排除（或坐实）它的。
    const probeCk = normalizeCookie(input || stored || fromBoxJs)
    if (probeCk) {
      rows.push('请求头自检：' + (await echoHeader(probeCk)))
      // 跟 me-api 无关的登录态判据：票到底是活的还是死的。
      // 这行是「该换接口」和「该重新登录」的分水岭，比在 me-api 上反复换头有用得多。
      islogin = await probeIsLogin(probeCk)
      rows.push('登录态鉴别：' + islogin)
    }

    // 截图 4 里最关键的一条线索：App 顶部还显示着「你就是韭菜吖 6609 京豆」，
    // 说明**以前确实成功过**，请求头这条路是通的，问题只在这串 Cookie 上。
    // 把上次成功用的指纹和现在这串摆在一起比，才知道「是不是换过一串新的」。
    try {
      let cached: any = null
      try {
        cached = Storage.get('jdbean_cache', { shared: true })
      } catch (e) {}
      if (!cached && FileManager.existsSync(cachePath)) {
        try {
          cached = JSON.parse(FileManager.readAsStringSync(cachePath) || '{}')
        } catch (e) {}
      }
      if (cached && cached.updatedAt) {
        rows.push(`上次成功：${cached.nickname || '（无昵称）'} ${cached.total} 京豆，${cached.updatedAt}`)
        if (cached.cookieSig && probeCk) {
          rows.push(
            `上次成功用的 pt_key 和现在这串：${
              cached.cookieSig === cookieSig(probeCk) ? '是同一个（要么没换过，要么已经过期了）' : '不是同一个'
            }`,
          )
        }
      } else {
        rows.push('上次成功：没有记录（这串 Cookie 从来没成功拉到过）')
      }
    } catch (e) {}
    // Loon 截到的京豆数（jdprice/JdCaptureBean.js）。
    // 直连 me-api 这条路已经被证实走不通（退出重登仍 1001），所以这个数才是主力。
    try {
      const cap = await getBoxJsBeanTotal(1500)
      rows.push(
        cap
          ? `Loon 截到的京豆数：${cap.total}${cap.nick ? '（' + cap.nick + '）' : ''}，更新于 ${
              cap.at ? cap.at.slice(0, 16).replace('T', ' ') : '未知'
            }`
          : 'Loon 截到的京豆数：还没有（打开京东 App 进「我的」，让它请求一次就会记下来）',
      )
    } catch (e) {}

    // 小组件是另一个进程，App 里检查通过不代表它也能读到——
    // 这里把小组件上一次运行时自己记的「读到多少字符」摆出来对照。
    try {
      const seen: any = Storage.get('jdbean_widget_seen', { shared: true })
      if (seen) {
        rows.push(
          `小组件 ${seen.at || ''}：本地读到 Cookie ${seen.cookieLen || 0} 字符` +
            (seen.usedLen
              ? `，实际用的是 ${seen.usedLen} 字符（${seen.usedLocal ? '本地那串' : 'BoxJs/其它来源'}）`
              : '') +
            `${seen.fetched ? '，拉取成功' : '，拉取失败'}`,
        )
        if (seen.lastErrorFull) rows.push(`小组件原因：${seen.lastErrorFull}`)
      } else {
        rows.push('小组件：还没有运行记录（到更新点或打开 App 后会写一条）')
      }
    } catch (e) {}
    // 自检内容很长（二十多行），用户不该为了看一行结论一路滚到底。
    // 把最关键的判断提到最上面，下面再是证据。
    const verdict = /^1/.test(islogin)
      ? '✅ 票是活的 → 问题在 me-api 这个接口（风控/签名），该换取数接口，别再动 Cookie'
      : /^0/.test(islogin)
        ? '❌ 票已失效 → 到京东 App 退出登录重新登录，然后重抓一次即可'
        : '⚠️ 鉴别接口没通，暂时判断不了；先看上面前两行的具体报错'
    rows.unshift('【结论】' + verdict)
    setDiag(rows.join('\n'))
  }

  useEffect(() => {
    try {
      const v: any = Storage.get('jd_cookie', { shared: true })
      if (typeof v === 'string' && v.trim()) {
        setCookie(normalizeCookie(v))
        cookieOrigin = '共享域'
      }
    } catch (e) {}
    if (FileManager.existsSync(prefPath)) {
      try {
        const pref = JSON.parse(FileManager.readAsStringSync(prefPath) || '{}')
        if (pref.cookie) {
          // 早先版本可能把带换行/引号的一整段原样存进来了（粘的时候带进来的），
          // 打开 App 时顺手洗一遍，并告诉用户洗掉了什么——
          // 不然他会以为自己填的是对的，一直找不到为什么「Cookie 更新了还是失败」。
          const raw = String(pref.cookie)
          const clean = normalizeCookie(raw)
          if (clean !== raw.trim()) {
            setDiag(`输入框里的 Cookie 已自动整理：${cookieInfo(raw)}\n点「保存并验证 Cookie」把整理后的存下来。`)
          }
          setCookie(clean)
          cookieOrigin = 'preference.json'
          // 2026-12-10：小组件一直报「本地读到 Cookie 0 字符」，根因就在这儿。
          // 共享域里从来没有 jd_cookie —— App 只是把值放进了内存和 preference.json，
          // 只有用户手动点「保存」时才会写共享域。于是小组件（另一个进程）读本地永远 0 字符，
          // 只能绕道去问 BoxJs，多花 1.5 秒、还可能问不到。
          // 从 preference.json 读到就顺手补写进共享域，一次修好。
          try {
            const shared: any = Storage.get('jd_cookie', { shared: true })
            if (!(typeof shared === 'string' && shared.trim())) {
              Storage.set('jd_cookie', clean, { shared: true })
            }
          } catch (e) {}
        }
        if (pref.slots) setSlotsText(String(pref.slots))
      } catch (e) {
        console.error('Failed to parse preference', e)
      }
    }
    // 共享域优先：两边共用同一份刷新时间，改一边两边都生效，
    // 共享域里的值会覆盖上面 preference.json 里旧的那份。
    try {
      const v: any = Storage.get('jd_refresh_slots', { shared: true })
      if (v != null && String(v).trim()) setSlotsText(String(v))
    } catch (e) {}
    if (FileManager.existsSync(cachePath)) {
      try {
        const cached = JSON.parse(FileManager.readAsStringSync(cachePath) || '{}')
        if (cached.total != null) setTotal(String(cached.total))
        if (cached.nickname) setNickname(cached.nickname)
        if (cached.avatarUrl) setAvatarUrl(cached.avatarUrl)
        if (cached.avatarPath) setAvatarLocal(cached.avatarPath)
        if (Array.isArray(cached.days)) setDays(cached.days)
        if (cached.updatedAt) setStatus(`上次更新：${cached.updatedAt}`)
      } catch (e) {}
    }
    if (FileManager.existsSync(avatarPath)) setAvatarLocal(avatarPath)
    setLoaded(true)
  }, [])

  // 只有设置真的变了才写盘 + 刷新小组件。
  // 以前依赖数组里的 cookie / slotsText 每敲一个字符就变一次：
  // 粘贴一长串 Cookie 等于连打几十次 Widget.reloadAll()。
  // iOS 一天给小组件的刷新额度只有几十次，这么一烧，
  // 到更新点系统就不给唤醒了——小组件「到点不刷新」多半是这么来的。
  useEffect(() => {
    if (!loaded) return
    const payload = JSON.stringify({ cookie: normalizeCookie(cookie), slots: slotsText })
    if (payload === lastSavedPref) return
    const timer = setTimeout(() => {
      lastSavedPref = payload
      // 写盘写整理后的：输入框里可能还带着换行/引号，原样落盘
      // 会让小组件那边（另一个进程）也读到脏串。
      const clean = normalizeCookie(cookie)
      lastWriteError = clean ? saveCookieLocal(clean, slotsText) : ''
      // 刷新时间点单独写：它和 Cookie 没关系，Cookie 写失败也不该连累它
      try {
        Storage.set('jd_refresh_slots', slotsText, { shared: true })
      } catch (e) {
        lastWriteError += '刷新时间写入失败：' + String(e).slice(0, 40) + '；'
      }
      try {
        Widget.reloadAll()
      } catch (e) {}
    }, 800)
    return () => {
      try {
        clearTimeout(timer)
      } catch (e) {}
    }
  }, [cookie, slotsText, loaded])

  // 设置加载完后自动拉一次（按更新点那个规则）
  useEffect(() => {
    if (!loaded) return
    // 每次打开 App 都要求小组件重载一次：如果之前小组件因为旧版本没带刷新策略
    // 「死」在没有下次唤醒的状态，或者刚换了 Cookie / 刚更新了脚本，
    // 这一次 reloadAll 能让它重新跑一遍并按新的更新点申请唤醒。
    // 只在打开时做一次，不会像以前那样每敲一个字符就刷一次。
    try {
      Widget.reloadAll()
    } catch (e) {}
    refresh(true)
  }, [loaded])

  const today = days.length > 0 ? days[days.length - 1] : null
  const yesterday = days.length > 1 ? days[days.length - 2] : null

  return (
    <NavigationStack>
      <List navigationTitle="京东京豆">
        <Section header={<Text>京豆总数</Text>}>
          <HStack>
            {avatarLocal ? (
              <Image filePath={avatarLocal} resizable frame={{ width: 40, height: 40 }} />
            ) : avatarUrl ? (
              <Image imageUrl={avatarUrl} resizable frame={{ width: 40, height: 40 }} />
            ) : null}
            <Text>{nickname || '京东账号'}</Text>
            <Text fontWeight="bold">{total || '—'} 京豆</Text>
          </HStack>
          <Text foregroundStyle="secondaryLabel">{status}</Text>
          <Button title="刷新京豆" action={() => refresh()} />
        </Section>
        <Section header={<Text>今日 / 昨日</Text>}>
          <HStack>
            <Text>今日净收入</Text>
            <Text fontWeight="bold">
              {today ? `${today.income + today.expense > 0 ? '+' : ''}${today.income + today.expense}` : '—'}
            </Text>
            <Text foregroundStyle="secondaryLabel">
              {today ? `收入 +${today.income} / 支出 ${today.expense}` : ''}
            </Text>
          </HStack>
          <HStack>
            <Text>昨日净收入</Text>
            <Text fontWeight="bold">
              {yesterday
                ? `${yesterday.income + yesterday.expense > 0 ? '+' : ''}${yesterday.income + yesterday.expense}`
                : '—'}
            </Text>
            <Text foregroundStyle="secondaryLabel">
              {yesterday ? `收入 +${yesterday.income} / 支出 ${yesterday.expense}` : ''}
            </Text>
          </HStack>
        </Section>
        <Section header={<Text>最近 7 天</Text>}>
          {days.length === 0 ? (
            <Text foregroundStyle="secondaryLabel">暂无数据，刷新一次就有</Text>
          ) : (
            days
              .slice()
              .reverse()
              .map((d) => (
                <HStack>
                  <Text>{d.date}</Text>
                  <Text fontWeight="bold">
                    {d.income + d.expense > 0 ? '+' : ''}
                    {d.income + d.expense}
                  </Text>
                  <Text foregroundStyle="secondaryLabel">
                    +{d.income} / {d.expense}
                  </Text>
                </HStack>
              ))
          )}
        </Section>
        <Section header={<Text>京东 Cookie</Text>}>
          <HStack>
            <Text>Cookie</Text>
            <SecureField title="粘贴京东 Cookie..." value={cookie} onChanged={setCookie} />
          </HStack>
          <Text foregroundStyle="secondaryLabel">
            和京东价格那个小组件共用同一个 Cookie，填过一次就不用再填；也可以用 Loon 抓（Jd.lpx），Cookie 会自动写进 BoxJs。每次刷新优先用输入框里这串，再试 BoxJs 里 Loon 新抓的，最后用本地存的。粘进来的串会自动整理（去掉 Cookie: 前缀、换行、引号、重复的 pt_key），整理前后多少字符会写在下面。Cookie 只存在手机本地，不会上传云端，也不要提交到 GitHub。
          </Text>
          <Button
            title="保存并验证 Cookie"
            action={async () => {
              const raw = String(cookie || '').trim()
              if (!raw) {
                setDiag('输入框是空的，先把 Cookie 粘进来')
                return
              }
              // 先把格式洗干净再验证：粘带换行的 2881 字符时，
              // 直接拿原文去请求会被判 not login，洗一下往往就能用了。
              const ck = normalizeCookie(raw)
              const info = cookieInfo(raw)
              setDiag(`验证中…（${info}）`)
              const r = await probeCookie(raw)
              if (/^正常/.test(r)) {
                // 验证通过才写盘，不覆盖还能用的那串。
                // 写完把结果说出来——以前这里也是 try/catch 吞掉，
                // 存失败的话用户会一直以为「存好了」，下次打开又读不到。
                const writeErr = saveCookieLocal(ck, slotsText)
                lastWriteError = writeErr
                lastSavedPref = JSON.stringify({ cookie: ck, slots: slotsText })
                cookieOrigin = '手动粘贴'
                setDiag(
                  `${info}\n验证：${r}\n` +
                    (writeErr ? `⚠️ 保存出错：${writeErr}` : '已保存到共享域和 preference.json。'),
                )
              } else {
                // 最常见的误会：以为「重新抓了」，其实抓到的还是同一串旧 Cookie。
                // 指纹只认 pt_key，一样就是同一串，直接说出来，省得反复试。
                const stored = getStoredCookie()
                const same = !!stored && cookieSig(stored) === cookieSig(ck)
                setDiag(
                  `${info}\n验证：${r}` +
                    (same
                      ? '\n⚠️ 这串的 pt_key 和已经存着的那串完全一样，说明不是新抓的——重新抓一次才有用。'
                      : '\n没有写入（不覆盖还能用的那串）。'),
                )
                return
              }
              // 输入框也换成干净的那串，别让用户下次打开又看到 2881 字符
              if (ck !== raw) setCookie(ck)
              // 立刻让小组件用新 Cookie 重跑一次，不用等下一个更新点
              Widget.reloadAll()
              refresh()
            }}
          />
        </Section>
        <Section header={<Text>Cookie 自检</Text>}>
          <Button title="检查三处 Cookie" action={() => checkCookies()} />
          {diag ? <Text foregroundStyle="secondaryLabel">{diag}</Text> : null}
          <Text foregroundStyle="secondaryLabel">
            拉取失败时点一下：分别用「输入框 / 共享域 / BoxJs」里的 Cookie 各请求一次京豆总数。
            每行先报这串长什么样（多少字符、整理掉多少、pt_key 多长、有没有重复的 pt_key），
            再报能不能登录——缺 pt_key、被服务器拒（retcode），还是请求超时。
            被拒时会再拿精简版（只留 pt_key/pt_pin）试一次，并发一次**不带 Cookie 的基准请求**：
            基准也回同样的 retcode，才说明接口本身正常、问题在这串 pt_key；
            基准回别的，就写「结论待定」，不会让你白抓一遍 Cookie。
            最后还会报本地存储能不能写（共享域写进去读不读得回来、preference.json 在不在）。
          </Text>
        </Section>
        <Section header={<Text>刷新时间</Text>}>
          <HStack>
            <Text>更新时间点</Text>
            <TextField title="9,15,21" value={slotsText} onChanged={setSlotsText} />
          </HStack>
          <Text foregroundStyle="secondaryLabel">
            填整点小时，用逗号隔开，例如 9,15,21；也可以写 9:00,15:00（分钟忽略）。小组件会在这些时间点各拉一次新数据。
          </Text>
          <Text foregroundStyle="secondaryLabel">
            当前生效：{slotsLabel(parseSlots(slotsText))}。和价格那个小组件共用同一份设置，在这边改了，那边也跟着变。
          </Text>
          <Button title="恢复默认（9,15,21）" action={() => setSlotsText('9,15,21')} />
        </Section>
        <Section header={<Text>说明</Text>}>
          <Text foregroundStyle="secondaryLabel">
            参考脑瓜（anker1209）京东合一 v2 的京豆统计：总数来自京东用户信息接口，今日 / 昨日和 7 天走势来自京豆收支明细接口，按天汇总收入和支出。小组件到更新点（{slotsLabel(parseSlots(slotsText))}）会自己拉一次新数据，拉不到就显示旧数据，不会转圈。打开 App
            时也按更新点这个规则自动拉；点“刷新京豆”随时都能手动拉。
          </Text>
        </Section>
        <Section>
          <Button
            title="清空京豆缓存"
            action={() => {
              try {
                Storage.remove('jdbean_cache', { shared: true })
              } catch (e) {}
              if (FileManager.existsSync(cachePath)) {
                FileManager.removeItemSync(cachePath)
              }
              setTotal('')
              setDays([])
              setStatus('缓存已清空，打开 App 会重新拉取')
              Widget.reloadAll()
            }}
          />
          <Button title="预览小组件" action={() => Widget.preview()} />
        </Section>
      </List>
    </NavigationStack>
  )
}

Navigation.present({ element: <App /> })
  .catch((err) => console.error(err))
  .finally(() => Script.exit())
