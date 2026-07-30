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
 * XIRR 衡量的是「我的钱赚了多少」，受入金时点影响；TWR 衡量剔除外部投入
 * 时点后的组合表现，由每日净值模块计算后传入这里一起返回。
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
  /** 现金余额 = 入金 − 出金 + 利息 − 费用 − 买入支出 + 卖出到手 + 分红到手。股权激励与拆合股不动现金。 */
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
  /** 是否能从已录流水完整重建现金；现金账户曾出现无来源的支出时为 false。 */
  tracked: boolean
  /** 各平台余额 */
  byPlatform: Map<number, number>
  /** 能从已录流水完整重建现金的平台。 */
  trackedPlatforms: Set<number>
}

export interface ComputeCashLedgerOptions {
  /** 融资账户以负现金表示负债，不据此推断缺少入金或期初余额。 */
  marginAccountPlatformIds?: ReadonlySet<number>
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
    trackedPlatforms: new Set(),
  }
}

/**
 * 重放全部流水得出现金余额。
 *
 * 买卖和分红同样会动现金，但它们记在 transactions 里，不重复记进 cash_flows。
 * 股权激励是实物形式的外部投入，只增加持仓和成本，不改变券商现金余额；
 * 拆股/合股只改变证券数量；期权到期或行权只核销持仓，两者都不产生现金事件。
 * 两张表各记各的事实，余额是它们的和，任何一边都不存这个结论。
 */
export function computeCashLedger(
  transactions: readonly LotInput[],
  cashFlows: readonly CashFlowInput[],
  options: ComputeCashLedgerOptions = {},
): CashLedger {
  const led = emptyLedger()
  // 不能用「有没有现金流水」来判断余额是否可靠：股权激励卖出后的所得是已知现金，
  // 即使从未入金也能继续跟踪；反过来，在 A 平台录过入金不能替 B 平台一笔无来源的
  // 买入背书。按平台、按日期重放已知现金；现金账户一旦被支出打到 0 以下，就说明
  // 还缺一笔入金或期初余额，之后的卖出不能把缺口“洗白”。融资账户允许负现金，
  // 负数代表欠券商的融资款，仍属于可追溯的净资产组成。
  type CashEvent = { platformId: number; date: string; delta: number; order: number }
  const events: CashEvent[] = []
  const knownPlatforms = new Set<number>()

  for (const [order, f] of cashFlows.entries()) {
    knownPlatforms.add(f.platformId)
    events.push({
      platformId: f.platformId,
      date: f.date,
      delta: CASH_SIGN[f.type] * f.amount,
      order,
    })
  }
  for (const tx of transactions) {
    knownPlatforms.add(tx.platformId)
    let delta = 0
    const multiplier = tx.multiplier ?? 1
    if (tx.type === 'BUY' || tx.type === 'BUY_TO_OPEN' || tx.type === 'BUY_TO_CLOSE') {
      delta = -(tx.quantity * tx.price * multiplier + tx.fee)
    } else if (tx.type === 'SELL' || tx.type === 'SELL_TO_CLOSE' || tx.type === 'SELL_TO_OPEN') {
      delta = tx.quantity * tx.price * multiplier - tx.fee
    }
    else if (tx.type === 'DIVIDEND') delta = tx.quantity * tx.price - tx.fee
    // 归属是实物投入，不是现金事件，但它本身足以说明一个空账户的现金为 0。
    if (delta !== 0) {
      events.push({ platformId: tx.platformId, date: tx.tradeDate, delta, order: tx.id })
    }
  }

  events.sort((a, b) => {
    if (a.date !== b.date) return a.date < b.date ? -1 : 1
    // 日级数据不知道盘中先后。同一天先计入已知进账，避免“当天入金后买入”被误判。
    if ((a.delta >= 0) !== (b.delta >= 0)) return a.delta >= 0 ? -1 : 1
    return a.order - b.order
  })

  const replayBalance = new Map<number, number>()
  const untrackedPlatforms = new Set<number>()
  const marginAccounts = options.marginAccountPlatformIds ?? new Set<number>()
  for (const event of events) {
    const next = (replayBalance.get(event.platformId) ?? 0) + event.delta
    replayBalance.set(event.platformId, next)
    if (next < -0.005 && !marginAccounts.has(event.platformId)) {
      untrackedPlatforms.add(event.platformId)
    }
  }
  const platforms = knownPlatforms
  for (const platformId of platforms) {
    if (!untrackedPlatforms.has(platformId)) led.trackedPlatforms.add(platformId)
  }
  led.tracked = platforms.size > 0 && untrackedPlatforms.size === 0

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
    const multiplier = tx.multiplier ?? 1
    if (tx.type === 'BUY' || tx.type === 'BUY_TO_OPEN' || tx.type === 'BUY_TO_CLOSE') {
      const cost = tx.quantity * tx.price * multiplier + tx.fee
      led.buyCost += cost
      bump(tx.platformId, -cost)
    } else if (tx.type === 'SELL' || tx.type === 'SELL_TO_CLOSE' || tx.type === 'SELL_TO_OPEN') {
      const proceeds = tx.quantity * tx.price * multiplier - tx.fee
      led.sellProceeds += proceeds
      bump(tx.platformId, proceeds)
    } else if (tx.type === 'DIVIDEND') {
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
  /** 现金或行情缺失，期末资产不完整，继续计算会产生误导 */
  | 'INCOMPLETE_ASSETS'
  /** 方程无解或不收敛 */
  | 'NO_SOLUTION'

export interface ReturnsResult {
  /** 年化资金回报率，0.2 表示 20%；算不出时为 null */
  xirr: number | null
  /** xirr 为 null 时说明原因，供前端解释而不是干显示「—」 */
  xirrUnavailable: XirrUnavailable | null
  /** 简单收益率 =（期末总资产 − 总投入）/ 总投入，不考虑时间，用作对照 */
  simpleReturn: number | null
  /** 现金净入金 = 入金 − 出金（保留原有 API 语义） */
  netContribution: number
  /** 股权激励投入 = 到账股数 × 归属日每股公允价值 */
  equityAwardContribution: number
  /** 总投入 = 现金净入金 + 股权激励投入 */
  totalContribution: number
  /** 期末总资产 = 持仓市值 + 现金余额 */
  endingValue: number
  /** 累计净收益 = 期末总资产 − 总投入；期末资产不完整时为 null */
  netGain: number | null
  /** 参与计算的外部现金流笔数（不含期末价值那一笔） */
  flowCount: number
  /** 第一笔现金投入或股权激励归属日期，用作统计区间的起点 */
  firstFlowDate: string | null
  /** 期末估值日 */
  asOf: string
  /** 日频时间加权收益率，剔除入金、出金与股权激励的时点影响。 */
  twr: number | null
  /** TWR 为 null 时的原因；重建尚未完成与数据本身不完整需要区别展示。 */
  twrUnavailable: string | null
}

export interface ComputeReturnsInput {
  cashFlows: readonly CashFlowInput[]
  /** 已归属股权激励；按归属日公允价值作为实物形式的外部投入。 */
  equityAwards?: readonly LotInput[]
  /** 期末总资产 = 持仓市值 + 现金余额 */
  endingValue: number
  /** 现金和持仓市值是否完整；false 时不输出看似精确的收益数字。默认 true。 */
  endingValueReliable?: boolean
  asOf: string
  /** 由可靠的每日净值序列计算；没有足够快照时保持 null。 */
  twr?: number | null
  twrUnavailable?: string | null
}

/**
 * 把入出金整理成 XIRR 的现金流序列并求解。
 *
 * 入金、出金和股权激励归属进入方程：前两者是现金形式，后者是实物形式的外部投入。
 * 利息、账户费、买卖、分红都发生在账户**内部**——它们不是新投入的本金，
 * 而是回报本身的一部分，已经体现在期末总资产里了。把它们也当现金流会重复计算。
 */
export function computeReturns(input: ComputeReturnsInput): ReturnsResult {
  const {
    cashFlows,
    equityAwards = [],
    endingValue,
    endingValueReliable = true,
    asOf,
    twr = null,
    twrUnavailable = null,
  } = input
  const external = cashFlows.filter((f) => f.type === 'DEPOSIT' || f.type === 'WITHDRAW')
  const awards = equityAwards.filter((t) => t.type === 'EQUITY_AWARD')

  const deposit = external
    .filter((f) => f.type === 'DEPOSIT')
    .reduce((s, f) => s + f.amount, 0)
  const withdraw = external
    .filter((f) => f.type === 'WITHDRAW')
    .reduce((s, f) => s + f.amount, 0)
  const awardContribution = awards.reduce((s, t) => s + t.quantity * t.price, 0)
  const netContribution = roundMoney(deposit - withdraw)
  const equityAwardContribution = roundMoney(awardContribution)
  const totalContribution = roundMoney(netContribution + equityAwardContribution)
  const externalDates = [
    ...external.map((f) => f.date),
    ...awards.map((t) => t.tradeDate),
  ]
  const firstFlowDate = externalDates.length
    ? externalDates.reduce((min, date) => (date < min ? date : min), externalDates[0])
    : null

  const base: ReturnsResult = {
    xirr: null,
    xirrUnavailable: external.length === 0 && awards.length === 0
      ? 'NO_FLOWS'
      : endingValueReliable
        ? 'NO_SOLUTION'
        : 'INCOMPLETE_ASSETS',
    simpleReturn:
      endingValueReliable && totalContribution > 0
        ? safeDiv(endingValue - totalContribution, totalContribution)
        : null,
    netContribution,
    equityAwardContribution,
    totalContribution,
    endingValue: roundMoney(endingValue),
    netGain: endingValueReliable ? roundMoney(endingValue - totalContribution) : null,
    flowCount: external.length + awards.length,
    firstFlowDate,
    asOf,
    twr,
    twrUnavailable,
  }

  if (external.length === 0 && awards.length === 0) return base
  if (!endingValueReliable) return base

  const flows: XirrFlow[] = external.map((f) => ({
    date: f.date,
    // 入金对投资者是「钱出去了」，所以取负；出金是钱回到手里，取正
    amount: f.type === 'DEPOSIT' ? -f.amount : f.amount,
  }))
  for (const award of awards) {
    flows.push({ date: award.tradeDate, amount: -(award.quantity * award.price) })
  }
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
