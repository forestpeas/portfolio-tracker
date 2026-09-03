/**
 * 加密货币模块的领域模型与口径。
 *
 * 与股票模块最根本的区别：持仓不是从交易流水重放出来的派生量，而是用户直接维护的
 * 快照。用户想知道的只是「这堆币现在值多少、比投进去的钱多了多少」，不需要逐笔成交
 * 和加权成本，因此这里没有成本价，也没有「已实现盈亏」这个概念。
 *
 * 这个文件只放纯计算，不碰数据库和网络。
 */

import { QTY_EPSILON, roundMoney, safeDiv } from '../util/num.js'

/** 法币层面的净投入变化。币换币不属于这里——那不改变总资产，只改变持仓构成。 */
export type CryptoCashFlowType = 'DEPOSIT' | 'WITHDRAW'

export interface CryptoCashFlow {
  id: number
  type: CryptoCashFlowType
  /** 正数，方向看 type */
  amount: number
  date: string // YYYY-MM-DD
  note: string | null
  createdAt: string
  updatedAt: string
}

export interface CryptoSnapshotHolding {
  /** 裸币种符号，如 BTC；不带 -USD 后缀 */
  symbol: string
  quantity: number
  /**
   * 记录当时的单价，随快照一起落库。
   *
   * 这是全模块唯一一处落库的派生数据。偏离「只存事实」的理由是它根本不可重算：
   * 本模块不抓历史行情，「三个月前那天 BTC 多少钱」过后就无从得知。
   * 当时也没取到价时为 null——按 0 记会让历史总值显示得比实际更少。
   */
  frozenPrice: number | null
}

export interface CryptoSnapshot {
  id: number
  date: string // YYYY-MM-DD
  note: string | null
  holdings: CryptoSnapshotHolding[]
  /** 按记录当时的价格算出的总值。与当前总资产口径不同，两者不能相减。 */
  frozenValue: number
  /** 有币种当时没取到价时为 false，frozenValue 只是一个下限 */
  frozenComplete: boolean
  createdAt: string
  updatedAt: string
}

/** 加密行情。字段与股票的 Quote 同形，但走各自的表与各自的取价链。 */
export interface CryptoQuote {
  symbol: string
  name: string | null
  /** 生效价格：手动价优先，否则为抓取价 */
  price: number | null
  prevClose: number | null
  marketTime: string | null
  fetchedAt: string | null
  source: string | null
  isManual: boolean
  manualSetAt: string | null
  /** 抓取失败、只能用旧缓存时为 true */
  stale: boolean
}

/** 持仓明细的一行：数量来自快照，价格来自实时行情 */
export interface CryptoValuedHolding {
  symbol: string
  name: string | null
  quantity: number
  price: number | null
  /** quantity × price；取不到价时为 null 而不是 0 */
  value: number | null
  /** 占当前总资产的比例，0~1 */
  weight: number | null
  isManualPrice: boolean
  manualSetAt: string | null
  quoteStale: boolean
  quoteFetchedAt: string | null
  /** 在内置静态清单内，即有自动行情；清单外的币种只能手填单价 */
  hasAutoQuote: boolean
}

/**
 * 收益率算不出来的原因。
 *
 * 不返回 NaN / Infinity：算不出来就返回 null 加原因，界面照原因说话。
 */
export type CryptoReturnUnavailable =
  /** 一笔入金出金都没录，或入金出金刚好相抵，除数为 0 */
  | 'NO_CONTRIBUTION'
  /** 出金总额超过入金总额；钱已经全部拿回还倒找，公式在这个边界下没有现实意义 */
  | 'NEGATIVE_CONTRIBUTION'
  /** 一份快照都没有，当前总资产未知 */
  | 'NO_SNAPSHOT'

export interface CryptoValuation {
  holdings: CryptoValuedHolding[]
  /** 各币种价值之和；没有快照时为 null */
  totalAssets: number | null
  /** 所有持有中的币种都取到了价 */
  complete: boolean
  /** 取不到价的币种数 */
  missingPriceCount: number
}

/** 数量小于这个量级视为 0（比特币精度是 8 位，1e-9 已经在其之下） */
export function isZeroQty(quantity: number): boolean {
  return Math.abs(quantity) < QTY_EPSILON
}

/**
 * 用当前实时价给最新快照的持仓估值。
 *
 * 快照只固化「有多少个币」这个事实，值多少钱每次都重新算——币价 7×24 波动，
 * 用户打开页面想看的是此刻这堆币值多少钱，不是记快照那天值多少钱。
 *
 * 取不到价的币种价值为 null 而不是 0：按 0 算会让总资产显示得比实际更少，
 * 而这个错误从数字上完全看不出来。
 */
export function valueHoldings(
  holdings: readonly CryptoSnapshotHolding[],
  quotes: ReadonlyMap<string, CryptoQuote>,
  autoQuoteSymbols: ReadonlySet<string>,
): CryptoValuation {
  const rows: CryptoValuedHolding[] = []
  let total = 0
  let missingPriceCount = 0

  for (const h of holdings) {
    const quote = quotes.get(h.symbol)
    const price = quote?.price ?? null
    // 清仓后仍留着记录的行，价值就是 0——它不需要价格，也不该被算成「缺价」
    const value = isZeroQty(h.quantity) ? 0 : price === null ? null : roundMoney(h.quantity * price)
    if (value === null) missingPriceCount += 1
    else total += value

    rows.push({
      symbol: h.symbol,
      name: quote?.name ?? null,
      quantity: h.quantity,
      price,
      value,
      // 占比要等总资产算完才知道，先占位
      weight: null,
      isManualPrice: quote?.isManual ?? false,
      manualSetAt: quote?.manualSetAt ?? null,
      quoteStale: quote?.stale ?? false,
      quoteFetchedAt: quote?.fetchedAt ?? null,
      hasAutoQuote: autoQuoteSymbols.has(h.symbol),
    })
  }

  total = roundMoney(total)
  for (const row of rows) {
    row.weight = row.value === null ? null : safeDiv(row.value, total)
  }

  return { holdings: rows, totalAssets: total, complete: missingPriceCount === 0, missingPriceCount }
}

/** 净投入 = Σ 入金 − Σ 出金。按全部历史流水计算，不按日期截断。 */
export function computeNetContribution(flows: readonly { type: CryptoCashFlowType; amount: number }[]): {
  deposit: number
  withdraw: number
  netContribution: number
} {
  let deposit = 0
  let withdraw = 0
  for (const f of flows) {
    if (f.type === 'DEPOSIT') deposit += f.amount
    else withdraw += f.amount
  }
  return {
    deposit: roundMoney(deposit),
    withdraw: roundMoney(withdraw),
    netContribution: roundMoney(deposit - withdraw),
  }
}

export interface CryptoReturn {
  /** 当前总资产 − 净投入；总资产未知时为 null */
  netGain: number | null
  /** （当前总资产 − 净投入）/ 净投入。本模块唯一的收益率口径 */
  returnRate: number | null
  returnUnavailable: CryptoReturnUnavailable | null
}

/**
 * 收益率 =（当前总资产 − 净投入）/ 净投入。
 *
 * 唯一口径，不做 XIRR、不做 TWR、不区分已实现/未实现——用户明确不需要时间权重。
 *
 * 出金必须从分母里减掉，不能只看入金：投入 1000 翻倍到 2000 后提走 1500，
 * 只按「入过 1000」算会得到 (500 − 1000) / 1000 = −50%，明明已经回本却报大亏。
 *
 * 总资产不完整时照常计算，但调用方要连带提示这个数是基于不完整的总资产算出来的。
 */
export function computeCryptoReturn(totalAssets: number | null, netContribution: number): CryptoReturn {
  if (totalAssets === null) {
    return { netGain: null, returnRate: null, returnUnavailable: 'NO_SNAPSHOT' }
  }
  if (netContribution === 0) {
    return { netGain: null, returnRate: null, returnUnavailable: 'NO_CONTRIBUTION' }
  }
  if (netContribution < 0) {
    return { netGain: null, returnRate: null, returnUnavailable: 'NEGATIVE_CONTRIBUTION' }
  }
  const netGain = roundMoney(totalAssets - netContribution)
  return { netGain, returnRate: safeDiv(netGain, netContribution), returnUnavailable: null }
}

export interface CryptoOverview {
  /** 最新快照的日期；没有快照时为 null */
  snapshotDate: string | null
  snapshotId: number | null
  /** 最新快照的数量 × 当前实时价 */
  totalAssets: number | null
  complete: boolean
  missingPriceCount: number
  deposit: number
  withdraw: number
  netContribution: number
  netGain: number | null
  returnRate: number | null
  returnUnavailable: CryptoReturnUnavailable | null
  holdings: CryptoValuedHolding[]
  /** 最近一次成功抓取行情的时间，取各币种里最新的那个 */
  quotesUpdatedAt: string | null
}

/** 各币种抓取时间里最新的那个，用于界面上的「行情更新于」 */
export function latestFetchedAt(quotes: Iterable<CryptoQuote>): string | null {
  let latest: string | null = null
  for (const q of quotes) {
    if (q.fetchedAt !== null && (latest === null || q.fetchedAt > latest)) latest = q.fetchedAt
  }
  return latest
}
