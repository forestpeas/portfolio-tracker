import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  availableQuantity,
  buildLots,
  findOversell,
  symbolsNeedingQuote,
  type LotInput,
} from '../src/domain/positions.ts'
import { aggregate } from '../src/domain/aggregate.ts'
import { computeCashLedger } from '../src/domain/returns.ts'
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

const OPTION_SYMBOL = 'AAPL  260116C00150000'
const OPTION_META = {
  symbol: OPTION_SYMBOL,
  assetClass: 'OPTION' as const,
  multiplier: 100,
  underlyingSymbol: 'AAPL',
  expiry: '2026-01-16',
  strike: 150,
  optionRight: 'CALL' as const,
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

test('股权激励按归属日公允价值计入持仓成本，并与普通买入加权', () => {
  const [lot] = buildLots([
    tx({ type: 'EQUITY_AWARD', quantity: 10, price: 80, tradeDate: '2026-01-02' }),
    tx({ type: 'BUY', quantity: 5, price: 100, fee: 1, tradeDate: '2026-02-02' }),
  ])
  close(lot.quantity, 15)
  close(lot.costBasis, 1301)
  close(lot.avgCost, 1301 / 15)
  close(lot.totalBought, 15)
})

test('股权激励到账股数可以卖出，并计入指定日期的可用持仓', () => {
  const transactions = [
    tx({ type: 'EQUITY_AWARD', quantity: 10, price: 80, tradeDate: '2026-01-02' }),
    tx({ type: 'SELL', quantity: 6, price: 100, tradeDate: '2026-02-02' }),
  ]
  assert.equal(findOversell(transactions), null)
  close(availableQuantity(transactions, 'AAPL', 1, '2026-01-15'), 10)
  close(availableQuantity(transactions, 'AAPL', 1, '2026-03-01'), 4)
  const [lot] = buildLots(transactions)
  close(lot.realizedPnl, 120)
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

// --- 拆股 / 合股 ---

test('4:1 拆股只放大股数，总成本不变且均价变为四分之一', () => {
  const [lot] = buildLots([
    tx({ type: 'BUY', quantity: 10, price: 200, tradeDate: '2026-01-02' }),
    tx({ type: 'SPLIT', quantity: 4, price: 0, tradeDate: '2026-02-01' }),
  ])
  close(lot.quantity, 40)
  close(lot.costBasis, 2000)
  close(lot.avgCost, 50)
  close(lot.totalBought, 10, '拆股不是买入，累计买入股数保持原始成交口径')
})

test('拆股前后买卖按事件时点重放，并联动超量校验', () => {
  const transactions = [
    tx({ type: 'BUY', quantity: 10, price: 200, tradeDate: '2026-01-02' }),
    tx({ type: 'SELL', quantity: 2, price: 240, tradeDate: '2026-01-20' }),
    tx({ type: 'SPLIT', quantity: 4, price: 0, tradeDate: '2026-02-01' }),
    tx({ type: 'BUY', quantity: 8, price: 55, tradeDate: '2026-02-10' }),
    tx({ type: 'SELL', quantity: 20, price: 60, tradeDate: '2026-03-01' }),
  ]

  assert.equal(findOversell(transactions), null)
  close(availableQuantity(transactions, 'AAPL', 1, '2026-01-31'), 8)
  close(availableQuantity(transactions, 'AAPL', 1, '2026-02-05'), 32)
  close(availableQuantity(transactions, 'AAPL', 1), 20)

  const [lot] = buildLots(transactions)
  // 拆股前卖 2 股实现 80；拆股时剩余成本 1600，随后买入 8 股 @55，
  // 卖出前共 40 股、成本 2040、均价 51，卖 20 股再实现 180。
  close(lot.quantity, 20)
  close(lot.costBasis, 1020)
  close(lot.avgCost, 51)
  close(lot.realizedPnl, 260)
})

test('拆股后的股数可卖；没有拆股事件时同一卖出会被判超量', () => {
  const buy = tx({ type: 'BUY', quantity: 10, price: 200, tradeDate: '2026-01-02' })
  const split = tx({ type: 'SPLIT', quantity: 4, price: 0, tradeDate: '2026-02-01' })
  const sell = tx({ id: 99, type: 'SELL', quantity: 40, price: 60, tradeDate: '2026-03-01' })

  assert.equal(findOversell([buy, split, sell]), null)
  const issue = findOversell([buy, sell])
  assert.ok(issue)
  close(issue.available, 10)
  close(issue.requested, 40)
})

test('拆股在生效日开盘前执行，同日已录入卖出仍按拆股后股数校验', () => {
  const transactions = [
    tx({ id: 1, type: 'BUY', quantity: 10, price: 200, tradeDate: '2026-01-02' }),
    tx({ id: 2, type: 'SELL', quantity: 40, price: 60, tradeDate: '2026-02-01' }),
    // 后补录导致 id 更大，但同日排序仍应把市场事件放到交易之前。
    tx({ id: 3, type: 'SPLIT', quantity: 4, price: 0, tradeDate: '2026-02-01' }),
  ]
  assert.equal(findOversell(transactions), null)
  close(availableQuantity(transactions, 'AAPL', 1, '2026-02-01'), 0)
  close(buildLots(transactions)[0].realizedPnl, 400)
})

test('1:10 合股按 0.1 比例缩股，总成本保持不变', () => {
  const transactions = [
    tx({ type: 'BUY', quantity: 100, price: 8, tradeDate: '2026-01-02' }),
    tx({ type: 'SPLIT', quantity: 0.1, price: 0, tradeDate: '2026-02-01' }),
    tx({ type: 'SELL', quantity: 4, price: 90, tradeDate: '2026-03-01' }),
  ]
  assert.equal(findOversell(transactions), null)
  const [lot] = buildLots(transactions)
  close(lot.quantity, 6)
  close(lot.avgCost, 80)
  close(lot.costBasis, 480)
  close(lot.realizedPnl, 40)
})

test('历史合股会使后续既有卖出超量时，整段重放能检出', () => {
  const issue = findOversell([
    tx({ type: 'BUY', quantity: 100, price: 8, tradeDate: '2026-01-02' }),
    tx({ type: 'SPLIT', quantity: 0.1, price: 0, tradeDate: '2026-02-01' }),
    tx({ id: 99, type: 'SELL', quantity: 20, price: 90, tradeDate: '2026-03-01' }),
  ])
  assert.ok(issue)
  close(issue.available, 10)
  close(issue.requested, 20)
})

test('在拆股日期之前补录买入，会自动进入后续拆股计算', () => {
  const split = tx({ id: 20, type: 'SPLIT', quantity: 4, price: 0, tradeDate: '2026-02-01' })
  const beforeBackfill = buildLots([
    tx({ id: 10, type: 'BUY', quantity: 10, price: 200, tradeDate: '2026-01-02' }),
    split,
  ])[0]
  const afterBackfill = buildLots([
    tx({ id: 10, type: 'BUY', quantity: 10, price: 200, tradeDate: '2026-01-02' }),
    split,
    tx({ id: 30, type: 'BUY', quantity: 5, price: 160, tradeDate: '2026-01-15' }),
  ])[0]

  close(beforeBackfill.quantity, 40)
  close(afterBackfill.quantity, 60)
  close(afterBackfill.costBasis, 2800)
  close(afterBackfill.avgCost, 2800 / 60)
})

// --- 现金分红 ---

/** 固定 asOf，否则「近 12 个月」会随真实日期漂移，测试会在某天突然变红 */
const AS_OF = { asOf: '2026-07-26' }

test('分红不改变持股数与成本价，只累加到 dividendIncome', () => {
  const [lot] = buildLots(
    [
      tx({ type: 'BUY', quantity: 100, price: 200, fee: 1, tradeDate: '2026-01-02' }),
      tx({ type: 'DIVIDEND', quantity: 100, price: 0.25, tradeDate: '2026-03-15' }),
    ],
    AS_OF,
  )
  close(lot.quantity, 100, '分红不发股')
  close(lot.costBasis, 20001, '分红不冲减成本')
  close(lot.avgCost, 200.01, '分红不改变成本价')
  close(lot.realizedPnl, 0, '分红不能混进已实现价差')
  close(lot.dividendIncome, 25)
  close(lot.totalBought, 100)
  close(lot.totalSold, 0)
})

test('分红的 fee 是预扣税，税后金额才计入收入', () => {
  const [lot] = buildLots(
    [
      tx({ type: 'BUY', quantity: 100, price: 200 }),
      // 美股对非美国居民预扣 30%：25 × 30% = 7.5
      tx({ type: 'DIVIDEND', quantity: 100, price: 0.25, fee: 7.5, tradeDate: '2026-03-15' }),
    ],
    AS_OF,
  )
  close(lot.dividendIncome, 17.5)
})

test('分红不影响后续卖出的已实现盈亏', () => {
  const withoutDiv = buildLots(
    [
      tx({ type: 'BUY', quantity: 100, price: 200, fee: 1, tradeDate: '2026-01-02' }),
      tx({ type: 'SELL', quantity: 40, price: 250, fee: 2, tradeDate: '2026-06-01' }),
    ],
    AS_OF,
  )[0]
  const withDiv = buildLots(
    [
      tx({ type: 'BUY', quantity: 100, price: 200, fee: 1, tradeDate: '2026-01-02' }),
      tx({ type: 'DIVIDEND', quantity: 100, price: 0.25, fee: 7.5, tradeDate: '2026-03-15' }),
      tx({ type: 'SELL', quantity: 40, price: 250, fee: 2, tradeDate: '2026-06-01' }),
    ],
    AS_OF,
  )[0]

  close(withDiv.realizedPnl, withoutDiv.realizedPnl, '中间插一笔分红不能改变卖出的已实现盈亏')
  close(withDiv.avgCost, withoutDiv.avgCost)
  close(withDiv.costBasis, withoutDiv.costBasis)
  close(withDiv.quantity, withoutDiv.quantity)
  close(withDiv.dividendIncome, 17.5)
})

test('清仓后仍能记录分红，历史分红不被清零', () => {
  const [lot] = buildLots(
    [
      tx({ type: 'BUY', quantity: 100, price: 200, tradeDate: '2026-01-02' }),
      tx({ type: 'DIVIDEND', quantity: 100, price: 0.25, tradeDate: '2026-03-15' }),
      tx({ type: 'SELL', quantity: 100, price: 250, tradeDate: '2026-06-01' }),
    ],
    AS_OF,
  )
  assert.equal(lot.quantity, 0)
  assert.equal(lot.costBasis, 0)
  close(lot.realizedPnl, 5000)
  close(lot.dividendIncome, 25, '清仓不能抹掉已收到的分红')
})

test('dividendIncomeTtm 只统计近 12 个月', () => {
  const [lot] = buildLots(
    [
      tx({ type: 'BUY', quantity: 100, price: 200, tradeDate: '2024-01-02' }),
      tx({ type: 'DIVIDEND', quantity: 100, price: 0.2, tradeDate: '2025-03-15' }), // 窗口外
      tx({ type: 'DIVIDEND', quantity: 100, price: 0.25, tradeDate: '2025-10-15' }), // 窗口内
      tx({ type: 'DIVIDEND', quantity: 100, price: 0.3, tradeDate: '2026-04-15' }), // 窗口内
    ],
    AS_OF, // 窗口为 2025-07-26 ~ 2026-07-26
  )
  close(lot.dividendIncome, 75, '累计分红是全部历史')
  close(lot.dividendIncomeTtm, 55, '只有窗口内的两笔算 TTM')
})

test('分红对超量校验与可卖股数完全透明', () => {
  const txs = [
    tx({ type: 'BUY', quantity: 10, price: 100, tradeDate: '2026-01-02' }),
    tx({ type: 'DIVIDEND', quantity: 10, price: 0.5, tradeDate: '2026-03-01' }),
    tx({ type: 'SELL', quantity: 10, price: 120, tradeDate: '2026-06-01' }),
  ]
  assert.equal(findOversell(txs), null, '分红既不增加也不减少可卖股数')
  close(availableQuantity(txs, 'AAPL', 1, '2026-04-01'), 10, '分红不能被算成买入')
  close(availableQuantity(txs, 'AAPL', 1), 0)
})

test('只有分红没有买入时不会凭空造出持仓', () => {
  // 用户漏录买入、先录了分红——不该出现在持仓里，但分红要留着
  const [lot] = buildLots(
    [tx({ type: 'DIVIDEND', quantity: 100, price: 0.25, tradeDate: '2026-03-15' })],
    AS_OF,
  )
  assert.equal(lot.quantity, 0)
  assert.equal(lot.costBasis, 0)
  close(lot.dividendIncome, 25)
})

test('期权买入按合约乘数计入成本，均价仍与每股权利金同单位', () => {
  const [lot] = buildLots([
    tx({ ...OPTION_META, type: 'BUY', quantity: 1, price: 5, fee: 0.65 }),
  ])

  assert.equal(lot.assetClass, 'OPTION')
  assert.equal(lot.multiplier, 100)
  assert.equal(lot.quantity, 1)
  close(lot.costBasis, 500.65)
  close(lot.avgCost, 5.0065)
})

test('期权卖出按合约乘数计算收入，交易费用只扣一次', () => {
  const [lot] = buildLots([
    tx({ ...OPTION_META, type: 'BUY', quantity: 1, price: 5, fee: 0.65 }),
    tx({ ...OPTION_META, type: 'SELL', quantity: 1, price: 8, fee: 0.65, tradeDate: '2026-01-02' }),
  ])

  assert.equal(lot.quantity, 0)
  assert.equal(lot.costBasis, 0)
  close(lot.realizedPnl, 298.7)
})

test('期权到期或行权可部分终结，按比例核销剩余成本并拦截超量', () => {
  const buy = tx({ ...OPTION_META, type: 'BUY', quantity: 2, price: 5, fee: 1 })
  const expire = tx({
    ...OPTION_META,
    type: 'EXPIRE',
    quantity: 1,
    price: 0,
    fee: 0,
    tradeDate: '2026-01-16',
  })
  const exercise = tx({
    ...OPTION_META,
    type: 'EXERCISE',
    quantity: 1,
    price: 0,
    fee: 0,
    tradeDate: '2026-01-16',
  })

  const [partial] = buildLots([buy, expire])
  assert.equal(partial.quantity, 1)
  close(partial.costBasis, 500.5)
  close(partial.avgCost, 5.005)
  close(partial.realizedPnl, -500.5)
  assert.equal(availableQuantity([buy, expire], OPTION_SYMBOL, 1), 1)

  const [closed] = buildLots([buy, expire, exercise])
  assert.equal(closed.quantity, 0)
  assert.equal(closed.costBasis, 0)
  close(closed.realizedPnl, -1001)
  assert.equal(availableQuantity([buy, expire, exercise], OPTION_SYMBOL, 1), 0)

  const issue = findOversell([
    buy,
    tx({ ...expire, id: 99, quantity: 3 }),
  ])
  assert.ok(issue)
  assert.equal(issue.available, 2)
  assert.equal(issue.requested, 3)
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

test('持仓占比以含已确认现金的总资产为分母', () => {
  const transactions = [
    tx({ symbol: 'NVDA', type: 'BUY', quantity: 40, price: 175, platformId: 1 }),
    tx({ symbol: 'AAPL', type: 'BUY', quantity: 10, price: 250, platformId: 2 }),
  ]
  const result = aggregate({
    lots: buildLots(transactions),
    quotes: new Map([['NVDA', quote('NVDA', 187.5, 185)], ['AAPL', quote('AAPL', 250, 250)]]),
    platformNames: new Map([[1, '富途'], [2, '老虎']]),
    instrumentNames: new Map(),
    cash: computeCashLedger(transactions, [
      { platformId: 1, type: 'DEPOSIT', amount: 27000, date: '2025-12-31' },
    ]),
  })

  assert.equal(result.summary.cashPartial, true)
  assert.equal(result.summary.cashBalance, 20000)
  assert.equal(result.summary.totalAssets, 30000)
  assert.equal(result.holdings.find((h) => h.symbol === 'NVDA')?.weight, 0.25)
})

test('股票与期权混合组合的市值、浮盈、今日涨跌和平台分布都使用各自乘数', () => {
  const lots = buildLots([
    tx({ symbol: 'MSFT', type: 'BUY', quantity: 10, price: 100 }),
    tx({ ...OPTION_META, type: 'BUY', quantity: 1, price: 5, fee: 0.65 }),
  ])
  const result = aggregate({
    lots,
    quotes: new Map([
      ['MSFT', quote('MSFT', 120, 110)],
      [OPTION_SYMBOL, quote(OPTION_SYMBOL, 8, 7)],
    ]),
    platformNames: new Map([[1, '富途']]),
    instrumentNames: new Map(),
  })

  const option = result.holdings.find((h) => h.symbol === OPTION_SYMBOL)!
  assert.equal(option.assetClass, 'OPTION')
  assert.equal(option.multiplier, 100)
  close(option.avgCost, 5.0065)
  close(option.marketValue!, 800)
  close(option.unrealizedPnl!, 299.35)
  close(option.dayChange!, 100)
  close(option.platforms[0].marketValue!, 800)

  close(result.summary.marketValue, 2000)
  close(result.summary.costBasis, 1500.65)
  close(result.summary.unrealizedPnl, 499.35)
  close(result.summary.dayChange, 200)
  close(result.platforms[0].marketValue, 2000)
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

test('只有还持仓的标的需要行情，清仓标的不参与抓取', () => {
  const lots = buildLots([
    tx({ symbol: 'AAPL', type: 'BUY', quantity: 10, price: 200 }),
    tx({ symbol: 'TSLA', type: 'BUY', quantity: 10, price: 100 }),
    tx({ symbol: 'TSLA', type: 'SELL', quantity: 10, price: 150, tradeDate: '2026-02-01' }),
    tx({ ...OPTION_META, type: 'BUY_TO_OPEN', quantity: 1, price: 5 }),
    tx({ ...OPTION_META, type: 'EXPIRE', quantity: 1, price: 0, tradeDate: '2026-01-16' }),
  ])

  assert.deepEqual(symbolsNeedingQuote(lots), ['AAPL'])
})

test('跨平台一多一空的合约净张数为 0，但两边都还挂着，仍要行情', () => {
  const lots = buildLots([
    tx({ ...OPTION_META, platformId: 1, type: 'BUY_TO_OPEN', quantity: 1, price: 5 }),
    tx({ ...OPTION_META, platformId: 2, type: 'SELL_TO_OPEN', quantity: 1, price: 6 }),
  ])

  assert.deepEqual(symbolsNeedingQuote(lots), [OPTION_SYMBOL])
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
  close(result.summary.costBasis, 2000, '缺价标的的成本也不能单独进入组合汇总')
  close(result.summary.unrealizedPnl, 500, '组合浮盈只汇总有价持仓，不能把缺价当作亏光')
  close(result.summary.totalPnl, 500)
  close(result.platforms[0].costBasis, 2000)
  close(result.platforms[0].unrealizedPnl, 500)
})

test('只有尚未手动定价的期权时，组合不会把权利金成本误报为全部亏损', () => {
  const lots = buildLots([
    tx({ ...OPTION_META, type: 'BUY', quantity: 1, price: 5, fee: 0.65 }),
  ])
  const result = aggregate({
    lots,
    quotes: new Map(),
    platformNames: new Map([[1, '富途']]),
    instrumentNames: new Map(),
  })

  const [option] = result.holdings
  close(option.costBasis, 500.65)
  assert.equal(option.marketValue, null)
  assert.equal(option.unrealizedPnl, null)
  assert.equal(option.totalReturn, null)
  assert.equal(result.summary.hasMissingPrice, true)
  assert.equal(result.summary.marketValue, 0)
  assert.equal(result.summary.costBasis, 0)
  assert.equal(result.summary.unrealizedPnl, 0)
  assert.equal(result.summary.unrealizedPnlPct, null)
  assert.equal(result.summary.totalPnl, 0)
  assert.equal(result.platforms[0].costBasis, 0)
  assert.equal(result.platforms[0].unrealizedPnl, 0)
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

test('聚合层：总回报 = 浮动 + 已实现 + 分红，分红单独成列', () => {
  const lots = buildLots(
    [
      tx({ symbol: 'AAPL', type: 'BUY', quantity: 100, price: 200, tradeDate: '2026-01-02' }),
      tx({ symbol: 'AAPL', type: 'DIVIDEND', quantity: 100, price: 0.25, fee: 7.5, tradeDate: '2026-03-15' }),
    ],
    AS_OF,
  )
  const result = aggregate({
    lots,
    quotes: new Map([['AAPL', quote('AAPL', 220, 218)]]),
    platformNames: new Map([[1, '富途']]),
    instrumentNames: new Map(),
  })

  const [h] = result.holdings
  close(h.quantity, 100, '分红后持股数不变')
  close(h.avgCost, 200, '分红后成本价不变')
  close(h.unrealizedPnl, 2000)
  close(h.dividendIncome, 17.5)
  close(h.totalReturn, 2017.5)
  assert.equal(h.realizedPnl, 0, '分红不能算进已实现价差')

  close(result.summary.dividendIncome, 17.5)
  close(result.summary.realizedPnl, 0)
  close(result.summary.totalPnl, 2017.5, '总回报要把分红加进来')

  const futu = result.platforms.find((p) => p.platformName === '富途')!
  close(futu.dividendIncome, 17.5, '平台分布也要带上分红')
})

test('聚合层：已清仓标的的历史分红仍计入总回报', () => {
  const lots = buildLots(
    [
      tx({ symbol: 'AAPL', type: 'BUY', quantity: 10, price: 200 }),
      tx({ symbol: 'KO', type: 'BUY', quantity: 100, price: 60, tradeDate: '2026-01-02' }),
      tx({ symbol: 'KO', type: 'DIVIDEND', quantity: 100, price: 0.48, tradeDate: '2026-03-15' }),
      tx({ symbol: 'KO', type: 'SELL', quantity: 100, price: 65, tradeDate: '2026-06-01' }),
    ],
    AS_OF,
  )
  const result = aggregate({
    lots,
    quotes: new Map([['AAPL', quote('AAPL', 200, 200)]]),
    platformNames: new Map([[1, '富途']]),
    instrumentNames: new Map(),
  })

  const ko = result.closedHoldings.find((h) => h.symbol === 'KO')!
  close(ko.dividendIncome, 48, '清仓标的的分红不能消失')
  assert.equal(ko.dividendYield, null, '清仓后市值为 0，股息率无意义')
  close(result.summary.dividendIncome, 48)
  close(result.summary.totalPnl, 548, '500 已实现 + 48 分红')
})

test('聚合层：股息率按近 12 个月分红 / 当前市值', () => {
  const lots = buildLots(
    [
      tx({ symbol: 'KO', type: 'BUY', quantity: 100, price: 60, tradeDate: '2024-01-02' }),
      tx({ symbol: 'KO', type: 'DIVIDEND', quantity: 100, price: 1, tradeDate: '2025-01-15' }), // 窗口外
      tx({ symbol: 'KO', type: 'DIVIDEND', quantity: 100, price: 2, tradeDate: '2026-01-15' }), // 窗口内
    ],
    AS_OF,
  )
  const result = aggregate({
    lots,
    quotes: new Map([['KO', quote('KO', 80, 80)]]),
    platformNames: new Map([[1, '富途']]),
    instrumentNames: new Map(),
  })
  const [ko] = result.holdings
  close(ko.dividendIncome, 300, '累计分红是全部历史')
  close(ko.dividendYield!, 200 / 8000, '股息率只看近 12 个月的 200 / 市值 8000')
})

test('聚合层：缺行情时总回报为 null，不拿分红假装完整', () => {
  const lots = buildLots(
    [
      tx({ symbol: 'NOPE', type: 'BUY', quantity: 10, price: 50 }),
      tx({ symbol: 'NOPE', type: 'DIVIDEND', quantity: 10, price: 1, tradeDate: '2026-03-15' }),
    ],
    AS_OF,
  )
  const result = aggregate({
    lots,
    quotes: new Map(),
    platformNames: new Map([[1, '富途']]),
    instrumentNames: new Map(),
  })
  const [h] = result.holdings
  assert.equal(h.totalReturn, null, '浮动盈亏未知时总回报也未知')
  assert.equal(h.dividendYield, null)
  close(h.dividendIncome, 10, '分红本身是确定的，照常展示')
})
