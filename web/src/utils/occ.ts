import type { OptionFields, OptionRight } from '../types'
import { todayLocal } from './format'

/**
 * OCC 期权代码的前端镜像，与 server/src/domain/options.ts 保持同一套规则。
 *
 * 之所以在前端也实现一遍解析与拼装：表单要在用户按保存之前就告诉他这四个字段
 * 拼不拼得出合法合约，等后端回 422 太晚；而展示侧要把机器码翻回人话，
 * 那是纯粹的本地渲染，不值得为它多跑一趟网络。
 */

const OCC_LENGTH = 21
const OCC_ROOT_LENGTH = 6
const OCC_STRIKE_SCALE = 1_000
const OCC_MAX_STRIKE_MILLS = 99_999_999
const OCC_ROOT_RE = /^[A-Z0-9]{1,6}$/

/** 一张标准美股期权对应 100 股正股，成交金额和市值都要乘这个数 */
export const OPTION_MULTIPLIER = 100

/** 到期前多少天算「临期」，需要在界面上给出明显提示 */
export const EXPIRY_SOON_DAYS = 7

export interface OptionContract {
  underlyingSymbol: string
  expiry: string
  strike: number
  optionRight: OptionRight
}

/** 能接受 symbol 的任何一行数据：持仓、平台持仓、流水都符合 */
type SymbolRow = { symbol: string } & Partial<OptionFields>

function isValidDate(date: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false
  const parsed = new Date(`${date}T00:00:00Z`)
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date
}

/**
 * 行权价 → 千分位整数。OCC 的行权价字段是 8 位定长整数，单位千分之一美元，
 * 所以三位小数以外的精度根本存不进去，与其悄悄四舍五入不如判为非法。
 */
function strikeToMills(strike: number): number | null {
  if (!Number.isFinite(strike) || strike <= 0) return null
  const mills = Math.round(strike * OCC_STRIKE_SCALE)
  if (mills > OCC_MAX_STRIKE_MILLS) return null
  if (Math.abs(strike * OCC_STRIKE_SCALE - mills) > 1e-7) return null
  return mills
}

/**
 * 解析固定 21 字符的 OCC 标准代码，不合规范时返回 null。
 *
 * 严格到长度和填充空格都要对得上：券商私有代码常常长得很像标准码，
 * 猜错一位就会把行权价或到期日读成另一个合约，宁可当作普通代码原样展示。
 */
export function parseOccSymbol(value: string): OptionContract | null {
  if (value.length !== OCC_LENGTH) return null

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

  return { underlyingSymbol, expiry, strike: strikeMills / OCC_STRIKE_SCALE, optionRight }
}

export interface OccBuildResult {
  /** 四个字段都合法时的 21 字符机器码，否则为 null */
  symbol: string | null
  /** 第一条不成立的规则，直接可以摆到表单上；全部通过时为 null */
  error: string | null
}

/**
 * 把用户填的四个字段拼成 OCC 代码。
 *
 * 返回错误而不是抛异常：表单每敲一个字符都会调它一次，用它的错误文案当实时提示，
 * 拿到 symbol 才允许提交。这样「能不能存」和「为什么不能存」是同一次判断的两面，
 * 不会出现提示说没问题、后端却拒收的情况。
 */
export function buildOccSymbol(contract: OptionContract): OccBuildResult {
  const underlyingSymbol = contract.underlyingSymbol.toUpperCase()
  if (!OCC_ROOT_RE.test(underlyingSymbol)) {
    // OCC 的正股字段只有 6 个字符，且不接受点、横线这类分隔符
    return { symbol: null, error: '正股代码只能是 1 到 6 位字母或数字' }
  }
  if (!isValidDate(contract.expiry) || !contract.expiry.startsWith('20')) {
    // 到期日在机器码里只留两位年份，21 世纪以外的日期无法还原
    return { symbol: null, error: '到期日必须是 2000 到 2099 年间的有效日期' }
  }
  if (contract.optionRight !== 'CALL' && contract.optionRight !== 'PUT') {
    return { symbol: null, error: '请选择认购或认沽' }
  }

  const strikeMills = strikeToMills(contract.strike)
  if (strikeMills === null) {
    return { symbol: null, error: '行权价必须大于 0，最多 3 位小数，且不超过 99999.999' }
  }

  const compactExpiry = contract.expiry.slice(2).replaceAll('-', '')
  const rightCode = contract.optionRight === 'CALL' ? 'C' : 'P'
  return {
    symbol:
      underlyingSymbol.padEnd(OCC_ROOT_LENGTH, ' ') +
      compactExpiry +
      rightCode +
      String(strikeMills).padStart(8, '0'),
    error: null,
  }
}

export function isOccSymbol(value: string): boolean {
  return parseOccSymbol(value) !== null
}

/**
 * 取出一行数据的合约信息，不是期权时返回 null。
 *
 * 优先用后端拆好的字段，缺字段时退回解析代码本身：手动价、可卖量这类接口
 * 只回传一个 symbol 字符串，没有拆解字段可用，但展示要求是一致的。
 */
export function contractOf(input: string | SymbolRow): OptionContract | null {
  if (typeof input === 'string') return parseOccSymbol(input)
  if (input.assetClass === 'STOCK') return null
  if (
    input.underlyingSymbol &&
    input.expiry &&
    input.strike !== null &&
    input.strike !== undefined &&
    input.optionRight
  ) {
    return {
      underlyingSymbol: input.underlyingSymbol,
      expiry: input.expiry,
      strike: input.strike,
      optionRight: input.optionRight,
    }
  }
  return parseOccSymbol(input.symbol)
}

/** 是不是期权。判据只看 assetClass，字段是否为空不作数 */
export function isOption(row: Partial<OptionFields>): boolean {
  return row.assetClass === 'OPTION'
}

/** 行权价：整数不带小数点，带小数的最多留三位（`$150` / `$5.125`） */
function formatStrike(strike: number): string {
  return `$${strike.toLocaleString('en-US', { maximumFractionDigits: 3 })}`
}

/** 到期日 `2026-01-16` → `01/16/26`。直接切字符串，不经过 Date，免得跨时区差一天 */
export function formatExpiry(expiry: string): string {
  const [y, m, d] = expiry.split('-')
  if (!y || !m || !d) return expiry
  return `${m}/${d}/${y.slice(2)}`
}

/** 合约全名：`AAPL $150 Call 01/16/26` */
export function formatContract(contract: OptionContract): string {
  const right = contract.optionRight === 'CALL' ? 'Call' : 'Put'
  return `${contract.underlyingSymbol} ${formatStrike(contract.strike)} ${right} ${formatExpiry(contract.expiry)}`
}

/**
 * 所有展示位置的标的名：股票原样返回，期权翻成可读合约名。
 *
 * 期权在库里是 21 字符的 OCC 机器码（`AAPL  260116C00150000`）——定长填充空格、
 * 年月日倒着写、行权价乘一千再补零。它是给清算系统对账用的，直接印在界面上
 * 没有人能一眼读出「这是哪只票、什么价、什么时候到期」。所以从流水到确认框，
 * 凡是要给人看的地方都走这一个函数，不要直接印 symbol。
 */
export function displaySymbol(input: string | SymbolRow): string {
  const contract = contractOf(input)
  if (contract) return formatContract(contract)
  return typeof input === 'string' ? input : input.symbol
}

/** 认购 / 认沽的中文短标签，用于标签和筛选 */
export function rightLabel(right: OptionRight): string {
  return right === 'CALL' ? '认购' : '认沽'
}

/** 距到期还有几天：0 是今天到期，负数表示已过期 */
export function daysToExpiry(expiry: string, today: string = todayLocal()): number {
  const end = Date.parse(`${expiry}T00:00:00Z`)
  const from = Date.parse(`${today}T00:00:00Z`)
  if (Number.isNaN(end) || Number.isNaN(from)) return Number.NaN
  // 两端都取 UTC 零点，差值不会被夏令时切换多算或少算一小时
  return Math.round((end - from) / 86_400_000)
}

/**
 * 临期状态。
 *
 * `expired` 单列一档不是为了好看：期权到期后持仓不会自己归零，得由用户补一笔
 * 到期或行权流水。所以「已过期还挂在持仓里」是一条待办，不是一个装饰。
 */
export type ExpiryStatus = 'expired' | 'soon' | 'normal'

export function expiryStatus(expiry: string, today?: string): ExpiryStatus {
  const days = daysToExpiry(expiry, today)
  if (!Number.isFinite(days)) return 'normal'
  if (days < 0) return 'expired'
  return days <= EXPIRY_SOON_DAYS ? 'soon' : 'normal'
}

/** 倒计时文案：`已过期 3 天` / `今天到期` / `还剩 5 天` */
export function formatExpiryCountdown(expiry: string, today?: string): string {
  const days = daysToExpiry(expiry, today)
  if (!Number.isFinite(days)) return ''
  if (days < 0) return `已过期 ${-days} 天`
  if (days === 0) return '今天到期'
  if (days === 1) return '明天到期'
  return `还剩 ${days} 天`
}
