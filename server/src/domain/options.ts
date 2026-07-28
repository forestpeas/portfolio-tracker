import type { OptionRight } from './types.js'

const OCC_SYMBOL_LENGTH = 21
const OCC_ROOT_LENGTH = 6
const OCC_STRIKE_SCALE = 1_000
const OCC_MAX_STRIKE_MILLS = 99_999_999
const OCC_ROOT_RE = /^[A-Z0-9]{1,6}$/
const STOCK_SYMBOL_RE = /^[A-Z0-9.\-^=]+$/

export interface OptionContract {
  underlyingSymbol: string
  expiry: string
  strike: number
  optionRight: OptionRight
}

function isValidDate(date: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false
  const parsed = new Date(`${date}T00:00:00Z`)
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date
}

function strikeToMills(strike: number): number | null {
  if (!Number.isFinite(strike) || strike <= 0) return null
  const mills = Math.round(strike * OCC_STRIKE_SCALE)
  if (mills > OCC_MAX_STRIKE_MILLS) return null
  if (Math.abs(strike * OCC_STRIKE_SCALE - mills) > 1e-7) return null
  return mills
}

/** 普通股票代码不含 OCC 合约代码内部使用的填充空格。 */
export function isPlainStockSymbol(value: string): boolean {
  return STOCK_SYMBOL_RE.test(value)
}

/**
 * 解析固定 21 字符的 OCC 标准代码。格式不规范或字段无效时返回 null，
 * 避免把看起来相似但含义不确定的券商私有代码当作标准合约。
 */
export function parseOccSymbol(value: string): OptionContract | null {
  if (value.length !== OCC_SYMBOL_LENGTH) return null

  const rootField = value.slice(0, OCC_ROOT_LENGTH)
  const underlyingSymbol = rootField.trimEnd()
  if (!OCC_ROOT_RE.test(underlyingSymbol)) return null
  if (rootField !== underlyingSymbol.padEnd(OCC_ROOT_LENGTH, ' ')) return null

  const compactExpiry = value.slice(6, 12)
  if (!/^\d{6}$/.test(compactExpiry)) return null
  const expiry = `20${compactExpiry.slice(0, 2)}-${compactExpiry.slice(2, 4)}-${compactExpiry.slice(4, 6)}`
  if (!isValidDate(expiry)) return null

  const rightCode = value[12]
  const optionRight: OptionRight | null =
    rightCode === 'C' ? 'CALL' : rightCode === 'P' ? 'PUT' : null
  if (optionRight === null) return null

  const strikeField = value.slice(13)
  if (!/^\d{8}$/.test(strikeField)) return null
  const strikeMills = Number(strikeField)
  if (strikeMills <= 0) return null

  return {
    underlyingSymbol,
    expiry,
    strike: strikeMills / OCC_STRIKE_SCALE,
    optionRight,
  }
}

/** 用用户可读的四个合约字段构造固定 21 字符的 OCC 标准代码。 */
export function buildOccSymbol(contract: OptionContract): string {
  const underlyingSymbol = contract.underlyingSymbol.toUpperCase()
  if (!OCC_ROOT_RE.test(underlyingSymbol)) {
    throw new TypeError('期权正股代码必须是 1 到 6 位的标准股票代码')
  }
  if (!isValidDate(contract.expiry) || !contract.expiry.startsWith('20')) {
    throw new TypeError('期权到期日必须是 2000 到 2099 年间的有效日期')
  }
  if (contract.optionRight !== 'CALL' && contract.optionRight !== 'PUT') {
    throw new TypeError('期权方向只能是 CALL 或 PUT')
  }

  const strikeMills = strikeToMills(contract.strike)
  if (strikeMills === null) {
    throw new TypeError('期权行权价必须大于 0、最多 3 位小数且不超过 99999.999')
  }

  const compactExpiry = contract.expiry.slice(2).replaceAll('-', '')
  const rightCode = contract.optionRight === 'CALL' ? 'C' : 'P'
  return (
    underlyingSymbol.padEnd(OCC_ROOT_LENGTH, ' ') +
    compactExpiry +
    rightCode +
    String(strikeMills).padStart(8, '0')
  )
}

export function isOccSymbol(value: string): boolean {
  return parseOccSymbol(value) !== null
}

/** 校验并重建机器码，确保调用方拿到唯一的规范形式。 */
export function normalizeOccSymbol(value: string): string {
  const contract = parseOccSymbol(value)
  if (contract === null) throw new TypeError('不是有效的 OCC 期权代码')
  return buildOccSymbol(contract)
}
