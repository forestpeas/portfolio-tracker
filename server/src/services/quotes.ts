import { db, nowIso } from '../db/index.js'
import { isOccSymbol } from '../domain/options.js'
import type { Quote } from '../domain/types.js'
import { upsertInstrument } from '../repo/instruments.js'
import { notFound } from '../util/http-error.js'
import { invalidateDailySnapshotsFrom } from '../repo/daily-snapshots.js'
import { todayLocal } from '../util/date.js'
import { fetchHistoricalPrices } from './historical-quotes.js'
import { fetchQuotes, type FetchedQuote } from './quote-sources.js'

export { searchSymbols, type SymbolSearchResult } from './quote-sources.js'

const CACHE_TTL_MS = 15 * 60 * 1000

interface QuoteRow {
  symbol: string
  price: number | null
  prev_close: number | null
  market_time: string | null
  fetched_at: string | null
  source: string | null
  manual_price: number | null
  manual_set_at: string | null
}

/** 手动价始终优先于抓取价 */
function toQuote(r: QuoteRow, stale: boolean): Quote {
  const isManual = r.manual_price !== null
  return {
    symbol: r.symbol,
    price: isManual ? r.manual_price : r.price,
    prevClose: r.prev_close,
    marketTime: r.market_time,
    fetchedAt: r.fetched_at,
    source: isManual ? 'manual' : r.source,
    isManual,
    manualSetAt: r.manual_set_at,
    stale: isManual ? false : stale,
  }
}

function readRow(symbol: string): QuoteRow | undefined {
  return db.prepare('SELECT * FROM quotes WHERE symbol = ?').get(symbol) as QuoteRow | undefined
}

function isFresh(row: QuoteRow | undefined): boolean {
  if (!row?.fetched_at || row.price === null) return false
  return Date.now() - new Date(row.fetched_at).getTime() < CACHE_TTL_MS
}

function emptyRow(symbol: string): QuoteRow {
  return {
    symbol,
    price: null,
    prev_close: null,
    market_time: null,
    fetched_at: null,
    source: null,
    manual_price: null,
    manual_set_at: null,
  }
}

function writeFetched(q: FetchedQuote): void {
  db.prepare(
    `INSERT INTO quotes (symbol, price, prev_close, market_time, fetched_at, source)
     VALUES (@symbol, @price, @prevClose, @marketTime, @fetchedAt, @source)
     ON CONFLICT(symbol) DO UPDATE SET
       price = excluded.price,
       prev_close = excluded.prev_close,
       market_time = excluded.market_time,
       fetched_at = excluded.fetched_at,
       source = excluded.source`,
  ).run({
    symbol: q.symbol,
    price: q.price,
    prevClose: q.prevClose,
    marketTime: q.marketTime,
    fetchedAt: nowIso(),
    source: q.source,
  })
  upsertInstrument({
    symbol: q.symbol,
    name: q.name,
    exchange: q.exchange,
    currency: q.currency,
  })
}

function daysAgo(n: number): string {
  const date = new Date()
  date.setDate(date.getDate() - n)
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

async function fetchOptionQuote(symbol: string): Promise<FetchedQuote | null> {
  const prices = await fetchHistoricalPrices(symbol, 'OPTION', daysAgo(14), todayLocal())
  const latest = prices.at(-1)
  if (latest === undefined) return null
  return {
    symbol,
    price: latest.close,
    prevClose: prices.at(-2)?.close ?? null,
    marketTime: latest.date,
    name: null,
    exchange: null,
    currency: 'USD',
    source: latest.source,
  }
}

/**
 * 取行情。缓存 15 分钟内直接命中；否则抓取，取不到就退回旧缓存并标 stale，
 * 不让一个坏代码拖垮整页。设过手动价的标的完全跳过抓取。
 * 期权从合约级历史行情取最近一个真实收盘价；手动价仍可显式覆盖自动行情。
 */
export async function getQuotes(
  symbols: readonly string[],
  opts: { refresh?: boolean } = {},
): Promise<Map<string, Quote>> {
  const result = new Map<string, Quote>()
  const toFetch: string[] = []
  const optionToFetch: string[] = []

  for (const symbol of symbols) {
    const row = readRow(symbol)
    if (row && row.manual_price !== null) {
      result.set(symbol, toQuote(row, false))
      continue
    }
    if (!opts.refresh && isFresh(row)) {
      result.set(symbol, toQuote(row!, false))
      continue
    }
    if (isOccSymbol(symbol)) optionToFetch.push(symbol)
    else toFetch.push(symbol)
  }

  if (toFetch.length > 0) {
    const fetched = await fetchQuotes(toFetch)
    for (const symbol of toFetch) {
      const q = fetched.get(symbol)
      if (q) {
        writeFetched(q)
        result.set(symbol, toQuote(readRow(symbol)!, false))
      } else {
        // 抓取失败：有旧价就用旧价并标记 stale，没有就是缺价
        const row = readRow(symbol) ?? emptyRow(symbol)
        result.set(symbol, toQuote(row, true))
      }
    }
  }

  for (let index = 0; index < optionToFetch.length; index += 4) {
    const group = optionToFetch.slice(index, index + 4)
    const settled = await Promise.allSettled(group.map(fetchOptionQuote))
    for (let resultIndex = 0; resultIndex < settled.length; resultIndex += 1) {
      const symbol = group[resultIndex]
      const fetched = settled[resultIndex]
      if (fetched.status === 'fulfilled' && fetched.value !== null) {
        writeFetched(fetched.value)
        result.set(symbol, toQuote(readRow(symbol)!, false))
      } else {
        const reason = fetched.status === 'rejected' ? fetched.reason : '没有近期日线'
        console.warn(`[quotes] 期权 ${symbol} 行情抓取失败:`, reason)
        const row = readRow(symbol) ?? emptyRow(symbol)
        result.set(symbol, toQuote(row, true))
      }
    }
  }

  return result
}

export function setManualPrice(symbol: string, price: number): Quote {
  db.prepare(
    `INSERT INTO quotes (symbol, manual_price, manual_set_at)
     VALUES (@symbol, @price, @setAt)
     ON CONFLICT(symbol) DO UPDATE SET manual_price = excluded.manual_price, manual_set_at = excluded.manual_set_at`,
  ).run({ symbol, price, setAt: nowIso() })
  invalidateDailySnapshotsFrom(todayLocal())
  const row = readRow(symbol)!
  return toQuote(row, false)
}

export function clearManualPrice(symbol: string): void {
  if (!readRow(symbol)) throw notFound(`没有 ${symbol} 的行情记录`)
  db.prepare('UPDATE quotes SET manual_price = NULL, manual_set_at = NULL WHERE symbol = ?').run(
    symbol,
  )
  invalidateDailySnapshotsFrom(todayLocal())
}

/** 录入新标的时补一次名称等元信息，失败不阻断录入 */
export async function ensureInstrumentMeta(symbol: string): Promise<void> {
  const fetched = await fetchQuotes([symbol])
  const q = fetched.get(symbol)
  if (q) writeFetched(q)
}
