import { aggregate } from '../domain/aggregate.js'
import {
  computeRangeReturns,
  computeTwr,
  externalFlows,
  normalizePortfolio,
  normalizePrices,
  reliableSnapshotSuffix,
  type RangeReturns,
  type TwrResult,
} from '../domain/performance.js'
import { isOccSymbol } from '../domain/options.js'
import { buildLots, type LotInput } from '../domain/positions.js'
import { computeCashLedger, type CashFlowInput } from '../domain/returns.js'
import type { AssetClass, Quote } from '../domain/types.js'
import {
  addBenchmarkRetryRange,
  benchmarkRetryRange,
  clearBenchmarkRetryRange,
  getDailySnapshot,
  keepSnapshotDirtyFrom,
  listDailyPrices,
  listMarketSplits,
  listDailySnapshots,
  marketSplitCoverage,
  markSnapshotRebuildComplete,
  priceCandidatesOnOrBefore,
  snapshotRevision,
  snapshotState,
  upsertDailyPrices,
  upsertDailySnapshotIfRevision,
  type DailyPrice,
  type DailySnapshot,
} from '../repo/daily-snapshots.js'
import { allCashFlowInputs } from '../repo/cash-flows.js'
import { listInstruments, nameMap } from '../repo/instruments.js'
import { listPlatforms } from '../repo/platforms.js'
import { allLotInputs } from '../repo/transactions.js'
import { todayLocal } from '../util/date.js'
import { fetchHistoricalPrices, type HistoricalPrice } from './historical-quotes.js'
import {
  cacheMarketSplitHistory,
  fetchMarketSplitHistory,
  MarketSplitHistoryUnavailableError,
  type MarketSplitProvider,
} from './market-splits.js'
import { getQuotes } from './quotes.js'

export const BENCHMARKS = ['SPY', 'QQQ'] as const
export type BenchmarkSymbol = typeof BENCHMARKS[number]
const MAX_CARRIED_PRICE_DAYS = 7

function addBenchmarkRetry(symbol: BenchmarkSymbol, from: string, to: string): void {
  addBenchmarkRetryRange(symbol, from, to)
}

function clearBenchmarkRetry(symbol: BenchmarkSymbol, from: string, to: string): void {
  clearBenchmarkRetryRange(symbol, from, to)
}

function hasBenchmarkRetry(symbol: BenchmarkSymbol, from: string, to: string): boolean {
  const retry = benchmarkRetryRange(symbol)
  return retry !== null && retry.from <= to && retry.to >= from
}

interface HistoricalProvider {
  (
    symbol: string,
    assetClass: AssetClass | 'ETF',
    from: string,
    to: string,
  ): Promise<HistoricalPrice[]>
}

let historicalProvider: HistoricalProvider = fetchHistoricalPrices
let splitProvider: MarketSplitProvider = fetchMarketSplitHistory

/** 测试可注入静态行情，避免访问公网。 */
export function setHistoricalPriceProviderForTests(provider: HistoricalProvider | null): void {
  historicalProvider = provider ?? fetchHistoricalPrices
}

/** 清理仅存在于当前进程的基准重试状态，避免测试之间相互影响。 */
export function resetSnapshotRuntimeStateForTests(): void {
  // 基准重试状态存放在数据库中；测试夹具负责像其他缓存表一样清理它。
}

/** 测试可注入完整公司行动历史，避免访问公网。 */
export function setMarketSplitProviderForTests(provider: MarketSplitProvider | null): void {
  splitProvider = provider ?? fetchMarketSplitHistory
}

function platformNameMap(): Map<number, string> {
  return new Map(listPlatforms().map((platform) => [platform.id, platform.name]))
}

function marginPlatformIds(): Set<number> {
  return new Set(
    listPlatforms().filter((platform) => platform.accountType === 'MARGIN').map((platform) => platform.id),
  )
}

function firstRecordedDate(
  transactions: readonly LotInput[],
  cashFlows: readonly CashFlowInput[],
  through?: string,
): string | null {
  const dates = [
    ...transactions.map((transaction) => transaction.tradeDate),
    ...cashFlows.map((flow) => flow.date),
  ].filter((date) => through === undefined || date <= through)
  return dates.length === 0 ? null : dates.reduce((minimum, date) => date < minimum ? date : minimum)
}

function assetClassMap(): Map<string, AssetClass> {
  return new Map(listInstruments().map((instrument) => [instrument.symbol, instrument.assetClass]))
}

function calendarDates(from: string, to: string): string[] {
  const result: string[] = []
  const cursor = new Date(`${from}T00:00:00Z`)
  const end = new Date(`${to}T00:00:00Z`)
  while (cursor <= end) {
    result.push(cursor.toISOString().slice(0, 10))
    cursor.setUTCDate(cursor.getUTCDate() + 1)
  }
  return result
}

function upsertHistoricalPrices(prices: readonly HistoricalPrice[]): void {
  upsertDailyPrices(prices)
}

async function cacheHistoricalPrices(
  spans: ReadonlyMap<string, { from: string; to: string }>,
  classes: ReadonlyMap<string, AssetClass>,
  from: string,
  to: string,
): Promise<{ portfolioRetryFrom: string | null }> {
  let portfolioRetryFrom: string | null = null
  const retry = (date: string) => {
    if (portfolioRetryFrom === null || date < portfolioRetryFrom) portfolioRetryFrom = date
  }
  const targets = [...spans.keys()].filter((symbol) => !isOccSymbol(symbol))
  for (let index = 0; index < targets.length; index += 4) {
    const group = targets.slice(index, index + 4)
    const settled = await Promise.allSettled(
      group.map((symbol) => {
        const span = spans.get(symbol)!
        const targetFrom = span.from > from ? span.from : from
        const targetTo = span.to < to ? span.to : to
        return targetFrom > targetTo
          ? Promise.resolve([])
          : historicalProvider(symbol, classes.get(symbol) ?? 'STOCK', targetFrom, targetTo)
      }),
    )
    const fulfilledPrices: HistoricalPrice[] = []
    for (let resultIndex = 0; resultIndex < settled.length; resultIndex += 1) {
      const result = settled[resultIndex]
      if (result.status === 'fulfilled') fulfilledPrices.push(...result.value)
      else {
        const span = spans.get(group[resultIndex])!
        retry(span.from > from ? span.from : from)
        console.warn('[snapshots] 历史行情抓取失败:', result.reason)
      }
    }
    upsertHistoricalPrices(fulfilledPrices)
  }

  const benchmarkResults = await Promise.allSettled(
    BENCHMARKS.map((symbol) => historicalProvider(symbol, 'ETF', from, to)),
  )
  const fulfilledBenchmarkPrices: HistoricalPrice[] = []
  for (let index = 0; index < benchmarkResults.length; index += 1) {
    const result = benchmarkResults[index]
    const symbol = BENCHMARKS[index]
    if (result.status === 'fulfilled') {
      fulfilledBenchmarkPrices.push(...result.value)
      clearBenchmarkRetry(symbol, from, to)
    }
    else {
      addBenchmarkRetry(symbol, from, to)
      console.warn('[snapshots] 基准历史行情抓取失败:', result.reason)
    }
  }
  upsertHistoricalPrices(fulfilledBenchmarkPrices)
  return { portfolioRetryFrom }
}

/**
 * 各标的自己的首笔交易日。拆股历史按这个日期逐个标的抓取，校验覆盖范围时
 * 必须用同一口径——换成全组合最早的交易日，晚买入的标的会被误判成未覆盖。
 */
function firstTradeDates(transactions: readonly LotInput[]): Map<string, string> {
  const dates = new Map<string, string>()
  for (const transaction of transactions) {
    const current = dates.get(transaction.symbol)
    if (current === undefined || transaction.tradeDate < current) {
      dates.set(transaction.symbol, transaction.tradeDate)
    }
  }
  return dates
}

async function cacheMarketSplits(
  spans: ReadonlyMap<string, { from: string; to: string }>,
  classes: ReadonlyMap<string, AssetClass>,
  transactions: readonly LotInput[],
  through: string,
  retryFrom: string,
): Promise<{ retryFrom: string | null }> {
  let pendingRetryFrom: string | null = null
  const firstBusinessDate = firstTradeDates(transactions)
  const targets = [...spans.entries()]
    .filter(([symbol]) => !isOccSymbol(symbol) && classes.get(symbol) !== 'OPTION')
    .map(([symbol, span]) => ({
      symbol,
      coveredFrom: firstBusinessDate.get(symbol) ?? span.from,
    }))
  for (let index = 0; index < targets.length; index += 4) {
    const group = targets.slice(index, index + 4)
    const settled = await Promise.allSettled(group.map(({ symbol, coveredFrom }) =>
      cacheMarketSplitHistory(symbol, coveredFrom, through, splitProvider),
    ))
    for (let resultIndex = 0; resultIndex < settled.length; resultIndex += 1) {
      const result = settled[resultIndex]
      if (result.status === 'fulfilled') continue
      const { symbol } = group[resultIndex]
      if (!(result.reason instanceof MarketSplitHistoryUnavailableError) &&
          (pendingRetryFrom === null || retryFrom < pendingRetryFrom)) {
        pendingRetryFrom = retryFrom
      }
      console.warn(
        `[snapshots] ${symbol} 拆股历史抓取失败:`,
        result.reason instanceof Error ? result.reason.message : result.reason,
      )
    }
  }
  return { retryFrom: pendingRetryFrom }
}

function earlierNullable(a: string | null, b: string | null): string | null {
  if (a === null) return b
  if (b === null) return a
  return a < b ? a : b
}

function quoteFromPrice(symbol: string, close: number | undefined, date: string): Quote {
  return {
    symbol,
    price: close ?? null,
    prevClose: null,
    marketTime: date,
    fetchedAt: null,
    source: close === undefined ? null : 'daily-close',
    isManual: false,
    manualSetAt: null,
    stale: false,
  }
}

interface SplitEvent {
  symbol: string
  date: string
  ratio: number
}

interface SplitIntegrity {
  events: SplitEvent[]
  carryBarriers: Map<string, string[]>
  invalidFrom: Map<string, string>
  unverifiedSymbols: Set<string>
}

/**
 * 拆股流水按平台重复保存，这里把相同标的、日期和比例折成一次市场事件。
 * 同日比例冲突时无法安全还原供应商的调整价，对该标的保守地按缺价处理。
 */
function splitEvents(
  transactions: readonly LotInput[],
  symbols: readonly string[],
  requiredFrom: ReadonlyMap<string, string>,
  requiredThrough: string,
): SplitIntegrity {
  const grouped = new Map<string, {
    ratios: Set<number>
    countsByPlatform: Map<number, number>
  }>()
  for (const transaction of transactions) {
    if (transaction.type !== 'SPLIT') continue
    const key = `${transaction.symbol}\u0000${transaction.tradeDate}`
    const group = grouped.get(key) ?? {
      ratios: new Set<number>(),
      countsByPlatform: new Map<number, number>(),
    }
    group.ratios.add(transaction.quantity)
    group.countsByPlatform.set(
      transaction.platformId,
      (group.countsByPlatform.get(transaction.platformId) ?? 0) + 1,
    )
    grouped.set(key, group)
  }
  const invalidFrom = new Map<string, string>()
  const unverifiedSymbols = new Set<string>()
  const carryBarriers = new Map<string, string[]>()
  for (const transaction of transactions) {
    if (transaction.type !== 'SPLIT' || !symbols.includes(transaction.symbol)) continue
    const dates = carryBarriers.get(transaction.symbol) ?? []
    if (!dates.includes(transaction.tradeDate)) dates.push(transaction.tradeDate)
    carryBarriers.set(transaction.symbol, dates)
  }
  const invalidate = (symbol: string, date: string) => {
    const current = invalidFrom.get(symbol)
    if (current === undefined || date < current) invalidFrom.set(symbol, date)
  }
  for (const [key, group] of grouped) {
    const [symbol, date] = key.split('\u0000')
    const heldPlatforms = new Set(
      buildLots(transactions.filter((transaction) => transaction.tradeDate < date))
        .filter((lot) => lot.symbol === symbol && lot.quantity !== 0)
        .map((lot) => lot.platformId),
    )
    const platformCoverageMatches = heldPlatforms.size === group.countsByPlatform.size &&
      [...heldPlatforms].every(
        (platformId) => group.countsByPlatform.get(platformId) === 1,
    )
    if (group.ratios.size !== 1) {
      invalidate(symbol, date)
      continue
    }
    if (heldPlatforms.size === 0 || !platformCoverageMatches) {
      invalidate(symbol, date)
    }
  }

  const coverage = marketSplitCoverage(symbols)
  const marketEvents = listMarketSplits(symbols)
  for (const symbol of symbols) {
    // 只要求覆盖该标的自己的持仓期。没有首笔交易日就无从判断需要覆盖多久，
    // 保守地按未验证处理。
    const from = requiredFrom.get(symbol)
    const covered = coverage.get(symbol)
    if (from === undefined || !covered ||
        covered.coveredFrom > from || covered.coveredTo < requiredThrough) {
      unverifiedSymbols.add(symbol)
      continue
    }

    const coveredMarket = marketEvents.filter((event) =>
      event.symbol === symbol && event.date >= from && event.date <= requiredThrough,
    )
    for (const event of coveredMarket) {
      const heldPlatforms = new Set(
        buildLots(transactions.filter((transaction) => transaction.tradeDate < event.date))
          .filter((lot) => lot.symbol === symbol && lot.quantity !== 0)
          .map((lot) => lot.platformId),
      )
      if (heldPlatforms.size === 0) continue
      const group = grouped.get(`${symbol}\u0000${event.date}`)
      const ratioMatches = group?.ratios.size === 1 &&
        Math.abs([...group.ratios][0] - event.ratio) < 1e-9
      const platformCoverageMatches = group?.countsByPlatform.size === heldPlatforms.size &&
        [...heldPlatforms].every((platformId) => group.countsByPlatform.get(platformId) === 1)
      if (!ratioMatches || !platformCoverageMatches) invalidate(symbol, event.date)
    }

    for (const [key, group] of grouped) {
      const [recordedSymbol, date] = key.split('\u0000')
      if (recordedSymbol !== symbol || date < from || date > requiredThrough) continue
      const market = coveredMarket.find((event) => event.date === date)
      if (!market || group.ratios.size !== 1 ||
          Math.abs([...group.ratios][0] - market.ratio) >= 1e-9) {
        invalidate(symbol, date)
      }
    }
  }
  return {
    events: marketEvents.map(({ symbol, date, ratio }) => ({ symbol, date, ratio })),
    carryBarriers,
    invalidFrom,
    unverifiedSymbols,
  }
}

function historicalClose(
  symbol: string,
  price: DailyPrice,
  snapshotDate: string,
  splits: readonly SplitEvent[],
  invalidFrom: ReadonlyMap<string, string>,
  unverifiedSymbols: ReadonlySet<string>,
): number | undefined {
  const invalidDate = invalidFrom.get(symbol)
  if (invalidDate !== undefined && snapshotDate >= invalidDate) return undefined
  if (daysBetween(price.date, snapshotDate) > MAX_CARRIED_PRICE_DAYS) return undefined
  if (price.priceBasis === 'RAW') return price.close
  if (unverifiedSymbols.has(symbol)) return undefined
  const adjustedThrough = price.adjustedThrough
  if (adjustedThrough === null) return undefined
  const factor = splits.reduce(
    (product, event) =>
      event.symbol === symbol && event.date > snapshotDate && event.date <= adjustedThrough
        ? product * event.ratio
        : product,
    1,
  )
  const close = price.close * factor
  return Number.isFinite(close) && close >= 0 ? close : undefined
}

function buildSnapshot(
  date: string,
  allTransactions: readonly LotInput[],
  allCashFlows: readonly CashFlowInput[],
  revision = snapshotRevision(),
  unavailablePrices: ReadonlySet<string> = new Set(),
  splitIntegrity?: SplitIntegrity,
): DailySnapshot | null {
  const transactions = allTransactions.filter((transaction) => transaction.tradeDate <= date)
  const cashFlows = allCashFlows.filter((flow) => flow.date <= date)
  const lots = buildLots(transactions, { asOf: date })
  const openSymbols = [...new Set(lots.filter((lot) => lot.quantity !== 0).map((lot) => lot.symbol))]
  const priceCandidates = priceCandidatesOnOrBefore(
    openSymbols,
    date,
    addDays(date, -MAX_CARRIED_PRICE_DAYS),
  )
  const firstTradeDate = firstTradeDates(allTransactions)
  const adjustedThrough = [...priceCandidates.values()].flat()
    .flatMap((price) => price.adjustedThrough === null ? [] : [price.adjustedThrough])
    .reduce((latest, value) => value > latest ? value : latest, date)
  const splits = splitIntegrity ?? splitEvents(
    allTransactions,
    openSymbols,
    firstTradeDate,
    adjustedThrough,
  )
  const splitDatesBySymbol = new Map<string, string[]>()
  for (const event of splits.events) {
    const dates = splitDatesBySymbol.get(event.symbol) ?? []
    dates.push(event.date)
    splitDatesBySymbol.set(event.symbol, dates)
  }
  for (const [symbol, barriers] of splits.carryBarriers) {
    const dates = splitDatesBySymbol.get(symbol) ?? []
    for (const date of barriers) if (!dates.includes(date)) dates.push(date)
    splitDatesBySymbol.set(symbol, dates)
  }
  const quotes = new Map(
    openSymbols.map((symbol) => {
      let close: number | undefined
      if (!unavailablePrices.has(symbol)) {
        for (const price of priceCandidates.get(symbol) ?? []) {
          const splitInCarriedInterval = splitDatesBySymbol.get(symbol)?.some(
            (splitDate) => splitDate > price.date && splitDate <= date,
          )
          if (splitInCarriedInterval) continue
          close = historicalClose(
            symbol,
            price,
            date,
            splits.events,
            splits.invalidFrom,
            splits.unverifiedSymbols,
          )
          if (close !== undefined) break
        }
      }
      return [symbol, quoteFromPrice(symbol, close, date)]
    }),
  )
  const cash = computeCashLedger(transactions, cashFlows, {
    marginAccountPlatformIds: marginPlatformIds(),
  })
  const portfolio = aggregate({
    lots,
    quotes,
    platformNames: platformNameMap(),
    instrumentNames: nameMap(),
    cash,
  })
  return upsertDailySnapshotIfRevision({
    date,
    marketValue: portfolio.summary.marketValue,
    costBasis: portfolio.summary.costBasis,
    unrealizedPnl: portfolio.summary.unrealizedPnl,
    realizedPnl: portfolio.summary.realizedPnl,
    dividendIncome: portfolio.summary.dividendIncome,
    cashBalance: portfolio.summary.cashBalance,
    totalAssets: portfolio.summary.totalAssets,
    cashTracked: portfolio.summary.cashTracked,
    hasMissingPrice: portfolio.summary.hasMissingPrice,
  }, revision)
}

/** 使用已缓存日线同步重建单日快照，供维护脚本与测试精确复算。 */
export function rebuildSnapshotFromCachedPrices(date: string): DailySnapshot {
  const snapshot = buildSnapshot(date, allLotInputs(), allCashFlowInputs())
  if (snapshot === null) throw new Error('流水在快照生成期间发生变化，请重试')
  return snapshot
}

async function captureToday(
  date: string,
  transactions: readonly LotInput[],
  cashFlows: readonly CashFlowInput[],
  revision: number,
): Promise<{ snapshot: DailySnapshot | null; portfolioRetry: boolean }> {
  const relevantTransactions = transactions.filter((transaction) => transaction.tradeDate <= date)
  const lots = buildLots(relevantTransactions, { asOf: date })
  const symbols = [...new Set(lots.filter((lot) => lot.quantity !== 0).map((lot) => lot.symbol))]
  const quotes = await getQuotes([...new Set([...symbols, ...BENCHMARKS])], { refresh: true })
  upsertDailyPrices(
    [...quotes.values()].flatMap((quote) =>
      quote.price === null
        ? []
        : quote.stale
          ? []
          : [{
              symbol: quote.symbol,
              date,
              close: quote.price,
              source: quote.source ?? 'current',
              priceBasis: 'RAW' as const,
              adjustedThrough: null,
            }],
    ),
  )
  const unavailablePrices = new Set(
    symbols.filter((symbol) => {
      const quote = quotes.get(symbol)
      return quote === undefined || quote.price === null || quote.stale
    }),
  )
  for (const symbol of BENCHMARKS) {
    const quote = quotes.get(symbol)
    if (quote === undefined || quote.price === null || quote.stale) {
      addBenchmarkRetry(symbol, date, date)
    } else {
      clearBenchmarkRetry(symbol, date, date)
    }
  }
  const snapshot = buildSnapshot(date, transactions, cashFlows, revision, unavailablePrices)
  return {
    snapshot,
    portfolioRetry: [...unavailablePrices].some((symbol) => !isOccSymbol(symbol)),
  }
}

export interface RebuildSnapshotsOptions {
  from?: string
  to?: string
}

export interface RebuildResult {
  generated: number
  from: string | null
  to: string
  completed: boolean
}

export async function rebuildSnapshots(
  options: RebuildSnapshotsOptions = {},
): Promise<RebuildResult> {
  const transactions = allLotInputs()
  const cashFlows = allCashFlowInputs()
  const revision = snapshotRevision()
  const today = todayLocal()
  const first = firstRecordedDate(transactions, cashFlows)
  const dirtyFrom = snapshotState().dirtyFrom
  const requestedTo = options.to && options.to < today ? options.to : today
  const to = requestedTo < today ? requestedTo : today
  if (first === null) {
    // 没有交易或现金流水就没有可估值的账户历史。即使调用方给了很早的
    // 起点，也不能据此生成多年空快照；删除最后一笔事实后只需清掉失效状态。
    if (dirtyFrom !== null && dirtyFrom <= to) {
      markSnapshotRebuildComplete(revision, dirtyFrom, to)
    }
    return { generated: 0, from: null, to, completed: true }
  }
  const requestedFrom = options.from ?? dirtyFrom ?? first
  const from = requestedFrom < first ? first : requestedFrom
  if (from === null || from > to) {
    if (to === today && dirtyFrom !== null && dirtyFrom <= today && requestedFrom !== null) {
      markSnapshotRebuildComplete(revision, requestedFrom, to)
    }
    return { generated: 0, from, to, completed: true }
  }

  // 快照按日生成，但日价仅需覆盖实际持仓期间，避免为尚未买入或已经清仓的代码
  // 拉取整段历史。对已清仓标的保留到最后一笔流水日即可。
  const spans = symbolDateSpans(transactions, from, to)
  const classes = assetClassMap()

  const historyTo = to < today ? to : previousDate(today)
  let retryFrom: string | null = null
  if (from <= historyTo) {
    const splitCache = await cacheMarketSplits(spans, classes, transactions, today, from)
    const priceCache = await cacheHistoricalPrices(spans, classes, from, historyTo)
    retryFrom = earlierNullable(
      priceCache.portfolioRetryFrom,
      splitCache.retryFrom,
    )
  }

  let generated = 0
  for (const date of calendarDates(from, to)) {
    if (snapshotRevision() !== revision) {
      console.warn('[snapshots] 流水在重建期间发生变化，本轮结果已丢弃')
      return { generated, from, to, completed: false }
    }
    if (date === today) {
      const capture = await captureToday(date, transactions, cashFlows, revision)
      if (capture.portfolioRetry) retryFrom = earlierNullable(retryFrom, today)
    } else {
      buildSnapshot(date, transactions, cashFlows, revision)
    }
    generated += 1
    // 长区间按日重放时主动让出事件循环，避免阻塞 API 请求。
    if (generated % 20 === 0) await new Promise<void>((resolve) => setImmediate(resolve))
  }
  if (snapshotRevision() !== revision) {
    return { generated, from, to, completed: false }
  }
  if (to === today && dirtyFrom !== null && dirtyFrom <= today && requestedFrom !== null) {
    markSnapshotRebuildComplete(revision, requestedFrom, to)
  }
  if (retryFrom !== null) {
    keepSnapshotDirtyFrom(revision, retryFrom)
  }
  return { generated, from, to, completed: true }
}

function symbolDateSpans(
  transactions: readonly LotInput[],
  from: string,
  to: string,
): Map<string, { from: string; to: string }> {
  const spans = new Map<string, { from: string; to: string }>()
  for (const transaction of transactions) {
    if (transaction.tradeDate > to) continue
    const current = spans.get(transaction.symbol)
    if (!current) {
      spans.set(transaction.symbol, {
        from: transaction.tradeDate > from ? transaction.tradeDate : from,
        to: transaction.tradeDate,
      })
    } else {
      if (transaction.tradeDate < current.from) current.from = transaction.tradeDate
      if (transaction.tradeDate > current.to) current.to = transaction.tradeDate
    }
  }
  const openSymbols = new Set(
    buildLots(transactions.filter((transaction) => transaction.tradeDate <= to))
      .filter((lot) => lot.quantity !== 0)
      .map((lot) => lot.symbol),
  )
  for (const [symbol, span] of spans) {
    if (span.from < from) span.from = from
    if (openSymbols.has(symbol)) span.to = to
    else if (span.to > to) span.to = to
  }
  return spans
}

function previousDate(date: string): string {
  const value = new Date(`${date}T00:00:00Z`)
  value.setUTCDate(value.getUTCDate() - 1)
  return value.toISOString().slice(0, 10)
}

function daysBetween(from: string, to: string): number {
  return Math.round(
    (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000,
  )
}

let rebuildJob: Promise<RebuildResult> | null = null
let pendingRebuild: RebuildSnapshotsOptions | null = null

function earlierDate(a: string | undefined, b: string | undefined): string | undefined {
  if (a === undefined) return b
  if (b === undefined) return a
  return a < b ? a : b
}

function laterDate(a: string | undefined, b: string | undefined): string | undefined {
  if (a === undefined) return b
  if (b === undefined) return a
  return a > b ? a : b
}

function mergeRebuildOptions(
  current: RebuildSnapshotsOptions | null,
  incoming: RebuildSnapshotsOptions,
): RebuildSnapshotsOptions {
  if (current === null) return { ...incoming }
  return {
    // 未指定边界表示调用方要求服务自行覆盖完整的脏区间，不能被更窄的请求覆盖。
    from: current.from === undefined || incoming.from === undefined
      ? undefined
      : earlierDate(current.from, incoming.from),
    to: current.to === undefined || incoming.to === undefined
      ? undefined
      : laterDate(current.to, incoming.to),
  }
}

function startRebuildJob(options: RebuildSnapshotsOptions): void {
  rebuildJob = rebuildSnapshots(options)
    .then((result) => {
      if (!result.completed) {
        const state = snapshotState()
        const today = todayLocal()
        if (state.dirtyFrom !== null && state.dirtyFrom <= today) {
          pendingRebuild = mergeRebuildOptions(pendingRebuild, {
            from: state.dirtyFrom,
            to: today,
          })
        }
      }
      return result
    })
    .catch((error) => {
      console.warn('[snapshots] 快照重建失败:', error instanceof Error ? error.message : error)
      return {
        generated: 0,
        from: options.from ?? null,
        to: options.to ?? todayLocal(),
        completed: false,
      }
    })
    .finally(() => {
      rebuildJob = null
      const next = pendingRebuild
      pendingRebuild = null
      if (next) startRebuildJob(next)
    })
  // 后台任务的错误已经记录；这里消费 rejection，避免产生未处理拒绝。
  void rebuildJob.catch(() => {})
}

export function queueSnapshotRebuild(
  options: RebuildSnapshotsOptions = {},
): { queued: boolean; building: boolean } {
  if (rebuildJob) {
    pendingRebuild = mergeRebuildOptions(pendingRebuild, options)
    return { queued: true, building: true }
  }
  startRebuildJob(options)
  return { queued: true, building: true }
}

export function snapshotBuildStatus(): { building: boolean } {
  return { building: rebuildJob !== null || pendingRebuild !== null }
}

export async function drainSnapshotJobs(): Promise<void> {
  while (rebuildJob || pendingRebuild) await rebuildJob?.catch(() => {})
}

export function queueTodaySnapshot(): void {
  const today = todayLocal()
  const transactions = allLotInputs()
  const cashFlows = allCashFlowInputs()
  const recordedFrom = firstRecordedDate(transactions, cashFlows, today)
  const state = snapshotState()
  const activeDirtyFrom = state.dirtyFrom !== null && state.dirtyFrom <= today
    ? state.dirtyFrom
    : null
  if (recordedFrom === null) {
    // 空账户没有需要估值的历史；若刚删除最后一笔事实，只运行一次空重建来
    // 清掉旧失效状态，不抓取行情或生成空快照。
    if (activeDirtyFrom !== null) {
      queueSnapshotRebuild({ from: activeDirtyFrom, to: today })
    }
    return
  }
  const snapshots = listDailySnapshots(undefined, today)
  const firstSnapshot = snapshots[0]?.date
  const latest = snapshots.at(-1)?.date
  const missingPrefix = firstSnapshot === undefined || firstSnapshot > recordedFrom
  const cachedBenchmarks = new Set(
    listDailyPrices(BENCHMARKS, today, today).map((price) => price.symbol),
  )
  for (const symbol of BENCHMARKS) {
    if (!cachedBenchmarks.has(symbol)) addBenchmarkRetry(symbol, today, today)
  }
  const benchmarkRetries = BENCHMARKS
    .map((symbol) => benchmarkRetryRange(symbol))
    .filter((retry): retry is { from: string; to: string } =>
      retry !== null && retry.from <= today,
    )
  const benchmarkRetryFrom = benchmarkRetries
    .map((retry) => retry.from)
    .reduce<string | null>(
      (earliest, date) => earliest === null || date < earliest ? date : earliest,
      null,
    )
  if (
    latest === today && activeDirtyFrom === null && !missingPrefix &&
    benchmarkRetryFrom === null
  ) return
  const historicalBenchmarkRetryFrom = benchmarkRetries
    .filter((retry) => retry.from < today)
    .map((retry) => retry.from)
    .reduce<string | null>(
      (earliest, date) => earliest === null || date < earliest ? date : earliest,
      null,
    )
  if (
    latest === today && activeDirtyFrom === null && !missingPrefix &&
    historicalBenchmarkRetryFrom === null
  ) {
    queueSnapshotRebuild({ from: today, to: today })
    return
  }
  // 每天回看最近七天，把前一日的盘中临时价替换成供应商返回的正式历史收盘价。
  const incrementalFrom = latest ? addDays(latest < today ? latest : today, -7) : recordedFrom
  const from = [
    activeDirtyFrom,
    missingPrefix ? recordedFrom : null,
    historicalBenchmarkRetryFrom,
    incrementalFrom,
  ].filter((date): date is string => date !== null)
    .reduce((earliest, date) => date < earliest ? date : earliest)
  queueSnapshotRebuild({ from, to: today })
}

export type BenchmarkUnavailable = 'NO_DATA' | 'PENDING_RETRY'

export interface BenchmarkCoverage {
  from: string | null
  to: string | null
  available: boolean
  unavailable: BenchmarkUnavailable | null
}

export interface SnapshotSeries {
  items: DailySnapshot[]
  portfolio: { date: string; value: number }[]
  benchmarks: Record<BenchmarkSymbol, { date: string; value: number }[]>
  benchmarkReturnType: 'PRICE_RETURN'
  rangeReturns: RangeReturns
  twr: TwrResult
  coverage: {
    from: string | null
    to: string | null
    reliableFrom: string | null
    building: boolean
    gaps: string[]
    firstCommonDate: string | null
    dirtyFrom: string | null
    recordedFrom: string | null
    calculationFrom: string | null
    benchmarks: Record<BenchmarkSymbol, BenchmarkCoverage>
  }
}

export function getSnapshotSeries(from?: string, to?: string): SnapshotSeries {
  const rangeTo = to ?? todayLocal()
  const items = listDailySnapshots(from, rangeTo)
  const calculationItems = listDailySnapshots(undefined, rangeTo)
  const transactions = allLotInputs()
  const cashFlows = allCashFlowInputs()
  const flows = externalFlows(cashFlows, transactions)
  const reliable = reliableSnapshotSuffix(items)
  const recordedFrom = firstRecordedDate(transactions, cashFlows)
  const requestedFrom = from ?? items[0]?.date ?? recordedFrom ?? rangeTo
  const priceFrom = addDays(requestedFrom, -7)
  const benchmarkPrices = preferredBenchmarkPrices(
    listDailyPrices(BENCHMARKS, priceFrom, rangeTo),
  )
  const reliablePortfolio = normalizePortfolio(items, flows)
  const spyPrices = benchmarkPrices.filter((price) => price.symbol === 'SPY')
  const qqqPrices = benchmarkPrices.filter((price) => price.symbol === 'QQQ')
  const benchmarkPendingRetry: Record<BenchmarkSymbol, boolean> = {
    SPY: hasBenchmarkRetry('SPY', requestedFrom, rangeTo),
    QQQ: hasBenchmarkRetry('QQQ', requestedFrom, rangeTo),
  }
  const usableBenchmarkPrices: Record<BenchmarkSymbol, DailyPrice[]> = {
    SPY: benchmarkPendingRetry.SPY ? [] : spyPrices,
    QQQ: benchmarkPendingRetry.QQQ ? [] : qqqPrices,
  }
  const availableBenchmarkPrices = BENCHMARKS
    .map((symbol) => usableBenchmarkPrices[symbol])
    .filter((prices) => prices.length > 0)
  const firstCommonDate = commonStartDate(reliablePortfolio, availableBenchmarkPrices)
  const normalizedBenchmarks: Record<BenchmarkSymbol, { date: string; value: number }[]> = {
    SPY: firstCommonDate === null || usableBenchmarkPrices.SPY.length === 0
      ? []
      : alignAndNormalizePrices(usableBenchmarkPrices.SPY, firstCommonDate),
    QQQ: firstCommonDate === null || usableBenchmarkPrices.QQQ.length === 0
      ? []
      : alignAndNormalizePrices(usableBenchmarkPrices.QQQ, firstCommonDate),
  }
  const benchmarkCoverage = (symbol: BenchmarkSymbol): BenchmarkCoverage => {
    const points = normalizedBenchmarks[symbol]
    return {
      from: points[0]?.date ?? null,
      to: points.at(-1)?.date ?? null,
      available: points.length > 0,
      unavailable: benchmarkPendingRetry[symbol]
        ? 'PENDING_RETRY'
        : points.length === 0
          ? 'NO_DATA'
          : null,
    }
  }
  const gaps = items
    .filter((item) => !item.cashTracked || item.hasMissingPrice)
    .map((item) => item.date)
  const state = snapshotState()
  const calculationFrom = calculationItems[0]?.date ?? null
  const missingCalculationPrefix = recordedFrom !== null && recordedFrom <= rangeTo &&
    (calculationFrom === null || calculationFrom > recordedFrom)
  const pendingRebuild = (state.dirtyFrom !== null && state.dirtyFrom <= rangeTo) ||
    missingCalculationPrefix ||
    (recordedFrom !== null && recordedFrom <= rangeTo && calculationItems.at(-1)?.date !== rangeTo)
  return {
    items,
    portfolio: firstCommonDate === null
      ? []
      : rebaseNormalized(reliablePortfolio.filter((point) => point.date >= firstCommonDate)),
    benchmarks: normalizedBenchmarks,
    benchmarkReturnType: 'PRICE_RETURN',
    rangeReturns: pendingRebuild
      ? { today: null, week: null, month: null, year: null, all: null }
      : computeRangeReturns(calculationItems, flows, rangeTo),
    twr: pendingRebuild
      ? { value: null, unavailable: 'PENDING_REBUILD' }
      : computeTwr(calculationItems, flows, { includeOpeningPeriod: true }),
    coverage: {
      from: items[0]?.date ?? null,
      to: items.at(-1)?.date ?? null,
      reliableFrom: reliable[0]?.date ?? null,
      building: snapshotBuildStatus().building,
      gaps,
      firstCommonDate,
      dirtyFrom: state.dirtyFrom,
      recordedFrom,
      calculationFrom,
      benchmarks: {
        SPY: benchmarkCoverage('SPY'),
        QQQ: benchmarkCoverage('QQQ'),
      },
    },
  }
}

/** 正式历史日线优先于访问时积累的盘中价；当天尚无历史线时仍可使用 RAW。 */
function preferredBenchmarkPrices(prices: readonly DailyPrice[]): DailyPrice[] {
  const preferred = new Map<string, DailyPrice>()
  for (const price of prices) {
    const key = `${price.symbol}\u0000${price.date}`
    const existing = preferred.get(key)
    if (existing === undefined ||
        (existing.priceBasis === 'RAW' && price.priceBasis === 'SPLIT_ADJUSTED')) {
      preferred.set(key, price)
    }
  }
  return [...preferred.values()].sort((a, b) => a.date.localeCompare(b.date))
}

function commonStartDate(
  portfolio: readonly { date: string }[],
  benchmarks: readonly (readonly { date: string }[])[],
): string | null {
  if (portfolio.length === 0) return null
  return [portfolio[0].date, ...benchmarks.map((points) => points[0].date)]
    .reduce((latest, date) => date > latest ? date : latest)
}

function alignAndNormalizePrices(
  points: readonly { date: string; close: number }[],
  start: string,
): { date: string; value: number }[] {
  const prior = points.filter((point) => point.date <= start).at(-1)
  const after = points.filter((point) => point.date > start)
  if (!prior) return []
  return normalizePrices([{ date: start, close: prior.close }, ...after])
}

function rebaseNormalized(
  points: readonly { date: string; value: number }[],
): { date: string; value: number }[] {
  const base = points[0]?.value
  if (base === undefined || base === 0) return []
  return points.map((point) => ({ date: point.date, value: point.value * 100 / base }))
}

function addDays(date: string, days: number): string {
  const value = new Date(`${date}T00:00:00Z`)
  value.setUTCDate(value.getUTCDate() + days)
  return value.toISOString().slice(0, 10)
}

export function currentTwr(): TwrResult {
  const today = todayLocal()
  const transactions = allLotInputs()
  const cashFlows = allCashFlowInputs()
  const recordedFrom = firstRecordedDate(transactions, cashFlows, today)
  if (recordedFrom === null) {
    return { value: null, unavailable: 'NOT_ENOUGH_SNAPSHOTS' }
  }
  const snapshots = listDailySnapshots(undefined, today)
  const state = snapshotState()
  const missingPrefix = snapshots[0]?.date === undefined || snapshots[0].date > recordedFrom
  if (
    (state.dirtyFrom !== null && state.dirtyFrom <= today) ||
    missingPrefix ||
    snapshots.at(-1)?.date !== today
  ) {
    return { value: null, unavailable: 'PENDING_REBUILD' }
  }
  return computeTwr(
    snapshots,
    externalFlows(cashFlows, transactions),
    { includeOpeningPeriod: true },
  )
}
