import type { AssetClass } from '../domain/types.js'

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0 Safari/537.36'
const TIMEOUT_MS = 12_000
const NASDAQ_HISTORY_YEARS = 10

export interface HistoricalPrice {
  symbol: string
  date: string
  close: number
  source: string
  priceBasis: 'SPLIT_ADJUSTED'
  adjustedThrough: string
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
  adjustedThrough = new Date().toISOString().slice(0, 10),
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

function currentDateUtc(): string {
  return new Date().toISOString().slice(0, 10)
}

async function requestNasdaqHistorical(
  symbol: string,
  assetclass: 'stocks' | 'etf',
  from: string,
  to: string,
): Promise<HistoricalPrice[]> {
  const queryTo = currentDateUtc()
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
    queryTo,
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
  const response = await fetch(url, {
    headers: { 'User-Agent': UA, Accept: 'application/json' },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  })
  if (!response.ok) throw new Error(`Nasdaq 历史行情 HTTP ${response.status}`)
  return response.json() as Promise<NasdaqHistoricalResponse>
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
    // instruments 尚未区分股票和 ETF。只有供应商明确表示股票端点不收录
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
