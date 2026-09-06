/**
 * 加密模块的编排层：把行情、快照、出入金拼成界面要的那几个数。
 */

import {
  computeCryptoReturn,
  computeNetContribution,
  isZeroQty,
  latestFetchedAt,
  valueHoldings,
  type CryptoOverview,
  type CryptoSnapshotHolding,
} from '../domain/crypto.js'
import { listCryptoCashFlows } from '../repo/crypto-cash-flows.js'
import { getLatestCryptoSnapshot } from '../repo/crypto-snapshots.js'
import { roundMoney } from '../util/num.js'
import { CRYPTO_ASSETS } from './crypto-quote-sources.js'
import { getCachedCryptoQuotes, getCryptoQuotes } from './crypto-quotes.js'

const AUTO_QUOTE_SYMBOLS = new Set(CRYPTO_ASSETS.map((a) => a.symbol))

/**
 * 总览：最新快照的持仓按实时价估值，配上净投入和收益率。
 *
 * 最新快照永远按实时价算，不用记录时的价格——币价 7×24 波动，用户打开页面想看的
 * 是此刻这堆币值多少钱。历史快照才用当时冻结的价格，那个价格已经无从重算。
 */
export async function getCryptoOverview(opts: { refresh?: boolean; cachedOnly?: boolean } = {}): Promise<CryptoOverview> {
  const snapshot = getLatestCryptoSnapshot()
  const flows = listCryptoCashFlows()
  const { deposit, withdraw, netContribution } = computeNetContribution(flows)

  if (!snapshot) {
    const ret = computeCryptoReturn(null, netContribution)
    return {
      snapshotDate: null,
      snapshotId: null,
      totalAssets: null,
      complete: true,
      missingPriceCount: 0,
      deposit,
      withdraw,
      netContribution,
      ...ret,
      holdings: [],
      quotesUpdatedAt: null,
    }
  }

  const quotes = opts.cachedOnly ? getCachedCryptoQuotes(snapshot.holdings.map((h) => h.symbol)) : await getCryptoQuotes(
    snapshot.holdings.map((h) => h.symbol),
    opts,
  )
  const valuation = valueHoldings(snapshot.holdings, quotes, AUTO_QUOTE_SYMBOLS)
  const ret = computeCryptoReturn(valuation.totalAssets, netContribution)

  return {
    snapshotDate: snapshot.date,
    snapshotId: snapshot.id,
    totalAssets: valuation.totalAssets,
    complete: valuation.complete,
    missingPriceCount: valuation.missingPriceCount,
    deposit,
    withdraw,
    netContribution,
    ...ret,
    holdings: valuation.holdings,
    quotesUpdatedAt: latestFetchedAt(quotes.values()),
  }
}

export interface HoldingInput {
  symbol: string
  quantity: number
  /** 用户手填的单价。填了就用它，不再去问行情 */
  manualPrice?: number | null
}

export interface FreezePriceOptions {
  /** 编辑历史快照时，已有币种必须沿用原冻结价；null 也要原样保留 */
  preservePrices?: ReadonlyMap<string, number | null>
}

/**
 * 给要落库的持仓补上 frozen_price。
 *
 * 优先级和实时估值一致：手填单价 > 自动行情 > 上次缓存。三级都拿不到就存 null，
 * 不按 0 记——按 0 记会让这份快照的历史总值显示得比实际更少，而且事后完全看不出来。
 *
 * 数量为 0 的行也照样存价：用户可能只是暂时清仓，下次编辑时把数量填回来，
 * 那时价格还在。
 */
export async function freezeHoldingPrices(
  holdings: readonly HoldingInput[],
  opts: FreezePriceOptions = {},
): Promise<CryptoSnapshotHolding[]> {
  const preservePrices = opts.preservePrices
  const needQuote = holdings
    .filter(
      (h) =>
        (h.manualPrice === undefined || h.manualPrice === null) &&
        !preservePrices?.has(h.symbol),
    )
    .map((h) => h.symbol)
  const quotes = needQuote.length > 0 ? await getCryptoQuotes(needQuote) : new Map()

  return holdings.map((h) => ({
    symbol: h.symbol,
    quantity: h.quantity,
    frozenPrice:
      h.manualPrice !== undefined && h.manualPrice !== null
        ? h.manualPrice
        : preservePrices?.has(h.symbol)
          ? (preservePrices.get(h.symbol) ?? null)
        : (quotes.get(h.symbol)?.price ?? null),
  }))
}

/**
 * 提交前的总值预览。
 *
 * 表单里必须当场把总值和缺价的币种摆出来：一份快照存下去之后，缺的那个价格就
 * 永远补不回来了（本模块不抓历史行情），提交前是唯一能发现并手填的时机。
 */
export async function previewSnapshotTotal(holdings: readonly HoldingInput[]): Promise<{
  total: number
  complete: boolean
  missingSymbols: string[]
  rows: { symbol: string; quantity: number; price: number | null; value: number | null }[]
}> {
  const frozen = await freezeHoldingPrices(holdings)
  let total = 0
  const missingSymbols: string[] = []
  const rows = frozen.map((h) => {
    // 数量为 0 的行价值就是 0，它不需要价格，也不该被算成缺价
    const value = isZeroQty(h.quantity)
      ? 0
      : h.frozenPrice === null
        ? null
        : roundMoney(h.quantity * h.frozenPrice)
    if (value === null) missingSymbols.push(h.symbol)
    else total += value
    return { symbol: h.symbol, quantity: h.quantity, price: h.frozenPrice, value }
  })
  return {
    total: roundMoney(total),
    complete: missingSymbols.length === 0,
    missingSymbols,
    rows,
  }
}
