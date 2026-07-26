import { aggregate } from '../domain/aggregate.js'
import { buildLots } from '../domain/positions.js'
import type { Lot, PortfolioResponse, Transaction } from '../domain/types.js'
import { nameMap } from '../repo/instruments.js'
import { listPlatforms } from '../repo/platforms.js'
import { allLotInputs, distinctSymbols, listTransactions } from '../repo/transactions.js'
import { getQuotes } from './quotes.js'

function platformNameMap(): Map<number, string> {
  return new Map(listPlatforms().map((p) => [p.id, p.name]))
}

/** 组合总览：读全量流水 → 算持仓 → 套行情 → 聚合 */
export async function getPortfolio(opts: { refresh?: boolean } = {}): Promise<PortfolioResponse> {
  const lots = buildLots(allLotInputs())
  const symbols = [...new Set(lots.map((l) => l.symbol))]
  const quotes = await getQuotes(symbols, { refresh: opts.refresh })
  return aggregate({
    lots,
    quotes,
    platformNames: platformNameMap(),
    instrumentNames: nameMap(),
  })
}

export interface HoldingDetail {
  holding: PortfolioResponse['holdings'][number] | null
  transactions: Transaction[]
}

/** 单标的明细：持仓 + 该标的全部流水 */
export async function getHoldingDetail(symbol: string): Promise<HoldingDetail> {
  const lots: Lot[] = buildLots(allLotInputs()).filter((l) => l.symbol === symbol)
  const quotes = await getQuotes(lots.length ? [symbol] : [])
  const result = aggregate({
    lots,
    quotes,
    platformNames: platformNameMap(),
    instrumentNames: nameMap(),
  })
  const holding =
    result.holdings.find((h) => h.symbol === symbol) ??
    result.closedHoldings.find((h) => h.symbol === symbol) ??
    null
  const { items } = listTransactions({ symbol })
  return { holding, transactions: items }
}

/** 强制刷新全部出现过的标的行情 */
export async function refreshAllQuotes(): Promise<{ refreshed: number; failed: string[] }> {
  const symbols = distinctSymbols()
  const quotes = await getQuotes(symbols, { refresh: true })
  const failed = symbols.filter((s) => quotes.get(s)?.stale || quotes.get(s)?.price === null)
  return { refreshed: symbols.length - failed.length, failed }
}
