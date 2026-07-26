/** 数量小于该值即视为 0，用于消除浮点残留 */
export const QTY_EPSILON = 1e-9

/** 金额保留 2 位 */
export function roundMoney(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100
}

/** 单价保留 4 位（碎股场景下均价小数位需要更多） */
export function roundPrice(n: number): number {
  return Math.round((n + Number.EPSILON) * 10000) / 10000
}

/** 数量保留 6 位 */
export function roundQty(n: number): number {
  return Math.round((n + Number.EPSILON) * 1e6) / 1e6
}

export function isFiniteNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v)
}

/** a/b，b 为 0 或非有限时返回 null（避免 Infinity 泄漏到 JSON） */
export function safeDiv(a: number, b: number): number | null {
  if (!Number.isFinite(a) || !Number.isFinite(b) || Math.abs(b) < QTY_EPSILON) return null
  const r = a / b
  return Number.isFinite(r) ? r : null
}
