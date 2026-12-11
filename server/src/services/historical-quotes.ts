import { parseOccSymbol } from '../domain/options.js'
import type { AssetClass } from '../domain/types.js'
import { usMarketDate } from '../util/date.js'
import { MassiveRateLimitError, massiveFetch } from './massive-client.js'

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0 Safari/537.36'
const TIMEOUT_MS = 12_000
const NASDAQ_HISTORY_YEARS = 10
const NASDAQ_RETRY_DELAY_MS = 500
const NASDAQ_RETRYABLE_STATUSES = new Set([500, 502, 503, 504])

export interface HistoricalPrice {
  symbol: string
  date: string
  close: number
  source: string
  priceBasis: 'RAW' | 'SPLIT_ADJUSTED'
  adjustedThrough: string | null
}

export class HistoricalPriceNotFoundError extends Error {}
export class HistoricalPriceUnavailableError extends Error {}
export class HistoricalPriceProtocolError extends Error {}

interface MassiveAggregateResponse {
  adjusted?: unknown
  resultsCount?: unknown
  status?: unknown
  ticker?: unknown
  results?: unknown
  error?: unknown
  message?: unknown
}

interface MassiveAggregate {
  c?: unknown
  t?: unknown
}

interface NasdaqHistoricalRow {
  date?: unknown
  close?: unknown
}

interface NasdaqHistoricalResponse {
  data?: {
    symbol?: unknown
    totalRecords?: unknown
    tradesTable?: { rows?: NasdaqHistoricalRow[] | null } | null
  } | null
  status?: {
    rCode?: number
    bCodeMessage?: { code?: unknown; errorMessage?: string }[] | null
  }
}

class NasdaqSymbolNotFoundError extends Error {}

function parsePrice(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) && value >= 0 ? value : null
  if (typeof value !== 'string') return null
  const parsed = Number(value.replace(/[$,\s]/g, ''))
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null
}

function parseNasdaqDate(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const match = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(value)
  return match ? `${match[3]}-${match[1]}-${match[2]}` : null
}

export function parseNasdaqHistoricalRows(
  symbol: string,
  rows: readonly NasdaqHistoricalRow[],
  adjustedThrough = usMarketDate(),
): HistoricalPrice[] {
  const byDate = new Map<string, HistoricalPrice>()
  for (const row of rows) {
    const date = parseNasdaqDate(row.date)
    const close = parsePrice(row.close)
    if (date === null || close === null) continue
    byDate.set(date, {
      symbol,
      date,
      close,
      source: 'nasdaq',
      priceBasis: 'SPLIT_ADJUSTED',
      adjustedThrough,
    })
  }
  return [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date))
}

function assetClassParam(assetClass: AssetClass | 'ETF'): 'stocks' | 'etf' | null {
  if (assetClass === 'OPTION') return null
  return assetClass === 'ETF' ? 'etf' : 'stocks'
}

function yearsBefore(date: string, years: number): string {
  const value = new Date(`${date}T00:00:00Z`)
  const month = value.getUTCMonth()
  value.setUTCFullYear(value.getUTCFullYear() - years)
  // 2 月 29 日减到非闰年会滚到 3 月；回到目标月最后一天才是完整年窗口。
  if (value.getUTCMonth() !== month) value.setUTCDate(0)
  return value.toISOString().slice(0, 10)
}

export function massiveOptionTicker(symbol: string): string {
  const contract = parseOccSymbol(symbol)
  if (contract === null) throw new HistoricalPriceProtocolError(`${symbol} 不是规范 OCC 合约代码`)
  return `O:${symbol.replaceAll(' ', '')}`
}

export function parseMassiveOptionAggregates(
  symbol: string,
  payload: MassiveAggregateResponse,
  from: string,
  to: string,
): HistoricalPrice[] {
  const ticker = massiveOptionTicker(symbol)
  if (payload.ticker !== ticker) {
    throw new HistoricalPriceProtocolError(`期权历史行情返回了错误合约 ${String(payload.ticker)}`)
  }
  if (payload.adjusted !== false) {
    throw new HistoricalPriceProtocolError('期权历史行情没有确认使用未复权口径')
  }
  if (payload.status !== 'OK' && payload.status !== 'DELAYED') {
    throw new HistoricalPriceProtocolError(`期权历史行情状态异常：${String(payload.status)}`)
  }
  if (!Array.isArray(payload.results)) {
    if (payload.resultsCount === 0) return []
    throw new HistoricalPriceProtocolError('期权历史行情响应缺少日线数组')
  }
  if (typeof payload.resultsCount === 'number' &&
      (!Number.isInteger(payload.resultsCount) || payload.resultsCount !== payload.results.length)) {
    throw new HistoricalPriceProtocolError('期权历史行情记录数与日线数组不一致')
  }
  const byDate = new Map<string, HistoricalPrice>()
  for (const raw of payload.results) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new HistoricalPriceProtocolError('期权历史行情包含无效记录')
    }
    const row = raw as MassiveAggregate
    if (typeof row.c !== 'number' || !Number.isFinite(row.c) || row.c < 0 ||
        typeof row.t !== 'number' || !Number.isFinite(row.t)) {
      throw new HistoricalPriceProtocolError('期权历史行情包含无效收盘价或时间')
    }
    const timestamp = new Date(row.t)
    if (Number.isNaN(timestamp.getTime())) {
      throw new HistoricalPriceProtocolError('期权历史行情包含无效时间')
    }
    const date = timestamp.toISOString().slice(0, 10)
    if (date < from || date > to) continue
    byDate.set(date, {
      symbol,
      date,
      close: row.c,
      source: 'massive',
      priceBasis: 'RAW',
      adjustedThrough: null,
    })
  }
  if (payload.results.length > 0 && byDate.size === 0) {
    throw new HistoricalPriceProtocolError('期权历史行情记录全部落在请求范围外')
  }
  return [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date))
}

async function fetchOptionHistoricalPrices(
  symbol: string,
  from: string,
  to: string,
): Promise<HistoricalPrice[]> {
  const apiKey = process.env.MASSIVE_API_KEY ?? process.env.POLYGON_API_KEY
  if (!apiKey) {
    throw new HistoricalPriceUnavailableError(
      '未配置 MASSIVE_API_KEY，无法抓取真实的历史期权收盘价',
    )
  }
  const ticker = massiveOptionTicker(symbol)
  const url = new URL(
    `https://api.massive.com/v2/aggs/ticker/${encodeURIComponent(ticker)}/range/1/day/` +
    `${from}/${to}`,
  )
  url.searchParams.set('adjusted', 'false')
  url.searchParams.set('sort', 'asc')
  url.searchParams.set('limit', '50000')
  url.searchParams.set('apiKey', apiKey)

  let lastError: unknown
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const response = await massiveFetch(() => fetch(url, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      }))
      let payload: MassiveAggregateResponse
      try {
        payload = await response.json() as MassiveAggregateResponse
      } catch (error) {
        throw new HistoricalPriceProtocolError(
          `期权历史行情返回无效 JSON：${error instanceof Error ? error.message : String(error)}`,
        )
      }
      if (response.status === 404) {
        throw new HistoricalPriceNotFoundError(`${symbol} 没有可用的历史期权行情`)
      }
      if (response.status === 401 || response.status === 403) {
        throw new HistoricalPriceUnavailableError('历史期权行情凭据无效或无权访问该历史范围')
      }
      if (!response.ok) {
        const detail = typeof payload.error === 'string'
          ? payload.error
          : typeof payload.message === 'string' ? payload.message : `HTTP ${response.status}`
        throw new Error(`期权历史行情请求失败：${detail}`)
      }
      return parseMassiveOptionAggregates(symbol, payload, from, to)
    } catch (error) {
      if (error instanceof HistoricalPriceNotFoundError ||
          error instanceof HistoricalPriceUnavailableError ||
          error instanceof HistoricalPriceProtocolError ||
          error instanceof MassiveRateLimitError) throw error
      lastError = error
      if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 250 * 2 ** attempt))
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError))
}

async function requestNasdaqHistorical(
  symbol: string,
  assetclass: 'stocks' | 'etf',
  from: string,
  to: string,
): Promise<HistoricalPrice[]> {
  const now = new Date()
  const queryTo = now.toISOString().slice(0, 10)
  // Nasdaq 对截止日也在过去的窗口会返回 rows=null，即使区间内实际有交易。
  // 始终锚到当前日，并至少请求供应商可用的完整历史窗口，再裁剪调用方范围。
  const availableFrom = yearsBefore(queryTo, NASDAQ_HISTORY_YEARS)
  const queryFrom = from < availableFrom ? from : availableFrom
  const json = await requestNasdaqHistoricalJson(symbol, assetclass, queryFrom, queryTo)
  const rows = nasdaqRows(json)
  if (typeof json.data?.symbol === 'string' &&
      json.data.symbol.toUpperCase() !== symbol.toUpperCase()) {
    throw new Error(`Nasdaq 历史行情返回了错误标的 ${json.data.symbol}`)
  }
  const totalRecords = Number(json.data?.totalRecords)
  if (Number.isFinite(totalRecords) && totalRecords > 5000) {
    throw new Error('Nasdaq 历史行情超过单次请求上限')
  }
  const prices = parseNasdaqHistoricalRows(
    symbol,
    rows,
    // 请求锚点用 UTC，美股拆股的复权截止日用纽约日历日。
    usMarketDate(now),
  )
  if (rows.length > 0 && prices.length === 0) {
    throw new Error('Nasdaq 历史行情记录无法解析')
  }
  return prices.filter((price) => price.date >= from && price.date <= to)
}

async function requestNasdaqHistoricalJson(
  symbol: string,
  assetclass: 'stocks' | 'etf',
  from: string,
  to: string,
): Promise<NasdaqHistoricalResponse> {
  const params = new URLSearchParams({
    assetclass,
    fromdate: from,
    todate: to,
    limit: '5000',
  })
  const url = `https://api.nasdaq.com/api/quote/${encodeURIComponent(symbol)}/historical?${params}`
  for (let attempt = 0; ; attempt += 1) {
    const signal = AbortSignal.timeout(TIMEOUT_MS)
    try {
      const response = await fetch(url, {
        headers: { 'User-Agent': UA, Accept: 'application/json' },
        signal,
      })
      if (response.ok) return await response.json() as NasdaqHistoricalResponse
      await response.body?.cancel().catch(() => {})
      if (attempt > 0 || !NASDAQ_RETRYABLE_STATUSES.has(response.status)) {
        throw new Error(`Nasdaq 历史行情 HTTP ${response.status}`)
      }
    } catch (error) {
      const failure = signal.aborted ? signal.reason : error
      const timedOut = failure instanceof Error && failure.name === 'TimeoutError'
      if (attempt > 0 || (!timedOut && !(failure instanceof TypeError))) {
        throw failure
      }
    }
    await new Promise((resolve) => setTimeout(resolve, NASDAQ_RETRY_DELAY_MS))
  }
}

/** 解析供应商日线协议；缺失 rows 与明确空数组必须区别处理。 */
export function nasdaqRows(
  json: NasdaqHistoricalResponse,
): NasdaqHistoricalRow[] {
  if (json.status?.rCode !== undefined && json.status.rCode !== 200) {
    const issue = json.status.bCodeMessage?.[0]
    const detail = issue?.errorMessage
    if (issue?.code === 1001 || /symbol not exists/i.test(detail ?? '')) {
      throw new NasdaqSymbolNotFoundError(detail ?? 'Nasdaq 未收录该标的')
    }
    throw new Error(detail ? `Nasdaq 历史行情：${detail}` : 'Nasdaq 历史行情请求失败')
  }
  const rows = json.data?.tradesTable?.rows
  if (!Array.isArray(rows)) throw new Error('Nasdaq 历史行情响应缺少日线数据')
  return rows
}

/**
 * Nasdaq 的 close 是按拆股调整、但不含分红的价格。组合快照会根据已录入的
 * 拆股事件还原各历史日期的当时价格；基准曲线直接使用调整价以保持连续。
 */
export async function fetchHistoricalPrices(
  symbol: string,
  assetClass: AssetClass | 'ETF',
  from: string,
  to: string,
): Promise<HistoricalPrice[]> {
  if (assetClass === 'OPTION') return fetchOptionHistoricalPrices(symbol, from, to)
  const assetclass = assetClassParam(assetClass)
  if (assetclass === null) return []
  if (assetclass === 'etf') {
    try {
      return await requestNasdaqHistorical(symbol, assetclass, from, to)
    } catch (error) {
      return error instanceof NasdaqSymbolNotFoundError ? [] : Promise.reject(error)
    }
  }

  let stockResult: HistoricalPrice[] = []
  try {
    stockResult = await requestNasdaqHistorical(symbol, 'stocks', from, to)
    if (stockResult.length > 0) return stockResult
  } catch (error) {
    // 证券类型未知时先查股票端点。只有供应商明确表示股票端点不收录
    // 该代码时才切换类型；超时、HTTP 和协议故障必须留给上层重试。
    if (!(error instanceof NasdaqSymbolNotFoundError)) throw error
  }

  try {
    return await requestNasdaqHistorical(symbol, 'etf', from, to)
  } catch (error) {
    // 两种端点都明确不收录，或股票端点成功但该区间确实无数据，属于
    // 不可恢复的历史缺口；返回空数组，避免每次访问都重复重建。
    if (error instanceof NasdaqSymbolNotFoundError) return stockResult
    throw error
  }
}
