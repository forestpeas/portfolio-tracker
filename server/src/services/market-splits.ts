import {
  marketSplitCoverage,
  marketDataFetchStates,
  replaceMarketSplits,
  setMarketDataFetchState,
  type MarketSplit,
} from '../repo/daily-snapshots.js'
import { massiveFetch } from './massive-client.js'

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0 Safari/537.36'
const TIMEOUT_MS = 12_000

export interface MarketSplitHistory {
  symbol: string
  splits: Omit<MarketSplit, 'symbol'>[]
  coveredFrom: string
  coveredTo: string
  source: string
}

export interface MarketSplitProvider {
  (symbol: string, from: string, to: string): Promise<MarketSplitHistory>
}

interface CompanySearchRow {
  identifier?: unknown
  url?: unknown
  type?: unknown
}

export class MarketSplitHistoryUnavailableError extends Error {}
export class MarketSplitNotFoundError extends Error {}
export class MarketSplitProtocolError extends Error {}

interface YahooChartResponse {
  chart?: {
    error?: unknown
    result?: unknown
  }
}

interface YahooSplitEvent {
  date?: unknown
  numerator?: unknown
  denominator?: unknown
  splitRatio?: unknown
}

interface MassiveSplitResponse {
  status?: unknown
  results?: unknown
  next_url?: unknown
  error?: unknown
  message?: unknown
}

interface MassiveTickerResponse {
  status?: unknown
  results?: unknown
  error?: unknown
  message?: unknown
}

interface MassiveTickerDetails {
  ticker?: unknown
  market?: unknown
}

interface MassiveSplitEvent {
  ticker?: unknown
  execution_date?: unknown
  split_from?: unknown
  split_to?: unknown
}

function sameSymbol(candidate: unknown, symbol: string): boolean {
  if (typeof candidate !== 'string') return false
  return candidate.replace('.', '-').toUpperCase() === symbol.replace('.', '-').toUpperCase()
}

export function parseCompanySearchResult(
  symbol: string,
  rows: readonly CompanySearchRow[],
): string | null {
  const match = rows.find((row) =>
    sameSymbol(row.identifier, symbol) &&
    row.type === 'stock' &&
    typeof row.url === 'string' &&
    /^[a-z0-9-]+$/.test(row.url),
  )
  return typeof match?.url === 'string' ? match.url : null
}

export function parseMarketSplitPage(
  symbol: string,
  html: string,
  coveredFrom: string,
  coveredTo: string,
): MarketSplitHistory {
  const heading = /<h1>\s*Stock split history for[\s\S]*?\(([A-Z0-9.\-]+)\)\s*<\/h1>/i.exec(html)
  const noSplits = /We have found no stock splits for this company/i.test(html)
  if (!heading && noSplits) {
    const title = /<title>[\s\S]*\(([A-Z0-9.\-]+)\)\s*-\s*Stock split history\s*<\/title>/i
      .exec(html)
    const companyCode = /<div\s+class=["'][^"']*\bcompany-code\b[^"']*["'][^>]*>\s*([A-Z0-9.\-]+)\s*<\/div>/i
      .exec(html)
    if (
      title && companyCode &&
      sameSymbol(title[1], symbol) && sameSymbol(companyCode[1], symbol)
    ) {
      return {
        symbol,
        splits: [],
        coveredFrom,
        coveredTo,
        source: 'companiesmarketcap',
      }
    }
  }
  if (!heading || !sameSymbol(heading[1], symbol)) {
    throw new MarketSplitProtocolError(`拆股数据页与 ${symbol} 不匹配`)
  }
  const body = /<h3>\s*Stock split list\s*<\/h3>[\s\S]*?<tbody>([\s\S]*?)<\/tbody>/i.exec(html)?.[1]
  if (body === undefined) {
    throw new MarketSplitProtocolError(`拆股数据页缺少 ${symbol} 的历史表格`)
  }

  const splits: Omit<MarketSplit, 'symbol'>[] = []
  const rows = [...body.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)]
  if (rows.length === 0) {
    throw new MarketSplitProtocolError(`${symbol} 的拆股历史表格为空且没有明确的从未拆股说明`)
  }
  for (const row of rows) {
    const match = /<td\b[^>]*>\s*(\d{4}-\d{2}-\d{2})\s*<\/td>\s*<td\b[^>]*>\s*([0-9.]+)\s*:\s*([0-9.]+)\s*<\/td>/i
      .exec(row[1])
    if (!match) throw new MarketSplitProtocolError(`${symbol} 的拆股历史包含无法解析的记录`)
    const date = match[1]
    const parsedDate = new Date(`${date}T00:00:00Z`)
    if (Number.isNaN(parsedDate.getTime()) || parsedDate.toISOString().slice(0, 10) !== date) {
      throw new MarketSplitProtocolError(`${symbol} 的拆股历史包含无效日期`)
    }
    const numerator = Number(match[2])
    const denominator = Number(match[3])
    const ratio = numerator / denominator
    if (!Number.isFinite(ratio) || ratio <= 0) {
      throw new MarketSplitProtocolError(`${symbol} 的拆股比例无效`)
    }
    if (date >= coveredFrom && date <= coveredTo) {
      splits.push({ date, ratio, source: 'companiesmarketcap' })
    }
  }

  return {
    symbol,
    splits: splits.sort((a, b) => a.date.localeCompare(b.date)),
    coveredFrom,
    coveredTo,
    source: 'companiesmarketcap',
  }
}

export async function fetchMarketSplitHistory(
  symbol: string,
  from: string,
  to: string,
): Promise<MarketSplitHistory> {
  const search = await fetch('https://companiesmarketcap.com/search.do', {
    method: 'POST',
    headers: {
      'User-Agent': UA,
      Accept: 'application/json',
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams({ query: symbol }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  })
  if (!search.ok) throw new Error(`拆股代码查询 HTTP ${search.status}`)
  let payload: unknown
  try {
    payload = await search.json()
  } catch (error) {
    throw new MarketSplitProtocolError(
      `拆股代码查询返回了无效 JSON：${error instanceof Error ? error.message : String(error)}`,
    )
  }
  if (
    !Array.isArray(payload) ||
    payload.some((row) => row === null || typeof row !== 'object' || Array.isArray(row))
  ) {
    throw new MarketSplitProtocolError('拆股代码查询响应格式无效')
  }
  const rows = payload as CompanySearchRow[]
  const slug = parseCompanySearchResult(symbol, rows)
  if (slug === null) {
    const malformedExactStock = rows.some((row) =>
      sameSymbol(row.identifier, symbol) && row.type === 'stock' &&
      (typeof row.url !== 'string' || !/^[a-z0-9-]+$/.test(row.url)),
    )
    if (malformedExactStock) {
      throw new MarketSplitProtocolError(`拆股代码查询返回的 ${symbol} 记录格式无效`)
    }
    throw new MarketSplitNotFoundError(`拆股数据源未收录 ${symbol}`)
  }

  const page = await fetch(`https://companiesmarketcap.com/${slug}/stock-splits/`, {
    headers: { 'User-Agent': UA, Accept: 'text/html' },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  })
  if (page.status === 404) {
    throw new MarketSplitNotFoundError(`拆股数据源没有 ${symbol} 的拆股历史页面`)
  }
  if (!page.ok) throw new Error(`拆股历史 HTTP ${page.status}`)
  return parseMarketSplitPage(symbol, await page.text(), from, to)
}

function unixSeconds(date: string, addDays = 0): string {
  const value = new Date(`${date}T00:00:00Z`)
  value.setUTCDate(value.getUTCDate() + addDays)
  return String(Math.floor(value.getTime() / 1000))
}

/**
 * 行情图表接口把拆股作为独立事件返回，股票和 ETF 使用相同协议。有效响应中
 * 没有 split 事件可以证明请求区间内没有拆股；缺少事件容器则属于协议异常。
 */
export function parseYahooSplitChart(
  symbol: string,
  payload: YahooChartResponse,
  from: string,
  to: string,
): MarketSplitHistory {
  if (payload.chart?.error !== null) {
    const error = payload.chart?.error as { code?: unknown; description?: unknown } | undefined
    if (error?.code === 'Not Found') {
      throw new MarketSplitNotFoundError(`公司行动备用数据源未收录 ${symbol}`)
    }
    throw new MarketSplitProtocolError(
      `公司行动备用数据源返回错误：${String(error?.description ?? error?.code ?? '未知错误')}`,
    )
  }
  if (!Array.isArray(payload.chart?.result) || payload.chart.result.length !== 1) {
    throw new MarketSplitProtocolError('公司行动备用数据源响应缺少唯一结果')
  }
  const result = payload.chart.result[0]
  if (result === null || typeof result !== 'object' || Array.isArray(result)) {
    throw new MarketSplitProtocolError('公司行动备用数据源结果格式无效')
  }
  const record = result as {
    meta?: { symbol?: unknown }
    timestamp?: unknown
    events?: { splits?: unknown }
  }
  if (!sameSymbol(record.meta?.symbol, symbol)) {
    throw new MarketSplitProtocolError(`公司行动备用数据源返回了错误标的 ${String(record.meta?.symbol)}`)
  }
  if (!Array.isArray(record.timestamp)) {
    throw new MarketSplitProtocolError('公司行动备用数据源缺少交易日序列')
  }
  const tradingDates = record.timestamp.map((timestamp) => {
    if (typeof timestamp !== 'number' || !Number.isFinite(timestamp)) {
      throw new MarketSplitProtocolError('公司行动备用数据源包含无效交易日')
    }
    return new Date(timestamp * 1000).toISOString().slice(0, 10)
  }).sort()
  if (tradingDates.length === 0) {
    throw new MarketSplitNotFoundError(`公司行动备用数据源在请求区间未收录 ${symbol}`)
  }
  const boundaryToleranceMs = 7 * 86_400_000
  const firstExpected = Date.parse(`${from}T00:00:00Z`)
  const lastExpected = Date.parse(`${to}T00:00:00Z`)
  const firstObserved = Date.parse(`${tradingDates[0]}T00:00:00Z`)
  const lastObserved = Date.parse(`${tradingDates.at(-1)!}T00:00:00Z`)
  if (Math.abs(firstObserved - firstExpected) > boundaryToleranceMs ||
      Math.abs(lastExpected - lastObserved) > boundaryToleranceMs) {
    throw new MarketSplitProtocolError('公司行动备用数据源交易日序列未完整覆盖请求区间')
  }
  const rawSplits = record.events?.splits
  if (rawSplits !== undefined &&
      (rawSplits === null || typeof rawSplits !== 'object' || Array.isArray(rawSplits))) {
    throw new MarketSplitProtocolError('公司行动备用数据源拆股事件格式无效')
  }
  const splits: Omit<MarketSplit, 'symbol'>[] = []
  for (const raw of Object.values(rawSplits ?? {})) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new MarketSplitProtocolError('公司行动备用数据源包含无效拆股事件')
    }
    const event = raw as YahooSplitEvent
    if (typeof event.date !== 'number' || !Number.isFinite(event.date)) {
      throw new MarketSplitProtocolError('公司行动备用数据源包含无效拆股日期')
    }
    const date = new Date(event.date * 1000).toISOString().slice(0, 10)
    const numerator = Number(event.numerator)
    const denominator = Number(event.denominator)
    let ratio = numerator / denominator
    if (!Number.isFinite(ratio) || ratio <= 0) {
      const match = typeof event.splitRatio === 'string'
        ? /^([0-9.]+):([0-9.]+)$/.exec(event.splitRatio)
        : null
      ratio = match ? Number(match[1]) / Number(match[2]) : Number.NaN
    }
    if (!Number.isFinite(ratio) || ratio <= 0) {
      throw new MarketSplitProtocolError('公司行动备用数据源包含无效拆股比例')
    }
    if (date >= from && date <= to) splits.push({ date, ratio, source: 'yahoo-chart' })
  }
  return {
    symbol,
    splits: splits.sort((a, b) => a.date.localeCompare(b.date)),
    coveredFrom: from,
    coveredTo: to,
    source: 'yahoo-chart',
  }
}

export async function fetchYahooSplitHistory(
  symbol: string,
  from: string,
  to: string,
): Promise<MarketSplitHistory> {
  const params = new URLSearchParams({
    period1: unixSeconds(from),
    period2: unixSeconds(to, 1),
    interval: '1d',
    events: 'splits',
  })
  const response = await fetch(
    `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?${params}`,
    {
      headers: { 'User-Agent': UA, Accept: 'application/json' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    },
  )
  if (response.status === 404) {
    throw new MarketSplitNotFoundError(`公司行动备用数据源未收录 ${symbol}`)
  }
  if (!response.ok) throw new Error(`公司行动备用数据源 HTTP ${response.status}`)
  let payload: YahooChartResponse
  try {
    payload = await response.json() as YahooChartResponse
  } catch (error) {
    throw new MarketSplitProtocolError(
      `公司行动备用数据源返回无效 JSON：${error instanceof Error ? error.message : String(error)}`,
    )
  }
  return parseYahooSplitChart(symbol, payload, from, to)
}

export function parseMassiveSplitHistory(
  symbol: string,
  payload: MassiveSplitResponse,
  from: string,
  to: string,
): MarketSplitHistory {
  if (payload.status !== 'OK') {
    throw new MarketSplitProtocolError(`公司行动数据源状态异常：${String(payload.status)}`)
  }
  if (!Array.isArray(payload.results)) {
    throw new MarketSplitProtocolError('公司行动数据源响应缺少事件数组')
  }
  if (typeof payload.next_url === 'string' && payload.next_url !== '') {
    throw new MarketSplitProtocolError('公司行动事件超过单次请求上限')
  }
  const splits: Omit<MarketSplit, 'symbol'>[] = []
  for (const raw of payload.results) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new MarketSplitProtocolError('公司行动数据源包含无效事件')
    }
    const event = raw as MassiveSplitEvent
    if (!sameSymbol(event.ticker, symbol)) {
      throw new MarketSplitProtocolError(`公司行动数据源返回了错误标的 ${String(event.ticker)}`)
    }
    if (typeof event.execution_date !== 'string' ||
        !/^\d{4}-\d{2}-\d{2}$/.test(event.execution_date)) {
      throw new MarketSplitProtocolError('公司行动数据源包含无效生效日')
    }
    const executionDate = new Date(`${event.execution_date}T00:00:00Z`)
    if (Number.isNaN(executionDate.getTime()) ||
        executionDate.toISOString().slice(0, 10) !== event.execution_date) {
      throw new MarketSplitProtocolError('公司行动数据源包含无效生效日')
    }
    const splitFrom = Number(event.split_from)
    const splitTo = Number(event.split_to)
    const ratio = splitTo / splitFrom
    if (!Number.isFinite(ratio) || ratio <= 0) {
      throw new MarketSplitProtocolError('公司行动数据源包含无效拆股比例')
    }
    if (event.execution_date >= from && event.execution_date <= to) {
      splits.push({ date: event.execution_date, ratio, source: 'massive' })
    }
  }
  return {
    symbol,
    splits: splits.sort((a, b) => a.date.localeCompare(b.date)),
    coveredFrom: from,
    coveredTo: to,
    source: 'massive',
  }
}

export function parseMassiveTickerDetails(
  symbol: string,
  payload: MassiveTickerResponse,
): void {
  if (payload.status !== 'OK') {
    throw new MarketSplitProtocolError(`公司行动标的校验状态异常：${String(payload.status)}`)
  }
  if (payload.results === null || typeof payload.results !== 'object' ||
      Array.isArray(payload.results)) {
    throw new MarketSplitProtocolError('公司行动标的校验响应缺少标的详情')
  }
  const details = payload.results as MassiveTickerDetails
  if (!sameSymbol(details.ticker, symbol)) {
    throw new MarketSplitProtocolError(`公司行动标的校验返回了错误标的 ${String(details.ticker)}`)
  }
  if (details.market !== 'stocks') {
    throw new MarketSplitProtocolError(`公司行动标的校验返回了不支持的市场 ${String(details.market)}`)
  }
}

async function fetchMassiveTickerDetails(symbol: string, apiKey: string): Promise<void> {
  const params = new URLSearchParams({ apiKey })
  const response = await massiveFetch(() => fetch(
    `https://api.massive.com/v3/reference/tickers/${encodeURIComponent(symbol)}?${params}`,
    {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    },
  ))
  let payload: MassiveTickerResponse
  try {
    payload = await response.json() as MassiveTickerResponse
  } catch (error) {
    throw new MarketSplitProtocolError(
      `公司行动标的校验返回无效 JSON：${error instanceof Error ? error.message : String(error)}`,
    )
  }
  if (response.status === 404) {
    throw new MarketSplitNotFoundError(`公司行动数据源未收录 ${symbol}`)
  }
  if (response.status === 401 || response.status === 403) {
    throw new MarketSplitHistoryUnavailableError('公司行动数据源凭据无效或无权访问')
  }
  if (!response.ok) {
    const detail = typeof payload.error === 'string'
      ? payload.error
      : typeof payload.message === 'string' ? payload.message : `HTTP ${response.status}`
    throw new Error(`公司行动标的校验请求失败：${detail}`)
  }
  parseMassiveTickerDetails(symbol, payload)
}

export async function fetchMassiveSplitHistory(
  symbol: string,
  from: string,
  to: string,
): Promise<MarketSplitHistory> {
  const apiKey = process.env.MASSIVE_API_KEY ?? process.env.POLYGON_API_KEY
  if (!apiKey) throw new MarketSplitHistoryUnavailableError('未配置公司行动备用数据源凭据')
  // 拆股查询对不存在的代码同样会返回空数组。先验证标的身份，才能把空事件
  // 解释为“已收录且区间内没有拆股”。
  await fetchMassiveTickerDetails(symbol, apiKey)
  const params = new URLSearchParams({
    ticker: symbol,
    'execution_date.gte': from,
    'execution_date.lte': to,
    limit: '1000',
    sort: 'execution_date',
    apiKey,
  })
  const response = await massiveFetch(() => fetch(`https://api.massive.com/v3/reference/splits?${params}`, {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  }))
  if (response.status === 404) {
    throw new MarketSplitNotFoundError(`公司行动备用数据源未收录 ${symbol}`)
  }
  let payload: MassiveSplitResponse
  try {
    payload = await response.json() as MassiveSplitResponse
  } catch (error) {
    throw new MarketSplitProtocolError(
      `公司行动数据源返回无效 JSON：${error instanceof Error ? error.message : String(error)}`,
    )
  }
  if (!response.ok) {
    if (response.status === 401 || response.status === 403) {
      throw new MarketSplitHistoryUnavailableError('公司行动数据源凭据无效或无权访问')
    }
    const detail = typeof payload.error === 'string'
      ? payload.error
      : typeof payload.message === 'string' ? payload.message : `HTTP ${response.status}`
    throw new Error(`公司行动数据源请求失败：${detail}`)
  }
  return parseMassiveSplitHistory(symbol, payload, from, to)
}

/** 首选公司行动专用页面；未收录股票或 ETF 时使用独立行情事件源验证。 */
export async function fetchMarketSplitHistoryWithFallback(
  symbol: string,
  from: string,
  to: string,
): Promise<MarketSplitHistory> {
  try {
    return await fetchMarketSplitHistory(symbol, from, to)
  } catch (error) {
    if (!(error instanceof MarketSplitNotFoundError) &&
        !(error instanceof MarketSplitHistoryUnavailableError)) throw error
    if (process.env.MASSIVE_API_KEY || process.env.POLYGON_API_KEY) {
      return fetchMassiveSplitHistory(symbol, from, to)
    }
    return fetchYahooSplitHistory(symbol, from, to)
  }
}

export async function cacheMarketSplitHistory(
  symbol: string,
  from: string,
  to: string,
  provider: MarketSplitProvider = fetchMarketSplitHistoryWithFallback,
): Promise<void> {
  if (from > to) throw new Error(`${symbol} 的拆股历史范围无效`)

  while (true) {
    const existing = marketSplitCoverage([symbol]).get(symbol)
    if (existing && existing.coveredFrom <= from && existing.coveredTo >= to) return

    const requestedFrom = existing && existing.coveredFrom < from ? existing.coveredFrom : from
    const requestedTo = existing && existing.coveredTo > to ? existing.coveredTo : to
    let history: MarketSplitHistory
    try {
      history = await provider(symbol, requestedFrom, requestedTo)
      if (
        history.symbol !== symbol ||
        history.coveredFrom > requestedFrom || history.coveredTo < requestedTo
      ) {
        throw new MarketSplitProtocolError(`${symbol} 的拆股历史覆盖范围不完整`)
      }
    } catch (error) {
      const notFound = error instanceof MarketSplitNotFoundError
      const unavailable = error instanceof MarketSplitHistoryUnavailableError
      const protocol = error instanceof MarketSplitProtocolError
      const existingState = marketDataFetchStates('SPLIT_COVERAGE', [symbol]).get(symbol)
      setMarketDataFetchState({
        kind: 'SPLIT_COVERAGE',
        symbol,
        requestedFrom,
        requestedTo,
        status: notFound
          ? 'NOT_FOUND'
          : unavailable ? 'SOURCE_UNAVAILABLE' : protocol ? 'PROTOCOL_ERROR' : 'PENDING_RETRY',
        provider: null,
        lastError: error instanceof Error ? error.message : String(error),
        retryCount: (existingState?.retryCount ?? 0) + 1,
        nextRetryAt: notFound || unavailable
          ? null
          : new Date(Date.now() + 15 * 60_000).toISOString(),
      })
      throw error
    }
    // 抓取期间可能有另一轮重建写入了更宽的覆盖。不能用较窄的旧响应
    // 覆盖它；若它已经满足本次请求则直接复用，否则按最新并集重新抓取。
    const latest = marketSplitCoverage([symbol]).get(symbol)
    if (latest && latest.coveredFrom <= from && latest.coveredTo >= to) return
    if (
      latest &&
      (latest.coveredFrom < history.coveredFrom || latest.coveredTo > history.coveredTo)
    ) {
      continue
    }

    replaceMarketSplits(symbol, history.splits, {
      coveredFrom: history.coveredFrom,
      coveredTo: history.coveredTo,
      source: history.source,
    })
    setMarketDataFetchState({
      kind: 'SPLIT_COVERAGE',
      symbol,
      requestedFrom: history.coveredFrom,
      requestedTo: history.coveredTo,
      status: 'VERIFIED',
      provider: history.source,
      lastError: null,
      retryCount: 0,
      nextRetryAt: null,
    })
    return
  }
}
