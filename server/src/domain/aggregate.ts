import type {
  Holding,
  Lot,
  PlatformBreakdown,
  PlatformHolding,
  PortfolioResponse,
  PortfolioSummary,
  Quote,
} from './types.js'
import type { CashLedger } from './returns.js'
import { QTY_EPSILON, roundMoney, roundPrice, safeDiv } from '../util/num.js'

export interface AggregateInput {
  lots: readonly Lot[]
  quotes: ReadonlyMap<string, Quote>
  platformNames: ReadonlyMap<number, string>
  instrumentNames: ReadonlyMap<string, string | null>
  /**
   * 现金账本。不传、或已录流水不足以重建现金（tracked = false）时，
   * 按「没有现金」处理，总资产退化为持仓市值——理由见 aggregate() 内的说明。
   */
  cash?: CashLedger
}

function toPlatformHolding(
  lot: Lot,
  platformNames: ReadonlyMap<number, string>,
  price: number | null,
): PlatformHolding {
  const multiplier = lot.multiplier ?? 1
  const marketValue = price === null ? null : roundMoney(lot.quantity * price * multiplier)
  return {
    platformId: lot.platformId,
    platformName: platformNames.get(lot.platformId) ?? `#${lot.platformId}`,
    assetClass: lot.assetClass ?? 'STOCK',
    multiplier,
    underlyingSymbol: lot.underlyingSymbol ?? null,
    expiry: lot.expiry ?? null,
    strike: lot.strike ?? null,
    optionRight: lot.optionRight ?? null,
    quantity: lot.quantity,
    avgCost: lot.avgCost,
    costBasis: lot.costBasis,
    marketValue,
    unrealizedPnl: marketValue === null ? null : roundMoney(marketValue - lot.costBasis),
    realizedPnl: lot.realizedPnl,
    dividendIncome: lot.dividendIncome,
  }
}

/**
 * 把 (symbol, platform) 维度的持仓按 symbol 合并，套上行情算出市值与盈亏。
 *
 * 跨平台合并时均价按总成本/总数量/乘数重算——同一标的在不同平台的买入成本不同，
 * 合并均价必须是加权的，不能对各平台均价取平均。
 */
export function aggregate(input: AggregateInput): PortfolioResponse {
  const { lots, quotes, platformNames, instrumentNames } = input

  /*
   * 已录流水不足以覆盖历史现金支出时，账本算出来的「余额」只是流水净额，
   * 不代表账上真有那么多现金——只是仍缺入金或期初余额记录。
   * 拿它去加总资产，会把总资产砍成浮动盈亏，首页那个最大的数字直接错掉。
   * 所以此时整个现金账本按「不存在」处理，总资产退化为持仓市值。
   * 资金页会另行提示补上资金来源，才能对得上券商账户。
   */
  const cash = input.cash?.tracked ? input.cash : undefined

  const bySymbol = new Map<string, Lot[]>()
  for (const lot of lots) {
    const list = bySymbol.get(lot.symbol)
    if (list) list.push(lot)
    else bySymbol.set(lot.symbol, [lot])
  }

  const open: Holding[] = []
  const closed: Holding[] = []

  for (const [symbol, symbolLots] of bySymbol) {
    const quote = quotes.get(symbol)
    const price = quote?.price ?? null
    const prevClose = quote?.prevClose ?? null
    const instrument = symbolLots[0]
    const multiplier = instrument.multiplier ?? 1

    const quantity = symbolLots.reduce((s, l) => s + l.quantity, 0)
    const costBasis = roundMoney(symbolLots.reduce((s, l) => s + l.costBasis, 0))
    const realizedPnl = roundMoney(symbolLots.reduce((s, l) => s + l.realizedPnl, 0))
    const dividendIncome = roundMoney(symbolLots.reduce((s, l) => s + l.dividendIncome, 0))
    const dividendTtm = roundMoney(symbolLots.reduce((s, l) => s + l.dividendIncomeTtm, 0))
    const isOpen = quantity > QTY_EPSILON

    const marketValue =
      isOpen && price !== null ? roundMoney(quantity * price * multiplier) : isOpen ? null : 0
    const unrealizedPnl = marketValue === null ? null : roundMoney(marketValue - costBasis)
    // 今日盈亏用「现价 - 前收」乘持股；手动价场景下这个数意义有限，前端会标注
    const dayChange =
      isOpen && price !== null && prevClose !== null
        ? roundMoney((price - prevClose) * quantity * multiplier)
        : null

    const holding: Holding = {
      symbol,
      name: instrumentNames.get(symbol) ?? null,
      assetClass: instrument.assetClass ?? 'STOCK',
      multiplier,
      underlyingSymbol: instrument.underlyingSymbol ?? null,
      expiry: instrument.expiry ?? null,
      strike: instrument.strike ?? null,
      optionRight: instrument.optionRight ?? null,
      quantity,
      avgCost: isOpen ? roundPrice(costBasis / (quantity * multiplier)) : 0,
      costBasis,
      price,
      prevClose,
      marketValue,
      unrealizedPnl,
      unrealizedPnlPct: unrealizedPnl === null ? null : safeDiv(unrealizedPnl, costBasis),
      dayChange,
      dayChangePct:
        price !== null && prevClose !== null ? safeDiv(price - prevClose, prevClose) : null,
      realizedPnl,
      dividendIncome,
      // 股息率只对「还持有且有市值」的标的有意义：清仓后市值为 0，比值会爆炸
      dividendYield:
        isOpen && marketValue !== null && dividendTtm !== 0 ? safeDiv(dividendTtm, marketValue) : null,
      // 缺行情时浮动盈亏未知，总回报也只能是 null，不能拿分红假装完整
      totalReturn:
        unrealizedPnl === null ? null : roundMoney(unrealizedPnl + realizedPnl + dividendIncome),
      weight: null, // 需要总市值，下面统一回填
      isManualPrice: quote?.isManual ?? false,
      manualSetAt: quote?.manualSetAt ?? null,
      quoteStale: quote?.stale ?? false,
      quoteFetchedAt: quote?.fetchedAt ?? null,
      platforms: symbolLots
        .filter((l) => l.quantity > QTY_EPSILON || l.realizedPnl !== 0 || l.dividendIncome !== 0)
        .map((l) => toPlatformHolding(l, platformNames, price))
        .sort((a, b) => (b.marketValue ?? 0) - (a.marketValue ?? 0)),
    }

    if (isOpen) open.push(holding)
    else closed.push(holding)
  }

  const totalMarketValue = roundMoney(open.reduce((s, h) => s + (h.marketValue ?? 0), 0))
  for (const h of open) {
    h.weight = h.marketValue === null ? null : safeDiv(h.marketValue, totalMarketValue)
  }
  open.sort((a, b) => (b.marketValue ?? 0) - (a.marketValue ?? 0))
  // 清仓标的按「这只票总共赚了多少」排，分红也是收益的一部分
  closed.sort((a, b) => b.realizedPnl + b.dividendIncome - (a.realizedPnl + a.dividendIncome))

  // 缺价持仓既不能按 0 市值计入，也不能只把它的成本塞进汇总；否则会被误报为
  // 已亏损 100%。组合级成本和浮盈只汇总有价持仓，行级仍保留完整成本并返回 null 浮盈。
  const pricedOpen = open.filter((h) => h.marketValue !== null)
  const totalCostBasis = roundMoney(pricedOpen.reduce((s, h) => s + h.costBasis, 0))
  const totalUnrealized = roundMoney(
    pricedOpen.reduce((s, h) => s + (h.unrealizedPnl ?? 0), 0),
  )
  const totalDayChange = roundMoney(open.reduce((s, h) => s + (h.dayChange ?? 0), 0))
  // 已实现盈亏与分红都要含清仓标的，否则卖光的票收益会凭空消失
  const totalRealized = roundMoney(
    [...open, ...closed].reduce((s, h) => s + h.realizedPnl, 0),
  )
  const totalDividend = roundMoney(
    [...open, ...closed].reduce((s, h) => s + h.dividendIncome, 0),
  )
  const prevMarketValue = roundMoney(totalMarketValue - totalDayChange)
  const cashBalance = cash?.balance ?? 0

  const summary: PortfolioSummary = {
    marketValue: totalMarketValue,
    costBasis: totalCostBasis,
    unrealizedPnl: totalUnrealized,
    unrealizedPnlPct: safeDiv(totalUnrealized, totalCostBasis),
    dayChange: totalDayChange,
    dayChangePct: safeDiv(totalDayChange, prevMarketValue),
    realizedPnl: totalRealized,
    dividendIncome: totalDividend,
    totalPnl: roundMoney(totalUnrealized + totalRealized + totalDividend),
    cashBalance,
    totalAssets: roundMoney(totalMarketValue + cashBalance),
    cashTracked: input.cash?.tracked ?? false,
    holdingCount: open.length,
    hasMissingPrice: open.some((h) => h.price === null),
  }

  const platforms = buildPlatformBreakdown(
    [...open, ...closed],
    platformNames,
    totalMarketValue,
    cash,
  )

  const fetchedTimes = [...quotes.values()]
    .map((q) => q.manualSetAt ?? q.fetchedAt)
    .filter((t): t is string => typeof t === 'string')
  const quotesUpdatedAt = fetchedTimes.length ? fetchedTimes.sort().at(-1)! : null

  return { summary, holdings: open, closedHoldings: closed, platforms, quotesUpdatedAt }
}

function buildPlatformBreakdown(
  holdings: readonly Holding[],
  platformNames: ReadonlyMap<number, string>,
  totalMarketValue: number,
  cash?: CashLedger,
): PlatformBreakdown[] {
  const acc = new Map<number, PlatformBreakdown>()

  const blank = (platformId: number, platformName: string): PlatformBreakdown => ({
    platformId,
    platformName,
    marketValue: 0,
    costBasis: 0,
    unrealizedPnl: 0,
    realizedPnl: 0,
    dividendIncome: 0,
    cashBalance: 0,
    totalAssets: 0,
    weight: null,
    holdingCount: 0,
  })

  for (const h of holdings) {
    for (const p of h.platforms) {
      let entry = acc.get(p.platformId)
      if (!entry) {
        entry = blank(p.platformId, p.platformName)
        acc.set(p.platformId, entry)
      }
      entry.marketValue += p.marketValue ?? 0
      // 与组合汇总保持同一口径：缺价持仓的市值、成本和浮盈一起排除，
      // 避免平台层出现「市值 0、成本非零、浮盈却为 0」的互相矛盾状态。
      if (p.marketValue !== null) entry.costBasis += p.costBasis
      entry.unrealizedPnl += p.unrealizedPnl ?? 0
      entry.realizedPnl += p.realizedPnl
      entry.dividendIncome += p.dividendIncome
      if (p.quantity > QTY_EPSILON) entry.holdingCount += 1
    }
  }

  // 补上没有任何流水的平台，让平台管理页能显示 0
  for (const [id, name] of platformNames) {
    if (!acc.has(id)) acc.set(id, { ...blank(id, name), weight: 0 })
  }

  for (const [id, balance] of cash?.byPlatform ?? []) {
    let entry = acc.get(id)
    if (!entry) {
      // 只有现金、没有持仓的平台照样要出现，否则那笔钱在页面上就消失了
      entry = { ...blank(id, platformNames.get(id) ?? `#${id}`), weight: 0 }
      acc.set(id, entry)
    }
    entry.cashBalance = balance
  }

  return [...acc.values()]
    .map((e) => ({
      ...e,
      marketValue: roundMoney(e.marketValue),
      costBasis: roundMoney(e.costBasis),
      unrealizedPnl: roundMoney(e.unrealizedPnl),
      realizedPnl: roundMoney(e.realizedPnl),
      dividendIncome: roundMoney(e.dividendIncome),
      cashBalance: roundMoney(e.cashBalance),
      totalAssets: roundMoney(e.marketValue + e.cashBalance),
      weight: safeDiv(e.marketValue, totalMarketValue) ?? 0,
    }))
    .sort((a, b) => b.marketValue - a.marketValue)
}
