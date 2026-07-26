import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  availableQuantity,
  buildLots,
  findOversell,
  type LotInput,
} from '../src/domain/positions.ts'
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

function close(actual: number, expected: number, msg?: string) {
  assert.ok(
    Math.abs(actual - expected) < 0.005,
    msg ?? `expected ${expected}, got ${actual}`,
  )
}

test('分批买入按加权平均计算均价，费用计入成本', () => {
  const lots = buildLots([
    tx({ type: 'BUY', quantity: 10, price: 200, fee: 1, tradeDate: '2026-01-02' }),
    tx({ type: 'BUY', quantity: 5, price: 220, fee: 0, tradeDate: '2026-01-03' }),
  ])
  assert.equal(lots.length, 1)
  const [lot] = lots
  close(lot.quantity, 15)
  close(lot.costBasis, 10 * 200 + 1 + 5 * 220) // 3101
  close(lot.avgCost, 3101 / 15) // ≈206.7333
  close(lot.realizedPnl, 0)
  close(lot.totalBought, 15)
})

test('部分卖出：已实现盈亏扣两端费用，剩余均价不变', () => {
  const lots = buildLots([
    tx({ type: 'BUY', quantity: 10, price: 200, fee: 1, tradeDate: '2026-01-02' }),
    tx({ type: 'SELL', quantity: 4, price: 250, fee: 0, tradeDate: '2026-02-01' }),
  ])
  const [lot] = lots
  const avgCost = 2001 / 10 // 200.1
  close(lot.quantity, 6)
  close(lot.avgCost, avgCost, '卖出不应改变剩余持仓均价')
  close(lot.realizedPnl, 4 * 250 - 4 * avgCost) // 199.6
  close(lot.costBasis, 6 * avgCost) // 1200.6
})

test('卖出费用抵减已实现收益', () => {
  const noFee = buildLots([
    tx({ type: 'BUY', quantity: 10, price: 100 }),
    tx({ type: 'SELL', quantity: 10, price: 120, tradeDate: '2026-02-01' }),
  ])[0]
  const withFee = buildLots([
    tx({ type: 'BUY', quantity: 10, price: 100 }),
    tx({ type: 'SELL', quantity: 10, price: 120, fee: 7, tradeDate: '2026-02-01' }),
  ])[0]
  close(noFee.realizedPnl, 200)
  close(withFee.realizedPnl, 193)
})

test('全部卖出后持仓与成本归零，已实现盈亏保留', () => {
  const [lot] = buildLots([
    tx({ type: 'BUY', quantity: 10, price: 200, fee: 1 }),
    tx({ type: 'SELL', quantity: 10, price: 250, fee: 1, tradeDate: '2026-02-01' }),
  ])
  assert.equal(lot.quantity, 0)
  assert.equal(lot.costBasis, 0)
  assert.equal(lot.avgCost, 0)
  close(lot.realizedPnl, 2500 - 1 - 2001) // 498
})

test('碎股分批买卖不留浮点残留', () => {
  const [lot] = buildLots([
    tx({ type: 'BUY', quantity: 0.1, price: 333.33 }),
    tx({ type: 'BUY', quantity: 0.2, price: 111.11, tradeDate: '2026-01-05' }),
    tx({ type: 'SELL', quantity: 0.3, price: 200, tradeDate: '2026-02-01' }),
  ])
  assert.equal(lot.quantity, 0, '0.1 + 0.2 - 0.3 必须精确归零')
  assert.equal(lot.costBasis, 0)
})

test('同一标的跨平台独立计价', () => {
  const lots = buildLots([
    tx({ type: 'BUY', quantity: 10, price: 200, platformId: 1 }),
    tx({ type: 'BUY', quantity: 5, price: 300, platformId: 2 }),
  ])
  assert.equal(lots.length, 2)
  const p1 = lots.find((l) => l.platformId === 1)!
  const p2 = lots.find((l) => l.platformId === 2)!
  close(p1.avgCost, 200)
  close(p2.avgCost, 300)
})

test('同日多笔按录入顺序结算', () => {
  const lots = buildLots([
    { id: 2, platformId: 1, symbol: 'X', type: 'SELL', tradeDate: '2026-01-01', quantity: 5, price: 150, fee: 0 },
    { id: 1, platformId: 1, symbol: 'X', type: 'BUY', tradeDate: '2026-01-01', quantity: 10, price: 100, fee: 0 },
  ])
  const [lot] = lots
  close(lot.quantity, 5)
  close(lot.realizedPnl, 250, '先买后卖：id 小的先结算')
})

test('findOversell 拦截超量卖出', () => {
  const issue = findOversell([
    tx({ type: 'BUY', quantity: 10, price: 100, tradeDate: '2026-01-02' }),
    tx({ id: 99, type: 'SELL', quantity: 11, price: 120, tradeDate: '2026-02-01' }),
  ])
  assert.ok(issue, '超量卖出应被检出')
  assert.equal(issue.transactionId, 99)
  close(issue.available, 10)
  close(issue.requested, 11)
})

test('findOversell 会检出「补录历史卖出导致后续流水失效」', () => {
  // 已有：1/10 买 10 股，3/01 卖 10 股（自洽）
  // 补录：2/01 卖 6 股 —— 单看当前总持仓是 0，但重放后 3/01 那笔就不成立了
  const issue = findOversell([
    { id: 1, platformId: 1, symbol: 'A', type: 'BUY', tradeDate: '2026-01-10', quantity: 10, price: 100, fee: 0 },
    { id: 3, platformId: 1, symbol: 'A', type: 'SELL', tradeDate: '2026-03-01', quantity: 10, price: 130, fee: 0 },
    { id: 2, platformId: 1, symbol: 'A', type: 'SELL', tradeDate: '2026-02-01', quantity: 6, price: 120, fee: 0 },
  ])
  assert.ok(issue, '整段重放才能发现这个冲突')
  assert.equal(issue.transactionId, 3)
  close(issue.available, 4)
})

test('findOversell 对自洽流水返回 null；跨平台不互相挪用', () => {
  assert.equal(
    findOversell([
      tx({ type: 'BUY', quantity: 10, price: 100 }),
      tx({ type: 'SELL', quantity: 10, price: 120, tradeDate: '2026-02-01' }),
    ]),
    null,
  )
  const crossPlatform = findOversell([
    tx({ type: 'BUY', quantity: 10, price: 100, platformId: 1 }),
    tx({ type: 'SELL', quantity: 1, price: 120, platformId: 2, tradeDate: '2026-02-01' }),
  ])
  assert.ok(crossPlatform, '平台 2 没持仓，不能用平台 1 的股数')
})

test('availableQuantity 按日期截断', () => {
  const txs = [
    tx({ type: 'BUY', quantity: 10, price: 100, tradeDate: '2026-01-10' }),
    tx({ type: 'BUY', quantity: 5, price: 110, tradeDate: '2026-03-10' }),
  ]
  close(availableQuantity(txs, 'AAPL', 1), 15)
  close(availableQuantity(txs, 'AAPL', 1, '2026-02-01'), 10)
  close(availableQuantity(txs, 'AAPL', 1, '2026-01-01'), 0)
})

// --- 聚合层 ---

function quote(symbol: string, price: number, prevClose: number): Quote {
  return {
    symbol,
    price,
    prevClose,
    marketTime: null,
    fetchedAt: '2026-07-26T10:00:00.000Z',
    source: 'test',
    isManual: false,
    manualSetAt: null,
    stale: false,
  }
}

test('聚合层跨平台加权合并均价并算出市值盈亏', () => {
  const lots = buildLots([
    tx({ type: 'BUY', quantity: 10, price: 200, fee: 1, platformId: 1 }),
    tx({ type: 'BUY', quantity: 5, price: 220, platformId: 2 }),
  ])
  const result = aggregate({
    lots,
    quotes: new Map([['AAPL', quote('AAPL', 300, 290)]]),
    platformNames: new Map([[1, '富途'], [2, '老虎']]),
    instrumentNames: new Map([['AAPL', 'Apple Inc.']]),
  })

  assert.equal(result.holdings.length, 1)
  const [h] = result.holdings
  close(h.quantity, 15)
  close(h.costBasis, 3101)
  close(h.avgCost, 3101 / 15, '合并均价必须按总成本/总股数，不是各平台均价的算术平均')
  close(h.marketValue, 4500)
  close(h.unrealizedPnl, 1399)
  close(h.dayChange, 150) // (300-290) * 15
  assert.equal(h.weight, 1)
  assert.equal(h.platforms.length, 2)

  close(result.summary.marketValue, 4500)
  close(result.summary.unrealizedPnl, 1399)
  close(result.summary.dayChange, 150)
  assert.equal(result.summary.holdingCount, 1)
  assert.equal(result.summary.hasMissingPrice, false)

  const futu = result.platforms.find((p) => p.platformName === '富途')!
  close(futu.marketValue, 3000)
  close(futu.costBasis, 2001)
})

test('清仓标的进 closedHoldings，其已实现盈亏仍计入总计', () => {
  const lots = buildLots([
    tx({ symbol: 'AAPL', type: 'BUY', quantity: 10, price: 200 }),
    tx({ symbol: 'TSLA', type: 'BUY', quantity: 10, price: 100 }),
    tx({ symbol: 'TSLA', type: 'SELL', quantity: 10, price: 150, tradeDate: '2026-02-01' }),
  ])
  const result = aggregate({
    lots,
    quotes: new Map([['AAPL', quote('AAPL', 250, 250)]]),
    platformNames: new Map([[1, '富途']]),
    instrumentNames: new Map(),
  })

  assert.deepEqual(result.holdings.map((h) => h.symbol), ['AAPL'])
  assert.deepEqual(result.closedHoldings.map((h) => h.symbol), ['TSLA'])
  close(result.summary.realizedPnl, 500, '清仓标的的收益不能在总计里消失')
  close(result.summary.unrealizedPnl, 500)
  close(result.summary.totalPnl, 1000)
})

test('缺行情时市值为 null 且被标记，不污染总额', () => {
  const lots = buildLots([
    tx({ symbol: 'AAPL', type: 'BUY', quantity: 10, price: 200 }),
    tx({ symbol: 'NOPE', type: 'BUY', quantity: 10, price: 50 }),
  ])
  const result = aggregate({
    lots,
    quotes: new Map([['AAPL', quote('AAPL', 250, 250)]]),
    platformNames: new Map([[1, '富途']]),
    instrumentNames: new Map(),
  })
  const nope = result.holdings.find((h) => h.symbol === 'NOPE')!
  assert.equal(nope.marketValue, null)
  assert.equal(nope.unrealizedPnl, null)
  assert.equal(result.summary.hasMissingPrice, true)
  close(result.summary.marketValue, 2500, '缺价标的不应被当成 0 市值悄悄计入')
})

test('无持仓时汇总为零且百分比为 null 而非 NaN', () => {
  const result = aggregate({
    lots: [],
    quotes: new Map(),
    platformNames: new Map([[1, '富途']]),
    instrumentNames: new Map(),
  })
  assert.equal(result.summary.marketValue, 0)
  assert.equal(result.summary.unrealizedPnlPct, null)
  assert.equal(result.summary.dayChangePct, null)
  assert.equal(JSON.stringify(result.summary).includes('null'), true)
  assert.equal(result.platforms.length, 1, '没有流水的平台也要出现在分布里')
})
