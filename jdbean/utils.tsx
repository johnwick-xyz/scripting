import { Notification, Widget } from 'scripting'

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
