import {
  Capsule,
  HStack,
  Image,
  Spacer,
  Text,
  VStack,
  Widget,
  modifiers,
} from 'scripting'
import { rpt, parseSlots, DEFAULT_SLOTS, isCookieExpired, notifyCookieExpired, clearCookieExpiredFlag, fetchBeanAuto, getStoredCookie, cookieSig, withTimeout } from './utils'

// 京东京豆 Scripting 小组件
// 参考脑瓜（anker1209）的京东合一 v2（JD-in-one-v2.js v2.2.9）
// 里面的京豆统计及显示：
//   顶部：头像 + 昵称，右边是京豆总数（红色大字 + “京豆”）
//   中间：昨日 / 今日两栏，每栏是净收入大字，下面一行红色支出
//   下面：最近 6 天每日净收入柱状图（收入 - 支出）
//   缓存：京豆总数没变就用缓存的每日统计，变了才重新拉明细
//
// 接口（都是京东自己的，都是 anker 那个脚本用的）：
//   1) 京豆总数 + 用户信息：
//      GET https://me-api.jd.com/user_new/info/GetJDUserInfoUnion?isLogin=1
//      带 Cookie，返回 data.assetInfo.beanNum（京豆总数）、
//      data.userInfo.baseInfo.nickname、headImageUrl（头像）
//   2) 京豆收支明细：
//      POST https://bean.m.jd.com/beanDetail/detail.json，body page=N
//      带 Cookie，返回 code '0'，jingDetailList[] 每条有
//      date（"2026-11-22 10:00:00"）和 amount（正数=收入，负数=支出）
//      按天汇总：收入 = 正数之和，支出 = 负数之和，净收入 = 收入 + 支出
//      只汇总最近 7 天，翻页到日期超出范围或没数据就停，最多 8 页。
// Cookie 和京东价格那个小组件共用同一个（Storage 'jd_cookie'、
// preference.json、BoxJs jd_cookie / @JD.cookie），
// 不用再抓一次，也不用再填一次。
// 取数和京东价格小组件一样：小组件自己拉。注意 2026-11-26 价格那边
// 证实了 AbortSignal.timeout() 未必能断开 Scripting 的 fetch，光靠它
// 请求一 hang 预览就一直转圈，所以下面又加了一层 withTimeout 做硬超时；
// 拉不到就显示缓存价，绝不转圈。

interface DayBean {
  date: string // YYYY-MM-DD
  income: number
  expense: number // 负数
}

interface BeanData {
  total: number
  nickname: string
  avatarUrl: string
  avatarPath?: string
  days: DayBean[]
  updatedAt: string
  updatedTs?: number
  fromCache: boolean
  error: string
  // 明细那一步为什么没拿到数（'' = 拿到了）：
  // '请求失败' = 这一页请求本身抛错，'非JSON' = 返回的不是 JSON
  // （Cookie 对 bean.m.jd.com 不生效时常是 302 的 HTML），
  // 'code=X' = 接口返回了非 0 的 code，'第1页0条' = 第 1 页就是空的。
  // 之前这里是空着悄悄吞掉的，总数能显示、今日却是 0，
  // 根本看不出是哪一步出的错，现在把它记下来、显示出来。
  detailError?: string
  // 明细返回非 JSON 时，服务器到底回了什么（状态码 + 正文前 80 字）。
  detailDebug?: string
  // 上次尝试拉取的时间（失败也记），用来避免失败后无限重试、烧光刷新额度。
  lastTryTs?: number
  lastTryAt?: string
  // 同一个更新点失败了几次，够 FAIL_MAX_PER_SLOT 就等下一个更新点。
  failCount?: number
  failSlotTs?: string
  // 京东在 Set-Cookie 里明确注销了 pt_key（确定死了）。
  // 这种情况下不再重试：反复打同一串死 Cookie 不会让它活过来，
  // 而同一 pt_key 的高频请求有风控，继续打反而可能连带影响下次新抓的那串。
  // 用户换了 Cookie（指纹变了）之后会照常立刻重试。
  cookieDead?: boolean
  // 上次用哪串 Cookie 拉的（指纹）。用户重新抓了 Cookie，指纹一变，
  // 就不用再等 5 分钟/下一个更新点，下一次唤醒立刻重试。
  cookieSig?: string
  // 失败原因（只给底行显示，不影响有缓存时的展示）。
  lastError?: string
  // 完整的失败原因，App 的诊断区显示（底行放不下）。
  lastErrorFull?: string
}

// 更新时间点是用户在 App 里填的（默认 9:00、15:00、21:00），
// 存在共享域 'jd_refresh_slots'，两个京东小组件共用。
// 注意：这里没有「更新窗口」的概念——只要最近过去的那个更新点
// 还没有数据就拉，具体原因见文件末尾主流程的注释。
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

function fmtDate(d: Date): string {
  const pad = (n: number) => (n < 10 ? '0' + n : '' + n)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

function shortDate(dateStr: string): string {
  const p = dateStr.split('-')
  return p.length === 3 ? `${Number(p[1])}/${Number(p[2])}` : dateStr
}

function fmtTime(d: Date): string {
  const pad = (n: number) => (n < 10 ? '0' + n : '' + n)
  return `${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function todayStr(): string {
  return fmtDate(new Date())
}

function yesterdayStr(): string {
  const d = new Date()
  d.setDate(d.getDate() - 1)
  return fmtDate(d)
}

function dayOf(data: BeanData, dateStr: string): DayBean | null {
  for (const d of data.days || []) {
    if (d.date === dateStr) return d
  }
  return null
}

// ---- 取数 ----
// 真正的取数逻辑在 utils.tsx 的 fetchBeanAuto()，App 和小组件共用同一份。
// 它负责：先用本地 Cookie → 被判过期就换 BoxJs 里 Loon 新抓的那串重试 →
// 成功把新 Cookie 写回共享域。以前这里是「只用共享域里那串旧的」，
// 于是用户重新抓了 Cookie，小组件到点仍然拿旧的请求、一直失败。
//
// 这里只管把结果包成小组件要的结构。

// ---- 读 / 写缓存 ----

function readCached(): BeanData | null {
  try {
    const v: any = Storage.get('jdbean_cache', { shared: true })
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

function saveCache(data: BeanData) {
  try {
    Storage.set('jdbean_cache', data, { shared: true })
  } catch (e) {}
  try {
    const root = Path.join(FileManager.appGroupDocumentsDirectory, Script.name)
    if (!FileManager.existsSync(root)) FileManager.createDirectorySync(root, true)
    FileManager.writeAsStringSync(Path.join(root, 'cache.json'), JSON.stringify(data))
  } catch (e) {}
}

// ---- 视图 ----

function Header({ data, compact }: { data: BeanData; compact?: boolean }) {
  const avatar = data.avatarPath ? (
    <Image filePath={data.avatarPath} resizable frame={{ width: 30, height: 30 }} />
  ) : data.avatarUrl ? (
    <Image imageUrl={data.avatarUrl} resizable frame={{ width: 30, height: 30 }} />
  ) : (
    <Text
      font={compact ? 11 : 14}
      fontWeight="bold"
      foregroundStyle="white"
      padding={compact ? 3 : 6}
      background={{ shape: 'circle', style: 'rgba(225,37,27,1)' }}
    >
      京
    </Text>
  )
  return (
    <HStack spacing={compact ? 6 : 8}>
      {avatar}
      <Text font={compact ? 12 : 16} fontWeight="bold" foregroundStyle="label" lineLimit={1}>
        {data.nickname || '京东京豆'}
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

// 脑瓜那版的一栏：上面是“今日/昨日”小标签，
// 中间是净收入大字（收入 + 支出），
// 有支出时下面一行红色支出数。
function DayCell({
  label,
  day,
  compact,
}: {
  label: string
  day: DayBean | null
  compact?: boolean
}) {
  const net = day ? day.income + day.expense : 0
  const netText = net > 0 ? `+${net}` : `${net}`
  return (
    <VStack spacing={compact ? 1 : 2} alignment="leading">
      <Text font={compact ? 10 : 12} foregroundStyle="secondaryLabel">
        {label}
      </Text>
      <Text
        font={compact ? 18 : 22}
        fontWeight="bold"
        foregroundStyle={net >= 0 ? 'label' : 'rgba(225,37,27,1)'}
        lineLimit={1}
        minScaleFactor={0.6}
      >
        {netText}
      </Text>
      <Text font={compact ? 10 : 12} foregroundStyle="secondaryLabel" lineLimit={1}>
        收入 +{day ? day.income : 0}
      </Text>
      {day && day.expense < 0 ? (
        <Text font={compact ? 10 : 12} fontWeight="medium" foregroundStyle="rgba(250,45,25,1)" lineLimit={1}>
          支出 {day.expense}
        </Text>
      ) : null}
    </VStack>
  )
}

function TotalBlock({ data, compact }: { data: BeanData; compact?: boolean }) {
  return (
    <VStack spacing={2} alignment="leading">
      <Text font={compact ? 11 : 13} foregroundStyle="secondaryLabel">
        京豆总数
      </Text>
      <HStack spacing={4}>
        <Text
          font={compact ? 26 : 40}
          fontWeight="bold"
          foregroundStyle="rgba(225,37,27,1)"
          lineLimit={1}
          minScaleFactor={0.5}
        >
          {data.total}
        </Text>
        <Text font={compact ? 12 : 14} foregroundStyle="rgba(225,37,27,0.7)">
          京豆
        </Text>
      </HStack>
    </VStack>
  )
}

function Footer({ data, compact }: { data: BeanData; compact?: boolean }) {
  const f = compact ? 11 : 13
  const tail = data.detailError ? ` · 明细${data.detailError}` : data.fromCache && data.lastError ? ` · ${data.lastError}` : ''
  return (
    <Text font={f} foregroundStyle="secondaryLabel" lineLimit={1} minScaleFactor={0.7}>
      {data.fromCache ? '缓存 ' : ''}
      {data.updatedAt} 更新
      {tail}
    </Text>
  )
}

// 最近 7 天每日净收入柱状图（收入 - 支出），和京东价格
// 那个小组件的大号走势图同一个画法。
function WeekBars({ days }: { days: DayBean[] }) {
  const items = (days || []).slice(-7)
  if (items.length < 2) return <Text font={12} foregroundStyle="secondaryLabel">历史还不够，刷新几次后有 7 天走势图</Text>
  const nets = items.map((x) => x.income + x.expense)
  const max = Math.max(...nets, 1)
  const min = Math.min(...nets, 0)
  const span = max - min > 0 ? max - min : 1
  return (
    <VStack spacing={6} alignment="leading">
      <Text font={13} foregroundStyle="secondaryLabel">
        最近 7 天净收入
      </Text>
      <HStack spacing={8}>
        {items.map((x, i) => {
          const net = x.income + x.expense
          const h = 8 + ((net - min) / span) * 64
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
      <HStack spacing={4}>
        {items.map((x) => (
          <Text font={10} foregroundStyle="secondaryLabel" lineLimit={1} frame={{ width: 30 }}>
            {shortDate(x.date)}
          </Text>
        ))}
      </HStack>
    </VStack>
  )
}

function WidgetView({ data }: { data: BeanData }) {
  const family = String((Widget as any).family || '')
  const { width: W, height: H } = Widget.displaySize
  const isMedium = family.includes('Medium') || family === 'medium'
  const isSmall = family.includes('Small') || family === 'small'
  const isCircular = family.includes('Circular')
  const isRectangular = family.includes('Rectangular')
  // 锁屏圆形（72x72）：只显示京豆总数，固定字号
  if (isCircular) {
    return (
      <VStack
        frame={Widget.displaySize}
        modifiers={modifiers().widgetBackground('systemBackground')}
        spacing={0}
      >
        <Text font={9} foregroundStyle="secondaryLabel">
          京豆
        </Text>
        <Text font={18} fontWeight="bold" foregroundStyle="rgba(225,37,27,1)" lineLimit={1} minScaleFactor={0.5}>
          {data.total}
        </Text>
      </VStack>
    )
  }
  // 锁屏矩形（157x72）：昵称 + 京豆总数 + 今日净收入
  if (isRectangular) {
    const today = dayOf(data, todayStr())
    const net = today ? today.income + today.expense : 0
    return (
      <VStack
        padding={{ horizontal: 12, vertical: 8 }}
        frame={Widget.displaySize}
        modifiers={modifiers().widgetBackground('systemBackground')}
        spacing={4}
      >
        <Text font={13} fontWeight="bold" foregroundStyle="label" lineLimit={1}>
          {data.nickname || '京东京豆'} {data.total} 京豆
        </Text>
        <Text font={12} foregroundStyle="secondaryLabel" lineLimit={1}>
          今日净收入 {net > 0 ? `+${net}` : `${net}`}
        </Text>
      </VStack>
    )
  }
  const today = dayOf(data, todayStr())
  const yesterday = dayOf(data, yesterdayStr())
  // 大号：每段之间各一个 Spacer，空余平均分开
  const body = (
    <VStack
      padding={20}
      frame={Widget.displaySize}
      modifiers={modifiers().widgetBackground('systemBackground')}
      spacing={8}
      alignment="leading"
    >
      <Header data={data} />
      <Spacer />
      <TotalBlock data={data} />
      <Spacer />
      <HStack spacing={8}>
        <DayCell label="今日" day={today} />
        <Spacer />
        <DayCell label="昨日" day={yesterday} />
        <Spacer />
      </HStack>
      <Spacer />
      <WeekBars days={data.days} />
      <Spacer />
      <Footer data={data} />
    </VStack>
  )
  // 中号（329x155）和小号（155x155）：竖排列表，
  // 外层留白左右 12、上下 8，和京东价格那个一样，
  // 文字不贴着卡片边。
  if (isMedium || isSmall || (!family && W < 200) || (!family && W > H * 1.4)) {
    return (
      <VStack
        padding={{ horizontal: 12, vertical: 8 }}
        frame={Widget.displaySize}
        modifiers={modifiers().widgetBackground('systemBackground')}
        spacing={2}
        alignment="leading"
      >
        <Header data={data} compact />
        <TotalBlock data={data} compact />
        <HStack spacing={8}>
          <DayCell label="今日" day={today} compact />
          <Spacer />
          <DayCell label="昨日" day={yesterday} compact />
          <Spacer />
        </HStack>
        <Spacer />
        <Footer data={data} compact />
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
        京东京豆
      </Text>
      <Text font={rpt(12)} foregroundStyle="secondaryLabel">
        {message}
      </Text>
    </VStack>
  )
}

// ---- 刷新调度 ----

// 唤醒点比整点晚 60 秒，避开整点竞争。
const SCHEDULE_OFFSET_SECONDS = 60
// 拉失败 10 分钟后再试一次，别等到下一个更新点（6 小时后）。
const RETRY_MINUTES = 10
// 两次尝试至少隔 5 分钟，同一更新点最多试 3 次，别烧光系统的刷新额度。
const MIN_RETRY_GAP_MS = 5 * 60 * 1000
const FAIL_MAX_PER_SLOT = 3
// 整次取数的总预算（Cookie + 总数 + 明细翻页）。
const FETCH_BUDGET_MS = 25000

function planNextReload(now: Date, slots: number[], retry: boolean): Date {
  const nowMs = now.getTime()
  const slot = nextSlot(now, slots)
  const normal = new Date(slot.getTime() + SCHEDULE_OFFSET_SECONDS * 1000)
  const retryAt = new Date(nowMs + RETRY_MINUTES * 60 * 1000)
  const target = retry && retryAt.getTime() < normal.getTime() ? retryAt : normal
  // 下限 2 分钟：date 落到过去会让系统立刻再唤醒，变成死循环。
  const floor = new Date(nowMs + 2 * 60 * 1000)
  return target.getTime() > floor.getTime() ? target : floor
}

// 该不该拉：最近过去的那个更新点还没有数据，且没有刚试过 / 试太多次。
// 抽成函数是为了单独测它——这地方错一次就是「到点不刷新」。
//
// cookieChanged：用户重新抓了 Cookie（指纹变了）。这种情况下上次的失败是
// 旧 Cookie 造成的，跟「刚试过」「试满 3 次」都没关系，直接放行——
// 不然重新抓到 Cookie 后还得傻等到下一个更新点。
//
// deadThisSlot：京东在这个更新点明确注销了 pt_key。只在这个更新点内别再重试
// （反复打同一串死 Cookie 有风控），**不能**跨更新点一直拦——
// 之前就是这么写的（cached.cookieDead 一真就永远 return false），结果：
// 用户在 Loon 里重新抓了新 Cookie（只进了 BoxJs，共享域还是旧的），
// cookieChanged 判不出来（只比共享域），cookieDead 又一直拦着，
// fetchBeanAuto 根本没机会去问 BoxJs，小组件从此再也不更新，只能打开 App 才救得回来。
// 改成只拦当前这个更新点：下一个更新点照常拉一次，fetchBeanAuto 会去 BoxJs
// 拿新抓的那串，成功就写回共享域，自己就恢复了。
function shouldFetch(
  cached: BeanData | null,
  slotTs: number,
  sinceTry: number,
  failInSlot: number,
  cookieChanged: boolean,
  deadThisSlot: boolean,
): boolean {
  if (!cached || cached.total == null) return true
  const updatedTs = cached.updatedTs || 0
  if (updatedTs >= slotTs) return false
  if (cookieChanged) return true
  if (deadThisSlot) return false
  return sinceTry > MIN_RETRY_GAP_MS && failInSlot < FAIL_MAX_PER_SLOT
}

// 主流程：读缓存 → 该拉就拉（总预算内）→ 一律 present 一次并报下次唤醒时间。
//
// 该不该拉：最近过去的那个更新点还没有数据就拉。
// 这里**不再**用「9-22 点更新窗口」判断——iOS 把 21:00 那次唤醒
// 拖到 23:40 太常见了，一过窗口就整天不补，第二天 9 点前一直显示昨天数据。
// 也不能用「距上次超过 N 小时」判断：手动在 App 里点一次刷新就把
// updatedTs 刷成现在，到点一看「才过 4 小时」就跳过（价格那个 2026-11-22
// 15:00 就是这么错过的）。
;(async () => {
  const now = new Date()
  const slots = getSlots()
  const cached = readCached()
  const hasData = !!(cached && cached.total != null)
  const lastTryTs = (cached && cached.lastTryTs) || 0
  const sinceTry = lastTryTs > 0 ? Date.now() - lastTryTs : Number.MAX_SAFE_INTEGER

  const slotTs = currentSlot(now, slots).getTime()
  const slotKey = String(slotTs)
  const failInSlot = cached && cached.failSlotTs === slotKey ? cached.failCount || 0 : 0
  // cookieDead 只认「这个更新点里被注销的」：failSlotTs 是失败时记的更新点，
  // 和当前更新点对得上才算本档已死；对不上说明是上一个更新点的事，
  // 这一档照常拉（用户可能已经重抓了，fetchBeanAuto 会去 BoxJs 拿新的）。
  const deadThisSlot = !!(cached && cached.cookieDead && cached.failSlotTs === slotKey)

  // 现在手里的 Cookie 和「上次失败时用的那串」是不是同一串。
  // 只读共享域/preference，本地操作，不花小组件预算。
  const nowSig = cookieSig(getStoredCookie())
  const cookieChanged = !!(nowSig && cached && cached.cookieSig && nowSig !== cached.cookieSig)

  const needFetch = shouldFetch(cached, slotTs, sinceTry, failInSlot, cookieChanged, deadThisSlot)

  let shown: BeanData | null = hasData ? cached : null
  let retry = false
  // 这次失败的原因（没缓存时 cached 是 null，没地方存，单独记一份给诊断用）
  let failMsg = ''
  let failError = ''
  // 这次实际用的是哪串 Cookie（本地没有时会去问 BoxJs）。
  // 记录里只写「本地读到多少字符」是不够的：本地 0 字符时它其实用的是 BoxJs 那串，
  // 不写出来 App 里就看不出「读不到」和「用错了」的区别。
  let usedCookie = ''

  if (needFetch) {
    try {
      // fetchBeanAuto 内部会处理「本地 Cookie 过期 → 换 BoxJs 新抓的再试 →
      // 成功写回共享域」，所以重新抓到 Cookie 之后，这里第一次就能拿到数据。
      //
      // 请求头变体给 3 套、每套 2.5 秒：真实被拒（1001/403）几百毫秒就回来，
      // 三套头加起来也就一两秒；只有网络慢才会吃满，那时宁可少试一套也不能整体超时。
      const r = await withTimeout(
        fetchBeanAuto({
          boxjsMs: 2000,
          pageTimeoutMs: 5000,
          infoTimeoutMs: 6000,
          maxHeaderSets: 3,
          variantMs: 2500,
        }),
        FETCH_BUDGET_MS,
      )
      usedCookie = r.cookie || ''
      const b = r.bean
      const ms = Date.now()
      const data: BeanData = {
        total: b.total,
        nickname: b.nickname,
        avatarUrl: b.avatarUrl,
        days: b.days,
        updatedAt: fmtTime(new Date(ms)),
        updatedTs: ms,
        fromCache: false,
        error: '',
        detailError: b.detailError,
        detailDebug: b.detailDebug,
        cookieSig: cookieSig(r.cookie),
      }
      if (cached && cached.avatarPath) data.avatarPath = cached.avatarPath
      saveCache(data)
      // Cookie 过期检查：总数拉到了但明细报了非 0 的 code（如 code=3），
      // 说明服务器拒了这次请求，大概率是 Cookie 过期，发一次通知提醒重抓；
      // 没过期就把上次的通知标记清掉，下次再过期才会再发。
      if (isCookieExpired('', data.detailError || '')) {
        void notifyCookieExpired()
      } else {
        clearCookieExpiredFlag()
      }
      // 总数拿到了、明细没拿到：也算成功（有数可显示），
      // 但安排一次 10 分钟后的重试，把 7 天走势补上。
      retry = !!data.detailError
      shown = data
    } catch (e) {
      // 拉失败：不转圈、不报错页，显示旧数据，但记下「这次试过了」，
      // 10 分钟后再试，不用像以前那样白等 6 小时。
      retry = true
      const msg = String(e).replace(/^Error:\s*/, '')
      failMsg = msg
      failError = /超时|timeout|timed out/.test(msg.toLowerCase())
        ? '请求超时'
        : /cookie|登录|retcode|code=|还没拿到/.test(msg.toLowerCase())
          ? 'Cookie 无效'
          : '拉取失败'
      if (isCookieExpired(msg, '')) {
        void notifyCookieExpired()
      }
      if (cached) {
        cached.lastTryTs = Date.now()
        cached.lastTryAt = fmtTime(new Date())
        cached.failCount = failInSlot + 1
        cached.failSlotTs = slotKey
        cached.fromCache = true
        // 记下这次用的是哪串 Cookie：用户换新的之后，下一次唤醒立刻重试
        if (nowSig) cached.cookieSig = nowSig
        // 底行要能看出是哪一类失败，别一律「拉取失败」——
        // 用户看到这四个字根本没法判断是网络、Cookie 还是接口抽风。
        cached.lastError = failError
        // 完整原因留给 App 的诊断区看（底行放不下）
        cached.lastErrorFull = msg.slice(0, 200)
        // 两种「确定没救了」的情况都不该再重试：
        //   1) 京东在 Set-Cookie 里明确注销了 pt_key
        //   2) 这串是 APP 态 Cookie，网页版接口压根不认——重抓同一来源还是 APP 态
        // 反复打同一串死 Cookie 不会让它活过来，而同一 pt_key 的高频请求有风控，
        // 继续打反而可能连带影响用户下次新抓的那串。
        cached.cookieDead = /Set-Cookie 里把 pt_key 注销/.test(msg)
        try {
          saveCache(cached)
        } catch (e2) {}
        shown = cached
      }
    }
  }

  const nextReload = planNextReload(now, slots, retry)

  // 把「这次小组件到底读到了什么」写回共享域。
  // 目的：App 和小组件是两个进程，App 里自检说 Cookie 正常、小组件却报
  // Cookie 无效时，只能靠猜是「小组件读不到共享域」还是「读到的还是旧的」。
  // 有了这条记录，App 里一眼就能看出小组件那次读到多少字符、用的哪个指纹。
  try {
    Storage.set(
      'jdbean_widget_seen',
      {
        ts: Date.now(),
        at: fmtTime(new Date()),
        cookieLen: getStoredCookie().length,
        cookieSig: nowSig,
        // 成功时才知道用了哪串；失败时失败原因里会带「试过：某来源 N字符 → 被拒」
        usedLen: usedCookie.length,
        usedLocal: !!usedCookie && cookieSig(usedCookie) === nowSig,
        fetched: !!(shown && !shown.fromCache),
        lastError: (shown && shown.lastError) || failError,
        lastErrorFull: (shown && shown.lastErrorFull) || failMsg.slice(0, 200),
        detailError: (shown && shown.detailError) || '',
      },
      { shared: true },
    )
  } catch (e) {}

  // ⚠️ 整次运行只 present 一次，而且必须在所有耗时操作之后：
  //    present 一返回上下文就被销毁，后面再写代码也不会执行。
  //
  // 第二个参数必须是 WidgetReloadPolicy 本身（{ policy, date }），
  // **不能**再套一层 { reloadPolicy: ... }：套了运行时读不到 policy 字段，
  // 会退回默认策略（atEnd），系统就再也不按我们算的时间唤醒——
  // 这正是「到点不自动更新、只有打开 App 才变」的直接原因。
  if (shown && shown.total != null) {
    Widget.present(<WidgetView data={shown} />, { policy: 'after', date: nextReload })
    return
  }
  // 这里以前没带刷新策略，默认 atEnd，系统可能再也不安排唤醒——
  // 小组件从此「死」在错误页，只能靠打开 App 救回来。
  Widget.present(
    <ErrorView message="还没数据。打开一次 App，它会自动拉京豆数据并刷新小组件。" />,
    { policy: 'after', date: planNextReload(now, slots, true) },
  )
})().catch(() => {
  // 兜底：入口任何地方抛错都不能让小组件空白，也不能丢掉「下次唤醒」。
  try {
    const cached = readCached()
    const next = planNextReload(new Date(), getSlots(), true)
    if (cached && cached.total != null) {
      Widget.present(<WidgetView data={cached} />, { policy: 'after', date: next })
      return
    }
  } catch (e2) {}
  try {
    Widget.present(<ErrorView message="还没数据。打开一次 App 试试。" />, {
      policy: 'after',
      date: planNextReload(new Date(), getSlots(), true),
    })
  } catch (e3) {}
})
