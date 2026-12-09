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
  const s = String(cookie || '').trim()
  if (!s) return ''
  const m = s.match(/(?:^|;\s*)pt_key=([^;]+)/)
  const key = m ? m[1] : s
  return `${key.length}:${key.slice(0, 10)}:${key.slice(-6)}`
}

// 本地能拿到的 Cookie（都不走网络，小组件里最快）：
// 1) Storage 共享域（价格 App / 本 App 写进去的）
// 2) 本项目的 preference.json
export function getStoredCookie(): string {
  try {
    const v: any = Storage.get('jd_cookie', { shared: true })
    if (typeof v === 'string' && v.trim()) return v.trim()
  } catch (e) {}
  try {
    const root = Path.join(FileManager.appGroupDocumentsDirectory, Script.name)
    const prefPath = Path.join(root, 'preference.json')
    if (FileManager.existsSync(prefPath)) {
      const pref = JSON.parse(FileManager.readAsStringSync(prefPath) || '{}')
      if (pref.cookie) return String(pref.cookie).trim()
    }
  } catch (e) {}
  return ''
}

// 抓到新的就写回共享域，价格那个小组件/App 也跟着用新的。
export function saveSharedCookie(cookie: string): void {
  const s = String(cookie || '').trim()
  if (!s) return
  try {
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
    const res = await fetchWithTimeout(url, { method: 'GET' }, ms)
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

const INFO_URL = 'https://me-api.jd.com/user_new/info/GetJDUserInfoUnion?isLogin=1'
const DETAIL_API = 'https://api.m.jd.com/client.action?functionId=getJingBeanBalanceDetail'
const DETAIL_H5 = 'https://bean.m.jd.com/beanDetail/detail.json'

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
  opts?: { infoTimeoutMs?: number; pageTimeoutMs?: number; maxPages?: number },
): Promise<BeanResult> {
  const infoTimeoutMs = (opts && opts.infoTimeoutMs) || 8000
  const pageTimeoutMs = (opts && opts.pageTimeoutMs) || 5000
  const maxPages = (opts && opts.maxPages) || 8

  // 只带 UA + Cookie 时，京东偶尔会回 retcode=0 但 data 里没有 assetInfo
  // （看起来像「Cookie 没更新成功」，其实是请求头不像 App/网页端）。
  // 把 App/H5 都会带的几个头补齐，成本为零。
  const headers: any = {
    'User-Agent':
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148',
    Accept: 'application/json, text/plain, */*',
    'Accept-Language': 'zh-CN,zh;q=0.9',
    Referer: 'https://home.m.jd.com/',
    Origin: 'https://home.m.jd.com',
    Cookie: cookie,
  }
  const infoRes = await fetchWithTimeout(INFO_URL, { method: 'GET', headers }, infoTimeoutMs)
  const infoText = await infoRes.text()
  let info: any
  try {
    info = infoText && infoText.trim() ? JSON.parse(infoText) : null
  } catch (e) {
    throw new Error('用户信息接口返回的不是 JSON：' + (infoText || '').slice(0, 80))
  }
  if (!info || info.retcode !== '0' || !info.data || !info.data.assetInfo) {
    const rc = info && info.retcode
    throw new Error(
      '京豆总数拉取失败：' +
        `retcode=${rc == null ? '无' : rc}` +
        (info && info.msg ? ' ' + info.msg : '') +
        '，Cookie 可能过期了。注意：京豆接口必须登录才能拉，和价格那个不一样，价格不用 Cookie 也能拉。',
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

  return { total, nickname, avatarUrl, days, detailError, detailDebug }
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
  // App 输入框里刚粘贴的 Cookie：优先级最高。
  // 以前这里只读「共享域 / preference / BoxJs」，输入框里的值要等
  // 800ms 防抖写盘之后才算数——粘完立刻点“刷新京豆”就会拿旧 Cookie 去请求，
  // 报「拉取失败」，看起来就像「明明更新了 Cookie 还是失败」。
  extraCookie?: string
}): Promise<BeanAutoResult> {
  const boxjsMs = (opts && opts.boxjsMs) || 2000
  const pageTimeoutMs = (opts && opts.pageTimeoutMs) || 5000
  const preferBoxJs = !!(opts && opts.preferBoxJs)
  const extra = String((opts && opts.extraCookie) || '').trim()

  const local = getStoredCookie()
  const localSig = cookieSig(local)
  let boxjsCookie = ''
  let boxjsAsked = false
  let partial: BeanAutoResult | null = null
  let lastErr: any = null
  // 试过哪几串、各自为什么不行：失败时拼到错误信息里，
  // 小组件/App 都能看到「到底是哪一串、多少字符、被拒还是超时」。
  const triedLog: string[] = []
  const labelOf = (c: string) =>
    extra && cookieSig(c) === cookieSig(extra)
      ? '输入框'
      : localSig && cookieSig(c) === localSig
        ? '共享域'
        : 'BoxJs'

  const askBoxJs = async (ms: number): Promise<string> => {
    if (boxjsAsked) return boxjsCookie
    boxjsAsked = true
    boxjsCookie = await getBoxJsCookie(ms)
    return boxjsCookie
  }

  // 试一串 Cookie：完整成功返回结果；被服务器拒（过期/code=非0）返回 null
  // 并留下 partial；网络错误（超时/断网）直接抛，不要误判成 Cookie 问题。
  const tryCookie = async (cookie: string): Promise<BeanAutoResult | null> => {
    if (!cookie) return null
    const sig = cookieSig(cookie)
    const tag = `${labelOf(cookie)} ${cookie.length}字符`
    try {
      const bean = await fetchBean(cookie, { pageTimeoutMs })
      const out: BeanAutoResult = { bean, cookie, refreshed: !!localSig && sig !== localSig }
      if (!bean.detailError) {
        if (sig !== localSig) saveSharedCookie(cookie)
        return out
      }
      // 总数拿到了、明细被拒：留作后备，继续试下一串
      triedLog.push(`${tag} → 明细${bean.detailError}`)
      if (!partial) partial = out
      return null
    } catch (e) {
      lastErr = e
      triedLog.push(`${tag} → ${/超时|timeout/i.test(String(e)) ? '超时' : '被拒'}`)
      if (!isCookieExpired(String(e), '')) throw e
      return null
    }
  }

  // 候选队列（按指纹去重）：
  //   输入框（用户刚粘的，最可信）→ BoxJs（Loon 刚抓的）/ 本地共享域 → 另一串
  // 小组件没有输入框，就是「本地先试，失败再问 BoxJs」，不多花预算。
  const queue: string[] = []
  const push = (c: string) => {
    const s = String(c || '').trim()
    if (!s) return
    const sig = cookieSig(s)
    if (queue.some((x) => cookieSig(x) === sig)) return
    queue.push(s)
  }

  // 第一批：优先的那串（有输入框就用输入框，不去先等 BoxJs 那 1.5 秒）
  if (extra) push(extra)
  if (preferBoxJs && !extra) {
    push(await askBoxJs(boxjsMs))
    push(local)
  }
  if (!preferBoxJs) {
    push(local)
    if (!queue.length) push(await askBoxJs(boxjsMs + 500))
  }

  let i = 0
  let refilled = false
  while (true) {
    if (i >= queue.length) {
      // 第一批都不行，才补第二批（BoxJs + 本地），指纹重复的不会重复进队
      if (refilled) break
      refilled = true
      if (!boxjsAsked) push(await askBoxJs(boxjsMs))
      push(local)
      if (i >= queue.length) break
    }
    const r = await tryCookie(queue[i])
    i++
    if (r) return r
  }

  // 都不完整：有总数就先显示总数（明细下次再说）
  if (partial) return partial
  const why = lastErr ? String(lastErr) : 'Cookie 可能过期了'
  const tried = triedLog.length ? `｜试过：${triedLog.join('；')}` : '｜试过：没有可用的 Cookie'
  throw new Error(why + tried)
}

// ---- Cookie 自检（App 里的「检查 Cookie」按钮用） ----
//
// 只打「用户信息」这一个接口，回答一个问题：这串 Cookie 现在到底能不能登录。
// 为什么需要它：拉取失败时，App 以前只显示一句「拉取失败：京豆总数拉取失败：…」，
// 分不清是「Cookie 没存进去」「Cookie 缺 pt_key」还是「Cookie 真过期了」，
// 只能靠猜。这里把三处来源挨个试一遍，把 retcode / 长度 / 有没有 pt_key 都摆出来。
export async function probeCookie(cookie: string, timeoutMs = 8000): Promise<string> {
  const ck = String(cookie || '').trim()
  if (!ck) return '没有这串'
  if (!/(?:^|;\s*)pt_key=/.test(ck)) return `缺 pt_key（${ck.length} 字符，可能没复制全）`
  try {
    const res = await fetchWithTimeout(
      INFO_URL,
      {
        method: 'GET',
        headers: {
          'User-Agent':
            'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148',
          Cookie: ck,
        },
      },
      timeoutMs,
    )
    const text = await res.text()
    let j: any = null
    try {
      j = text && text.trim() ? JSON.parse(text) : null
    } catch (e) {
      return `返回的不是 JSON（HTTP${res.status}）`
    }
    if (j && j.retcode === '0' && j.data && j.data.assetInfo) {
      return `正常（京豆 ${j.data.assetInfo.beanNum}，${ck.length} 字符）`
    }
    return `被拒：retcode=${j && j.retcode}${j && j.msg ? ' ' + j.msg : ''}（${ck.length} 字符）`
  } catch (e) {
    return '请求失败：' + String(e).slice(0, 50)
  }
}
