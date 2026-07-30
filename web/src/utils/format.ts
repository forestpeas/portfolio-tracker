/** 金额：$1,234.56 */
export function formatMoney(v: number | null | undefined, opts: { sign?: boolean } = {}): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—'
  const sign = opts.sign && v > 0 ? '+' : ''
  return `${sign}${v.toLocaleString('en-US', {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`
}

/** 单价：小额标的多留两位小数 */
export function formatPrice(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—'
  const digits = Math.abs(v) < 1 ? 4 : 2
  return `$${v.toLocaleString('en-US', {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  })}`
}

/** 比例：+12.34% */
export function formatPct(v: number | null | undefined, opts: { sign?: boolean } = {}): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—'
  const sign = opts.sign && v > 0 ? '+' : ''
  return `${sign}${(v * 100).toFixed(2)}%`
}

/** 股数：整数不显示小数，碎股最多 6 位 */
export function formatQty(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—'
  return v.toLocaleString('en-US', { maximumFractionDigits: 6 })
}

/** 去掉浮点尾数：0.1×3 存进来是 0.30000000000000004，印出来只该是 0.3 */
function trimFloat(v: number): string {
  return Number(v.toPrecision(12)).toLocaleString('en-US', { maximumFractionDigits: 6 })
}

/**
 * 把换股比例还原成最简分数（4 → 4:1，0.1 → 1:10）。
 *
 * 比例在库里是一个小数，直接印出来既不像比例，也躲不开浮点尾数——
 * 2:3 缩股会显示成 0.6666666666666666。用连分数逼近还原，分母封顶 1000：
 * 券商公告里的比例都是小整数比，还原不出来的说明它本来就不规整，
 * 那时退回小数展示，见 formatSplitRatio。
 */
function asRatioPair(ratio: number): { num: number; den: number } | null {
  const tol = Math.max(1, ratio) * 1e-12
  let prevNum = 0
  let num = 1
  let prevDen = 1
  let den = 0
  let rest = ratio
  for (let i = 0; i < 24; i++) {
    const whole = Math.floor(rest)
    const nextNum = whole * num + prevNum
    const nextDen = whole * den + prevDen
    if (nextDen > 1000) return null
    prevNum = num
    num = nextNum
    prevDen = den
    den = nextDen
    if (num > 0 && den > 0 && Math.abs(num / den - ratio) <= tol) return { num, den }
    const frac = rest - whole
    if (frac <= 0) return null
    rest = 1 / frac
  }
  return null
}

/** 换股方向。比例为 1 是不该出现的空操作，表单会拦住，这里只兜底不报错 */
export function splitDirection(ratio: number): string {
  if (!Number.isFinite(ratio) || ratio <= 0 || ratio === 1) return '换股'
  return ratio > 1 ? '拆股' : '合股'
}

/**
 * 换股比例本身：`4:1` / `1:10`。
 *
 * 还原不出规整比例时退回小数，并显式带上 `×`——`4.1235` 单摆在比例位上
 * 会被读成 `4:1235`，一个乘号就能把这个误读挡住。
 */
export function formatSplitRatio(ratio: number): string {
  if (!Number.isFinite(ratio) || ratio <= 0) return '—'
  const pair = asRatioPair(ratio)
  return pair ? `${pair.num}:${pair.den}` : `×${trimFloat(ratio)}`
}

/** 比例 + 方向：`4:1 拆股`。用于确认框、成功提示这类要独立成句的位置 */
export function formatSplitEvent(ratio: number): string {
  if (!Number.isFinite(ratio) || ratio <= 0) return '—'
  return `${formatSplitRatio(ratio)} ${splitDirection(ratio)}`
}

/**
 * 表单里的实时预览：把一个抽象比例翻译成看得见的后果。
 *
 * 「填 4 还是填 0.25」是这个表单唯一容易填反的地方，而填反了不会报错——
 * 后端两个方向都合法，只是持仓会悄悄错 16 倍。所以必须当场把股数和均价的
 * 变化摆出来，让用户用眼睛验一遍自己填的是哪个方向。
 */
export function formatSplitEffect(ratio: number): string {
  if (!Number.isFinite(ratio) || ratio <= 0) return ''
  if (ratio === 1) return '股数与均价都不变，不需要记录'
  const pair = asRatioPair(ratio)
  // 总成本不变，所以均价按比例反向变化：拆股是除，合股是乘
  const inverse = pair
    ? pair.den === 1
      ? `1/${pair.num}`
      : pair.num === 1
        ? `${pair.den} 倍`
        : `${pair.den}/${pair.num}`
    : `1/${trimFloat(ratio)}`
  return `原来 100 股变成 ${formatQty(100 * ratio)} 股，总成本不变，均价${
    ratio > 1 ? '降' : '升'
  }为原来的 ${inverse}`
}

/** 盈亏方向 → CSS 类名（红涨绿跌） */
export function pnlClass(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v) || v === 0) return 'pnl-flat'
  return v > 0 ? 'pnl-up' : 'pnl-down'
}

/**
 * 分红方向 → CSS 类名。
 *
 * 分红不是方向性的：到手就是到手，不存在「跌」。用红绿涂它会让人以为
 * 这一列也在跟着行情动，而且将来切换成「绿涨红跌」时会整列变色，
 * 传达出一个根本不存在的方向。所以分红用强调色，不进红绿体系。
 */
export function dividendClass(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v) || v === 0) return 'pnl-flat'
  return 'pnl-dividend'
}

/** ISO 时间 → 本地「今天 14:32」/「07-25 14:32」 */
export function formatTime(iso: string | null | undefined): string {
  if (!iso) return '—'
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return '—'
  const now = new Date()
  const hhmm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
  if (d.toDateString() === now.toDateString()) return `今天 ${hhmm}`
  return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${hhmm}`
}

/** 本地今天的 YYYY-MM-DD，用作表单默认日期 */
export function todayLocal(): string {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

/**
 * 日期加减天数，仍返回 YYYY-MM-DD。
 *
 * 走 UTC 而不是本地时区：这里只做「几天前」这种日历运算，用本地时区的话
 * 夏令时切换当天会多出或少掉一小时，跨过零点就会整体错一天。
 */
export function shiftDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`)
  if (Number.isNaN(d.getTime())) return date
  d.setUTCDate(d.getUTCDate() + days)
  return d.toISOString().slice(0, 10)
}
