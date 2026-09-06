import { aggregate } from '../domain/aggregate.js'
import { buildLots, symbolsNeedingQuote } from '../domain/positions.js'
import { computeCashLedger, computeReturns, type ReturnsResult } from '../domain/returns.js'
import type { Lot, PortfolioResponse, Transaction } from '../domain/types.js'
import { nameMap } from '../repo/instruments.js'
import { allCashFlowInputs } from '../repo/cash-flows.js'
import { listPlatforms } from '../repo/platforms.js'
import { allLotInputs, listTransactions } from '../repo/transactions.js'
import { todayLocal } from '../util/date.js'
import { getCachedQuotes, getQuotes } from './quotes.js'
import { currentTwr, queueTodaySnapshot } from './snapshots.js'
import { invalidateDailySnapshotsFrom } from '../repo/daily-snapshots.js'

function platformNameMap(): Map<number, string> {
  return new Map(listPlatforms().map((p) => [p.id, p.name]))
}

function marginPlatformIds(): Set<number> {
  return new Set(listPlatforms().filter((p) => p.accountType === 'MARGIN').map((p) => p.id))
}

function cashLedger(transactions: ReturnType<typeof allLotInputs>) {
  return computeCashLedger(transactions, allCashFlowInputs(), {
    marginAccountPlatformIds: marginPlatformIds(),
  })
}

/** 未平仓标的允许联网更新；仅存在已清仓 lot 的标的只读本地行情。 */
async function quotesForLots(lots: readonly Lot[], opts: { refresh?: boolean } = {}) {
  const openSymbols = symbolsNeedingQuote(lots)
  const openSet = new Set(openSymbols)
  const closedOnlySymbols = [...new Set(
    lots.filter((lot) => !openSet.has(lot.symbol)).map((lot) => lot.symbol),
  )]
  const cached = getCachedQuotes(closedOnlySymbols)
  const current = await getQuotes(openSymbols, opts)
  return new Map([...cached, ...current])
}

/** 组合总览：读全量流水 → 算持仓 → 套行情 → 合上现金 → 聚合 */
export async function getPortfolio(opts: { refresh?: boolean; cachedOnly?: boolean } = {}): Promise<PortfolioResponse> {
  const transactions = allLotInputs()
  const lots = buildLots(transactions)
  const quotes = opts.cachedOnly ? getCachedQuotes(lots.map((lot) => lot.symbol)) : await quotesForLots(lots, { refresh: opts.refresh })
  const portfolio = aggregate({
    lots,
    quotes,
    platformNames: platformNameMap(),
    instrumentNames: nameMap(),
    cash: cashLedger(transactions),
  })
  if (opts.refresh) {
    invalidateDailySnapshotsFrom(todayLocal())
    queueTodaySnapshot()
  }
  return portfolio
}

/**
 * 资金页数据：现金账本 + XIRR。
 *
 * 期末总资产用的是**当前**市值。缺行情时 summary.hasMissingPrice 为 true，
 * XIRR、简单收益与净收益都会保持不可用，不把缺失持仓按 0 伪装成完整结果。
 */
export interface FundsOverview {
  returns: ReturnsResult
  summary: PortfolioResponse['summary']
  platforms: PortfolioResponse['platforms']
}

export async function getFundsOverview(): Promise<FundsOverview> {
  queueTodaySnapshot()
  const transactions = allLotInputs()
  const portfolio = await getPortfolio()
  const twr = currentTwr()
  const returns = computeReturns({
    cashFlows: allCashFlowInputs(),
    equityAwards: transactions,
    endingValue: portfolio.summary.totalAssets,
    endingValueReliable:
      portfolio.summary.cashTracked && !portfolio.summary.hasMissingPrice,
    asOf: todayLocal(),
    twr: twr.value,
    twrUnavailable: twr.unavailable,
  })
  return { returns, summary: portfolio.summary, platforms: portfolio.platforms }
}

export interface HoldingDetail {
  holding: PortfolioResponse['holdings'][number] | null
  transactions: Transaction[]
}

/** 单标的明细：持仓 + 该标的全部流水 */
export async function getHoldingDetail(symbol: string): Promise<HoldingDetail> {
  const transactions = allLotInputs()
  const allLots: Lot[] = buildLots(transactions)
  const targetLots = allLots.filter((l) => l.symbol === symbol)
  // targetLots 非空只说明这只票有过流水；清仓后的市值恒为 0，不必再抓价。
  const quotes = await quotesForLots(targetLots)
  const result = aggregate({
    // 覆盖状态依赖同平台正股和现金，必须用完整组合计算后再取目标合约。
    lots: allLots,
    quotes,
    platformNames: platformNameMap(),
    instrumentNames: nameMap(),
    cash: cashLedger(transactions),
  })
  const holding =
    result.holdings.find((h) => h.symbol === symbol) ??
    result.closedHoldings.find((h) => h.symbol === symbol) ??
    null
  const { items } = listTransactions({ symbol })
  return { holding, transactions: items }
}

/** 强制刷新当前持仓的行情 */
export async function refreshAllQuotes(): Promise<{ refreshed: number; failed: string[] }> {
  // 不用「出现过的全部代码」：那会把多年来清仓的股票和早已到期的期权合约一起重抓，
  // 结果没有任何地方会用到，还要用户在刷新按钮上干等。
  const symbols = symbolsNeedingQuote(buildLots(allLotInputs()))
  const quotes = await getQuotes(symbols, { refresh: true })
  const failed = symbols.filter((s) => quotes.get(s)?.stale || quotes.get(s)?.price === null)
  invalidateDailySnapshotsFrom(todayLocal())
  queueTodaySnapshot()
  return { refreshed: symbols.length - failed.length, failed }
}
