import { db, nowIso } from '../db/index.js'
import { isOccSymbol, parseOccSymbol } from '../domain/options.js'
import type { Quote } from '../domain/types.js'
import { upsertInstrument } from '../repo/instruments.js'
import { notFound } from '../util/http-error.js'
import { invalidateDailySnapshotsFrom } from '../repo/daily-snapshots.js'
import { todayLocal } from '../util/date.js'
import { fetchHistoricalPrices } from './historical-quotes.js'
import { fetchQuotes, type FetchedQuote } from './quote-sources.js'

export { searchSymbols, type SymbolSearchResult } from './quote-sources.js'

const CACHE_TTL_MS = 15 * 60 * 1000
/** 期权只按最近一个真实收盘价定价，回看这么多天足够跨过长假 */
const OPTION_QUOTE_LOOKBACK_DAYS = 14

interface QuoteRow {
  symbol: string
  price: number | null
  prev_close: number | null
  market_time: string | null
  fetched_at: string | null
  last_attempt_at: string | null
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

/**
 * 只读取已经落库的行情，不触发网络请求。
 *
 * 已清仓标的不需要继续抓价，但界面仍要展示并允许清除它已有的手动价；旧自动价也按
 * 过期行情返回，避免把「不再刷新」误装成「从未有过行情」。
 */
export function getCachedQuotes(symbols: readonly string[]): Map<string, Quote> {
  const result = new Map<string, Quote>()
  for (const symbol of symbols) {
    const row = readRow(symbol)
    if (row) result.set(symbol, toQuote(row, !isFresh(row)))
  }
  return result
}

/**
 * 刚试过还没到再试的时候。
 *
 * 只看 fetched_at 的话，一个抓不到价的代码会在每次请求里被重抓一遍——它的
 * fetched_at 停在上一次成功的时刻（或者根本没有），永远算不新鲜。一页几十个
 * 这样的代码就是几十次注定失败的往返，页面只能干等。失败也记一次尝试时间，
 * 让它和成功共享同一段静默期。
 */
function attemptedRecently(row: QuoteRow | undefined): boolean {
  if (!row?.last_attempt_at) return false
  return Date.now() - new Date(row.last_attempt_at).getTime() < CACHE_TTL_MS
}

function emptyRow(symbol: string): QuoteRow {
  return {
    symbol,
    price: null,
    prev_close: null,
    market_time: null,
    fetched_at: null,
    last_attempt_at: null,
    source: null,
    manual_price: null,
    manual_set_at: null,
  }
}

function writeFetched(q: FetchedQuote): void {
  db.prepare(
    `INSERT INTO quotes (symbol, price, prev_close, market_time, fetched_at, last_attempt_at, source)
     VALUES (@symbol, @price, @prevClose, @marketTime, @fetchedAt, @fetchedAt, @source)
     ON CONFLICT(symbol) DO UPDATE SET
       price = excluded.price,
       prev_close = excluded.prev_close,
       market_time = excluded.market_time,
       fetched_at = excluded.fetched_at,
       last_attempt_at = excluded.last_attempt_at,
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
    securityType: q.securityType,
  })
}

/** 记下这次抓取失败了，但不动已有的价格——旧价还要拿来兜底。 */
function writeFailedAttempt(symbol: string): void {
  db.prepare(
    `INSERT INTO quotes (symbol, last_attempt_at)
     VALUES (@symbol, @attemptedAt)
     ON CONFLICT(symbol) DO UPDATE SET last_attempt_at = excluded.last_attempt_at`,
  ).run({ symbol, attemptedAt: nowIso() })
}

function daysAgo(n: number): string {
  const date = new Date()
  date.setDate(date.getDate() - n)
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

/**
 * 已经过了回看窗口的合约不可能再有新成交，抓也是空。
 *
 * 到期日直接写在 OCC 代码里，判断不花一次网络请求。窗口内刚到期的合约仍然要抓：
 * 最后几个交易日的收盘价还没落进缓存。
 */
function expiredBeforeLookback(symbol: string): boolean {
  const expiry = parseOccSymbol(symbol)?.expiry
  return expiry !== undefined && expiry < daysAgo(OPTION_QUOTE_LOOKBACK_DAYS)
}

async function fetchOptionQuote(symbol: string): Promise<FetchedQuote | null> {
  const prices = await fetchHistoricalPrices(
    symbol,
    'OPTION',
    daysAgo(OPTION_QUOTE_LOOKBACK_DAYS),
    todayLocal(),
  )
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
 *
 * 抓不到价的代码同样进入 15 分钟静默期，否则每次请求都要重跑一遍注定失败的
 * 抓取；已经过了回看窗口的期权合约连一次都不用跑。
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
    // 普通读取遇到刚失败过的代码时先等静默期，有旧价就标 stale 用着；用户显式
    // 刷新则始终真正重试，方便在临时故障恢复后立即拿到新行情。
    if (!opts.refresh && !isFresh(row) && attemptedRecently(row)) {
      result.set(symbol, toQuote(row!, true))
      continue
    }
    if (isOccSymbol(symbol)) {
      if (expiredBeforeLookback(symbol)) {
        // 一次都不用试。缓存里若还留着到期前的收盘价就照常用，只是它已经不新鲜了。
        result.set(symbol, toQuote(row ?? emptyRow(symbol), !isFresh(row)))
        continue
      }
      optionToFetch.push(symbol)
    } else toFetch.push(symbol)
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
        writeFailedAttempt(symbol)
        result.set(symbol, toQuote(readRow(symbol) ?? emptyRow(symbol), true))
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
        writeFailedAttempt(symbol)
        result.set(symbol, toQuote(readRow(symbol) ?? emptyRow(symbol), true))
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
