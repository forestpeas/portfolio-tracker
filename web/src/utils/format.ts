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
 * 见 PRODUCT.md 的品牌承诺与 REQUIREMENTS §7。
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
