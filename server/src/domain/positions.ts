import type { AssetClass, Lot, OptionRight, TransactionType } from './types.js'
import { QTY_EPSILON, roundMoney, roundPrice, roundQty } from '../util/num.js'

/**
 * 计算持仓所需的最小流水信息。用最小结构而非完整 Transaction，
 * 便于校验时把「尚未落库的新流水」一起代入试算。
 */
export interface LotInput {
  id: number
  platformId: number
  symbol: string
  assetClass?: AssetClass
  multiplier?: number
  underlyingSymbol?: string | null
  expiry?: string | null
  strike?: number | null
  optionRight?: OptionRight | null
  type: TransactionType
  tradeDate: string
  quantity: number
  price: number
  fee: number
}

export function lotKey(symbol: string, platformId: number): string {
  return `${symbol}\u0000${platformId}`
}

/**
 * 按日期升序；SPLIT 是开盘前生效的市场事件，同日优先于交易，
 * 其余同日多笔仍按录入顺序，保证结果稳定可复现。
 */
function compareTx(a: LotInput, b: LotInput): number {
  if (a.tradeDate !== b.tradeDate) return a.tradeDate < b.tradeDate ? -1 : 1
  if ((a.type === 'SPLIT') !== (b.type === 'SPLIT')) return a.type === 'SPLIT' ? -1 : 1
  return a.id - b.id
}

interface MutableLot {
  symbol: string
  platformId: number
  assetClass: AssetClass
  multiplier: number
  underlyingSymbol: string | null
  expiry: string | null
  strike: number | null
  optionRight: OptionRight | null
  quantity: number
  costBasis: number
  realizedPnl: number
  dividendIncome: number
  dividendIncomeTtm: number
  totalBought: number
  totalSold: number
  transactionCount: number
  firstTradeDate: string | null
  lastTradeDate: string | null
}

function assetClassOf(tx: LotInput): AssetClass {
  return tx.assetClass ?? 'STOCK'
}

function multiplierOf(tx: LotInput): number {
  return tx.multiplier ?? 1
}

function emptyLot(tx: LotInput): MutableLot {
  return {
    symbol: tx.symbol,
    platformId: tx.platformId,
    assetClass: assetClassOf(tx),
    multiplier: multiplierOf(tx),
    underlyingSymbol: tx.underlyingSymbol ?? null,
    expiry: tx.expiry ?? null,
    strike: tx.strike ?? null,
    optionRight: tx.optionRight ?? null,
    quantity: 0,
    costBasis: 0,
    realizedPnl: 0,
    dividendIncome: 0,
    dividendIncomeTtm: 0,
    totalBought: 0,
    totalSold: 0,
    transactionCount: 0,
    firstTradeDate: null,
    lastTradeDate: null,
  }
}

/**
 * 加权平均成本法。股票沿用 BUY / SELL；期权用显式开平仓方向。
 *
 *   BUY      qty       += q
 *            costBasis += q * price * multiplier + fee
 *   EQUITY_AWARD
 *            qty       += q
 *            costBasis += q * vest-day fair value
 *   SELL     avgCost    = costBasis / (qty * multiplier) // 与报价同单位
 *            realized  += q * price * multiplier - fee - avgCost * q * multiplier
 *            costBasis -= avgCost * q * multiplier
 *            qty       -= q
 *   SELL_TO_OPEN
 *            qty       -= q
 *            costBasis -= q * price * multiplier - fee
 *   BUY_TO_CLOSE
 *            realized  += 分摊的净开仓权利金 - q * price * multiplier - fee
 *   EXPIRE / EXERCISE / ASSIGN
 *            按持仓方向核销剩余开仓价值；多头形成亏损，空头形成收益
 *   DIVIDEND dividend  += q * price - fee           // 税后到手，q 为除权日持股数
 *   SPLIT    qty       *= ratio                      // 总成本不变，均价按比例反向变化
 *
 * 分红**不改变** quantity / costBasis，也不并入 realizedPnl——它和买卖价差是
 * 两种性质不同的收益，混在一起会让「卖了赚多少」这个数字失真。总回报在
 * 聚合层合成：浮动 + 已实现 + 分红。
 *
 * 方向与数量约束在 API 层用 findOversell 拦截；这里仍按实际可平数量封顶，
 * 避免绕过 API 的脏数据继续扩大持仓。
 */
function applyTx(lot: MutableLot, tx: LotInput, ttmFrom: string): void {
  lot.transactionCount += 1
  if (lot.firstTradeDate === null || tx.tradeDate < lot.firstTradeDate) {
    lot.firstTradeDate = tx.tradeDate
  }
  if (lot.lastTradeDate === null || tx.tradeDate > lot.lastTradeDate) {
    lot.lastTradeDate = tx.tradeDate
  }

  if (tx.type === 'DIVIDEND') {
    // fee 在分红语境下是预扣税，扣掉才是真实到手
    const net = tx.quantity * tx.price - tx.fee
    lot.dividendIncome += net
    if (tx.tradeDate >= ttmFrom) lot.dividendIncomeTtm += net
    return
  }

  if (tx.type === 'SPLIT') {
    lot.quantity *= tx.quantity
    return
  }

  if (tx.type === 'BUY' || tx.type === 'EQUITY_AWARD' || tx.type === 'BUY_TO_OPEN') {
    lot.quantity += tx.quantity
    lot.costBasis +=
      tx.type === 'BUY' || tx.type === 'BUY_TO_OPEN'
        ? tx.quantity * tx.price * lot.multiplier + tx.fee
        : tx.quantity * tx.price + tx.fee
    lot.totalBought += tx.quantity
    return
  }

  if (tx.type === 'SELL_TO_OPEN') {
    lot.quantity -= tx.quantity
    lot.costBasis -= tx.quantity * tx.price * lot.multiplier - tx.fee
    lot.totalSold += tx.quantity
    return
  }

  const shortClose = tx.type === 'BUY_TO_CLOSE' || tx.type === 'ASSIGN' ||
    (tx.type === 'EXPIRE' && lot.quantity < 0)
  const available = shortClose ? Math.max(0, -lot.quantity) : Math.max(0, lot.quantity)
  const closeQty = Math.min(tx.quantity, available)
  const valuePerContract = Math.abs(lot.quantity) > QTY_EPSILON
    ? lot.costBasis / Math.abs(lot.quantity)
    : 0
  const closedValue = valuePerContract * closeQty

  if (shortClose) {
    if (tx.type === 'BUY_TO_CLOSE') {
      lot.realizedPnl += -closedValue - closeQty * tx.price * lot.multiplier - tx.fee
      lot.totalBought += closeQty
    } else {
      lot.realizedPnl += -closedValue
    }
    lot.costBasis -= closedValue
    lot.quantity += closeQty
  } else {
    if (tx.type === 'EXPIRE' || tx.type === 'EXERCISE') {
      lot.realizedPnl -= closedValue
    } else {
      lot.realizedPnl += closeQty * tx.price * lot.multiplier - tx.fee - closedValue
      lot.totalSold += closeQty
    }
    lot.costBasis -= closedValue
    lot.quantity -= closeQty
  }

  if (Math.abs(lot.quantity) < QTY_EPSILON) {
    // 清仓后把浮点残留归零，避免出现 1e-16 张 / 0.0000001 元成本
    lot.quantity = 0
    lot.costBasis = 0
  }
}

function finalize(lot: MutableLot): Lot {
  const quantity = roundQty(lot.quantity)
  const costBasis = quantity === 0 ? 0 : roundMoney(lot.costBasis)
  return {
    symbol: lot.symbol,
    platformId: lot.platformId,
    assetClass: lot.assetClass,
    multiplier: lot.multiplier,
    underlyingSymbol: lot.underlyingSymbol,
    expiry: lot.expiry,
    strike: lot.strike,
    optionRight: lot.optionRight,
    quantity,
    optionPosition:
      lot.assetClass !== 'OPTION' || quantity === 0 ? null : quantity > 0 ? 'LONG' : 'SHORT',
    avgCost:
      quantity === 0 ? 0 : roundPrice(lot.costBasis / (lot.quantity * lot.multiplier)),
    costBasis,
    openingPremium:
      lot.assetClass === 'OPTION' && quantity < 0 ? roundMoney(-lot.costBasis) : 0,
    realizedPnl: roundMoney(lot.realizedPnl),
    dividendIncome: roundMoney(lot.dividendIncome),
    dividendIncomeTtm: roundMoney(lot.dividendIncomeTtm),
    totalBought: roundQty(lot.totalBought),
    totalSold: roundQty(lot.totalSold),
    transactionCount: lot.transactionCount,
    firstTradeDate: lot.firstTradeDate,
    lastTradeDate: lot.lastTradeDate,
  }
}

export interface BuildLotsOptions {
  /**
   * 计算「近 12 个月分红」的截止日（YYYY-MM-DD），默认取今天。
   * 显式传入可让测试与快照复算得到稳定结果。
   */
  asOf?: string
}

/** 把 YYYY-MM-DD 往前推一年，用作 TTM 窗口的左边界（含） */
function oneYearBefore(date: string): string {
  const [y, m, d] = date.split('-')
  return `${Number(y) - 1}-${m}-${d}`
}

function todayLocal(): string {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

/** 把全部流水折算成 (symbol, platformId) 维度的持仓 */
export function buildLots(
  transactions: readonly LotInput[],
  opts: BuildLotsOptions = {},
): Lot[] {
  const ttmFrom = oneYearBefore(opts.asOf ?? todayLocal())
  const lots = new Map<string, MutableLot>()
  for (const tx of [...transactions].sort(compareTx)) {
    const key = lotKey(tx.symbol, tx.platformId)
    let lot = lots.get(key)
    if (!lot) {
      lot = emptyLot(tx)
      lots.set(key, lot)
    }
    applyTx(lot, tx, ttmFrom)
  }
  return [...lots.values()].map(finalize)
}

/**
 * 从持仓里挑出需要行情的标的。
 *
 * buildLots 会保留已经清仓的 lot——它们的已实现盈亏和分红仍要展示——但这些标的
 * 的市值恒为 0，抓来的价格没有任何去处，白等一轮网络往返。已清仓的期权合约往往
 * 还已经到期，供应商对停止交易的合约只会返回空日线，等待的代价尤其大。
 *
 * 判断按 lot 而不是按标的净张数：同一合约在 A 平台多头一张、B 平台空头一张时净
 * 张数正好是 0，但两边都还挂着，仍然需要定价。
 */
export function symbolsNeedingQuote(lots: readonly Lot[]): string[] {
  return [...new Set(lots.filter((lot) => lot.quantity !== 0).map((lot) => lot.symbol))]
}

export interface OversellIssue {
  transactionId: number
  symbol: string
  platformId: number
  tradeDate: string
  /** 该笔减仓发生时实际可用的股数或张数 */
  available: number
  requested: number
  reason?: 'INSUFFICIENT_LONG' | 'INSUFFICIENT_SHORT' | 'OPEN_AGAINST_POSITION'
}

/**
 * 按时间顺序重放全部流水，找出第一笔数量不足、方向错误或开仓穿越零点的事件。
 *
 * 不是只看「当前总持仓够不够」——补录一笔历史卖出同样可能让后面的流水失效，
 * 所以必须整段重放。返回 null 表示整条流水序列自洽。
 *
 * 分红不改变股数，对这里完全透明，直接跳过；股权激励和买入一样增加股数；
 * 拆股/合股把当时的可卖股数乘以换股比例。
 */
export function findOversell(transactions: readonly LotInput[]): OversellIssue | null {
  const held = new Map<string, number>()
  for (const tx of [...transactions].sort(compareTx)) {
    if (tx.type === 'DIVIDEND') continue
    const key = lotKey(tx.symbol, tx.platformId)
    const current = held.get(key) ?? 0
    if (tx.type === 'SPLIT') {
      held.set(key, current * tx.quantity)
      continue
    }
    if (tx.type === 'BUY' || tx.type === 'EQUITY_AWARD') {
      held.set(key, current + tx.quantity)
      continue
    }

    let available: number | null = null
    let reason: OversellIssue['reason']
    let next = current
    if (tx.type === 'BUY_TO_OPEN') {
      available = current < -QTY_EPSILON ? 0 : null
      reason = available === 0 ? 'OPEN_AGAINST_POSITION' : undefined
      next = current + tx.quantity
    } else if (tx.type === 'SELL_TO_OPEN') {
      available = current > QTY_EPSILON ? 0 : null
      reason = available === 0 ? 'OPEN_AGAINST_POSITION' : undefined
      next = current - tx.quantity
    } else if (tx.type === 'SELL' || tx.type === 'SELL_TO_CLOSE' || tx.type === 'EXERCISE') {
      available = Math.max(0, current)
      reason = 'INSUFFICIENT_LONG'
      next = current - tx.quantity
    } else if (tx.type === 'BUY_TO_CLOSE' || tx.type === 'ASSIGN') {
      available = Math.max(0, -current)
      reason = 'INSUFFICIENT_SHORT'
      next = current + tx.quantity
    } else if (tx.type === 'EXPIRE') {
      available = Math.abs(current)
      reason = current < 0 ? 'INSUFFICIENT_SHORT' : 'INSUFFICIENT_LONG'
      next = current > 0 ? current - tx.quantity : current + tx.quantity
    } else {
      continue
    }

    if (available !== null && tx.quantity - available > QTY_EPSILON) {
      return {
        transactionId: tx.id,
        symbol: tx.symbol,
        platformId: tx.platformId,
        tradeDate: tx.tradeDate,
        available: roundQty(available),
        requested: roundQty(tx.quantity),
        reason,
      }
    }
    held.set(key, next)
  }
  return null
}

/**
 * 某标的在某平台、某日期收盘后的可减仓数量（用于表单提示）。
 * 不传方向时保持原有语义，返回多头可卖数量；分红也用这个数做
 * 「除权日持股数」的默认值。传入空头平仓或终结方向时返回空头绝对数量。
 */
export function availableQuantity(
  transactions: readonly LotInput[],
  symbol: string,
  platformId: number,
  onDate?: string,
  type?: TransactionType,
): number {
  let qty = 0
  for (const tx of [...transactions].sort(compareTx)) {
    if (tx.symbol !== symbol || tx.platformId !== platformId) continue
    if (tx.type === 'DIVIDEND') continue
    if (onDate && tx.tradeDate > onDate) break
    if (tx.type === 'SPLIT') qty *= tx.quantity
    else if (tx.type === 'BUY' || tx.type === 'EQUITY_AWARD' || tx.type === 'BUY_TO_OPEN' || tx.type === 'BUY_TO_CLOSE') qty += tx.quantity
    else if (tx.type === 'SELL' || tx.type === 'SELL_TO_CLOSE' || tx.type === 'SELL_TO_OPEN') qty -= tx.quantity
    else if (tx.type === 'ASSIGN') qty += tx.quantity
    else if (tx.type === 'EXPIRE') qty += qty < 0 ? tx.quantity : -tx.quantity
    else if (tx.type === 'EXERCISE') qty -= tx.quantity
  }
  if (type === 'BUY_TO_CLOSE' || type === 'ASSIGN') {
    return roundQty(Math.max(0, -qty))
  }
  if (type === 'EXPIRE') return roundQty(Math.abs(qty))
  return roundQty(Math.max(0, qty))
}
