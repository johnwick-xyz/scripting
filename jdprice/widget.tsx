import {
  Capsule,
  HStack,
  Image,
  Spacer,
  Text,
  VStack,
  Widget,
  fetch,
  modifiers,
} from 'scripting'
import { rpt, parseSlots, DEFAULT_SLOTS } from './utils'

// 京东价格监控 Scripting 小组件
//
// ⚠️ 铁律（官方文档《开发限制与最佳实践》明确写了）：
//    「调用 Widget.present(...) 后，当前执行上下文会被立即销毁，
//      Widget.present 之后的代码不会执行。」
//    所以整次运行只允许 present 一次，而且必须是最后一步——
//    拉价、写缓存全部做完，再 present。
//    旧版本是「先 present 缓存，再去拉价」，那段的拉价代码永远跑不到，
//    这就是「到点拉价经常失效、不自动刷新」的根因。
//
// 取价顺序（都在 present 之前完成，总预算 FETCH_BUDGET_MS）：
//   1) p.3.cn / pm.3.cn（轻量，几百毫秒）
//   2) api.m.jd.com wareBusiness（京东 App 自己的接口）
//   3) 商品页里的 "jdPrice"（最兜底，页大、最慢）
// 每一步都带超时：Scripting 里 AbortSignal.timeout 断不开 fetch，
// 只能靠 Promise.race + setTimeout。
//
// 调度：每次只按「下一个更新点 + 90 秒」申请一次唤醒（policy: 'after'）。
//   到点没拉到价，就 10 分钟后再试，不会白等 6 小时。
//
// 缓存：App 和小组件是两次分开的执行，文件传不过去，
//   统一走 Storage 的 shared 域（'jd_price_cache'），文件只当备用。

interface PriceEntry {
  t: number
  p: number
}

interface WidgetData {
  name: string
  sku: string
  price: number | null
  prevPrice: number | null
  low: number | null
  high: number | null
  history: PriceEntry[]
  updatedAt: string
  updatedTs?: number
  lastTryTs?: number
  lastTryAt?: string
  // 同一个更新点连续失败几次、是哪个更新点——用来限制重试次数，
  // 免得一小时里唤醒十几次，把 iOS 给小组件的刷新额度烧光。
  failCount?: number
  failSlotTs?: number
  imageUrl?: string
  imagePath?: string
  fromCache: boolean
  error: string
}

// 西昊豆包椅L1 的主图（从京东商品页取到的第一张图，已验证能打开）。
// 换商品时 App 会自动去拉新图并下载到本地；
// 这里只是兜底，让旧缓存里没存图的时候也能先显示出来。
const DEFAULT_IMAGE_URL =
  'https://img10.360buyimg.com/img/jfs/t1/572241/19/12897/149428/6afed993F3dda89e5/008332032016639f.jpg'

// 更新时间点是用户在 App 里填的（默认 9:00、15:00、21:00），
// 存在共享域 'jd_refresh_slots'，两个京东小组件共用。
//
// 旧版本是「整点拉价 + 整点 5 分钟后取数」两段式：靠系统在 5 分钟后
// 再跑一次来显示新价。实际上 iOS 的唤醒经常晚十几分钟，一旦晚过那 5 分钟，
// 新价拉到了却没人显示，要等下一个更新点（6 小时后）才看到——
// 这就是「到点拉了但不刷新」的另一半原因。现在改成一段式：
// 拉完直接 present 新价，只唤醒一次。
const SCHEDULE_OFFSET_SECONDS = 90 // 比整点晚 90 秒唤醒，避开整点竞争
const RETRY_MINUTES = 10 // 到点没拉到，10 分钟后再试
const FETCH_BUDGET_MS = 12000 // 整次取价的总预算，超了就用缓存顶上
const MIN_RETRY_GAP_MS = 5 * 60 * 1000 // 两次尝试至少隔 5 分钟，别烧系统刷新配额
const FAIL_MAX_PER_SLOT = 3 // 同一个更新点最多试 3 次（9:00 → 9:10 → 9:20），还不行就等下一个点
function nextSlot(now: Date, slots: number[]): Date {
  for (const h of slots) {
    const d = new Date(now)
    d.setHours(h, 0, 0, 0)
    if (d.getTime() > now.getTime()) {
      return d
    }
  }
  const d = new Date(now)
  d.setDate(d.getDate() + 1)
  d.setHours(slots[0], 0, 0, 0)
  return d
}

// 这个整点对应的下一次唤醒时间（整点 + 90 秒）。
// 加 90 秒是为了错开整点：iOS 在整点那一刻回灌时，缓存往往还没写进去，
// 结果同一个点连着跑两次，白白消耗刷新配额。
function planNextReload(now: Date, slots: number[], retry: boolean): Date {
  const slot = nextSlot(now, slots)
  const normal = new Date(slot.getTime() + SCHEDULE_OFFSET_SECONDS * 1000)
  // 失败重试：10 分钟后再试，但不超过下一个更新点
  const retryAt = new Date(Date.now() + RETRY_MINUTES * 60 * 1000)
  const target = retry && retryAt.getTime() < normal.getTime() ? retryAt : normal
  // 保险：下次唤醒至少 2 分钟后，避免 date 落在过去被系统立刻回灌成死循环
  const floor = new Date(Date.now() + 2 * 60 * 1000)
  return target.getTime() > floor.getTime() ? target : floor
}

// 当前这个更新点：最近过去的那个。
// 比如现在 15:30，当前点就是今天 15:00；
// 现在 10:00，当前点就是今天 9:00；
// 现在 8:30，还没到今天 9:00，当前点就是昨天 21:00。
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

// 读用户设的更新时间点：1) 共享域（两个 App 都往这里写），
// 2) 本脚本的 preference.json，3) 默认 9,15,21。
function getSlots(): number[] {
  try {
    const v: any = Storage.get('jd_refresh_slots', { shared: true })
    if (v != null && String(v).trim()) return parseSlots(v)
  } catch (e) {}
  try {
    const root = Path.join(FileManager.appGroupDocumentsDirectory, Script.name)
    const prefPath = Path.join(root, 'preference.json')
    if (FileManager.existsSync(prefPath)) {
      const pref = JSON.parse(FileManager.readAsStringSync(prefPath) || '{}')
      if (pref.slots != null && String(pref.slots).trim()) return parseSlots(pref.slots)
    }
  } catch (e) {}
  return DEFAULT_SLOTS.slice()
}

function fmt(n: number): string {
  return n.toFixed(2)
}

function fmtTime(t: number): string {
  const d = new Date(t)
  const pad = (n: number) => (n < 10 ? '0' + n : '' + n)
  return `${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function changeInfo(data: WidgetData): { text: string; short: string; up: boolean; down: boolean } {
  if (data.price == null || data.prevPrice == null) {
    return { text: '首次记录', short: '首次记录', up: false, down: false }
  }
  const diff = data.price - data.prevPrice
  if (Math.abs(diff) < 0.005) return { text: '没变', short: '没变', up: false, down: false }
  const pct = (diff / data.prevPrice) * 100
  const sign = diff > 0 ? '+' : ''
  const delta = `${diff > 0 ? '▲' : '▼'} ${sign}${fmt(diff)}`
  return {
    text: `${delta} (${sign}${pct.toFixed(1)}%)`,
    // 小图那格只有 73pt 宽（155-24留白-50图-8间距），
    // 全文 "▲ +20.00 (+4.2%)" 94pt 放不下会被截成 "▲ +20.00…"，
    // 小图只显示涨跌额，不带百分比（49.5pt，放得下）。
    short: delta,
    up: diff > 0,
    down: diff < 0,
  }
}

// ---- 取价（小组件里，每个请求都用 Promise.race 超时） ----

// AbortSignal.timeout 在 Scripting 里断不开 fetch（只靠它，
// 一个源 hang 住就卡死在那，永远到不了下一个源）。
// 统一用 Promise.race + setTimeout 做超时。
// setTimeout 在后台不完全准，但它不生效时也只是多等一会儿，
// 真正兜底的是外面的总预算（FETCH_BUDGET_MS）。
function withTimeout<T>(p: Promise<T>, ms: number, label = '超时'): Promise<T> {
  if (typeof setTimeout !== 'function' || ms <= 0) return p
  return Promise.race([
    p,
    new Promise<T>((_, reject) => {
      setTimeout(() => reject(new Error(label)), ms)
    }),
  ])
}

// 兼容旧的调用点（getCookie 里那两个 BoxJs 请求）
async function fetchWithTimeout(url: string, options: any, ms: number): Promise<any> {
  return withTimeout(fetch(url, options), ms, '请求超时')
}

// 整次取价共用一个预算：每试一个源之前问一下还剩多少毫秒，
// 剩得不够就跳过，保证在 iOS 掐掉扩展之前一定能走到 present。
function makeBudget(totalMs: number): () => number {
  const end = Date.now() + totalMs
  return () => Math.max(0, end - Date.now())
}


async function getCookie(): Promise<string> {
  // 1) App 存进 Storage 共享域的 Cookie
  try {
    const v: any = Storage.get('jd_cookie', { shared: true })
    if (typeof v === 'string' && v.trim()) return v.trim()
  } catch (e) {}
  // 2) App 设置页保存的 preference.json
  try {
    const root = Path.join(FileManager.appGroupDocumentsDirectory, Script.name)
    const prefPath = Path.join(root, 'preference.json')
    if (FileManager.existsSync(prefPath)) {
      const pref = JSON.parse(FileManager.readAsStringSync(prefPath) || '{}')
      if (pref.cookie) return String(pref.cookie)
    }
  } catch (e) {}
  // 3) BoxJs（Loon 抓的），每条 3 秒原生超时
  for (const url of [
    'http://boxjs.com/query/data/jd_cookie',
    'http://boxjs.com/query/data/@JD.cookie',
  ]) {
    try {
      const res = await fetchWithTimeout(url, { method: 'GET' }, 3000)
      const j: any = await res.json()
      const v = j && (j.val || j.data || j.value)
      if (typeof v === 'string' && v.trim()) return v.trim()
      if (typeof j === 'string' && j.trim()) return j.trim()
    } catch (e) {}
  }
  return ''
}

async function getSku(): Promise<string> {
  try {
    const v: any = Storage.get('jd_sku', { shared: true })
    if (typeof v === 'string' && v.trim()) return v.trim()
  } catch (e) {}
  try {
    const root = Path.join(FileManager.appGroupDocumentsDirectory, Script.name)
    const prefPath = Path.join(root, 'preference.json')
    if (FileManager.existsSync(prefPath)) {
      const pref = JSON.parse(FileManager.readAsStringSync(prefPath) || '{}')
      if (pref.sku) return String(pref.sku)
    }
  } catch (e) {}
  return '100244780555'
}

// 严格取数：只认纯数字（"479"、"479.00"），
// "4??" 这种被遮住的价格必须拒掉——parseFloat("4??") 会返回 4，
// 小组件就显示 ¥4.00。Number("4??") 是 NaN，但这里用正则更稳。
function strictNum(v: any): number | null {
  if (typeof v === 'number') return v > 0 ? v : null
  if (typeof v === 'string') {
    const s = v.trim()
    if (!/^\d+(\.\d+)?$/.test(s)) return null
    const p = parseFloat(s)
    return !isNaN(p) && p > 0 ? p : null
  }
  return null
}

// App 接口返回里价格位置不固定（data.price.p / price.p / jdPrice 等），
// 挨个试，拿到大于 0 的数就返回；再扫一遍全文找 "jdPrice" 或 "price":{"p":…}。
function extractWarePrice(j: any): number | null {
  const candidates: any[] = [
    j?.data?.price?.p,
    j?.wareBusiness?.price?.p,
    j?.price?.p,
    j?.data?.price,
    j?.wareBusiness?.price,
    j?.price,
    j?.data?.jdPrice,
    j?.wareBusiness?.jdPrice,
    j?.jdPrice,
    j?.data?.warePrice,
    j?.warePrice,
  ]
  for (const v of candidates) {
    const p = strictNum(v)
    if (p != null) return p
  }
  try {
    const s = JSON.stringify(j)
    let m = s.match(/"jdPrice"\s*:\s*"([0-9]+(?:\.[0-9]+)?)"/)
    if (m) {
      const p = strictNum(m[1])
      if (p != null) return p
    }
    m = s.match(/"price"\s*:\s*\{\s*"p"\s*:\s*"([0-9]+(?:\.[0-9]+)?)"/)
    if (m) {
      const p = strictNum(m[1])
      if (p != null) return p
    }
  } catch (e) {}
  return null
}

async function fetchWareBusinessPrice(
  sku: string,
  cookie: string,
  ms: number,
): Promise<number | null> {
  const apiHeaders: any = {
    Host: 'api.m.jd.com',
    'User-Agent':
      'jdapp;iPhone;9.4.4;14.3;network/4g;Mozilla/5.0 (iPhone; CPU iPhone OS 14_3 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148;supportJDSHWK/1',
  }
  if (cookie) apiHeaders.Cookie = cookie
  // 按文档用 GET，body 放查询串（之前 POST 放 body 里可能不认）：
  //   GET https://api.m.jd.com/client.action?functionId=wareBusiness&appid=productDetail&body={"skuId":"..."}
  const url =
    'https://api.m.jd.com/client.action?functionId=wareBusiness&appid=productDetail&body=' +
    encodeURIComponent(JSON.stringify({ skuId: sku }))
  const res: any = await fetchWithTimeout(url, { method: 'GET', headers: apiHeaders }, ms)
  const j: any = await res.json()
  return extractWarePrice(j)
}

// p.3.cn / pm.3.cn 轻量价接口：返回 [{"id":"J_xxx","p":"479.00",...}]，
// 比 wareBusiness 轻得多。之前小组件里拉不到价，是因为没带 Cookie
// （这商品不登录就遮价，p.3.cn 直接回空）；App 里带 Cookie 拉是通的。
async function fetchP3Price(sku: string, cookie: string, ms: number): Promise<number | null> {
  const headers: any = {
    'User-Agent':
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148',
    Referer: `https://item.jd.com/${sku}.html`,
  }
  if (cookie) headers.Cookie = cookie
  const urls = [
    `https://p.3.cn/prices/mgets?skuIds=J_${sku}&type=1`,
    `https://pm.3.cn/prices/mgets?skuIds=J_${sku}&type=1`,
  ]
  const per = Math.max(1500, Math.floor(ms / urls.length))
  for (const url of urls) {
    try {
      const res: any = await fetchWithTimeout(url, { method: 'GET', headers }, per)
      const list = await res.json()
      if (Array.isArray(list)) {
        for (const item of list) {
          if (String(item.id || '').replace(/^J_/, '') === String(sku)) {
            const p = strictNum(item.p)
            if (p != null) return p
          }
        }
      }
    } catch (e) {}
  }
  return null
}

// 最后兜底：带 Cookie 拉商品页，页里 "jdPrice":"459.00" 就是真价；
// 没登录时这里是 "4??"，带问号的不要（strictNum 会拒掉）。
async function fetchPagePrice(sku: string, cookie: string, ms: number): Promise<number | null> {
  const headers: any = {
    'User-Agent':
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148',
    Referer: `https://item.jd.com/${sku}.html`,
  }
  if (cookie) headers.Cookie = cookie
  const res: any = await fetchWithTimeout(
    `https://item.m.jd.com/product/${sku}.html`,
    { method: 'GET', headers },
    ms,
  )
  const text: string = await res.text()
  const m = typeof text === 'string' ? text.match(/"jdPrice":"([0-9]+(?:\.[0-9]+)?)"/) : null
  return m ? strictNum(m[1]) : null
}

// 小组件取价：p.3.cn → wareBusiness → 商品页，三个源共用一份总预算。
// 每步之前先看还剩多少毫秒，不够就跳过——宁可少试一个源，
// 也要保证 present 一定能跑到（跑到才有画面，才有下次唤醒）。
// dbg 记下结果，万一都没价，报错里能看到是哪一步出的问题。
async function fetchPrice(sku: string, cookie: string, remaining: () => number): Promise<number> {
  const dbg: string[] = []

  const left1 = Math.min(4000, remaining())
  if (left1 > 800) {
    try {
      const p = await fetchP3Price(sku, cookie, left1)
      if (p != null) return p
      dbg.push('p3 无价')
    } catch (e) {
      dbg.push('p3 ' + String((e as any)?.message || e).slice(0, 20))
    }
  } else {
    dbg.push('p3 跳过')
  }

  const left2 = Math.min(5000, remaining())
  if (left2 > 800) {
    try {
      const p = await fetchWareBusinessPrice(sku, cookie, left2)
      if (p != null) return p
      dbg.push('wareBusiness 无价')
    } catch (e) {
      dbg.push('wareBusiness ' + String((e as any)?.message || e).slice(0, 20))
    }
  } else {
    dbg.push('wareBusiness 跳过')
  }

  const left3 = remaining()
  if (left3 > 800) {
    try {
      const p = await fetchPagePrice(sku, cookie, left3)
      if (p != null) return p
      dbg.push('商品页无价')
    } catch (e) {
      dbg.push('商品页 ' + String((e as any)?.message || e).slice(0, 20))
    }
  } else {
    dbg.push('商品页 跳过')
  }

  throw new Error('取价接口没返回价格（' + dbg.join('；') + '）')
}


// ---- 读 / 写缓存 ----

function readCached(): WidgetData | null {
  try {
    const v: any = Storage.get('jd_price_cache', { shared: true })
    if (v) return typeof v === 'string' ? JSON.parse(v) : v
  } catch (e) {}
  try {
    const root = Path.join(FileManager.appGroupDocumentsDirectory, Script.name)
    const cachePath = Path.join(root, 'cache.json')
    if (FileManager.existsSync(cachePath)) {
      return JSON.parse(FileManager.readAsStringSync(cachePath) || '{}')
    }
  } catch (e) {}
  return null
}

function saveCache(data: WidgetData) {
  try {
    Storage.set('jd_price_cache', data, { shared: true })
  } catch (e) {}
  try {
    const root = Path.join(FileManager.appGroupDocumentsDirectory, Script.name)
    if (!FileManager.existsSync(root)) FileManager.createDirectorySync(root, true)
    FileManager.writeAsStringSync(Path.join(root, 'cache.json'), JSON.stringify(data))
    FileManager.writeAsStringSync(
      Path.join(root, 'price_history.json'),
      JSON.stringify(data.history || []),
    )
  } catch (e) {}
}

// 用拿到的新价拼出要显示 / 缓存的数据。
// prevPrice 取「上一条历史记录」的价，也就是上一个更新点的价。
function buildData(prev: WidgetData | null, sku: string, p: number): WidgetData {
  const nowMs = Date.now()
  const d = new Date(nowMs)
  const pad = (n: number) => (n < 10 ? '0' + n : '' + n)
  const history: PriceEntry[] = prev && Array.isArray(prev.history) ? prev.history.slice() : []
  const prevPrice = history.length > 0 ? history[history.length - 1].p : null
  const last = history.length > 0 ? history[history.length - 1] : null
  // 价格变了记一条；没变但隔了 15 分钟以上也记一条，
  // 这样走势图是按时间轴的，不是只在变价时才有一个点。
  if (!last || last.p !== p || nowMs - last.t > 15 * 60 * 1000) {
    history.push({ t: nowMs, p })
  }
  const kept = history.slice(-30)
  const prices = kept.map((x) => x.p)
  const base: Partial<WidgetData> = prev || {}
  return {
    ...(base as WidgetData),
    name: (prev && prev.name) || '京东商品',
    sku,
    price: p,
    prevPrice,
    low: prices.length ? Math.min(...prices) : p,
    high: prices.length ? Math.max(...prices) : p,
    history: kept,
    updatedAt: `${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`,
    updatedTs: nowMs,
    lastTryTs: undefined,
    lastTryAt: undefined,
    failCount: undefined,
    failSlotTs: undefined,
    fromCache: false,
    error: '',
  }
}

// ---- 视图 ----

function Header({ name, compact }: { name: string; compact?: boolean }) {
  return (
    <HStack spacing={compact ? 6 : 8}>
      <Text
        font={compact ? 11 : 14}
        fontWeight="bold"
        foregroundStyle="white"
        padding={compact ? 3 : 6}
        background={{ shape: 'circle', style: 'rgba(225,37,27,1)' }}
      >
        京
      </Text>
      <Text
        font={compact ? 12 : 16}
        fontWeight="bold"
        foregroundStyle="label"
        lineLimit={compact ? 1 : 2}
      >
        {name}
      </Text>
      <Spacer />
      <Image
        systemName="arrow.clockwise"
        font={compact ? 10 : 12}
        foregroundStyle="secondaryLabel"
        padding={compact ? 4 : 6}
        background={{ shape: 'circle', style: 'rgba(0,0,0,0.06)' }}
      />
    </HStack>
  )
}

function PriceBlock({
  data,
  big,
  compact,
  tiny,
}: {
  data: WidgetData
  big: number
  compact?: boolean
  tiny?: boolean
}) {
  const ch = changeInfo(data)
  const chColor = ch.up
    ? 'rgba(225,37,27,1)'
    : ch.down
      ? 'rgba(34,197,94,1)'
      : 'secondaryLabel'
  return (
    <VStack spacing={2} alignment="leading">
      <Text font={compact ? 11 : 13} foregroundStyle="secondaryLabel">
        实时价
      </Text>
      <HStack spacing={4}>
        <Text font={compact ? 14 : 18} fontWeight="bold" foregroundStyle="rgba(225,37,27,1)">
          ¥
        </Text>
        <Text
          font={big}
          fontWeight="bold"
          foregroundStyle="rgba(225,37,27,1)"
          lineLimit={1}
          minScaleFactor={0.5}
        >
          {data.price != null ? fmt(data.price) : '—'}
        </Text>
      </HStack>
      <Text
        font={compact ? 11 : 13}
        fontWeight="semibold"
        foregroundStyle={chColor as any}
        lineLimit={1}
        minScaleFactor={0.7}
      >
        {tiny ? ch.short : ch.text}
      </Text>
    </VStack>
  )
}

// 商品图：优先用 App 下载到本地的图片文件（小组件里远程图经常加载失败，
// 上一版就是右上角一个破图图标），没有本地文件才用远程链接。
function PriceRow({
  data,
  big,
  imgSize,
  compact,
  tiny,
}: {
  data: WidgetData
  big: number
  imgSize: number
  compact?: boolean
  tiny?: boolean
}) {
  const img = data.imagePath ? (
    <Image filePath={data.imagePath} resizable frame={{ width: imgSize, height: imgSize }} />
  ) : (
    <Image
      imageUrl={data.imageUrl || DEFAULT_IMAGE_URL}
      resizable
      frame={{ width: imgSize, height: imgSize }}
    />
  )
  return (
    <HStack spacing={8}>
      <PriceBlock data={data} big={big} compact={compact} tiny={tiny} />
      <Spacer />
      {img}
    </HStack>
  )
}

function Footer({
  data,
  compact,
  tiny,
}: {
  data: WidgetData
  compact?: boolean
  // 小号只有 155pt 宽，底行 "最低 479.00 · 最高 479.00 · 11/22 21:13"
  // 放不下，时间会被截成 "11/22…"（2026-11-22 截图就是这样）。
  // 小号上今天更新的只显示 "21:13"，不是今天的才显示 "11/22 21:13"，
  // 字允许缩到 0.55；中号 329pt 宽放得下，不动。
  tiny?: boolean
}) {
  const f = compact ? 11 : 13
  let time = data.updatedAt
  let tryAt = data.lastTryAt || ''
  if (tiny && data.updatedTs) {
    const u = new Date(data.updatedTs)
    const n = new Date()
    const pad = (x: number) => (x < 10 ? '0' + x : '' + x)
    if (
      u.getFullYear() === n.getFullYear() &&
      u.getMonth() === n.getMonth() &&
      u.getDate() === n.getDate()
    ) {
      time = `${pad(u.getHours())}:${pad(u.getMinutes())}`
    }
    if (tryAt) tryAt = tryAt.split(' ')[1] || tryAt
  }
  return (
    <Text
      font={f}
      foregroundStyle="secondaryLabel"
      lineLimit={1}
      minScaleFactor={tiny ? 0.55 : 0.7}
    >
      最低 {data.low != null ? fmt(data.low) : '—'} · 最高{' '}
      {data.high != null ? fmt(data.high) : '—'} · {time}
      {data.lastTryTs != null &&
      data.updatedTs != null &&
      data.lastTryTs > data.updatedTs &&
      tryAt
        ? ` · ${tryAt} 更新失败`
        : ''}
    </Text>
  )
}

// 最新更新之前的三次价格及更新时间。
// history 最后一条就是最新那次，所以取倒数第 2、3、4 条，
// 最近的在上面。不用 map，用显式三行，避免小组件里
// JSX 数组渲染出问题。
function PrevPrices({ history }: { history: PriceEntry[] }) {
  const prev = (history || []).slice(0, -1).slice(-3).reverse()
  if (prev.length === 0) {
    return (
      <Text font={10} foregroundStyle="secondaryLabel" lineLimit={1}>
        暂无更早记录，刷新几次后显示前三次价格
      </Text>
    )
  }
  // 排版跟原来一样：价格贴左、时间贴右，中间一个 Spacer；
  // 只是外层留白加大了，文字不再贴边。
  // 上一版改成居中是不对的，已经改回来。
  const row = (x: PriceEntry | undefined) => {
    if (!x) return null
    return (
      <HStack spacing={4}>
        <Text font={10} fontWeight="semibold" foregroundStyle="label" lineLimit={1}>
          ¥{fmt(x.p)}
        </Text>
        <Spacer />
        <Text font={10} foregroundStyle="secondaryLabel" lineLimit={1}>
          {fmtTime(x.t)}
        </Text>
      </HStack>
    )
  }
  return (
    <VStack spacing={1} alignment="leading">
      {row(prev[0])}
      {row(prev[1])}
      {row(prev[2])}
    </VStack>
  )
}

function HistoryBars({ history }: { history: PriceEntry[] }) {
  const items = history.slice(-10)
  if (items.length < 2) return <Text font={12} foregroundStyle="secondaryLabel">历史还不够，打开 App 刷新几次就有走势图了</Text>
  const prices = items.map((x) => x.p)
  const min = Math.min(...prices)
  const max = Math.max(...prices)
  const span = max - min > 0 ? max - min : 1
  return (
    <VStack spacing={6} alignment="leading">
      <Text font={13} foregroundStyle="secondaryLabel">
        最近走势（共 {history.length} 条记录）
      </Text>
      <HStack spacing={6}>
        {items.map((x, i) => {
          const h = 8 + ((x.p - min) / span) * 72
          const isLast = i === items.length - 1
          return (
            <VStack spacing={0}>
              <Spacer />
              <Capsule
                frame={{ width: 12, height: h }}
                fill={isLast ? 'rgba(225,37,27,1)' : 'rgba(225,37,27,0.35)'}
              />
            </VStack>
          )
        })}
      </HStack>
      <HStack>
        <Text font={11} foregroundStyle="secondaryLabel">
          {fmt(min)}
        </Text>
        <Spacer />
        <Text font={11} foregroundStyle="secondaryLabel">
          {fmt(max)}
        </Text>
      </HStack>
    </VStack>
  )
}

function WidgetView({ data }: { data: WidgetData }) {
  const family = String((Widget as any).family || '')
  const { width: W, height: H } = Widget.displaySize
  const isMedium = family.includes('Medium') || family === 'medium'
  const isSmall = family.includes('Small') || family === 'small'
  const isCircular = family.includes('Circular')
  const isRectangular = family.includes('Rectangular')
  // 锁屏圆形（72x72）：只显示当前价，固定字号，不用 rpt
  if (isCircular) {
    return (
      <VStack
        frame={Widget.displaySize}
        modifiers={modifiers().widgetBackground('systemBackground')}
        spacing={0}
      >
        <Text font={10} foregroundStyle="secondaryLabel">
          ¥
        </Text>
        <Text font={20} fontWeight="bold" foregroundStyle="rgba(225,37,27,1)" lineLimit={1} minScaleFactor={0.6}>
          {data.price != null ? fmt(data.price) : '—'}
        </Text>
      </VStack>
    )
  }
  // 锁屏矩形（157x72）：商品简称 + 价格 + 涨跌，固定字号 13/12
  if (isRectangular) {
    const ch = changeInfo(data)
    return (
      <VStack
        padding={8}
        frame={Widget.displaySize}
        modifiers={modifiers().widgetBackground('systemBackground')}
        spacing={4}
      >
        <Text font={13} fontWeight="bold" foregroundStyle="label" lineLimit={1}>
          {data.name} ¥{data.price != null ? fmt(data.price) : '—'}
        </Text>
        <Text font={12} foregroundStyle="secondaryLabel" lineLimit={1}>
          {ch.text}
        </Text>
      </VStack>
    )
  }
  // 大号：每段之间各一个 Spacer，空余平均分开
  const body = (
    <VStack
      padding={20}
      frame={Widget.displaySize}
      modifiers={modifiers().widgetBackground('systemBackground')}
      spacing={8}
      alignment="leading"
    >
      <Header name={data.name} />
      <Spacer />
      <PriceRow data={data} big={44} imgSize={88} />
      <PrevPrices history={data.history} />
      <Spacer />
      <HistoryBars history={data.history} />
      <Spacer />
      <Footer data={data} />
    </VStack>
  )
  // 中号（329x155）和小号（155x155）：竖排列表。
  // 外层留白左右 12、上下 8，文字不再贴着卡片边；
  // 之前只有 6，价格和时间看着都贴边了。
  if (isMedium || isSmall || (!family && W < 200) || (!family && W > H * 1.4)) {
    const tiny = isSmall || (!family && W < 200)
    return (
      <VStack
        padding={{ horizontal: 12, vertical: 8 }}
        frame={Widget.displaySize}
        modifiers={modifiers().widgetBackground('systemBackground')}
        spacing={1}
        alignment="leading"
      >
        <Header name={data.name} compact />
        <PriceRow data={data} big={24} imgSize={50} compact tiny={tiny} />
        <PrevPrices history={data.history} />
        <Spacer />
        <Footer data={data} compact tiny={tiny} />
      </VStack>
    )
  }
  return body
}

function ErrorView({ message }: { message: string }) {
  return (
    <VStack
      padding={rpt(14)}
      frame={Widget.displaySize}
      modifiers={modifiers().widgetBackground('systemBackground')}
    >
      <Text font={rpt(14)} fontWeight="bold" foregroundStyle="label">
        京东价格监控
      </Text>
      <Text font={rpt(12)} foregroundStyle="secondaryLabel">
        {message}
      </Text>
    </VStack>
  )
}

// 主流程（一次运行只 present 一次，且必须放在最后）：
//   1. 读缓存，算出「该不该拉价」
//   2. 该拉就拉（总预算 FETCH_BUDGET_MS 内），拉到就写缓存
//   3. 用「目前能拿到的最新数据」present 一次，并把下次唤醒时间报给系统
//
// 该不该拉（只判断一件事：**这一档有没有数据**）：
//   · 没有缓存 / 没有价格          → 拉
//   · 缓存比「最近过去的那个更新点」还旧 → 拉
//   · 但两次尝试至少隔 MIN_RETRY_GAP_MS → 不然失败会连着重试，烧光刷新配额
//
// 为什么不用「在 9-22 点窗口内」当条件：iOS 经常把 21:00 那次拖到 23 点多，
// 窗口一卡就把这一档彻底错过了。按「这一档没数据就补」来判断，
// 拖到几点都会补上，而且中间时段（12:30 之类）不会多拉——
// 因为那时候最近更新点是 9:00，缓存里已经是 9 点之后的价了。
// 也不能用「距上次超过 6 小时」判断：手动在 App 里刷新一次就会把
// updatedTs 刷成现在，15:00 那个点一看「才过 4 小时」就跳过，
// 自动更新永远不跑（2026-11-22 15:00 就是这么错过的）。
;(async () => {
  const now = new Date()
  const slots = getSlots()
  const cached = readCached()
  const hasCache = !!(cached && cached.price != null)
  const updatedTs = (cached && cached.updatedTs) || 0
  const lastTryTs = (cached && cached.lastTryTs) || 0
  const sinceTry = lastTryTs > 0 ? Date.now() - lastTryTs : Number.MAX_SAFE_INTEGER

  const slotMs = currentSlot(now, slots).getTime()
  const behindSlot = updatedTs < slotMs
  const needFetch = !hasCache || (behindSlot && sinceTry > MIN_RETRY_GAP_MS)

  let shown: WidgetData | null = cached
  let retry = false

  if (needFetch) {
    try {
      const sku = (cached && cached.sku) || (await getSku())
      // 取 Cookie 只给 4 秒：Storage / preference 都是本地读，
      // 真正费时的只有 BoxJs 那两个网络请求，超时就当没有 Cookie 继续。
      let cookie = ''
      try {
        cookie = await withTimeout(getCookie(), 4000, '取 Cookie 超时')
      } catch (e) {
        cookie = ''
      }
      const remaining = makeBudget(FETCH_BUDGET_MS)
      const p = await fetchPrice(sku, cookie, remaining)
      const data = buildData(cached, sku, p)
      saveCache(data)
      shown = data
    } catch (e) {
      // 拉失败：不报错、不转圈、显示旧缓存，但要记下「这次试过了」——
      // 底行会显示「HH:MM 更新失败」，而且 10 分钟后再试一次，
      // 不用像以前那样白等 6 小时。
      retry = true
      if (cached) {
        const d = new Date()
        const pad = (n: number) => (n < 10 ? '0' + n : '' + n)
        cached.lastTryTs = Date.now()
        cached.lastTryAt = `${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`
        cached.fromCache = true
        // 同一个更新点最多试 FAIL_MAX_PER_SLOT 次，超了就安分等下一个点，
        // 不要把系统给的刷新额度全用在连打上。
        cached.failCount = cached.failSlotTs === slotMs ? (cached.failCount || 0) + 1 : 1
        cached.failSlotTs = slotMs
        if (cached.failCount >= FAIL_MAX_PER_SLOT) retry = false
        try {
          saveCache(cached)
        } catch (e2) {}
        shown = cached
      }
    }
  }

  const nextReload = planNextReload(now, slots, retry || !shown || shown.price == null)

  // ⚠️ 整次运行唯一一次 present，必须在所有耗时操作之后。
  //    present 一返回上下文就被销毁，后面再写代码也不会执行。
  //    第二个参数直接传 WidgetReloadPolicy（按官方文档的写法），
  //    不套一层 { reloadPolicy: ... }，避免运行时认不出来退回默认策略。
  if (shown && shown.price != null) {
    Widget.present(<WidgetView data={shown} />, { policy: 'after', date: nextReload })
    return
  }
  Widget.present(
    <ErrorView message="还没拉到价格。打开一次 App，它会先拉一次并刷新小组件。" />,
    { policy: 'after', date: nextReload },
  )
})().catch(() => {
  // 兜底：入口任何地方抛错都不能让小组件空白。
  // 旧版本这里没带 reloadPolicy，一旦走到这条分支，
  // 系统就再也不安排下次唤醒了——小组件从此「死」在这。
  try {
    const cached = readCached()
    const next = planNextReload(new Date(), getSlots(), true)
    if (cached && cached.price != null) {
      Widget.present(<WidgetView data={cached} />, { policy: 'after', date: next })
      return
    }
  } catch (e2) {}
  try {
    Widget.present(<ErrorView message="还没拉到价格。打开一次 App 试试。" />, {
      policy: 'after',
      date: new Date(Date.now() + RETRY_MINUTES * 60 * 1000),
    })
  } catch (e3) {}
})
