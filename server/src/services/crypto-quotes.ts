/**
 * 加密行情的缓存与取价。
 *
 * 与股票的 quotes 服务同构（15 分钟缓存、手动价优先、抓不到退回旧价标 stale），
 * 但读写各自的表、走各自的源。不共用的理由不只是代码撞车（SOL 既是 Solana 也是
 * 美股 Emeren，LINK 既是 Chainlink 也是 Interlink Electronics），更是取价链不同：
 * 加密以 CNBC 为主、Binance 补充其平台资产，也不抓历史行情。
 */

import { db, nowIso } from '../db/index.js'
import type { CryptoQuote } from '../domain/crypto.js'
import { notFound } from '../util/http-error.js'
import type { FetchedQuote } from './quote-sources.js'
import { fetchCryptoQuotes, hasAutoQuote } from './crypto-quote-sources.js'

const CACHE_TTL_MS = 15 * 60 * 1000

interface CryptoQuoteRow {
  symbol: string
  name: string | null
  price: number | null
  prev_close: number | null
  market_time: string | null
  fetched_at: string | null
  last_attempt_at: string | null
  source: string | null
  manual_price: number | null
  manual_set_at: string | null
}

/** 手动价始终优先于抓取价，且永不算过期——它是用户刚刚亲手填的 */
function toQuote(r: CryptoQuoteRow, stale: boolean): CryptoQuote {
  const isManual = r.manual_price !== null
  return {
    symbol: r.symbol,
    name: r.name,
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

function readRow(symbol: string): CryptoQuoteRow | undefined {
  return db.prepare('SELECT * FROM crypto_quotes WHERE symbol = ?').get(symbol) as
    | CryptoQuoteRow
    | undefined
}

function emptyRow(symbol: string): CryptoQuoteRow {
  return {
    symbol,
    name: null,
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

function isFresh(row: CryptoQuoteRow | undefined): boolean {
  if (!row?.fetched_at || row.price === null) return false
  return Date.now() - new Date(row.fetched_at).getTime() < CACHE_TTL_MS
}

/**
 * 刚试过还没到再试的时候。
 *
 * 只看 fetched_at 的话，一个抓不到价的币种会在每次请求里被重抓一遍——它的
 * fetched_at 停在上一次成功的时刻（或者根本没有），永远算不新鲜。失败也记一次
 * 尝试时间，让它和成功共享同一段静默期。
 */
function attemptedRecently(row: CryptoQuoteRow | undefined): boolean {
  if (!row?.last_attempt_at) return false
  return Date.now() - new Date(row.last_attempt_at).getTime() < CACHE_TTL_MS
}

function writeFetched(q: FetchedQuote): void {
  db.prepare(
    `INSERT INTO crypto_quotes (symbol, name, price, prev_close, market_time, fetched_at, last_attempt_at, source)
     VALUES (@symbol, @name, @price, @prevClose, @marketTime, @fetchedAt, @fetchedAt, @source)
     ON CONFLICT(symbol) DO UPDATE SET
       name = COALESCE(excluded.name, crypto_quotes.name),
       price = excluded.price,
       prev_close = excluded.prev_close,
       market_time = excluded.market_time,
       fetched_at = excluded.fetched_at,
       last_attempt_at = excluded.last_attempt_at,
       source = excluded.source`,
  ).run({
    symbol: q.symbol,
    name: q.name,
    price: q.price,
    prevClose: q.prevClose,
    marketTime: q.marketTime,
    fetchedAt: nowIso(),
    source: q.source,
  })
}

/** 记下这次抓取失败了，但不动已有的价格——旧价还要拿来兜底 */
function writeFailedAttempt(symbol: string): void {
  db.prepare(
    `INSERT INTO crypto_quotes (symbol, last_attempt_at)
     VALUES (@symbol, @attemptedAt)
     ON CONFLICT(symbol) DO UPDATE SET last_attempt_at = excluded.last_attempt_at`,
  ).run({ symbol, attemptedAt: nowIso() })
}

/**
 * 取加密行情。优先级：手动价 > 自动抓取 > 上次缓存（标 stale）。
 *
 * 三级都拿不到就是缺价，price 为 null。调用方必须把这个 null 一路带到界面上，
 * 不能就地当 0——总资产会显示得比实际更少，而这个错误从数字上完全看不出来。
 *
 * 不在内置清单里的币种连试都不试：它们本来就没有自动行情，跑一趟只是白等超时。
 */
export async function getCryptoQuotes(
  symbols: readonly string[],
  opts: { refresh?: boolean } = {},
): Promise<Map<string, CryptoQuote>> {
  const result = new Map<string, CryptoQuote>()
  const toFetch: string[] = []

  for (const symbol of new Set(symbols.map((s) => s.toUpperCase()))) {
    const row = readRow(symbol)
    if (row && row.manual_price !== null) {
      result.set(symbol, toQuote(row, false))
      continue
    }
    if (!opts.refresh && isFresh(row)) {
      result.set(symbol, toQuote(row!, false))
      continue
    }
    if (!hasAutoQuote(symbol)) {
      // 清单外的币种没有自动行情。有旧价（比如曾经手动填过又清掉）就照常给出，
      // 只是它已经不新鲜了。
      result.set(symbol, toQuote(row ?? emptyRow(symbol), !isFresh(row)))
      continue
    }
    // 普通读取遇到刚失败过的币种先等静默期，有旧价就标 stale 用着；用户显式刷新
    // 则始终真正重试，方便在临时故障恢复后立即拿到新行情。
    if (!opts.refresh && attemptedRecently(row)) {
      result.set(symbol, toQuote(row!, true))
      continue
    }
    toFetch.push(symbol)
  }

  if (toFetch.length > 0) {
    const fetched = await fetchCryptoQuotes(toFetch)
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

  return result
}

/** 只读已落库的行情，不触发网络请求。用于记录快照这类不该被网络拖慢的路径 */
export function getCachedCryptoQuotes(symbols: readonly string[]): Map<string, CryptoQuote> {
  const result = new Map<string, CryptoQuote>()
  for (const symbol of symbols) {
    const row = readRow(symbol)
    if (row) result.set(symbol, toQuote(row, !isFresh(row)))
  }
  return result
}

export function setCryptoManualPrice(symbol: string, price: number): CryptoQuote {
  db.prepare(
    `INSERT INTO crypto_quotes (symbol, manual_price, manual_set_at)
     VALUES (@symbol, @price, @setAt)
     ON CONFLICT(symbol) DO UPDATE SET manual_price = excluded.manual_price, manual_set_at = excluded.manual_set_at`,
  ).run({ symbol, price, setAt: nowIso() })
  return toQuote(readRow(symbol)!, false)
}

/**
 * 清除手动价。已经落进快照的 frozen_price 不受影响——那是当时的记录，
 * 不因为现在改了取价方式而变。
 */
export function clearCryptoManualPrice(symbol: string): void {
  if (!readRow(symbol)) throw notFound(`没有 ${symbol} 的行情记录`)
  db.prepare(
    'UPDATE crypto_quotes SET manual_price = NULL, manual_set_at = NULL WHERE symbol = ?',
  ).run(symbol)
}
