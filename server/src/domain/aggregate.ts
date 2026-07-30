import type {
  Holding,
  Lot,
  OptionCoverageStatus,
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
   * 现金账本。逐平台采信：能从已录流水完整重建现金的平台按真实余额计入，
   * 其余平台的现金按未知处理——理由见 aggregate() 内的说明。
   */
  cash?: CashLedger
}

interface CoverageMetrics {
  status: OptionCoverageStatus | null
  coveredQuantity: number
  uncoveredQuantity: number
  underlyingSharesRequired: number
  cashCollateralRequired: number
}

const NO_COVERAGE: CoverageMetrics = {
  status: null,
  coveredQuantity: 0,
  uncoveredQuantity: 0,
  underlyingSharesRequired: 0,
  cashCollateralRequired: 0,
}

/**
 * 同一批正股或现金只能覆盖一组空头合约一次。按到期日、合约代码稳定分配，
 * 让相同流水每次都得到同样结果；覆盖状态只是当前风险快照，不写回数据库。
 */
function allocateCoverage(
  lots: readonly Lot[],
  cash: CashLedger | undefined,
): Map<Lot, CoverageMetrics> {
  const result = new Map<Lot, CoverageMetrics>()
  const shares = new Map<string, number>()
  for (const lot of lots) {
    if (lot.assetClass !== 'STOCK' || lot.quantity <= QTY_EPSILON) continue
    const key = `${lot.platformId}\u0000${lot.symbol}`
    shares.set(key, (shares.get(key) ?? 0) + lot.quantity)
  }

  const availableCash = new Map<number, number>()
  for (const [platformId, balance] of cash?.byPlatform ?? []) {
    if (cash?.trackedPlatforms.has(platformId)) {
      availableCash.set(platformId, Math.max(0, balance))
    }
  }

  const shorts = lots
    .filter((lot) => lot.assetClass === 'OPTION' && lot.quantity < -QTY_EPSILON)
    .sort((a, b) => {
      const expiryA = a.expiry ?? ''
      const expiryB = b.expiry ?? ''
      if (expiryA !== expiryB) return expiryA < expiryB ? -1 : 1
      if (a.symbol !== b.symbol) return a.symbol < b.symbol ? -1 : 1
      return a.platformId - b.platformId
    })

  for (const lot of shorts) {
    const shortQuantity = Math.abs(lot.quantity)
    let coveredQuantity = 0
    let underlyingSharesRequired = 0
    let cashCollateralRequired = 0
    let coveredStatus: OptionCoverageStatus

    if (lot.optionRight === 'CALL' && lot.underlyingSymbol) {
      const sharesPerContract = lot.multiplier
      const key = `${lot.platformId}\u0000${lot.underlyingSymbol}`
      const available = shares.get(key) ?? 0
      coveredQuantity = Math.min(
        shortQuantity,
        Math.floor((available + QTY_EPSILON) / sharesPerContract),
      )
      underlyingSharesRequired = shortQuantity * sharesPerContract
      shares.set(key, Math.max(0, available - coveredQuantity * sharesPerContract))
      coveredStatus = 'COVERED'
    } else {
      const cashPerContract = (lot.strike ?? 0) * lot.multiplier
      const available = availableCash.get(lot.platformId) ?? 0
      coveredQuantity = cashPerContract > 0
        ? Math.min(shortQuantity, Math.floor((available + 0.005) / cashPerContract))
        : 0
      cashCollateralRequired = shortQuantity * cashPerContract
      availableCash.set(
        lot.platformId,
        Math.max(0, available - coveredQuantity * cashPerContract),
      )
      coveredStatus = 'CASH_SECURED'
    }

    const uncoveredQuantity = shortQuantity - coveredQuantity
    result.set(lot, {
      status: uncoveredQuantity <= QTY_EPSILON ? coveredStatus : 'NAKED_OR_MARGIN',
      coveredQuantity,
      uncoveredQuantity,
      underlyingSharesRequired,
      cashCollateralRequired,
    })
  }
  return result
}

function toPlatformHolding(
  lot: Lot,
  platformNames: ReadonlyMap<number, string>,
  price: number | null,
  coverage: CoverageMetrics,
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
    optionPosition: lot.optionPosition,
    avgCost: lot.avgCost,
    costBasis: lot.costBasis,
    openingPremium: lot.openingPremium,
    marketValue,
    unrealizedPnl: marketValue === null ? null : roundMoney(marketValue - lot.costBasis),
    realizedPnl: lot.realizedPnl,
    dividendIncome: lot.dividendIncome,
    coverageStatus: coverage.status,
    coveredQuantity: coverage.coveredQuantity,
    uncoveredQuantity: coverage.uncoveredQuantity,
    underlyingSharesRequired: coverage.underlyingSharesRequired,
    cashCollateralRequired: coverage.cashCollateralRequired,
  }
}

/**
 * 只保留能完整重建现金的平台，余额按这些平台重新加总。
 *
 * 不能直接沿用 led.balance：那是整本账的净额，含着不可信平台的那一段。
 * 账本里的分项（入金、买入支出……）是全局口径，这里不动它们——
 * 资金页要靠它们展示「已录流水的全貌」，与「哪些平台的余额可信」是两个问题。
 * 一个平台都不可信时返回 undefined，等价于「没有现金信息」。
 */
function partialLedger(led: CashLedger | undefined): CashLedger | undefined {
  if (!led) return undefined
  if (led.tracked) return led
  if (led.trackedPlatforms.size === 0) return undefined

  const byPlatform = new Map<number, number>()
  for (const [platformId, balance] of led.byPlatform) {
    if (led.trackedPlatforms.has(platformId)) byPlatform.set(platformId, balance)
  }
  if (byPlatform.size === 0) return undefined

  const balance = roundMoney([...byPlatform.values()].reduce((sum, v) => sum + v, 0))
  return { ...led, balance, byPlatform }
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
   * 现金逐平台采信，不是全有或全无。
   *
   * 某个平台的已录流水不足以覆盖它的历史支出时，账本算出来的「余额」只是流水净额，
   * 不代表账上真有那么多现金——只是仍缺入金或期初余额记录。拿它去加总资产，
   * 会把总资产砍成浮动盈亏，首页那个最大的数字直接错掉。所以这类平台的现金按未知处理。
   *
   * 但这个判断是按平台下的：一个平台缺记录，不影响另一个平台的现金是否可信。
   * 早先这里是整本账一起丢——全是现金账户时那只是偏保守，丢掉的是「可能更多的钱」；
   * 融资账户出现后就不成立了：融资平台的负现金是一笔已经确认的欠款，
   * 跟着别的平台的缺口一起被丢掉，总资产反而会**高估**，把欠券商的钱藏起来。
   * 宁可少算资产，也不能少算负债。
   */
  const cash = partialLedger(input.cash)
  const coverageByLot = allocateCoverage(lots, input.cash)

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
    const openLots = symbolLots.filter((lot) => Math.abs(lot.quantity) > QTY_EPSILON)
    const isOpen = openLots.length > 0
    const positions = new Set(openLots.map((lot) => lot.optionPosition).filter(Boolean))
    const optionPosition = instrument.assetClass !== 'OPTION' || positions.size === 0
      ? null
      : positions.size > 1
        ? 'MIXED'
        : [...positions][0]!
    const openingPremium = roundMoney(symbolLots.reduce((s, l) => s + l.openingPremium, 0))
    const openCostExposure = roundMoney(openLots.reduce((s, l) => s + Math.abs(l.costBasis), 0))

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
      optionPosition,
      avgCost:
        isOpen && optionPosition !== 'MIXED' && Math.abs(quantity) > QTY_EPSILON
          ? roundPrice(costBasis / (quantity * multiplier))
          : 0,
      costBasis,
      openingPremium,
      price,
      prevClose,
      marketValue,
      unrealizedPnl,
      unrealizedPnlPct:
        unrealizedPnl === null ? null : safeDiv(unrealizedPnl, openCostExposure),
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
      coverageStatus: null,
      coveredQuantity: 0,
      uncoveredQuantity: 0,
      underlyingSharesRequired: 0,
      cashCollateralRequired: 0,
      platforms: symbolLots
        .filter((l) => Math.abs(l.quantity) > QTY_EPSILON || l.realizedPnl !== 0 || l.dividendIncome !== 0)
        .map((l) => toPlatformHolding(l, platformNames, price, coverageByLot.get(l) ?? NO_COVERAGE))
        .sort((a, b) => (b.marketValue ?? 0) - (a.marketValue ?? 0)),
    }

    const shortPlatforms = holding.platforms.filter((platform) => platform.optionPosition === 'SHORT')
    if (shortPlatforms.length > 0) {
      holding.coveredQuantity = shortPlatforms.reduce((sum, p) => sum + p.coveredQuantity, 0)
      holding.uncoveredQuantity = shortPlatforms.reduce((sum, p) => sum + p.uncoveredQuantity, 0)
      holding.underlyingSharesRequired = shortPlatforms.reduce(
        (sum, p) => sum + p.underlyingSharesRequired,
        0,
      )
      holding.cashCollateralRequired = roundMoney(shortPlatforms.reduce(
        (sum, p) => sum + p.cashCollateralRequired,
        0,
      ))
      holding.coverageStatus = holding.uncoveredQuantity > QTY_EPSILON
        ? 'NAKED_OR_MARGIN'
        : instrument.optionRight === 'CALL'
          ? 'COVERED'
          : 'CASH_SECURED'
    }

    if (isOpen) open.push(holding)
    else closed.push(holding)
  }

  const totalMarketValue = roundMoney(open.reduce((s, h) => s + (h.marketValue ?? 0), 0))
  const totalMarketExposure = roundMoney(open.reduce((s, h) => s + Math.abs(h.marketValue ?? 0), 0))
  for (const h of open) {
    h.weight = h.marketValue === null ? null : safeDiv(Math.abs(h.marketValue), totalMarketExposure)
  }
  open.sort((a, b) => (b.marketValue ?? 0) - (a.marketValue ?? 0))
  // 清仓标的按「这只票总共赚了多少」排，分红也是收益的一部分
  closed.sort((a, b) => b.realizedPnl + b.dividendIncome - (a.realizedPnl + a.dividendIncome))

  // 缺价持仓既不能按 0 市值计入，也不能只把它的成本塞进汇总；否则会被误报为
  // 已亏损 100%。组合级成本和浮盈只汇总有价持仓，行级仍保留完整成本并返回 null 浮盈。
  const pricedOpen = open.filter((h) => h.marketValue !== null)
  const totalCostBasis = roundMoney(pricedOpen.reduce((s, h) => s + h.costBasis, 0))
  const totalCostExposure = roundMoney(pricedOpen.reduce(
    (s, h) => s + h.platforms.reduce((sum, p) => sum + Math.abs(p.costBasis), 0),
    0,
  ))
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
    unrealizedPnlPct: safeDiv(totalUnrealized, totalCostExposure),
    dayChange: totalDayChange,
    dayChangePct: safeDiv(totalDayChange, prevMarketValue),
    realizedPnl: totalRealized,
    dividendIncome: totalDividend,
    totalPnl: roundMoney(totalUnrealized + totalRealized + totalDividend),
    cashBalance,
    totalAssets: roundMoney(totalMarketValue + cashBalance),
    cashTracked: input.cash?.tracked ?? false,
    // 有平台可信、但不是全部：总资产含着这些平台的现金，缺的是其余平台还没录的部分
    cashPartial: (input.cash?.tracked ?? false) === false && cash !== undefined,
    holdingCount: open.length,
    hasMissingPrice: open.some((h) => h.price === null),
  }

  const platforms = buildPlatformBreakdown(
    [...open, ...closed],
    platformNames,
    cash,
    input.cash,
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
  cash?: CashLedger,
  /** 未经过滤的账本，用来区分「这个平台没有现金」和「这个平台的现金还不可信」 */
  fullCash?: CashLedger,
): PlatformBreakdown[] {
  const acc = new Map<number, PlatformBreakdown>()
  const marketExposure = new Map<number, number>()

  const blank = (platformId: number, platformName: string): PlatformBreakdown => ({
    platformId,
    platformName,
    marketValue: 0,
    costBasis: 0,
    unrealizedPnl: 0,
    realizedPnl: 0,
    dividendIncome: 0,
    cashBalance: 0,
    cashTracked: true,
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
      if (p.marketValue !== null) {
        marketExposure.set(
          p.platformId,
          (marketExposure.get(p.platformId) ?? 0) + Math.abs(p.marketValue),
        )
      }
      // 与组合汇总保持同一口径：缺价持仓的市值、成本和浮盈一起排除，
      // 避免平台层出现「市值 0、成本非零、浮盈却为 0」的互相矛盾状态。
      if (p.marketValue !== null) entry.costBasis += p.costBasis
      entry.unrealizedPnl += p.unrealizedPnl ?? 0
      entry.realizedPnl += p.realizedPnl
      entry.dividendIncome += p.dividendIncome
      if (Math.abs(p.quantity) > QTY_EPSILON) entry.holdingCount += 1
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

  // 现金不可信的平台标出来。它的 cashBalance 停在 0，但那是「还不知道」而不是
  // 「真的没有」——界面靠这个标记把两者分开说，否则一列 $0.00 看起来都一样。
  for (const id of fullCash?.byPlatform.keys() ?? []) {
    if (fullCash?.trackedPlatforms.has(id)) continue
    let entry = acc.get(id)
    if (!entry) {
      entry = { ...blank(id, platformNames.get(id) ?? `#${id}`), weight: 0 }
      acc.set(id, entry)
    }
    entry.cashTracked = false
  }

  const totalMarketExposure = [...marketExposure.values()].reduce((sum, value) => sum + value, 0)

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
      weight: safeDiv(marketExposure.get(e.platformId) ?? 0, totalMarketExposure) ?? 0,
    }))
    .sort((a, b) => b.marketValue - a.marketValue)
}
