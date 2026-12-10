/** 本地今天的 YYYY-MM-DD。用本地时区而不是 UTC：用户填的交易日是本地日历日。 */
export function todayLocal(): string {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

const usMarketDateFormat = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' })

/** 美股行情和公司行动使用纽约的日历日。 */
export function usMarketDate(date = new Date()): string {
  return usMarketDateFormat.format(date)
}

/**
 * 两个 YYYY-MM-DD 相差多少天（b − a，可为负）。
 *
 * 一律按 UTC 零点解析再相减，绕开夏令时——本地时区下跨 DST 的两天会差 23 或 25 小时，
 * 除以 86400000 就会得到 0.958 天这种结果，XIRR 的指数会跟着漂。
 */
export function daysBetween(a: string, b: string): number {
  const ms = Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)
  return ms / 86_400_000
}

/** 把 YYYY-MM-DD 往前推一年 */
export function oneYearBefore(date: string): string {
  const [y, m, d] = date.split('-')
  return `${Number(y) - 1}-${m}-${d}`
}
