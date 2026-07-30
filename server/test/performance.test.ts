import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  computeRangeReturns,
  computeTwr,
  externalFlows,
  normalizePortfolio,
  normalizePrices,
  reliableSnapshotSuffix,
} from '../src/domain/performance.ts'
import type { LotInput } from '../src/domain/positions.ts'
import type { CashFlowInput } from '../src/domain/returns.ts'
import type { DailySnapshot } from '../src/repo/daily-snapshots.ts'

function snapshot(
  date: string,
  totalAssets: number,
  overrides: Partial<DailySnapshot> = {},
): DailySnapshot {
  return {
    date,
    marketValue: totalAssets,
    costBasis: 0,
    unrealizedPnl: 0,
    realizedPnl: 0,
    dividendIncome: 0,
    cashBalance: 0,
    totalAssets,
    cashTracked: true,
    hasMissingPrice: false,
    generatedAt: `${date}T23:59:00.000Z`,
    ...overrides,
  }
}

function close(actual: number | null, expected: number, message?: string): void {
  assert.notEqual(actual, null)
  assert.ok(Math.abs(actual! - expected) < 1e-10, message ?? `expected ${expected}, got ${actual}`)
}

test('TWR 链接多日收益，而不是把每日涨跌简单相加', () => {
  const result = computeTwr([
    snapshot('2026-01-01', 100),
    snapshot('2026-01-02', 110),
    snapshot('2026-01-03', 99),
  ], [])
  close(result.value, -0.01)
  assert.equal(result.unavailable, null)
})

test('入金、出金与股权激励从 TWR 中剔除，内部收益不剔除', () => {
  const cashFlows: CashFlowInput[] = [
    { platformId: 1, type: 'DEPOSIT', amount: 100, date: '2026-01-02' },
    { platformId: 1, type: 'WITHDRAW', amount: 20, date: '2026-01-03' },
    { platformId: 1, type: 'INTEREST', amount: 5, date: '2026-01-03' },
    { platformId: 1, type: 'FEE', amount: 1, date: '2026-01-03' },
  ]
  const awards: LotInput[] = [{
    id: 1,
    platformId: 1,
    symbol: 'AAPL',
    type: 'EQUITY_AWARD',
    tradeDate: '2026-01-02',
    quantity: 2,
    price: 25,
    fee: 0,
  }]
  const flows = externalFlows(cashFlows, awards)
  assert.deepEqual(flows, [
    { date: '2026-01-02', amount: 150 },
    { date: '2026-01-03', amount: -20 },
  ])
  close(computeTwr([
    snapshot('2026-01-01', 100),
    snapshot('2026-01-02', 250),
    snapshot('2026-01-03', 230),
  ], flows).value, 0)
})

test('不完整快照、非正期初净值与不足两个点都不输出伪精度', () => {
  assert.deepEqual(computeTwr([snapshot('2026-01-01', 100)], []), {
    value: null,
    unavailable: 'NOT_ENOUGH_SNAPSHOTS',
  })
  assert.equal(computeTwr([
    snapshot('2026-01-01', 100),
    snapshot('2026-01-02', 110, { hasMissingPrice: true }),
  ], []).unavailable, 'INCOMPLETE_SNAPSHOTS')
  assert.equal(computeTwr([
    snapshot('2026-01-01', 0),
    snapshot('2026-01-02', 10),
  ], []).unavailable, 'NON_POSITIVE_BASE')
})

test('组合归一曲线剔除入金，价格基准归一到 100', () => {
  assert.deepEqual(normalizePortfolio([
    snapshot('2026-01-01', 100),
    snapshot('2026-01-02', 200),
    snapshot('2026-01-03', 220),
  ], [{ date: '2026-01-02', amount: 100 }]), [
    { date: '2026-01-01', value: 100 },
    { date: '2026-01-02', value: 100 },
    { date: '2026-01-03', value: 110.00000000000001 },
  ])
  assert.deepEqual(normalizePrices([
    { date: '2026-01-03', close: 55 },
    { date: '2026-01-01', close: 50 },
  ]), [
    { date: '2026-01-01', value: 100 },
    { date: '2026-01-03', value: 110 },
  ])
})

test('早期缺价只截断不可靠前缀，后续连续可靠区段仍能计算曲线和区间收益', () => {
  const points = [
    snapshot('2026-01-01', 100, { hasMissingPrice: true }),
    snapshot('2026-01-02', 200),
    snapshot('2026-01-03', 220),
  ]
  assert.deepEqual(normalizePortfolio(points, []), [
    { date: '2026-01-02', value: 100 },
    { date: '2026-01-03', value: 110.00000000000001 },
  ])
  assert.equal(computeRangeReturns(points, [], '2026-01-03').all, null)
})

test('本周区间使用周初前最后一个快照作基点', () => {
  const result = computeRangeReturns([
    snapshot('2026-07-26', 100), // 周日
    snapshot('2026-07-27', 105), // 周一
    snapshot('2026-07-29', 110),
  ], [{ date: '2026-07-26', amount: 100 }], '2026-07-29')
  close(result.week, 0.1)
  close(result.all, 0.1)
  close(result.today, 110 / 105 - 1, '当日收益使用前一个快照作基点')
})

test('成立以来 TWR 计入首日从期初外部投入到收盘净值的表现', () => {
  const points = [
    snapshot('2026-01-01', 110),
    snapshot('2026-01-02', 110),
  ]
  const flows = [{ date: '2026-01-01', amount: 100 }]

  close(computeTwr(points, flows).value, 0, '普通区间把首点当作估值基点')
  close(
    computeTwr(points, flows, { includeOpeningPeriod: true }).value,
    0.1,
    '成立以来收益应包含首日表现',
  )
  close(
    computeTwr(points.slice(0, 1), flows, { includeOpeningPeriod: true }).value,
    0.1,
    '首日收盘后已有完整的期初投入和期末估值，可以计算单日表现',
  )
  close(computeRangeReturns(points, flows, '2026-01-02').all, 0.1)
})

test('同日外部资金流净额抵消也保留资金进出事实', () => {
  const flows = externalFlows([
    { platformId: 1, type: 'DEPOSIT', amount: 100, date: '2026-01-02' },
    { platformId: 1, type: 'WITHDRAW', amount: 100, date: '2026-01-02' },
  ], [])
  assert.deepEqual(flows, [
    { date: '2026-01-02', amount: 0, hasActivity: true },
  ])
  assert.equal(computeTwr([
    snapshot('2026-01-01', 100),
    snapshot('2026-01-03', 100),
  ], flows).unavailable, 'MISSING_FLOW_BOUNDARY')
})

test('区间内的不完整快照不会被可靠后缀裁掉并冒充整段收益', () => {
  const result = computeRangeReturns([
    snapshot('2026-07-27', 100),
    snapshot('2026-07-28', 0, { hasMissingPrice: true }),
    snapshot('2026-07-29', 120),
    snapshot('2026-07-30', 132),
  ], [{ date: '2026-07-27', amount: 100 }], '2026-07-30')

  close(result.today, 0.1, '不跨越缺口的当日收益仍然可用')
  assert.equal(result.week, null)
  assert.equal(result.month, null)
  assert.equal(result.year, null)
  assert.equal(result.all, null)
})

test('快照缺日且区间内有外部资金流时拒绝输出伪精度', () => {
  const points = [
    snapshot('2026-07-24', 100),
    snapshot('2026-07-27', 220),
  ]
  const flows = [
    { date: '2026-07-25', amount: 10 },
    { date: '2026-07-27', amount: 100 },
  ]

  assert.deepEqual(computeTwr(points, flows), {
    value: null,
    unavailable: 'MISSING_FLOW_BOUNDARY',
  })
  assert.deepEqual(normalizePortfolio(points, flows), [])
})

test('快照缺日但区间内没有外部资金流时仍可计算累计收益', () => {
  const points = [
    snapshot('2026-07-24', 100),
    snapshot('2026-07-27', 110),
  ]

  close(computeTwr(points, []).value, 0.1)
  assert.deepEqual(normalizePortfolio(points, []), [
    { date: '2026-07-24', value: 100 },
    { date: '2026-07-27', value: 110.00000000000001 },
  ])
})

test('缺口内外部资金流净额抵消时仍缺少可靠估值边界', () => {
  const result = computeTwr([
    snapshot('2026-07-24', 100),
    snapshot('2026-07-27', 100),
  ], [
    { date: '2026-07-25', amount: 100 },
    { date: '2026-07-26', amount: -100 },
  ])

  assert.deepEqual(result, { value: null, unavailable: 'MISSING_FLOW_BOUNDARY' })
})

test('区间收益只让跨过资金流缺口的范围不可用', () => {
  const result = computeRangeReturns([
    snapshot('2026-07-24', 100),
    snapshot('2026-07-27', 220),
    snapshot('2026-07-28', 242),
  ], [{ date: '2026-07-25', amount: 100 }], '2026-07-28')

  close(result.today, 0.1)
  assert.equal(result.week, null)
  assert.equal(result.month, null)
  assert.equal(result.year, null)
  assert.equal(result.all, null)
})

test('早期缺口只截断曲线旧区段，但不会冒充全历史收益', () => {
  const snapshots = [
    snapshot('2026-01-01', 100),
    snapshot('2026-01-02', 0, { hasMissingPrice: true }),
    snapshot('2026-01-03', 200),
    snapshot('2026-01-04', 220),
  ]

  const reliable = reliableSnapshotSuffix(snapshots)
  assert.deepEqual(reliable.map((item) => item.date), ['2026-01-03', '2026-01-04'])
  assert.deepEqual(normalizePortfolio(snapshots, []), [
    { date: '2026-01-03', value: 100 },
    { date: '2026-01-04', value: 110.00000000000001 },
  ])
  close(computeTwr(reliable, []).value, 0.1)
  assert.equal(computeRangeReturns(snapshots, [], '2026-01-04').all, null)
})
