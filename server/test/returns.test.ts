import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  computeCashLedger,
  computeReturns,
  xirr,
  type CashFlowInput,
  type XirrFlow,
} from '../src/domain/returns.ts'
import type { LotInput } from '../src/domain/positions.ts'
import { buildLots } from '../src/domain/positions.ts'
import { aggregate } from '../src/domain/aggregate.ts'
import type { Quote } from '../src/domain/types.ts'

let nextId = 1
function tx(p: Partial<LotInput> & Pick<LotInput, 'type' | 'quantity' | 'price'>): LotInput {
  return {
    id: p.id ?? nextId++,
    platformId: p.platformId ?? 1,
    symbol: p.symbol ?? 'AAPL',
    tradeDate: p.tradeDate ?? '2026-01-01',
    fee: p.fee ?? 0,
    ...p,
  } as LotInput
}

function cash(p: Partial<CashFlowInput> & Pick<CashFlowInput, 'type' | 'amount'>): CashFlowInput {
  return {
    platformId: p.platformId ?? 1,
    date: p.date ?? '2026-01-01',
    ...p,
  }
}

function close(actual: number | null, expected: number, tolerance = 0.005, msg?: string) {
  assert.ok(actual !== null, msg ?? `expected ${expected}, got null`)
  assert.ok(
    Math.abs(actual - expected) < tolerance,
    msg ?? `expected ${expected}, got ${actual}`,
  )
}

const OPTION_META = {
  symbol: 'AAPL  260116C00150000',
  assetClass: 'OPTION' as const,
  multiplier: 100,
  underlyingSymbol: 'AAPL',
  expiry: '2026-01-16',
  strike: 150,
  optionRight: 'CALL' as const,
}

// 固定 asOf。跟 positions.test.ts 同一个理由：不固定的话「距今多少年」会随真实
// 日期漂移，XIRR 每天都不一样，测试会在某天突然变红。
const AS_OF = '2026-07-26'

// ---------------------------------------------------------------------------
// 现金余额
// ---------------------------------------------------------------------------

test('现金余额 = 入金 − 出金 + 利息 − 费用 − 买入 + 卖出 + 分红', () => {
  const led = computeCashLedger(
    [
      tx({ type: 'BUY', quantity: 10, price: 100, fee: 1, tradeDate: '2026-02-01' }),
      tx({ type: 'SELL', quantity: 4, price: 150, fee: 2, tradeDate: '2026-03-01' }),
      tx({ type: 'DIVIDEND', quantity: 6, price: 1, fee: 1.8, tradeDate: '2026-04-01' }),
    ],
    [
      cash({ type: 'DEPOSIT', amount: 5000, date: '2026-01-01' }),
      cash({ type: 'WITHDRAW', amount: 500, date: '2026-05-01' }),
      cash({ type: 'INTEREST', amount: 12.34, date: '2026-06-01' }),
      cash({ type: 'FEE', amount: 3, date: '2026-06-30' }),
    ],
  )

  const buyCost = 10 * 100 + 1 // 1001
  const sellProceeds = 4 * 150 - 2 // 598
  const dividend = 6 * 1 - 1.8 // 4.2
  close(led.balance, 5000 - 500 + 12.34 - 3 - buyCost + sellProceeds + dividend) // 4110.54
  close(led.netContribution, 4500)
  close(led.buyCost, buyCost)
  close(led.sellProceeds, sellProceeds)
  close(led.dividend, dividend)
  assert.equal(led.tracked, true)
})

test('期权买卖现金按合约乘数计算，费用不乘合约乘数', () => {
  const led = computeCashLedger(
    [
      tx({ ...OPTION_META, type: 'BUY', quantity: 1, price: 5, fee: 0.65, tradeDate: '2026-01-02' }),
      tx({ ...OPTION_META, type: 'SELL', quantity: 1, price: 8, fee: 0.65, tradeDate: '2026-01-03' }),
    ],
    [cash({ type: 'DEPOSIT', amount: 500.65, date: '2026-01-01' })],
  )

  close(led.buyCost, 500.65)
  close(led.sellProceeds, 799.35)
  close(led.balance, 799.35)
  close(led.byPlatform.get(1) ?? null, 799.35)
  assert.equal(led.tracked, true)
})

test('期权到期与行权只核销持仓，不改变现金账本', () => {
  const buy = tx({
    ...OPTION_META,
    type: 'BUY',
    quantity: 1,
    price: 5,
    fee: 0.65,
    tradeDate: '2026-01-02',
  })
  const funding = [cash({ type: 'DEPOSIT', amount: 500.65, date: '2026-01-01' })]
  const baseline = computeCashLedger([buy], funding)

  for (const type of ['EXPIRE', 'EXERCISE'] as const) {
    const terminal = tx({
      ...OPTION_META,
      type,
      quantity: 1,
      price: 0,
      fee: 0,
      tradeDate: '2026-01-16',
    })
    const led = computeCashLedger([buy, terminal], funding)

    assert.equal(led.balance, baseline.balance)
    assert.equal(led.buyCost, baseline.buyCost)
    assert.equal(led.sellProceeds, baseline.sellProceeds)
    assert.equal(led.dividend, baseline.dividend)
    assert.equal(led.tracked, baseline.tracked)
    assert.equal(led.byPlatform.get(1), baseline.byPlatform.get(1))
  }
})

test('没录过现金流水时 tracked 为 false，余额只是买卖净额', () => {
  const led = computeCashLedger([tx({ type: 'BUY', quantity: 1, price: 100 })], [])
  assert.equal(led.tracked, false)
  close(led.balance, -100)
})

test('现金余额分平台统计', () => {
  const led = computeCashLedger(
    [tx({ type: 'BUY', quantity: 10, price: 100, platformId: 1, tradeDate: '2026-02-01' })],
    [
      cash({ type: 'DEPOSIT', amount: 3000, platformId: 1 }),
      cash({ type: 'DEPOSIT', amount: 2000, platformId: 2 }),
    ],
  )
  close(led.byPlatform.get(1) ?? null, 2000)
  close(led.byPlatform.get(2) ?? null, 2000)
  close(led.balance, 4000)
})

test('股权激励增加持仓成本但不改变现金余额', () => {
  const led = computeCashLedger(
    [tx({ type: 'EQUITY_AWARD', quantity: 10, price: 80, tradeDate: '2026-02-01' })],
    [cash({ type: 'DEPOSIT', amount: 500, date: '2026-01-01' })],
  )
  close(led.balance, 500)
  close(led.buyCost, 0)
  close(led.netContribution, 500)
})

test('拆股/合股不改变现金余额，也不产生买入或卖出金额', () => {
  const led = computeCashLedger(
    [
      tx({ type: 'BUY', quantity: 10, price: 100, tradeDate: '2026-02-01' }),
      tx({ type: 'SPLIT', quantity: 4, price: 0, tradeDate: '2026-03-01' }),
    ],
    [cash({ type: 'DEPOSIT', amount: 2000, date: '2026-01-01' })],
  )
  close(led.balance, 1000)
  close(led.buyCost, 1000)
  close(led.sellProceeds, 0)
  assert.equal(led.tracked, true)
})

test('只有股权激励、没有现金流水时，现金余额仍可确定为 0', () => {
  const led = computeCashLedger(
    [tx({ type: 'EQUITY_AWARD', quantity: 10, price: 80, tradeDate: '2026-02-01' })],
    [],
  )
  close(led.balance, 0)
  assert.equal(led.tracked, true)
})

test('股权激励卖出所得是已知现金，无入金流水也能可靠跟踪', () => {
  const transactions = [
    tx({ type: 'EQUITY_AWARD', quantity: 10, price: 100, tradeDate: '2025-07-26' }),
    tx({ type: 'SELL', quantity: 10, price: 120, tradeDate: AS_OF }),
  ]
  const led = computeCashLedger(transactions, [])

  assert.equal(led.tracked, true)
  close(led.balance, 1200)

  const result = aggregate({
    lots: buildLots(transactions),
    quotes: new Map(),
    platformNames: new Map([[1, '富途']]),
    instrumentNames: new Map(),
    cash: led,
  })
  close(result.summary.marketValue, 0)
  close(result.summary.totalAssets, 1200)

  const returns = computeReturns({
    cashFlows: [],
    equityAwards: transactions,
    endingValue: result.summary.totalAssets,
    endingValueReliable: result.summary.cashTracked,
    asOf: AS_OF,
  })
  close(returns.xirr, 0.2, 0.001)
  close(returns.simpleReturn, 0.2)
  close(returns.netGain, 200)
})

test('普通买入缺少资金来源时，期末资产不完整且不输出伪收益率', () => {
  const transactions = [
    tx({ type: 'EQUITY_AWARD', quantity: 10, price: 100, tradeDate: '2025-07-26' }),
    tx({ type: 'BUY', quantity: 10, price: 100, tradeDate: '2026-01-01' }),
  ]
  const led = computeCashLedger(transactions, [])
  assert.equal(led.tracked, false)

  const returns = computeReturns({
    cashFlows: [],
    equityAwards: transactions,
    endingValue: 2000,
    endingValueReliable: led.tracked,
    asOf: AS_OF,
  })
  assert.equal(returns.xirr, null)
  assert.equal(returns.simpleReturn, null)
  assert.equal(returns.netGain, null)
  assert.equal(returns.xirrUnavailable, 'INCOMPLETE_ASSETS')
})

test('融资账户允许负现金，并把融资款作为负债计入净资产', () => {
  const transactions = [
    tx({ type: 'BUY', quantity: 10, price: 100, platformId: 2 }),
  ]
  const led = computeCashLedger(transactions, [], {
    marginAccountPlatformIds: new Set([2]),
  })

  assert.equal(led.tracked, true)
  assert.deepEqual([...led.trackedPlatforms], [2])
  close(led.balance, -1000)

  const result = aggregate({
    lots: buildLots(transactions),
    quotes: new Map([['AAPL', quote('AAPL', 110)]]),
    platformNames: new Map([[2, '融资账户']]),
    instrumentNames: new Map(),
    cash: led,
  })

  close(result.summary.marketValue, 1100)
  close(result.summary.cashBalance, -1000)
  close(result.summary.totalAssets, 100)
  assert.equal(result.summary.cashTracked, true)
})

test('融资类型只作用于指定平台，不能掩盖现金账户的资金缺口', () => {
  const led = computeCashLedger(
    [
      tx({ type: 'BUY', quantity: 1, price: 100, platformId: 1 }),
      tx({ type: 'BUY', quantity: 1, price: 100, platformId: 2 }),
    ],
    [],
    { marginAccountPlatformIds: new Set([2]) },
  )

  assert.equal(led.tracked, false)
  assert.equal(led.trackedPlatforms.has(1), false)
  assert.equal(led.trackedPlatforms.has(2), true)
})


test('某个平台有入金不能掩盖另一个平台缺少资金来源', () => {
  const led = computeCashLedger(
    [tx({ type: 'BUY', quantity: 1, price: 100, platformId: 2 })],
    [cash({ type: 'DEPOSIT', amount: 100, platformId: 1 })],
  )
  assert.equal(led.tracked, false)
})

test('只有股权激励卖出所得不足以覆盖后续普通买入时，现金仍不可靠', () => {
  const led = computeCashLedger(
    [
      tx({ type: 'EQUITY_AWARD', quantity: 10, price: 100, tradeDate: '2025-07-26' }),
      tx({ type: 'SELL', quantity: 10, price: 120, tradeDate: '2026-01-01' }),
      tx({ type: 'BUY', quantity: 20, price: 100, tradeDate: '2026-02-01' }),
    ],
    [],
  )
  assert.equal(led.tracked, false)
})

test('明确卖出所得足以覆盖后续普通买入时，现金可继续跟踪', () => {
  const led = computeCashLedger(
    [
      tx({ type: 'EQUITY_AWARD', quantity: 10, price: 100, tradeDate: '2025-07-26' }),
      tx({ type: 'SELL', quantity: 10, price: 120, tradeDate: '2026-01-01' }),
      tx({ type: 'BUY', quantity: 5, price: 100, tradeDate: '2026-02-01' }),
    ],
    [],
  )
  assert.equal(led.tracked, true)
  close(led.balance, 700)
})

// ---------------------------------------------------------------------------
// XIRR：验收标准
// ---------------------------------------------------------------------------

test('一年前入金 10 万、如今总资产 12 万 → XIRR ≈ 20%', () => {
  const r = computeReturns({
    cashFlows: [cash({ type: 'DEPOSIT', amount: 100_000, date: '2025-07-26' })],
    endingValue: 120_000,
    asOf: AS_OF,
  })
  // 2025-07-26 → 2026-07-26 是 365 天，正好一年，年化就等于简单收益率
  close(r.xirr, 0.2, 0.001)
  close(r.simpleReturn, 0.2)
  assert.equal(r.xirrUnavailable, null)
  close(r.netContribution, 100_000)
  close(r.equityAwardContribution, 0)
  close(r.totalContribution, 100_000)
  close(r.netGain, 20_000)
})

test('股权激励归属价值作为非现金投入参与收益率', () => {
  const r = computeReturns({
    cashFlows: [],
    equityAwards: [
      tx({ type: 'EQUITY_AWARD', quantity: 100, price: 10, tradeDate: '2025-07-26' }),
    ],
    endingValue: 1200,
    asOf: AS_OF,
  })
  close(r.xirr, 0.2, 0.001)
  close(r.simpleReturn, 0.2)
  close(r.netContribution, 0)
  close(r.equityAwardContribution, 1000)
  close(r.totalContribution, 1000)
  assert.equal(r.flowCount, 1)
  assert.equal(r.firstFlowDate, '2025-07-26')
})

test('分两次入金：XIRR 高于简单收益率，且可手工验算', () => {
  // 年初 5 万（待满 1 年），年中 5 万（只待了半年），期末 11 万
  const r = computeReturns({
    cashFlows: [
      cash({ type: 'DEPOSIT', amount: 50_000, date: '2025-07-26' }),
      cash({ type: 'DEPOSIT', amount: 50_000, date: '2026-01-26' }),
    ],
    endingValue: 110_000,
    asOf: AS_OF,
  })

  close(r.simpleReturn, 0.1) // 简单口径：赚 1 万 / 投 10 万 = 10%
  assert.ok(r.xirr !== null)
  assert.ok(
    r.xirr! > r.simpleReturn!,
    `后一半资金只待了半年，年化必须高于简单收益率：xirr=${r.xirr} simple=${r.simpleReturn}`,
  )

  // 手工验算：贴现到第一笔现金流那天（2025-07-26），把解回代应当得到 0
  const days = (from: string, to: string) =>
    (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000
  const x = 1 + r.xirr!
  const npv =
    -50_000 +
    -50_000 * Math.pow(x, -days('2025-07-26', '2026-01-26') / 365) + // 184 天
    110_000 * Math.pow(x, -days('2025-07-26', AS_OF) / 365) // 365 天
  assert.ok(Math.abs(npv) < 0.01, `解回代 NPV 应为 0，实际 ${npv}`)

  // 约 13.5%：比 10% 高，因为后 5 万只干了半年活却也分到了同样的绝对收益
  close(r.xirr, 0.135, 0.01)
})

test('全部亏光 → XIRR = −100%', () => {
  const r = computeReturns({
    cashFlows: [cash({ type: 'DEPOSIT', amount: 100_000, date: '2025-07-26' })],
    endingValue: 0,
    asOf: AS_OF,
  })
  assert.equal(r.xirr, -1)
  assert.equal(r.xirrUnavailable, null)
  close(r.simpleReturn, -1)
})

test('几乎亏光（剩 1 块）→ XIRR 接近 −100% 且不为 NaN', () => {
  const r = computeReturns({
    cashFlows: [cash({ type: 'DEPOSIT', amount: 100_000, date: '2025-07-26' })],
    endingValue: 1,
    asOf: AS_OF,
  })
  assert.ok(r.xirr !== null)
  assert.ok(Number.isFinite(r.xirr!))
  assert.ok(r.xirr! < -0.99 && r.xirr! > -1, `期望接近 −100%，实际 ${r.xirr}`)
})

test('现金流全为正（只出金没入金）不崩溃，返回 null 并说明原因', () => {
  const r = computeReturns({
    cashFlows: [cash({ type: 'WITHDRAW', amount: 1000, date: '2026-01-01' })],
    endingValue: 5000,
    asOf: AS_OF,
  })
  assert.equal(r.xirr, null)
  assert.equal(r.xirrUnavailable, 'NO_SOLUTION')
})

test('一笔资金流水都没有时返回 NO_FLOWS，不是 NO_SOLUTION', () => {
  const r = computeReturns({ cashFlows: [], endingValue: 12_345, asOf: AS_OF })
  assert.equal(r.xirr, null)
  assert.equal(r.xirrUnavailable, 'NO_FLOWS')
  assert.equal(r.simpleReturn, null) // 没有净入金，分母为 0
  close(r.netContribution, 0)
})

test('全部现金流在同一天：没有时间跨度，返回 NO_TIME_SPAN', () => {
  const r = computeReturns({
    cashFlows: [cash({ type: 'DEPOSIT', amount: 10_000, date: AS_OF })],
    endingValue: 10_500,
    asOf: AS_OF,
  })
  assert.equal(r.xirr, null)
  assert.equal(r.xirrUnavailable, 'NO_TIME_SPAN')
})

test('利息和账户费用不进 XIRR 方程，只影响余额', () => {
  const base = [cash({ type: 'DEPOSIT', amount: 100_000, date: '2025-07-26' })]
  const a = computeReturns({ cashFlows: base, endingValue: 120_000, asOf: AS_OF })
  const b = computeReturns({
    cashFlows: [...base, cash({ type: 'INTEREST', amount: 800, date: '2026-01-01' })],
    endingValue: 120_000,
    asOf: AS_OF,
  })
  // 利息是账户内部产生的回报，不是新投入的本金，期末价值相同则收益率必须相同
  assert.equal(a.xirr, b.xirr)
  assert.equal(a.flowCount, b.flowCount)
})

// ---------------------------------------------------------------------------
// XIRR 求解器本身
// ---------------------------------------------------------------------------

test('XIRR 与 Excel 对齐：不规则现金流', () => {
  // Excel: XIRR({-10000, 2750, 4250, 3250, 2750}, {2024-01-01, 2024-03-01, 2024-10-30, 2025-02-15, 2025-04-01}) ≈ 0.3733625
  const flows: XirrFlow[] = [
    { date: '2024-01-01', amount: -10_000 },
    { date: '2024-03-01', amount: 2750 },
    { date: '2024-10-30', amount: 4250 },
    { date: '2025-02-15', amount: 3250 },
    { date: '2025-04-01', amount: 2750 },
  ]
  close(xirr(flows), 0.3733625, 1e-5)
})

test('翻倍用了整两年 → 年化约 41.4%', () => {
  const r = xirr([
    { date: '2024-07-26', amount: -1000 },
    { date: '2026-07-26', amount: 2000 },
  ])
  // 730 天 / 365 = 2 年，(1+r)^2 = 2 → r = √2 − 1
  close(r, Math.SQRT2 - 1, 1e-6)
})

test('现金流反复变号仍能收敛到一个有限解', () => {
  const r = xirr([
    { date: '2024-01-01', amount: -1000 },
    { date: '2024-06-01', amount: 3000 },
    { date: '2025-01-01', amount: -2500 },
    { date: '2026-01-01', amount: 600 },
  ])
  if (r !== null) assert.ok(Number.isFinite(r), `不应返回 ${r}`)
})

test('极端收益不返回 Infinity', () => {
  const r = xirr([
    { date: '2026-07-01', amount: -1 },
    { date: '2026-07-26', amount: 1_000_000 },
  ])
  assert.ok(r === null || Number.isFinite(r), `不应返回 ${r}`)
})

test('缺少正负号变化的现金流返回 null', () => {
  assert.equal(
    xirr([
      { date: '2026-01-01', amount: -100 },
      { date: '2026-06-01', amount: -200 },
    ]),
    null,
    '全是投入，钱没回来过，方程无解',
  )
  assert.equal(
    xirr([
      { date: '2026-01-01', amount: 100 },
      { date: '2026-06-01', amount: 200 },
    ]),
    null,
    '全是收回，没投过钱，方程无解',
  )
})

test('少于两笔有效现金流返回 null', () => {
  assert.equal(xirr([]), null)
  assert.equal(xirr([{ date: '2026-01-01', amount: -100 }]), null)
  assert.equal(
    xirr([
      { date: '2026-01-01', amount: -100 },
      { date: '2026-06-01', amount: 0 },
    ]),
    null,
    '金额为 0 的流水不算数',
  )
})

test('出金也计入 XIRR：中途取走的钱是拿回来的回报', () => {
  const withdrawn = computeReturns({
    cashFlows: [
      cash({ type: 'DEPOSIT', amount: 100_000, date: '2025-07-26' }),
      cash({ type: 'WITHDRAW', amount: 60_000, date: '2026-01-26' }),
    ],
    endingValue: 60_000,
    asOf: AS_OF,
  })
  // 投 10 万，半年后拿回 6 万，期末还剩 6 万 → 总共回来 12 万，是赚的
  assert.ok(withdrawn.xirr !== null && withdrawn.xirr > 0, `期望正收益，实际 ${withdrawn.xirr}`)
  close(withdrawn.netContribution, 40_000)
})

test('没有每日净值结果时 TWR 保持 null，传入后原样进入收益概览', () => {
  const r = computeReturns({
    cashFlows: [cash({ type: 'DEPOSIT', amount: 1000, date: '2025-01-01' })],
    endingValue: 1200,
    asOf: AS_OF,
  })
  assert.equal(r.twr, null)
  assert.equal(r.twrUnavailable, null)
  const withTwr = computeReturns({
    cashFlows: [cash({ type: 'DEPOSIT', amount: 1000, date: '2025-01-01' })],
    endingValue: 1200,
    asOf: AS_OF,
    twr: 0.15,
  })
  assert.equal(withTwr.twr, 0.15)
  assert.equal(withTwr.twrUnavailable, null)

  const pending = computeReturns({
    cashFlows: [cash({ type: 'DEPOSIT', amount: 1000, date: '2025-01-01' })],
    endingValue: 1200,
    asOf: AS_OF,
    twr: null,
    twrUnavailable: 'PENDING_REBUILD',
  })
  assert.equal(pending.twr, null)
  assert.equal(pending.twrUnavailable, 'PENDING_REBUILD')
})

// ---------------------------------------------------------------------------
// 现金进总资产
// ---------------------------------------------------------------------------

function quote(symbol: string, price: number): Quote {
  return {
    symbol,
    price,
    prevClose: price,
    marketTime: null,
    fetchedAt: '2026-07-26T10:00:00.000Z',
    source: 'test',
    isManual: false,
    manualSetAt: null,
    stale: false,
  }
}

test('总资产 = 持仓市值 + 现金余额，各平台分别算', () => {
  const transactions = [
    tx({ type: 'BUY', quantity: 10, price: 100, platformId: 1 }),
    tx({ type: 'BUY', quantity: 5, price: 100, platformId: 2 }),
  ]
  const result = aggregate({
    lots: buildLots(transactions),
    quotes: new Map([['AAPL', quote('AAPL', 120)]]),
    platformNames: new Map([[1, '富途'], [2, '老虎']]),
    instrumentNames: new Map(),
    cash: computeCashLedger(transactions, [
      cash({ type: 'DEPOSIT', amount: 2000, platformId: 1 }),
      cash({ type: 'DEPOSIT', amount: 1000, platformId: 2 }),
    ]),
  })

  close(result.summary.marketValue, 1800) // 15 股 × 120
  close(result.summary.cashBalance, 1500) // 入金 3000 − 买入 1500
  close(result.summary.totalAssets, 3300)
  assert.equal(result.summary.cashTracked, true)

  const futu = result.platforms.find((p) => p.platformName === '富途')!
  close(futu.marketValue, 1200)
  close(futu.cashBalance, 1000) // 2000 − 10×100
  close(futu.totalAssets, 2200)
})

/*
 * 这条是给「现金未录入」这个默认状态兜底的。
 *
 * 没录过现金流水时，账本余额是 −买入 + 卖出 + 分红，对只买不卖的人就是一个
 * 大负数——但那不代表账上真欠着钱，只代表我们不知道他往里转了多少。
 * 一旦把它加进总资产，首页最大的那个数字会从「总市值」塌成「浮动盈亏」。
 * 所以 tracked = false 时整个账本按不存在处理。
 */
test('没录过现金流水时，买卖净额不能被当成现金计入总资产', () => {
  const transactions = [tx({ type: 'BUY', quantity: 10, price: 100 })]
  const led = computeCashLedger(transactions, [])
  close(led.balance, -1000, 0.005, '账本本身照实算：买入 1000 就是 −1000')
  assert.equal(led.tracked, false)

  const result = aggregate({
    lots: buildLots(transactions),
    quotes: new Map([['AAPL', quote('AAPL', 120)]]),
    platformNames: new Map([[1, '富途']]),
    instrumentNames: new Map(),
    cash: led,
  })

  close(result.summary.marketValue, 1200)
  close(result.summary.cashBalance, 0, 0.005, '未录入时现金按 0 处理，不是 −1000')
  close(result.summary.totalAssets, 1200, 0.005, '总资产不能被买卖净额压低')
  assert.equal(result.summary.cashTracked, false, '前端据此决定是否展示「持仓 + 现金」')
  const futu = result.platforms.find((p) => p.platformName === '富途')!
  close(futu.cashBalance, 0)
  close(futu.totalAssets, 1200)
})

/*
 * 上一条的变体：账户里多了一笔股权激励。
 *
 * 归属本身不动现金，可它不能把买入带来的未知一并「洗白」——账户里只要还有买卖，
 * 我们就仍然不知道用户往里转了多少钱。判据是「有没有未知的现金进出」，
 * 而不是「有没有股权激励」：后者会让上面那条兜底在混合账户里整条失效。
 */
test('有股权激励但也有买入时，现金仍然算未录入', () => {
  const transactions = [
    tx({ type: 'BUY', quantity: 10, price: 100, tradeDate: '2026-01-05' }),
    tx({ type: 'EQUITY_AWARD', quantity: 5, price: 100, tradeDate: '2026-02-05' }),
  ]
  const led = computeCashLedger(transactions, [])
  close(led.balance, -1000, 0.005, '归属不进现金，余额还是买入那 −1000')
  assert.equal(led.tracked, false, '买入的现金来源未知，不因为存在归属就变成已知')

  const result = aggregate({
    lots: buildLots(transactions),
    quotes: new Map([['AAPL', quote('AAPL', 120)]]),
    platformNames: new Map([[1, '富途']]),
    instrumentNames: new Map(),
    cash: led,
  })

  close(result.summary.cashBalance, 0, 0.005, '不能把 −1000 当成真实余额')
  close(result.summary.totalAssets, 1800, 0.005, '总资产 = 15 股 × 120，不被买卖净额压低')
  assert.equal(result.summary.cashTracked, false)
})

test('只有现金、没有持仓的平台也要出现在分布里', () => {
  const result = aggregate({
    lots: [],
    quotes: new Map(),
    platformNames: new Map([[1, '富途'], [2, '老虎']]),
    instrumentNames: new Map(),
    cash: computeCashLedger([], [cash({ type: 'DEPOSIT', amount: 5000, platformId: 2 })]),
  })

  const tiger = result.platforms.find((p) => p.platformName === '老虎')
  assert.ok(tiger, '钱转进去了但还没买东西，这个平台不能从页面上消失')
  close(tiger.cashBalance, 5000)
  close(tiger.totalAssets, 5000)
  close(result.summary.totalAssets, 5000)
})

/*
 * 混合账户：一个现金平台缺记录，一个融资平台欠着真实的钱。
 *
 * 这两件事必须分开处理。早先只要有任何一个平台不可信，整本账就一起丢——
 * 全是现金账户时那只是偏保守（丢掉的是「可能更多的钱」），但融资平台的负现金
 * 是一笔已经确认的欠款，跟着一起被丢掉，总资产反而会**高估**。
 * 宁可少算资产，也不能少算负债。
 */
test('部分平台缺记录时，可信平台的现金照常计入，融资负债不被抹掉', () => {
  const transactions = [
    tx({ type: 'BUY', quantity: 1, price: 500, platformId: 1 }),
    tx({ type: 'BUY', quantity: 10, price: 100, platformId: 2 }),
  ]
  const led = computeCashLedger(transactions, [], {
    marginAccountPlatformIds: new Set([2]),
  })
  assert.equal(led.tracked, false, '现金平台 1 确实缺记录')
  assert.deepEqual([...led.trackedPlatforms], [2], '融资平台 2 的负现金是可信的')

  const result = aggregate({
    lots: buildLots(transactions),
    quotes: new Map([['AAPL', quote('AAPL', 100)]]),
    platformNames: new Map([[1, '现金账户'], [2, '融资账户']]),
    instrumentNames: new Map(),
    cash: led,
  })

  close(result.summary.marketValue, 1100, 0.005, '11 股 × 100')
  close(
    result.summary.cashBalance,
    -1000,
    0.005,
    '只采信平台 2 的 −1000，不含平台 1 那段未知的 −500',
  )
  close(
    result.summary.totalAssets,
    100,
    0.005,
    '欠券商的 1000 必须留在总资产里；丢掉它会变成 1100，把负债藏起来',
  )
  assert.equal(result.summary.cashTracked, false, '整体仍不完整')
  assert.equal(result.summary.cashPartial, true, '但不是完全不可信，前端据此标「部分」')

  const margin = result.platforms.find((p) => p.platformName === '融资账户')!
  close(margin.cashBalance, -1000)
  close(margin.totalAssets, 0, 0.005, '市值 1000 − 融资 1000')
  assert.equal(margin.cashTracked, true)

  const cashAccount = result.platforms.find((p) => p.platformName === '现金账户')!
  close(cashAccount.cashBalance, 0, 0.005, '未知不等于 0，靠 cashTracked 区分')
  assert.equal(cashAccount.cashTracked, false, '界面据此显示「未录全」而不是 $0.00')
})

test('一个平台都不可信时，退回总市值而不是摆出半条等式', () => {
  const transactions = [
    tx({ type: 'BUY', quantity: 1, price: 500, platformId: 1 }),
    tx({ type: 'BUY', quantity: 1, price: 300, platformId: 2 }),
  ]
  const led = computeCashLedger(transactions, [])

  const result = aggregate({
    lots: buildLots(transactions),
    quotes: new Map([['AAPL', quote('AAPL', 400)]]),
    platformNames: new Map([[1, '富途'], [2, '老虎']]),
    instrumentNames: new Map(),
    cash: led,
  })

  close(result.summary.cashBalance, 0)
  close(result.summary.totalAssets, 800, 0.005, '2 股 × 400，现金完全不计入')
  assert.equal(result.summary.cashTracked, false)
  assert.equal(result.summary.cashPartial, false, '没有任何一段现金可采信')
})

test('全部平台可信时 cashPartial 为 false，总资产是完整的', () => {
  const transactions = [tx({ type: 'BUY', quantity: 10, price: 100, platformId: 1 })]
  const led = computeCashLedger(transactions, [
    cash({ type: 'DEPOSIT', amount: 3000, platformId: 1 }),
  ])

  const result = aggregate({
    lots: buildLots(transactions),
    quotes: new Map([['AAPL', quote('AAPL', 120)]]),
    platformNames: new Map([[1, '富途']]),
    instrumentNames: new Map(),
    cash: led,
  })

  assert.equal(result.summary.cashTracked, true)
  assert.equal(result.summary.cashPartial, false, '完整与部分互斥，不能同时为 true')
  close(result.summary.cashBalance, 2000)
  close(result.summary.totalAssets, 3200)
})

