import type { LotInput } from './positions.js'
import type { CashFlowInput } from './returns.js'
import type { DailySnapshot } from '../repo/daily-snapshots.js'
import { daysBetween } from '../util/date.js'
import { QTY_EPSILON, safeDiv } from '../util/num.js'

export type TwrUnavailable =
  | 'NOT_ENOUGH_SNAPSHOTS'
  | 'INCOMPLETE_SNAPSHOTS'
  | 'MISSING_FLOW_BOUNDARY'
  | 'NON_POSITIVE_BASE'
  | 'PENDING_REBUILD'

export interface TwrResult {
  value: number | null
  unavailable: TwrUnavailable | null
}

export interface ComputeTwrOptions {
  /**
   * 成立以来收益需要把首个快照日也作为一个收益期：账户从 0 开始，
   * 当日期初的外部投入是分母，首日收盘净值是分子。普通区间收益已有
   * 区间前估值作基点，不应重复计算该基点自身的收益。
   */
  includeOpeningPeriod?: boolean
}

export interface ExternalFlow {
  date: string
  amount: number
  /** 同日外部流净额为零时，仍保留发生过资金进出的事实。 */
  hasActivity?: boolean
}

function sortedFlows(flows: readonly ExternalFlow[]): ExternalFlow[] {
  return [...flows].sort((a, b) => a.date.localeCompare(b.date))
}

interface IntervalFlow {
  amount: number
  hasExternalFlow: boolean
}

/** 依次消费两个估值点之间的外部资金流，并保留净额抵消前是否发生过流水。 */
function intervalFlowReader(flows: readonly ExternalFlow[]): (
  previousDate: string,
  currentDate: string,
) => IntervalFlow {
  const ordered = sortedFlows(flows)
  let index = 0
  return (previousDate, currentDate) => {
    while (index < ordered.length && ordered[index].date <= previousDate) index += 1
    let amount = 0
    let hasExternalFlow = false
    while (index < ordered.length && ordered[index].date <= currentDate) {
      amount += ordered[index].amount
      if (ordered[index].amount !== 0 || ordered[index].hasActivity) hasExternalFlow = true
      index += 1
    }
    return { amount, hasExternalFlow }
  }
}

/**
 * TWR 只剔除账户外部投入：入金与股权激励为正投入，出金为负投入。
 * 买卖、分红、利息和账户费用都发生在账户内部，是投资结果的一部分。
 */
export function externalFlows(
  cashFlows: readonly CashFlowInput[],
  transactions: readonly LotInput[],
): ExternalFlow[] {
  const byDate = new Map<string, { amount: number; count: number }>()
  const bump = (date: string, amount: number) => {
    const current = byDate.get(date) ?? { amount: 0, count: 0 }
    byDate.set(date, { amount: current.amount + amount, count: current.count + 1 })
  }
  for (const flow of cashFlows) {
    if (flow.type === 'DEPOSIT') bump(flow.date, flow.amount)
    else if (flow.type === 'WITHDRAW') bump(flow.date, -flow.amount)
  }
  for (const tx of transactions) {
    if (tx.type === 'EQUITY_AWARD') bump(tx.tradeDate, tx.quantity * tx.price)
  }
  return [...byDate.entries()]
    .map(([date, flow]) => flow.amount === 0 && flow.count > 0
      ? { date, amount: 0, hasActivity: true }
      : { date, amount: flow.amount })
    .sort((a, b) => a.date.localeCompare(b.date))
}

/**
 * 日频 Modified Dietz 链接法。日级流水没有时分秒，统一假设外部资金在当日
 * 期初进入账户：r = V_end / (V_prev + externalFlow) - 1。
 */
export function computeTwr(
  snapshots: readonly DailySnapshot[],
  flows: readonly ExternalFlow[],
  options: ComputeTwrOptions = {},
): TwrResult {
  const points = [...snapshots].sort((a, b) => a.date.localeCompare(b.date))
  const minimumPoints = options.includeOpeningPeriod ? 1 : 2
  if (points.length < minimumPoints) {
    return { value: null, unavailable: 'NOT_ENOUGH_SNAPSHOTS' }
  }
  if (points.some((point) => !point.cashTracked || point.hasMissingPrice)) {
    return { value: null, unavailable: 'INCOMPLETE_SNAPSHOTS' }
  }

  const readIntervalFlow = intervalFlowReader(flows)
  let linked = 1
  if (options.includeOpeningPeriod) {
    const openingDate = points[0].date
    if (flows.some((flow) =>
      (flow.amount !== 0 || flow.hasActivity) && flow.date < openingDate,
    )) {
      return { value: null, unavailable: 'MISSING_FLOW_BOUNDARY' }
    }
    const openingFlow = flows.reduce(
      (amount, flow) => flow.date === openingDate ? amount + flow.amount : amount,
      0,
    )
    if (openingFlow <= QTY_EPSILON) {
      return { value: null, unavailable: 'NON_POSITIVE_BASE' }
    }
    linked *= points[0].totalAssets / openingFlow
  }
  for (let index = 1; index < points.length; index += 1) {
    const previous = points[index - 1]
    const current = points[index]
    const flow = readIntervalFlow(previous.date, current.date)
    // 跨多日时若中间发生外部投入，仅凭区间两端净值无法知道资金进入前后的
    // 投资表现。把所有流水都放在区间期初会制造看似精确、实际错误的 TWR。
    if (daysBetween(previous.date, current.date) > 1 && flow.hasExternalFlow) {
      return { value: null, unavailable: 'MISSING_FLOW_BOUNDARY' }
    }
    const base = previous.totalAssets + flow.amount
    if (base <= QTY_EPSILON) {
      return { value: null, unavailable: 'NON_POSITIVE_BASE' }
    }
    linked *= current.totalAssets / base
  }

  const value = linked - 1
  return Number.isFinite(value)
    ? { value, unavailable: null }
    : { value: null, unavailable: 'NON_POSITIVE_BASE' }
}

export type RangeKey = 'today' | 'week' | 'month' | 'year' | 'all'

export interface RangeReturns {
  today: number | null
  week: number | null
  month: number | null
  year: number | null
  all: number | null
}

function utcDate(date: string): Date {
  return new Date(`${date}T00:00:00Z`)
}

function toIso(date: Date): string {
  return date.toISOString().slice(0, 10)
}

function rangeStart(key: RangeKey, asOf: string): string | null {
  const date = utcDate(asOf)
  if (key === 'all') return null
  if (key === 'today') return asOf
  if (key === 'week') {
    const day = date.getUTCDay()
    date.setUTCDate(date.getUTCDate() - (day === 0 ? 6 : day - 1))
  } else if (key === 'month') {
    date.setUTCDate(1)
  } else {
    date.setUTCMonth(0, 1)
  }
  return toIso(date)
}

/**
 * 区间收益使用区间开始前最后一个快照作为基点；若没有，就使用区间内第一点。
 * 这样本周第一天的收益仍能与上周最后一个估值点衔接。
 */
export function computeRangeReturns(
  snapshots: readonly DailySnapshot[],
  flows: readonly ExternalFlow[],
  asOf: string,
): RangeReturns {
  const allPoints = [...snapshots].sort((a, b) => a.date.localeCompare(b.date))
  const calculate = (key: RangeKey): number | null => {
    const start = rangeStart(key, asOf)
    const inRange = start === null
      ? allPoints
      : allPoints.filter((point) => point.date >= start)
    let selected = inRange
    if (start !== null) {
      const prior = allPoints.filter((point) => point.date < start).at(-1)
      if (prior) selected = [prior, ...inRange]
    }
    return computeTwr(selected, flows).value
  }
  return {
    today: calculate('today'),
    week: calculate('week'),
    month: calculate('month'),
    year: calculate('year'),
    all: computeTwr(allPoints, flows, { includeOpeningPeriod: true }).value,
  }
}

export interface NormalizedPoint {
  date: string
  value: number
}

/** 只使用最后一个不完整点之后的连续可靠区段，早期缺口不应永久压掉后续曲线。 */
export function reliableSnapshotSuffix(
  snapshots: readonly DailySnapshot[],
): DailySnapshot[] {
  const points = [...snapshots].sort((a, b) => a.date.localeCompare(b.date))
  let start = 0
  for (let index = 0; index < points.length; index += 1) {
    if (!points[index].cashTracked || points[index].hasMissingPrice) start = index + 1
  }
  return points.slice(start)
}

/** 价格曲线按首个正价格归一到 100；只输出有限值。 */
export function normalizePrices(
  points: readonly { date: string; close: number }[],
): NormalizedPoint[] {
  const sorted = [...points].sort((a, b) => a.date.localeCompare(b.date))
  const base = sorted.find((point) => point.close > QTY_EPSILON)?.close
  if (base === undefined) return []
  return sorted.flatMap((point) => {
    const value = safeDiv(point.close * 100, base)
    return value === null ? [] : [{ date: point.date, value }]
  })
}

/** 组合曲线用逐日 TWR 链接，入金不会被画成投资收益。 */
export function normalizePortfolio(
  snapshots: readonly DailySnapshot[],
  flows: readonly ExternalFlow[],
): NormalizedPoint[] {
  const points = reliableSnapshotSuffix(snapshots)
  if (points.length === 0) return []
  const readIntervalFlow = intervalFlowReader(flows)
  const output: NormalizedPoint[] = [{ date: points[0].date, value: 100 }]
  let value = 100
  for (let index = 1; index < points.length; index += 1) {
    const previous = points[index - 1]
    const current = points[index]
    const flow = readIntervalFlow(previous.date, current.date)
    if (daysBetween(previous.date, current.date) > 1 && flow.hasExternalFlow) return []
    const base = previous.totalAssets + flow.amount
    if (base <= QTY_EPSILON) return []
    value *= current.totalAssets / base
    if (!Number.isFinite(value)) return []
    output.push({ date: current.date, value })
  }
  return output
}
