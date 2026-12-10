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
import type {
  AssetClass,
  Quote,
  SnapshotValuationIssueReason,
  SnapshotValuationIssueRange,
} from '../domain/types.js'
import {
  addBenchmarkRetryRange,
  benchmarkRetryRange,
  clearBenchmarkRetryRange,
  earliestMarketDataFetchFrom,
  earliestUndiagnosedMissingSnapshot,
  getDailySnapshot,
  latestPriceDatesOnOrBefore,
  listDailyPrices,
  listMarketSplits,
  listDailySnapshots,
  listSnapshotValuationIssueRanges,
  manualPriceCandidatesOnOrBefore,
  marketDataFetchStates,
  marketDataRetryPlan,
  marketSplitCoverage,
  markSnapshotRebuildComplete,
  priceCandidatesOnOrBefore,
  snapshotRevision,
  snapshotState,
  setMarketDataFetchState,
  upsertDailyPrices,
  upsertDailySnapshotIfRevision,
  type DailyPrice,
  type DailySnapshot,
} from '../repo/daily-snapshots.js'
import { allCashFlowInputs } from '../repo/cash-flows.js'
import { listInstruments, nameMap } from '../repo/instruments.js'
import { listPlatforms } from '../repo/platforms.js'
import { allLotInputs } from '../repo/transactions.js'
import { todayLocal, usMarketDate } from '../util/date.js'
import { QTY_EPSILON, roundQty } from '../util/num.js'
import {
  fetchHistoricalPrices,
  HistoricalPriceNotFoundError,
  HistoricalPriceProtocolError,
  HistoricalPriceUnavailableError,
  type HistoricalPrice,
} from './historical-quotes.js'
import {
  cacheMarketSplitHistory,
  fetchMarketSplitHistoryWithFallback,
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
let splitProvider: MarketSplitProvider = fetchMarketSplitHistoryWithFallback
let marketDataRetryTimer: ReturnType<typeof setTimeout> | null = null

const RETRYABLE_MARKET_DATA_STATUSES = ['PENDING_RETRY', 'PROTOCOL_ERROR'] as const
const MAX_TIMER_DELAY_MS = 2_147_483_647

/** 测试可注入静态行情，避免访问公网。 */
export function setHistoricalPriceProviderForTests(provider: HistoricalProvider | null): void {
  historicalProvider = provider ?? fetchHistoricalPrices
}

/** 清理仅存在于当前进程的基准重试状态，避免测试之间相互影响。 */
export function resetSnapshotRuntimeStateForTests(): void {
  // 基准重试状态存放在数据库中；测试夹具负责像其他缓存表一样清理它。
  if (marketDataRetryTimer !== null) clearTimeout(marketDataRetryTimer)
  marketDataRetryTimer = null
}

/** 测试可注入完整公司行动历史，避免访问公网。 */
export function setMarketSplitProviderForTests(provider: MarketSplitProvider | null): void {
  splitProvider = provider ?? fetchMarketSplitHistoryWithFallback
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

function historicalFetchErrorMessage(error: unknown): string {
  if (!(error instanceof Error)) return String(error)
  return error.name === 'TimeoutError' ? '请求超时' : error.message
}

async function cacheHistoricalPrices(
  spans: ReadonlyMap<string, readonly { from: string; to: string }[]>,
  classes: ReadonlyMap<string, AssetClass>,
  from: string,
  to: string,
): Promise<void> {
  const targets = [...spans].flatMap(([symbol, ranges]) =>
    ranges.map((span) => ({ symbol, span })),
  )
  for (let index = 0; index < targets.length; index += 4) {
    const group = targets.slice(index, index + 4)
    const settled = await Promise.allSettled(
      group.map(({ symbol, span }) => {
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
      const { symbol, span } = group[resultIndex]
      const targetFrom = span.from > from ? span.from : from
      const targetTo = span.to < to ? span.to : to
      if (targetFrom > targetTo) continue
      if (result.status === 'fulfilled') {
        fulfilledPrices.push(...result.value)
        const previousState = marketDataFetchStates('HISTORICAL_PRICE', [symbol]).get(symbol)
        const previousFailureStillUnresolved = previousState !== undefined &&
          previousState.status !== 'VERIFIED' &&
          targetFrom > previousState.requestedFrom
        if (!previousFailureStillUnresolved) {
          setMarketDataFetchState({
            kind: 'HISTORICAL_PRICE',
            symbol,
            requestedFrom: targetFrom,
            requestedTo: targetTo,
            status: result.value.length > 0 ? 'VERIFIED' : 'NOT_FOUND',
            provider: result.value[0]?.source ?? null,
            lastError: result.value.length > 0 ? null : `${symbol} 在请求区间没有历史收盘价`,
            retryCount: 0,
            nextRetryAt: null,
          })
        }
      }
      else {
        const permanent = result.reason instanceof HistoricalPriceNotFoundError ||
          result.reason instanceof HistoricalPriceUnavailableError
        const protocol = result.reason instanceof HistoricalPriceProtocolError
        const previousState = marketDataFetchStates('HISTORICAL_PRICE', [symbol]).get(symbol)
        const requestedFrom = previousState !== undefined &&
          previousState.status !== 'VERIFIED' && previousState.requestedFrom < targetFrom
          ? previousState.requestedFrom
          : targetFrom
        const requestedTo = previousState !== undefined &&
          previousState.status !== 'VERIFIED' && previousState.requestedTo > targetTo
          ? previousState.requestedTo
          : targetTo
        const detail = historicalFetchErrorMessage(result.reason)
        const provider = isOccSymbol(symbol) ? 'massive' : 'nasdaq'
        setMarketDataFetchState({
          kind: 'HISTORICAL_PRICE',
          symbol,
          requestedFrom,
          requestedTo,
          status: result.reason instanceof HistoricalPriceNotFoundError
            ? 'NOT_FOUND'
            : result.reason instanceof HistoricalPriceUnavailableError
              ? 'SOURCE_UNAVAILABLE'
              : protocol ? 'PROTOCOL_ERROR' : 'PENDING_RETRY',
          provider,
          lastError: detail,
          retryCount: (previousState?.retryCount ?? 0) + 1,
          nextRetryAt: permanent ? null : new Date(Date.now() + 15 * 60_000).toISOString(),
        })
        console.warn(`[snapshots] ${provider} 历史行情抓取失败: ${symbol} (${targetFrom} 至 ${targetTo})：${detail}`)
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
      const detail = historicalFetchErrorMessage(result.reason)
      console.warn(`[snapshots] 基准历史行情抓取失败: ${symbol} (${from} 至 ${to})：${detail}`)
    }
  }
  upsertHistoricalPrices(fulfilledBenchmarkPrices)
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
  spans: ReadonlyMap<string, readonly { from: string; to: string }[]>,
  classes: ReadonlyMap<string, AssetClass>,
  transactions: readonly LotInput[],
  through: string,
): Promise<void> {
  const firstBusinessDate = firstTradeDates(transactions)
  const targets = [...spans.entries()]
    .filter(([symbol]) => !isOccSymbol(symbol) && classes.get(symbol) !== 'OPTION')
    .map(([symbol, ranges]) => ({
      symbol,
      coveredFrom: firstBusinessDate.get(symbol) ?? ranges[0].from,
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
      console.warn(
        `[snapshots] ${symbol} 拆股历史抓取失败:`,
        result.reason instanceof Error ? result.reason.message : result.reason,
      )
    }
  }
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

interface SnapshotIssue {
  symbol: string
  assetClass: AssetClass
  reason: SnapshotValuationIssueReason
  detail: string
  action: string
  retryable: boolean
}

function issueForMissingPrice(
  symbol: string,
  assetClass: AssetClass,
  date: string,
  hadCandidate: boolean,
  latestPriceDate: string | undefined,
  splits: SplitIntegrity,
): SnapshotIssue {
  if (assetClass !== 'OPTION' && splits.invalidFrom.has(symbol) &&
      date >= splits.invalidFrom.get(symbol)!) {
    return {
      symbol,
      assetClass,
      reason: 'SPLIT_CONFLICT',
      detail: `${symbol} 的市场拆股记录与本地拆股流水不一致`,
      action: '请核对并补齐所有持有平台的拆股流水后重建快照',
      retryable: false,
    }
  }
  if (assetClass !== 'OPTION' && splits.unverifiedSymbols.has(symbol) && hadCandidate) {
    const state = marketDataFetchStates('SPLIT_COVERAGE', [symbol]).get(symbol)
    const retryable = state?.status === 'PENDING_RETRY' || state?.status === 'PROTOCOL_ERROR'
    return {
      symbol,
      assetClass,
      reason: retryable ? 'PENDING_RETRY' : 'SPLIT_COVERAGE_UNVERIFIED',
      detail: retryable
        ? `${symbol} 的公司行动覆盖验证失败，系统将自动重试`
        : `${symbol} 缺少公司行动覆盖验证`,
      action: retryable
        ? '无需操作；外部数据源恢复后会自动重试'
        : '请检查证券代码或补录缺少的拆股流水',
      retryable,
    }
  }
  if (latestPriceDate !== undefined && daysBetween(latestPriceDate, date) > MAX_CARRIED_PRICE_DAYS) {
    return {
      symbol,
      assetClass,
      reason: 'STALE_PRICE_EXCEEDED',
      detail: `${symbol} 最近的可用收盘价为 ${latestPriceDate}，超过 7 天结转上限`,
      action: assetClass === 'OPTION'
        ? '请按合约和日期补录真实历史收盘价'
        : '请刷新历史行情或检查证券代码',
      retryable: false,
    }
  }
  const state = marketDataFetchStates('HISTORICAL_PRICE', [symbol]).get(symbol)
  const retryable = state?.status === 'PENDING_RETRY' || state?.status === 'PROTOCOL_ERROR'
  if (retryable) {
    return {
      symbol,
      assetClass,
      reason: 'PENDING_RETRY',
      detail: `${symbol} 的历史行情抓取失败，系统将自动重试`,
      action: '无需操作；外部数据源恢复后会自动重试',
      retryable: true,
    }
  }
  if (assetClass === 'OPTION') {
    return {
      symbol,
      assetClass,
      reason: 'OPTION_HISTORY_UNAVAILABLE',
      detail: state?.lastError ?? `${symbol} 缓存中没有真实的历史期权收盘价`,
      action: '请配置历史期权行情 provider，或按合约和日期补录真实收盘价',
      retryable: false,
    }
  }
  return {
    symbol,
    assetClass,
    reason: 'PRICE_NOT_FOUND',
    detail: `${symbol} 缓存中没有可用的历史收盘价`,
    action: '请刷新历史行情或检查证券代码',
    retryable: false,
  }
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
  const manualCandidates = manualPriceCandidatesOnOrBefore(
    openSymbols,
    date,
    addDays(date, -MAX_CARRIED_PRICE_DAYS),
  )
  const latestPriceDates = latestPriceDatesOnOrBefore(openSymbols, date)
  const candidatesBySymbol = new Map<string, DailyPrice[]>()
  for (const symbol of openSymbols) {
    candidatesBySymbol.set(symbol, [
      ...(manualCandidates.get(symbol) ?? []),
      ...(priceCandidates.get(symbol) ?? []),
    ].sort((a, b) => {
      const dateOrder = b.date.localeCompare(a.date)
      if (dateOrder !== 0) return dateOrder
      if (a.source === 'manual-historical') return -1
      if (b.source === 'manual-historical') return 1
      return a.priceBasis === 'SPLIT_ADJUSTED' ? -1 : 1
    }))
  }
  const firstTradeDate = firstTradeDates(allTransactions)
  const adjustedThrough = [...candidatesBySymbol.values()].flat()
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
  const classes = assetClassMap()
  const issues: SnapshotIssue[] = []
  const quotes = new Map(
    openSymbols.map((symbol) => {
      let close: number | undefined
      if (!unavailablePrices.has(symbol)) {
        for (const price of candidatesBySymbol.get(symbol) ?? []) {
          // 当前手动价只服务实时持仓，不能在日期滚动后冒充历史收盘价。
          // 按日期补录的历史价存放在独立表中，source 为 manual-historical。
          if (isOccSymbol(symbol) && price.source === 'manual') continue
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
      if (close === undefined) {
        issues.push(issueForMissingPrice(
          symbol,
          classes.get(symbol) ?? (isOccSymbol(symbol) ? 'OPTION' : 'STOCK'),
          date,
          (candidatesBySymbol.get(symbol)?.length ?? 0) > 0,
          latestPriceDates.get(symbol),
          splits,
        ))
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
  }, revision, issues)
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
): Promise<void> {
  const relevantTransactions = transactions.filter((transaction) => transaction.tradeDate <= date)
  const lots = buildLots(relevantTransactions, { asOf: date })
  const symbols = [...new Set(lots.filter((lot) => lot.quantity !== 0).map((lot) => lot.symbol))]
  const quotes = await getQuotes([...new Set([...symbols, ...BENCHMARKS])], { refresh: true })
  upsertDailyPrices(
    [...quotes.values()].flatMap((quote) =>
      quote.price === null || (quote.isManual && isOccSymbol(quote.symbol))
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
  const manualHistoricalToday = manualPriceCandidatesOnOrBefore(symbols, date, date)
  const unavailablePrices = new Set(
    symbols.filter((symbol) => {
      const quote = quotes.get(symbol)
      const hasManualHistoricalClose = manualHistoricalToday
        .get(symbol)?.some((price) => price.date === date) ?? false
      return !hasManualHistoricalClose &&
        (quote === undefined || quote.price === null || quote.stale ||
          (quote.isManual && isOccSymbol(symbol)))
    }),
  )
  for (const symbol of symbols) {
    if (unavailablePrices.has(symbol)) continue
    const previous = marketDataFetchStates('HISTORICAL_PRICE', [symbol]).get(symbol)
    // 今日行情成功只能解除“今天没抓到”的状态；更早的历史失败仍需按原区间补抓。
    if (previous !== undefined && previous.status !== 'VERIFIED' && previous.requestedFrom < date) {
      continue
    }
    const quote = quotes.get(symbol)
    const hasManualHistoricalClose = manualHistoricalToday
      .get(symbol)?.some((price) => price.date === date) ?? false
    setMarketDataFetchState({
      kind: 'HISTORICAL_PRICE',
      symbol,
      requestedFrom: date,
      requestedTo: date,
      status: 'VERIFIED',
      provider: hasManualHistoricalClose ? 'manual-historical' : (quote?.source ?? null),
      lastError: null,
      retryCount: 0,
      nextRetryAt: null,
    })
  }
  for (const symbol of unavailablePrices) {
    const option = isOccSymbol(symbol)
    const previous = marketDataFetchStates('HISTORICAL_PRICE', [symbol]).get(symbol)
    const requestedFrom = previous !== undefined && previous.status !== 'VERIFIED' &&
      previous.requestedFrom < date
      ? previous.requestedFrom
      : date
    setMarketDataFetchState({
      kind: 'HISTORICAL_PRICE',
      symbol,
      requestedFrom,
      requestedTo: date,
      status: option ? 'SOURCE_UNAVAILABLE' : 'PENDING_RETRY',
      provider: null,
      lastError: option
        ? `${symbol} 当日没有手工或合约级历史收盘价`
        : `${symbol} 的当前行情缺失或已经过期`,
      retryCount: (previous?.retryCount ?? 0) + 1,
      nextRetryAt: option ? null : new Date(Date.now() + 15 * 60_000).toISOString(),
    })
  }
  for (const symbol of BENCHMARKS) {
    const quote = quotes.get(symbol)
    if (quote === undefined || quote.price === null || quote.stale) {
      addBenchmarkRetry(symbol, date, date)
    } else {
      clearBenchmarkRetry(symbol, date, date)
    }
  }
  buildSnapshot(date, transactions, cashFlows, revision, unavailablePrices)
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

  // 快照按日生成，但日价仅需覆盖实际持仓期间，避免为尚未买入、已经清仓
  // 或在两个独立持仓区间之间的日期拉取行情。
  const spans = symbolDateSpans(transactions, from, to)
  const classes = assetClassMap()

  const historyTo = to < today ? to : previousDate(today)
  if (from <= historyTo) {
    const marketDate = usMarketDate()
    const splitsThrough = marketDate > today ? marketDate : today
    await cacheMarketSplits(spans, classes, transactions, splitsThrough)
    await cacheHistoricalPrices(spans, classes, from, historyTo)
  }

  let generated = 0
  for (const date of calendarDates(from, to)) {
    if (snapshotRevision() !== revision) {
      console.warn('[snapshots] 流水在重建期间发生变化，本轮结果已丢弃')
      return { generated, from, to, completed: false }
    }
    if (date === today) {
      await captureToday(date, transactions, cashFlows, revision)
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
  return { generated, from, to, completed: true }
}

function symbolDateSpans(
  transactions: readonly LotInput[],
  from: string,
  to: string,
): Map<string, { from: string; to: string }[]> {
  const spans = new Map<string, { from: string; to: string }[]>()
  if (from > to) return spans

  const ordered = transactions
    .filter((transaction) => transaction.tradeDate <= to)
    .sort((a, b) => {
      if (a.tradeDate !== b.tradeDate) return a.tradeDate < b.tradeDate ? -1 : 1
      if ((a.type === 'SPLIT') !== (b.type === 'SPLIT')) return a.type === 'SPLIT' ? -1 : 1
      return a.id - b.id
    })
  const quantities = new Map<string, number>()
  const openLotsBySymbol = new Map<string, number>()

  const apply = (transaction: LotInput): void => {
    const key = `${transaction.symbol}\u0000${transaction.platformId}`
    const current = quantities.get(key) ?? 0
    const wasOpen = roundQty(current) !== 0
    let next = current
    if (transaction.type === 'SPLIT') next *= transaction.quantity
    else if (
      transaction.type === 'BUY' || transaction.type === 'EQUITY_AWARD' ||
      transaction.type === 'BUY_TO_OPEN'
    ) next += transaction.quantity
    else if (transaction.type === 'SELL_TO_OPEN') next -= transaction.quantity
    else if (transaction.type !== 'DIVIDEND') {
      const shortClose = transaction.type === 'BUY_TO_CLOSE' || transaction.type === 'ASSIGN' ||
        (transaction.type === 'EXPIRE' && current < 0)
      const available = shortClose ? Math.max(0, -current) : Math.max(0, current)
      const closeQty = Math.min(transaction.quantity, available)
      next += shortClose ? closeQty : -closeQty
    }
    if (Math.abs(next) < QTY_EPSILON) next = 0

    const isOpen = roundQty(next) !== 0
    if (wasOpen !== isOpen) {
      const count = openLotsBySymbol.get(transaction.symbol) ?? 0
      if (isOpen) openLotsBySymbol.set(transaction.symbol, count + 1)
      else if (count <= 1) openLotsBySymbol.delete(transaction.symbol)
      else openLotsBySymbol.set(transaction.symbol, count - 1)
    }
    quantities.set(key, next)
  }

  let index = 0
  while (index < ordered.length && ordered[index].tradeDate < from) {
    apply(ordered[index])
    index += 1
  }

  const openedAt = new Map<string, string>()
  for (const symbol of openLotsBySymbol.keys()) openedAt.set(symbol, from)

  while (index < ordered.length) {
    const date = ordered[index].tradeDate
    const previouslyOpen = new Map<string, boolean>()
    while (index < ordered.length && ordered[index].tradeDate === date) {
      const transaction = ordered[index]
      if (!previouslyOpen.has(transaction.symbol)) {
        previouslyOpen.set(transaction.symbol, openLotsBySymbol.has(transaction.symbol))
      }
      apply(transaction)
      index += 1
    }

    for (const [symbol, wasOpen] of previouslyOpen) {
      const isOpen = openLotsBySymbol.has(symbol)
      if (!wasOpen && isOpen) {
        openedAt.set(symbol, date)
      } else if (wasOpen && !isOpen) {
        const start = openedAt.get(symbol) ?? from
        const end = previousDate(date)
        if (start <= end) {
          const ranges = spans.get(symbol) ?? []
          ranges.push({ from: start, to: end })
          spans.set(symbol, ranges)
        }
        openedAt.delete(symbol)
      }
    }
  }

  for (const [symbol, start] of openedAt) {
    const ranges = spans.get(symbol) ?? []
    ranges.push({ from: start, to })
    spans.set(symbol, ranges)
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

function requiredMarketDataRanges(
  transactions: readonly LotInput[],
  through: string,
): Map<string, { from: string; to: string }[]> {
  const firstTrade = transactions
    .filter((transaction) => transaction.tradeDate <= through)
    .map((transaction) => transaction.tradeDate)
    .reduce<string | null>(
      (earliest, date) => earliest === null || date < earliest ? date : earliest,
      null,
    )
  return firstTrade === null ? new Map() : symbolDateSpans(transactions, firstTrade, through)
}

function armMarketDataRetry(plan: ReturnType<typeof marketDataRetryPlan>): void {
  if (marketDataRetryTimer !== null) {
    clearTimeout(marketDataRetryTimer)
    marketDataRetryTimer = null
  }
  if (plan === null) return

  const delay = Math.min(
    MAX_TIMER_DELAY_MS,
    Math.max(0, Date.parse(plan.retryAt) - Date.now()),
  )
  marketDataRetryTimer = setTimeout(() => {
    marketDataRetryTimer = null
    const retryToday = todayLocal()
    const current = marketDataRetryPlan(
      RETRYABLE_MARKET_DATA_STATUSES,
      retryToday,
      requiredMarketDataRanges(allLotInputs(), retryToday),
    )
    if (current === null) return
    if (Date.parse(current.retryAt) > Date.now()) {
      scheduleMarketDataRetry()
      return
    }
    queueSnapshotRebuild({ from: current.from, to: retryToday })
  }, delay)
  marketDataRetryTimer.unref?.()
}

function scheduleMarketDataRetry(): void {
  const today = todayLocal()
  armMarketDataRetry(marketDataRetryPlan(
    RETRYABLE_MARKET_DATA_STATUSES,
    today,
    requiredMarketDataRanges(allLotInputs(), today),
  ))
}

let rebuildJob: Promise<RebuildResult> | null = null
let pendingRebuild: RebuildSnapshotsOptions | null = null
let activeRebuild: { options: RebuildSnapshotsOptions; revision: number } | null = null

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
  if (marketDataRetryTimer !== null) {
    clearTimeout(marketDataRetryTimer)
    marketDataRetryTimer = null
  }
  activeRebuild = { options, revision: snapshotRevision() }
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
      activeRebuild = null
      const next = pendingRebuild
      pendingRebuild = null
      if (next) startRebuildJob(next)
      else scheduleMarketDataRetry()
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

function queueAutomaticSnapshotRebuild(from: string, to: string): void {
  // 启动和页面读取可能同时发现同一个缺口，已有任务覆盖时无需再抓一遍行情。
  if (activeRebuild?.options.from !== undefined &&
      activeRebuild.options.from <= from &&
      activeRebuild.options.to === to &&
      activeRebuild.revision === snapshotRevision()) return
  queueSnapshotRebuild({ from, to })
}

export function queueTodaySnapshot(): void {
  const today = todayLocal()
  const transactions = allLotInputs()
  const cashFlows = allCashFlowInputs()
  const recordedFrom = firstRecordedDate(transactions, cashFlows, today)
  const state = snapshotState()
  const requiredRanges = requiredMarketDataRanges(transactions, today)
  const retryPlan = marketDataRetryPlan(
    RETRYABLE_MARKET_DATA_STATUSES,
    today,
    requiredRanges,
  )
  const providerRetryFrom = earliestMarketDataFetchFrom(
    RETRYABLE_MARKET_DATA_STATUSES,
    today,
    requiredRanges,
  )
  armMarketDataRetry(
    retryPlan !== null && Date.parse(retryPlan.retryAt) > Date.now() ? retryPlan : null,
  )
  const activeDirtyFrom = state.dirtyFrom !== null && state.dirtyFrom <= today
    ? state.dirtyFrom
    : null
  if (recordedFrom === null) {
    // 空账户没有需要估值的历史；若刚删除最后一笔事实，只运行一次空重建来
    // 清掉旧失效状态，不抓取行情或生成空快照。
    if (activeDirtyFrom !== null) {
      queueAutomaticSnapshotRebuild(activeDirtyFrom, today)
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
    benchmarkRetryFrom === null && providerRetryFrom === null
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
    historicalBenchmarkRetryFrom === null && providerRetryFrom === null
  ) {
    queueAutomaticSnapshotRebuild(today, today)
    return
  }
  // 每天回看最近七天，把前一日的盘中临时价替换成供应商返回的正式历史收盘价。
  const incrementalFrom = latest ? addDays(latest < today ? latest : today, -7) : recordedFrom
  const from = [
    activeDirtyFrom,
    providerRetryFrom,
    missingPrefix ? recordedFrom : null,
    historicalBenchmarkRetryFrom,
    incrementalFrom,
  ].filter((date): date is string => date !== null)
    .reduce((earliest, date) => date < earliest ? date : earliest)
  queueAutomaticSnapshotRebuild(from, today)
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
  valuationIssues: SnapshotValuationIssueRange[]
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
    valuationIssuesPendingFrom: string | null
    marketDataRetryFrom: string | null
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
  const valuationIssuesPendingFrom = earliestUndiagnosedMissingSnapshot(recordedFrom ?? undefined, rangeTo)
  const requiredRanges = requiredMarketDataRanges(transactions, rangeTo)
  const marketDataRetryFrom = earliestMarketDataFetchFrom(
    RETRYABLE_MARKET_DATA_STATUSES,
    rangeTo,
    requiredRanges,
  )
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
    valuationIssues: listSnapshotValuationIssueRanges(from, rangeTo),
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
      valuationIssuesPendingFrom,
      marketDataRetryFrom,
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
