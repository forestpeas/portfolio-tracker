import {
  marketSplitCoverage,
  replaceMarketSplits,
  type MarketSplit,
} from '../repo/daily-snapshots.js'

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
export class MarketSplitProtocolError extends Error {}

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
    throw new Error(`拆股数据页与 ${symbol} 不匹配`)
  }
  const body = /<h3>\s*Stock split list\s*<\/h3>[\s\S]*?<tbody>([\s\S]*?)<\/tbody>/i.exec(html)?.[1]
  if (body === undefined) throw new Error(`拆股数据页缺少 ${symbol} 的历史表格`)

  const splits: Omit<MarketSplit, 'symbol'>[] = []
  const rows = [...body.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)]
  if (rows.length === 0) {
    throw new Error(`${symbol} 的拆股历史表格为空且没有明确的从未拆股说明`)
  }
  for (const row of rows) {
    const match = /<td\b[^>]*>\s*(\d{4}-\d{2}-\d{2})\s*<\/td>\s*<td\b[^>]*>\s*([0-9.]+)\s*:\s*([0-9.]+)\s*<\/td>/i
      .exec(row[1])
    if (!match) throw new Error(`${symbol} 的拆股历史包含无法解析的记录`)
    const date = match[1]
    const parsedDate = new Date(`${date}T00:00:00Z`)
    if (Number.isNaN(parsedDate.getTime()) || parsedDate.toISOString().slice(0, 10) !== date) {
      throw new Error(`${symbol} 的拆股历史包含无效日期`)
    }
    const numerator = Number(match[2])
    const denominator = Number(match[3])
    const ratio = numerator / denominator
    if (!Number.isFinite(ratio) || ratio <= 0) {
      throw new Error(`${symbol} 的拆股比例无效`)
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
    throw new MarketSplitHistoryUnavailableError(`拆股数据源未收录 ${symbol}`)
  }

  const page = await fetch(`https://companiesmarketcap.com/${slug}/stock-splits/`, {
    headers: { 'User-Agent': UA, Accept: 'text/html' },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  })
  if (!page.ok) throw new Error(`拆股历史 HTTP ${page.status}`)
  return parseMarketSplitPage(symbol, await page.text(), from, to)
}

export async function cacheMarketSplitHistory(
  symbol: string,
  from: string,
  to: string,
  provider: MarketSplitProvider = fetchMarketSplitHistory,
): Promise<void> {
  if (from > to) throw new Error(`${symbol} 的拆股历史范围无效`)

  while (true) {
    const existing = marketSplitCoverage([symbol]).get(symbol)
    if (existing && existing.coveredFrom <= from && existing.coveredTo >= to) return

    const requestedFrom = existing && existing.coveredFrom < from ? existing.coveredFrom : from
    const requestedTo = existing && existing.coveredTo > to ? existing.coveredTo : to
    const history = await provider(symbol, requestedFrom, requestedTo)
    if (
      history.symbol !== symbol ||
      history.coveredFrom > requestedFrom || history.coveredTo < requestedTo
    ) {
      throw new Error(`${symbol} 的拆股历史覆盖范围不完整`)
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
    return
  }
}
