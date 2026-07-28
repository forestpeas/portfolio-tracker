import { badRequest } from './http-error.js'
import { parseOccSymbol } from '../domain/options.js'

export function requireString(v: unknown, field: string, maxLen = 200): string {
  if (typeof v !== 'string' || v.trim() === '') {
    throw badRequest(`${field} 不能为空`)
  }
  const s = v.trim()
  if (s.length > maxLen) throw badRequest(`${field} 长度不能超过 ${maxLen}`)
  return s
}

export function optionalString(v: unknown, field: string, maxLen = 1000): string | null {
  if (v === undefined || v === null || v === '') return null
  if (typeof v !== 'string') throw badRequest(`${field} 必须是文本`)
  const s = v.trim()
  if (s.length > maxLen) throw badRequest(`${field} 长度不能超过 ${maxLen}`)
  return s === '' ? null : s
}

export function requireNumber(
  v: unknown,
  field: string,
  opts: { min?: number; max?: number; exclusiveMin?: number } = {},
): number {
  const n = typeof v === 'string' ? Number(v) : v
  if (typeof n !== 'number' || !Number.isFinite(n)) {
    throw badRequest(`${field} 必须是数字`)
  }
  if (opts.exclusiveMin !== undefined && n <= opts.exclusiveMin) {
    throw badRequest(`${field} 必须大于 ${opts.exclusiveMin}`)
  }
  if (opts.min !== undefined && n < opts.min) throw badRequest(`${field} 不能小于 ${opts.min}`)
  if (opts.max !== undefined && n > opts.max) throw badRequest(`${field} 不能大于 ${opts.max}`)
  return n
}

export function optionalNumber(
  v: unknown,
  field: string,
  opts: { min?: number; max?: number; exclusiveMin?: number } = {},
): number | undefined {
  if (v === undefined || v === null || v === '') return undefined
  return requireNumber(v, field, opts)
}

export function requireId(v: unknown, field: string): number {
  const n = requireNumber(v, field, { min: 1 })
  if (!Number.isInteger(n)) throw badRequest(`${field} 必须是整数`)
  return n
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/

export function requireDate(v: unknown, field: string): string {
  const s = requireString(v, field, 10)
  if (!DATE_RE.test(s)) throw badRequest(`${field} 格式必须是 YYYY-MM-DD`)
  const d = new Date(`${s}T00:00:00Z`)
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== s) {
    throw badRequest(`${field} 不是有效日期`)
  }
  return s
}

export function optionalDate(v: unknown, field: string): string | undefined {
  if (v === undefined || v === null || v === '') return undefined
  return requireDate(v, field)
}

/** 统一大写去空格，避免 aapl / AAPL 被当成两个标的 */
export function normalizeSymbol(v: unknown, field = '股票代码'): string {
  const s = requireString(v, field, 24).toUpperCase()
  if (!/^[A-Z0-9.\-^=]+$/.test(s)) {
    throw badRequest(`${field} 含有非法字符`)
  }
  return s
}

/**
 * 接受普通股票代码或固定 21 字符的 OCC 期权代码。
 * OCC 根代码中的填充空格是机器码的一部分，不能像普通输入空白一样删掉。
 */
export function normalizeInstrumentSymbol(v: unknown, field = '标的代码'): string {
  const s = requireString(v, field, 24).toUpperCase()
  if (parseOccSymbol(s)) return s
  return normalizeSymbol(s, field)
}

export function requireEnum<T extends string>(v: unknown, field: string, allowed: readonly T[]): T {
  const s = requireString(v, field, 32).toUpperCase()
  if (!(allowed as readonly string[]).includes(s)) {
    throw badRequest(`${field} 只能是 ${allowed.join(' / ')}`)
  }
  return s as T
}
