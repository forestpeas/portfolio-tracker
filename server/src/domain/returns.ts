import type { LotInput } from './positions.js'
import type { CashFlowType } from './types.js'
import { daysBetween } from '../util/date.js'
import { roundMoney, safeDiv } from '../util/num.js'

/**
 * 现金流水与真实收益率。
 *
 * 这个模块回答两个问题：
 *   1. 账户里还有多少现金？——由入出金和买卖流水重放得出，不落库
 *   2. 我的钱到底赚了多少？——XIRR（资金加权年化收益率）
 *
 * 为什么需要 XIRR：`盈亏 / 成本` 完全不看时间。年初投 10 万赚 1 万，
 * 和年底投 10 万赚 1 万，简单收益率都是 10%，但前者年化 10%、后者年化接近 120%。
 * XIRR 把每笔钱「在账户里待了多久」算进去，才是真实的资金回报率。
 *
 * XIRR 衡量的是「我的钱赚了多少」，受入金时点影响；它不衡量选股能力——
 * 那需要 TWR（时间加权收益率），而 TWR 需要每日净值序列，见 ROADMAP 条目 #6。
 */

/** 计算现金所需的最小流水信息 */
export interface CashFlowInput {
  platformId: number
  type: CashFlowType
  amount: number
  date: string
}

/** 每种现金流对余额的方向：+1 进账，−1 出账 */
const CASH_SIGN: Record<CashFlowType, 1 | -1> = {
  DEPOSIT: 1,
  WITHDRAW: -1,
  INTEREST: 1,
  FEE: -1,
}

export interface CashLedger {
  /** 现金余额 = 入金 − 出金 + 利息 − 费用 − 买入支出 + 卖出到手 + 分红到手 */
  balance: number
  deposit: number
  withdraw: number
  interest: number
  fee: number
  /** 买入支出合计（含买入费用） */
  buyCost: number
  /** 卖出到手合计（已扣卖出费用） */
  sellProceeds: number
  /** 分红到手合计（已扣预扣税） */
  dividend: number
  /** 净入金 = 入金 − 出金 */
  netContribution: number
  /** 是否录过现金流水。没录过时余额只是「买卖净额」，不是真实余额 */
  tracked: boolean
  /** 各平台余额 */
  byPlatform: Map<number, number>
}

function emptyLedger(): CashLedger {
  return {
    balance: 0,
    deposit: 0,
    withdraw: 0,
    interest: 0,
    fee: 0,
    buyCost: 0,
    sellProceeds: 0,
    dividend: 0,
    netContribution: 0,
    tracked: false,
    byPlatform: new Map(),
  }
}

/**
 * 重放全部流水得出现金余额。
 *
 * 买卖和分红同样会动现金，但它们记在 transactions 里，不重复记进 cash_flows——
 * 两张表各记各的事实，余额是它们的和，任何一边都不存这个结论。
 */
export function computeCashLedger(
  transactions: readonly LotInput[],
  cashFlows: readonly CashFlowInput[],
): CashLedger {
  const led = emptyLedger()
  led.tracked = cashFlows.length > 0

  const bump = (platformId: number, delta: number) => {
    led.byPlatform.set(platformId, (led.byPlatform.get(platformId) ?? 0) + delta)
  }

  for (const f of cashFlows) {
    const delta = CASH_SIGN[f.type] * f.amount
    if (f.type === 'DEPOSIT') led.deposit += f.amount
    else if (f.type === 'WITHDRAW') led.withdraw += f.amount
    else if (f.type === 'INTEREST') led.interest += f.amount
    else led.fee += f.amount
    bump(f.platformId, delta)
  }

  for (const tx of transactions) {
    if (tx.type === 'BUY') {
      const cost = tx.quantity * tx.price + tx.fee
      led.buyCost += cost
      bump(tx.platformId, -cost)
    } else if (tx.type === 'SELL') {
      const proceeds = tx.quantity * tx.price - tx.fee
      led.sellProceeds += proceeds
      bump(tx.platformId, proceeds)
    } else {
      const net = tx.quantity * tx.price - tx.fee
      led.dividend += net
      bump(tx.platformId, net)
    }
  }

  led.balance = roundMoney(
    led.deposit - led.withdraw + led.interest - led.fee - led.buyCost + led.sellProceeds + led.dividend,
  )
  led.netContribution = roundMoney(led.deposit - led.withdraw)
  led.deposit = roundMoney(led.deposit)
  led.withdraw = roundMoney(led.withdraw)
  led.interest = roundMoney(led.interest)
  led.fee = roundMoney(led.fee)
  led.buyCost = roundMoney(led.buyCost)
  led.sellProceeds = roundMoney(led.sellProceeds)
  led.dividend = roundMoney(led.dividend)
  for (const [id, v] of led.byPlatform) led.byPlatform.set(id, roundMoney(v))

  return led
}

// ---------------------------------------------------------------------------
// XIRR
// ---------------------------------------------------------------------------

/** 站在投资者视角的一笔现金流：+ 是钱回到自己手里，− 是钱投出去 */
export interface XirrFlow {
  date: string
  amount: number
}

interface PreparedFlow {
  /** 距第一笔现金流的年数 */
  years: number
  amount: number
}

const DAYS_PER_YEAR = 365

/**
 * 利率下界。r = −1 时 (1+r)^(−t) 除零，比 −1 更小则底数为负、分数次幂无定义，
 * 所以整个求解都限制在 (−1, +∞) 上，并留出一点余量避免浮点碰到边界。
 */
const MIN_RATE = -0.9999999

function prepare(flows: readonly XirrFlow[]): PreparedFlow[] {
  let t0 = flows[0].date
  for (const f of flows) if (f.date < t0) t0 = f.date
  return flows.map((f) => ({
    years: daysBetween(t0, f.date) / DAYS_PER_YEAR,
    amount: f.amount,
  }))
}

/** 净现值。求 XIRR 就是求让它等于 0 的贴现率。 */
function npv(rate: number, flows: readonly PreparedFlow[]): number {
  const base = 1 + rate
  let sum = 0
  for (const f of flows) sum += f.amount * Math.pow(base, -f.years)
  return sum
}

/** dNPV/dr，牛顿迭代要用 */
function dnpv(rate: number, flows: readonly PreparedFlow[]): number {
  const base = 1 + rate
  let sum = 0
  for (const f of flows) sum += -f.years * f.amount * Math.pow(base, -f.years - 1)
  return sum
}

/**
 * 牛顿迭代。收敛快，但对初值敏感，也可能迭代出定义域，
 * 所以每一步都要检查，出界就往回折半而不是直接放弃。
 */
function newton(flows: readonly PreparedFlow[], guess: number): number | null {
  let r = guess
  for (let i = 0; i < 80; i++) {
    const f = npv(r, flows)
    const d = dnpv(r, flows)
    if (!Number.isFinite(f) || !Number.isFinite(d)) return null
    // 导数接近 0：切线几乎水平，下一步会飞到天边，交给二分
    if (Math.abs(d) < 1e-12) return null
    let next = r - f / d
    if (!Number.isFinite(next)) return null
    if (next <= MIN_RATE) next = (r + MIN_RATE) / 2
    if (Math.abs(next - r) < 1e-12) return next
    r = next
  }
  return null
}

/**
 * 二分法兜底。牛顿不收敛时用，慢但只要区间内变号就一定能找到根。
 *
 * 网格在负区间加密：亏损场景的根常常挤在 −1 附近，
 * 均匀网格会整段跨过去，看起来「无解」。
 */
function rateGrid(): number[] {
  const grid = [MIN_RATE, -0.9999, -0.999, -0.99, -0.95]
  for (let i = -18; i <= 20; i++) grid.push(i / 20)
  grid.push(1.5, 2, 3, 5, 10, 20, 50, 100, 1000, 10000)
  return grid
}

const GRID = rateGrid()

function bisect(flows: readonly PreparedFlow[]): number | null {
  let prevRate: number | null = null
  let prevValue = 0

  for (const rate of GRID) {
    const value = npv(rate, flows)
    if (!Number.isFinite(value)) continue
    if (value === 0) return rate

    if (prevRate !== null && value < 0 !== prevValue < 0) {
      let lo = prevRate
      let hi = rate
      let loNeg = prevValue < 0
      for (let i = 0; i < 200 && hi - lo > 1e-13; i++) {
        const mid = (lo + hi) / 2
        const v = npv(mid, flows)
        if (!Number.isFinite(v)) break
        if (v === 0) return mid
        if (v < 0 === loNeg) {
          lo = mid
          loNeg = v < 0
        } else {
          hi = mid
        }
      }
      return (lo + hi) / 2
    }

    prevRate = rate
    prevValue = value
  }
  return null
}

/**
 * 现金流内部收益率（年化）。算不出来时返回 null，绝不返回 NaN/Infinity。
 *
 * 需要现金流有正有负——全是投入（钱没回来过）或全是收回（没投过钱）时
 * NPV 恒不为零，方程无解。存在多个根时（现金流反复变号）返回牛顿从 0.1
 * 出发找到的那个，这是行业惯例，也是 Excel XIRR 的行为。
 */
export function xirr(flows: readonly XirrFlow[]): number | null {
  const material = flows.filter((f) => Number.isFinite(f.amount) && f.amount !== 0)
  if (material.length < 2) return null
  if (!material.some((f) => f.amount > 0) || !material.some((f) => f.amount < 0)) return null

  const prepared = prepare(material)
  // 全部发生在同一天：贴现因子恒为 1，NPV 与利率无关，年化无从谈起
  if (prepared.every((f) => f.years === prepared[0].years)) return null

  const scale = material.reduce((m, f) => Math.max(m, Math.abs(f.amount)), 0)
  const tolerance = Math.max(1e-6, scale * 1e-9)

  for (const guess of [0.1, 0, 0.5, -0.5, 1, -0.9]) {
    const r = newton(prepared, guess)
    if (r === null || r <= MIN_RATE) continue
    const residual = npv(r, prepared)
    if (Number.isFinite(residual) && Math.abs(residual) <= tolerance) return r
  }

  // 二分只在变号区间内收敛，返回的一定是真根，不需要再验残差
  return bisect(prepared)
}

export type XirrUnavailable =
  /** 一笔入金/出金都没录，无从判断资金何时进场 */
  | 'NO_FLOWS'
  /** 所有现金流都在同一天，没有时间跨度 */
  | 'NO_TIME_SPAN'
  /** 方程无解或不收敛 */
  | 'NO_SOLUTION'

export interface ReturnsResult {
  /** 年化资金回报率，0.2 表示 20%；算不出时为 null */
  xirr: number | null
  /** xirr 为 null 时说明原因，供前端解释而不是干显示「—」 */
  xirrUnavailable: XirrUnavailable | null
  /** 简单收益率 =（期末总资产 − 净入金）/ 净入金，不考虑时间，用作对照 */
  simpleReturn: number | null
  /** 净入金 = 入金 − 出金 */
  netContribution: number
  /** 期末总资产 = 持仓市值 + 现金余额 */
  endingValue: number
  /** 累计净收益 = 期末总资产 − 净入金 */
  netGain: number
  /** 参与计算的外部现金流笔数（不含期末价值那一笔） */
  flowCount: number
  /** 第一笔入金日期，用作统计区间的起点 */
  firstFlowDate: string | null
  /** 期末估值日 */
  asOf: string
  /**
   * TWR（时间加权收益率）暂缺：需要每日净值序列，依赖 ROADMAP 条目 #6。
   * 字段先占位，前端据此说明「为什么这里是空的」，而不是假装没这回事。
   */
  twr: null
}

export interface ComputeReturnsInput {
  cashFlows: readonly CashFlowInput[]
  /** 期末总资产 = 持仓市值 + 现金余额 */
  endingValue: number
  asOf: string
}

/**
 * 把入出金整理成 XIRR 的现金流序列并求解。
 *
 * 只有入金和出金进入方程：它们是「外部现金流」，是投资者真正投进去和拿回来的钱。
 * 利息、账户费、买卖、分红都发生在账户**内部**——它们不是新投入的本金，
 * 而是回报本身的一部分，已经体现在期末总资产里了。把它们也当现金流会重复计算。
 */
export function computeReturns(input: ComputeReturnsInput): ReturnsResult {
  const { cashFlows, endingValue, asOf } = input
  const external = cashFlows.filter((f) => f.type === 'DEPOSIT' || f.type === 'WITHDRAW')

  const deposit = external
    .filter((f) => f.type === 'DEPOSIT')
    .reduce((s, f) => s + f.amount, 0)
  const withdraw = external
    .filter((f) => f.type === 'WITHDRAW')
    .reduce((s, f) => s + f.amount, 0)
  const netContribution = roundMoney(deposit - withdraw)
  const firstFlowDate = external.length
    ? external.reduce((min, f) => (f.date < min ? f.date : min), external[0].date)
    : null

  const base: ReturnsResult = {
    xirr: null,
    xirrUnavailable: 'NO_FLOWS',
    simpleReturn: netContribution > 0 ? safeDiv(endingValue - netContribution, netContribution) : null,
    netContribution,
    endingValue: roundMoney(endingValue),
    netGain: roundMoney(endingValue - netContribution),
    flowCount: external.length,
    firstFlowDate,
    asOf,
    twr: null,
  }

  if (external.length === 0) return base

  const flows: XirrFlow[] = external.map((f) => ({
    date: f.date,
    // 入金对投资者是「钱出去了」，所以取负；出金是钱回到手里，取正
    amount: f.type === 'DEPOSIT' ? -f.amount : f.amount,
  }))
  flows.push({ date: asOf, amount: endingValue })

  // 亏光：投出去的钱一分没回来，期末也归零。方程此时恒不为零求不出根，
  // 但极限意义上的答案是明确的 —— 本金全灭就是 −100%。
  const positives = flows.reduce((s, f) => s + Math.max(0, f.amount), 0)
  const negatives = flows.reduce((s, f) => s + Math.min(0, f.amount), 0)
  if (positives === 0 && negatives < 0) {
    return { ...base, xirr: -1, xirrUnavailable: null }
  }

  const rate = xirr(flows)
  if (rate !== null) return { ...base, xirr: rate, xirrUnavailable: null }

  const sameDay = flows.every((f) => f.date === flows[0].date)
  return { ...base, xirrUnavailable: sameDay ? 'NO_TIME_SPAN' : 'NO_SOLUTION' }
}
