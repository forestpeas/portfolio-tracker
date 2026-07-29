import assert from 'node:assert/strict'
import { test } from 'node:test'
import { aggregate } from '../src/domain/aggregate.ts'
import {
  buildLots,
  findOversell,
  type LotInput,
} from '../src/domain/positions.ts'
import {
  computeCashLedger,
  type CashFlowInput,
} from '../src/domain/returns.ts'
import { validateTransactionInput } from '../src/domain/transaction-validation.ts'
import type { Quote } from '../src/domain/types.ts'

let nextId = 1

function tx(
  input: Partial<LotInput> & Pick<LotInput, 'type' | 'quantity' | 'price'>,
): LotInput {
  return {
    id: input.id ?? nextId++,
    platformId: input.platformId ?? 1,
    symbol: input.symbol ?? 'AAPL',
    tradeDate: input.tradeDate ?? '2026-01-02',
    fee: input.fee ?? 0,
    ...input,
  } as LotInput
}

function cash(
  input: Partial<CashFlowInput> & Pick<CashFlowInput, 'type' | 'amount'>,
): CashFlowInput {
  return {
    platformId: input.platformId ?? 1,
    date: input.date ?? '2026-01-01',
    ...input,
  }
}

function close(actual: number | null, expected: number, message?: string): void {
  assert.ok(actual !== null, message ?? `expected ${expected}, got null`)
  assert.ok(
    Math.abs(actual - expected) < 0.005,
    message ?? `expected ${expected}, got ${actual}`,
  )
}

function quote(symbol: string, price: number): Quote {
  return {
    symbol,
    price,
    prevClose: price,
    marketTime: null,
    fetchedAt: '2026-01-03T10:00:00.000Z',
    source: 'manual',
    isManual: true,
    manualSetAt: '2026-01-03T10:00:00.000Z',
    stale: false,
  }
}

const CALL_SYMBOL = 'AAPL  260116C00150000'
const PUT_SYMBOL = 'AAPL  260116P00150000'

const CALL_META = {
  symbol: CALL_SYMBOL,
  assetClass: 'OPTION' as const,
  multiplier: 100,
  underlyingSymbol: 'AAPL',
  expiry: '2026-01-16',
  strike: 150,
  optionRight: 'CALL' as const,
}

const PUT_META = {
  ...CALL_META,
  symbol: PUT_SYMBOL,
  optionRight: 'PUT' as const,
}

function optionPortfolio(
  transactions: readonly LotInput[],
  optionSymbol: string,
  price: number,
  cashFlows: readonly CashFlowInput[] = [],
) {
  return aggregate({
    lots: buildLots(transactions),
    quotes: new Map([[optionSymbol, quote(optionSymbol, price)]]),
    platformNames: new Map([[1, '券商 A'], [2, '券商 B']]),
    instrumentNames: new Map(),
    cash: computeCashLedger(transactions, cashFlows),
  })
}

test('卖出开仓收到净权利金，买入平仓支付回补权利金并结算盈利', () => {
  const sellToOpen = tx({
    ...PUT_META,
    type: 'SELL_TO_OPEN',
    quantity: 1,
    price: 5,
    fee: 0.65,
  })
  const openTransactions = [sellToOpen]
  const [openLot] = buildLots(openTransactions)
  const openCash = computeCashLedger(openTransactions, [])

  assert.equal(findOversell(openTransactions), null)
  assert.equal(openLot.quantity, -1)
  assert.equal(openLot.optionPosition, 'SHORT')
  close(openLot.costBasis, -499.35)
  close(openLot.avgCost, 4.9935)
  close(openLot.openingPremium, 499.35)
  close(openCash.sellProceeds, 499.35)
  close(openCash.buyCost, 0)
  close(openCash.balance, 499.35)
  close(openCash.byPlatform.get(1) ?? null, 499.35)
  assert.equal(openCash.tracked, true, '卖出开仓是已知现金来源，不需要凭空补一笔入金')

  const buyToClose = tx({
    ...PUT_META,
    type: 'BUY_TO_CLOSE',
    quantity: 1,
    price: 2,
    fee: 0.65,
    tradeDate: '2026-01-03',
  })
  const closedTransactions = [sellToOpen, buyToClose]
  const [closedLot] = buildLots(closedTransactions)
  const closedCash = computeCashLedger(closedTransactions, [])

  assert.equal(findOversell(closedTransactions), null)
  assert.equal(closedLot.quantity, 0)
  assert.equal(closedLot.costBasis, 0)
  assert.equal(closedLot.openingPremium, 0)
  close(closedLot.realizedPnl, 298.7)
  close(closedCash.sellProceeds, 499.35)
  close(closedCash.buyCost, 200.65)
  close(closedCash.balance, 298.7)
  close(closedCash.byPlatform.get(1) ?? null, 298.7)
  assert.equal(closedCash.tracked, true)
})

test('卖出开仓费用不能超过收到的总权利金', () => {
  assert.throws(
    () => validateTransactionInput({
      type: 'SELL_TO_OPEN',
      quantity: 1,
      price: 0.01,
      fee: 1.01,
      multiplier: 100,
    }),
    /费用不能超过收到的权利金/,
  )
})

test('空头净权利金在半分边界按正负对称舍入', () => {
  const sellToOpen = tx({
    ...PUT_META,
    type: 'SELL_TO_OPEN',
    quantity: 1,
    price: 5,
    fee: 0.005,
  })
  const [openLot] = buildLots([sellToOpen])
  const openCash = computeCashLedger([sellToOpen], [])

  assert.equal(openLot.costBasis, -500)
  assert.equal(openLot.openingPremium, 500)
  assert.equal(openCash.sellProceeds, 500)
  assert.equal(openCash.balance, 500)

  const expire = tx({
    ...PUT_META,
    type: 'EXPIRE',
    quantity: 1,
    price: 0,
    fee: 0,
    tradeDate: '2026-01-16',
  })
  const [expiredLot] = buildLots([sellToOpen, expire])
  assert.equal(expiredLot.costBasis, 0)
  assert.equal(expiredLot.openingPremium, 0)
  assert.equal(expiredLot.realizedPnl, 500)
})

test('部分买入平仓按比例释放净权利金，多次卖出开仓费用按剩余张数加权', () => {
  const transactions = [
    tx({ ...PUT_META, type: 'SELL_TO_OPEN', quantity: 1, price: 5, fee: 1 }),
    tx({ ...PUT_META, type: 'SELL_TO_OPEN', quantity: 1, price: 3, fee: 1, tradeDate: '2026-01-03' }),
    tx({ ...PUT_META, type: 'BUY_TO_CLOSE', quantity: 1, price: 2, fee: 1, tradeDate: '2026-01-04' }),
  ]
  const [lot] = buildLots(transactions)

  assert.equal(findOversell(transactions), null)
  assert.equal(lot.quantity, -1)
  close(lot.costBasis, -399)
  close(lot.openingPremium, 399)
  close(lot.realizedPnl, 198)
  close(lot.avgCost, 3.99)
})

test('明确的买入开仓和卖出平仓保持多头期权原有成本、现金与盈亏口径', () => {
  const transactions = [
    tx({
      ...CALL_META,
      type: 'BUY_TO_OPEN',
      quantity: 1,
      price: 5,
      fee: 0.65,
    }),
    tx({
      ...CALL_META,
      type: 'SELL_TO_CLOSE',
      quantity: 1,
      price: 8,
      fee: 0.65,
      tradeDate: '2026-01-03',
    }),
  ]
  const [lot] = buildLots(transactions)
  const ledger = computeCashLedger(
    transactions,
    [cash({ type: 'DEPOSIT', amount: 500.65 })],
  )

  assert.equal(findOversell(transactions), null)
  assert.equal(lot.quantity, 0)
  assert.equal(lot.costBasis, 0)
  close(lot.realizedPnl, 298.7)
  close(ledger.buyCost, 500.65)
  close(ledger.sellProceeds, 799.35)
  close(ledger.balance, 799.35)
})

test('卖出平仓不能越过多头零点，买入平仓也不能越过空头零点', () => {
  const long = tx({
    ...CALL_META,
    type: 'BUY_TO_OPEN',
    quantity: 1,
    price: 5,
  })
  const excessiveSellToClose = tx({
    ...CALL_META,
    type: 'SELL_TO_CLOSE',
    quantity: 2,
    price: 8,
    tradeDate: '2026-01-03',
  })
  const longIssue = findOversell([long, excessiveSellToClose])
  assert.ok(longIssue)
  assert.equal(longIssue.transactionId, excessiveSellToClose.id)
  assert.equal(longIssue.available, 1)
  assert.equal(longIssue.requested, 2)

  const short = tx({
    ...PUT_META,
    type: 'SELL_TO_OPEN',
    quantity: 1,
    price: 5,
  })
  const excessiveBuyToClose = tx({
    ...PUT_META,
    type: 'BUY_TO_CLOSE',
    quantity: 2,
    price: 2,
    tradeDate: '2026-01-03',
  })
  const shortIssue = findOversell([short, excessiveBuyToClose])
  assert.ok(shortIssue)
  assert.equal(shortIssue.transactionId, excessiveBuyToClose.id)
  assert.equal(shortIssue.available, 1)
  assert.equal(shortIssue.requested, 2)

  assert.ok(findOversell([excessiveSellToClose]), '没有多头时不能卖出平仓')
  assert.ok(findOversell([excessiveBuyToClose]), '没有空头时不能买入平仓')
})

test('空头到期作废把未实现净权利金转为已实现收益且不产生额外现金', () => {
  const sellToOpen = tx({
    ...PUT_META,
    type: 'SELL_TO_OPEN',
    quantity: 1,
    price: 5,
    fee: 0.65,
  })
  const before = computeCashLedger([sellToOpen], [])
  const expire = tx({
    ...PUT_META,
    type: 'EXPIRE',
    quantity: 1,
    price: 0,
    fee: 0,
    tradeDate: '2026-01-16',
  })
  const transactions = [sellToOpen, expire]
  const [lot] = buildLots(transactions)
  const after = computeCashLedger(transactions, [])

  assert.equal(findOversell(transactions), null)
  assert.equal(lot.quantity, 0)
  assert.equal(lot.costBasis, 0)
  assert.equal(lot.openingPremium, 0)
  close(lot.realizedPnl, 499.35)
  assert.equal(after.balance, before.balance)
  assert.equal(after.sellProceeds, before.sellProceeds)
  assert.equal(after.buyCost, before.buyCost)
  assert.equal(after.byPlatform.get(1), before.byPlatform.get(1))
})

test('被指派只核销期权空头，股票与现金变化留给独立的正股流水', () => {
  const sellToOpen = tx({
    ...CALL_META,
    type: 'SELL_TO_OPEN',
    quantity: 1,
    price: 5,
    fee: 0.65,
  })
  const before = computeCashLedger([sellToOpen], [])
  const assign = tx({
    ...CALL_META,
    type: 'ASSIGN',
    quantity: 1,
    price: 0,
    fee: 0,
    tradeDate: '2026-01-16',
  })
  const transactions = [sellToOpen, assign]
  const [lot] = buildLots(transactions)
  const after = computeCashLedger(transactions, [])

  assert.equal(findOversell(transactions), null)
  assert.equal(lot.quantity, 0)
  assert.equal(lot.costBasis, 0)
  close(lot.realizedPnl, 499.35)
  assert.equal(after.balance, before.balance)
  assert.equal(after.sellProceeds, before.sellProceeds)
  assert.equal(after.buyCost, before.buyCost)
  assert.equal(after.byPlatform.get(1), before.byPlatform.get(1))
})

for (const terminal of ['EXPIRE', 'ASSIGN'] as const) {
  test(`空头部分 ${terminal} 按比例结转净权利金并保留剩余空头`, () => {
    const meta = terminal === 'EXPIRE' ? PUT_META : CALL_META
    const sellToOpen = tx({
      ...meta,
      type: 'SELL_TO_OPEN',
      quantity: 2,
      price: 5,
      fee: 1.3,
    })
    const before = computeCashLedger([sellToOpen], [])
    const transactions = [
      sellToOpen,
      tx({
        ...meta,
        type: terminal,
        quantity: 1,
        price: 0,
        fee: 0,
        tradeDate: '2026-01-16',
      }),
    ]
    const [lot] = buildLots(transactions)
    const after = computeCashLedger(transactions, [])

    assert.equal(findOversell(transactions), null)
    assert.equal(lot.quantity, -1)
    assert.equal(lot.optionPosition, 'SHORT')
    close(lot.costBasis, -499.35)
    close(lot.openingPremium, 499.35)
    close(lot.avgCost, 4.9935)
    close(lot.realizedPnl, 499.35)
    assert.equal(after.balance, before.balance)
    assert.equal(after.sellProceeds, before.sellProceeds)
    assert.equal(after.buyCost, before.buyCost)
    assert.equal(after.byPlatform.get(1), before.byPlatform.get(1))
  })
}

test('空头期权以负市值表示回补负债，浮盈和总资产包含已收权利金', () => {
  const transactions = [
    tx({
      ...PUT_META,
      type: 'SELL_TO_OPEN',
      quantity: 1,
      price: 5,
      fee: 0.65,
    }),
  ]
  const result = optionPortfolio(transactions, PUT_SYMBOL, 2)

  assert.equal(result.closedHoldings.length, 0)
  assert.equal(result.holdings.length, 1)
  const [holding] = result.holdings
  assert.equal(holding.quantity, -1)
  assert.equal(holding.optionPosition, 'SHORT')
  close(holding.openingPremium, 499.35)
  close(holding.costBasis, -499.35)
  close(holding.marketValue, -200)
  close(holding.unrealizedPnl, 299.35)
  close(holding.totalReturn, 299.35)

  close(result.summary.marketValue, -200)
  close(result.summary.costBasis, -499.35)
  close(result.summary.unrealizedPnl, 299.35)
  close(result.summary.cashBalance, 499.35)
  close(result.summary.totalAssets, 299.35)
  assert.equal(result.summary.holdingCount, 1)

  const platform = result.platforms.find((item) => item.platformId === 1)!
  close(platform.marketValue, -200)
  close(platform.cashBalance, 499.35)
  close(platform.totalAssets, 299.35)
  assert.equal(platform.holdingCount, 1)
})

test('Covered Call 随同平台正股和空头张数变化动态重算', () => {
  const stockBuy = tx({
    symbol: 'AAPL',
    type: 'BUY',
    quantity: 100,
    price: 100,
    tradeDate: '2026-01-01',
  })
  const firstShort = tx({
    ...CALL_META,
    type: 'SELL_TO_OPEN',
    quantity: 1,
    price: 5,
    fee: 0.65,
    tradeDate: '2026-01-02',
  })
  const covered = optionPortfolio([stockBuy, firstShort], CALL_SYMBOL, 2)
  const coveredCall = covered.holdings.find((item) => item.symbol === CALL_SYMBOL)!

  assert.equal(coveredCall.coverageStatus, 'COVERED')
  assert.equal(coveredCall.coveredQuantity, 1)
  assert.equal(coveredCall.uncoveredQuantity, 0)
  assert.equal(coveredCall.underlyingSharesRequired, 100)
  assert.equal(coveredCall.cashCollateralRequired, 0)
  assert.equal(coveredCall.platforms[0].coverageStatus, 'COVERED')

  const secondShort = tx({
    ...CALL_META,
    type: 'SELL_TO_OPEN',
    quantity: 1,
    price: 4,
    fee: 0.65,
    tradeDate: '2026-01-03',
  })
  const partlyCovered = optionPortfolio(
    [stockBuy, firstShort, secondShort],
    CALL_SYMBOL,
    2,
  )
  const twoCalls = partlyCovered.holdings.find((item) => item.symbol === CALL_SYMBOL)!
  assert.equal(twoCalls.quantity, -2)
  assert.equal(twoCalls.coverageStatus, 'NAKED_OR_MARGIN')
  assert.equal(twoCalls.coveredQuantity, 1)
  assert.equal(twoCalls.uncoveredQuantity, 1)
  assert.equal(twoCalls.underlyingSharesRequired, 200)

  const buyToClose = tx({
    ...CALL_META,
    type: 'BUY_TO_CLOSE',
    quantity: 1,
    price: 2,
    fee: 0.65,
    tradeDate: '2026-01-04',
  })
  const coveredAgain = optionPortfolio(
    [stockBuy, firstShort, secondShort, buyToClose],
    CALL_SYMBOL,
    2,
  )
  const remainingCall = coveredAgain.holdings.find((item) => item.symbol === CALL_SYMBOL)!
  assert.equal(remainingCall.quantity, -1)
  assert.equal(remainingCall.coverageStatus, 'COVERED')
  assert.equal(remainingCall.coveredQuantity, 1)
  assert.equal(remainingCall.uncoveredQuantity, 0)

  const stockSell = tx({
    symbol: 'AAPL',
    type: 'SELL',
    quantity: 100,
    price: 110,
    tradeDate: '2026-01-05',
  })
  const noLongerCovered = optionPortfolio(
    [stockBuy, firstShort, secondShort, buyToClose, stockSell],
    CALL_SYMBOL,
    2,
  )
  const nakedCall = noLongerCovered.holdings.find((item) => item.symbol === CALL_SYMBOL)!
  assert.equal(nakedCall.coverageStatus, 'NAKED_OR_MARGIN')
  assert.equal(nakedCall.coveredQuantity, 0)
  assert.equal(nakedCall.uncoveredQuantity, 1)
})

test('Covered Call 只使用同平台正股，其他平台的同名股票不能充当覆盖', () => {
  const transactions = [
    tx({
      symbol: 'AAPL',
      platformId: 2,
      type: 'BUY',
      quantity: 100,
      price: 100,
      tradeDate: '2026-01-01',
    }),
    tx({
      ...CALL_META,
      platformId: 1,
      type: 'SELL_TO_OPEN',
      quantity: 1,
      price: 5,
      tradeDate: '2026-01-02',
    }),
  ]
  const result = optionPortfolio(transactions, CALL_SYMBOL, 2)
  const call = result.holdings.find((item) => item.symbol === CALL_SYMBOL)!

  assert.equal(call.coverageStatus, 'NAKED_OR_MARGIN')
  assert.equal(call.coveredQuantity, 0)
  assert.equal(call.uncoveredQuantity, 1)
})

test('Cash-Secured Put 按同平台当前现金和潜在行权金额动态重算', () => {
  const sellToOpen = tx({
    ...PUT_META,
    type: 'SELL_TO_OPEN',
    quantity: 1,
    price: 5,
    fee: 0.65,
    tradeDate: '2026-01-02',
  })
  const deposit = cash({
    type: 'DEPOSIT',
    amount: 15_000,
    platformId: 1,
    date: '2026-01-01',
  })
  const secured = optionPortfolio([sellToOpen], PUT_SYMBOL, 2, [deposit])
  const securedPut = secured.holdings.find((item) => item.symbol === PUT_SYMBOL)!

  assert.equal(securedPut.coverageStatus, 'CASH_SECURED')
  assert.equal(securedPut.coveredQuantity, 1)
  assert.equal(securedPut.uncoveredQuantity, 0)
  assert.equal(securedPut.underlyingSharesRequired, 0)
  close(securedPut.cashCollateralRequired, 15_000)
  assert.equal(securedPut.platforms[0].coverageStatus, 'CASH_SECURED')

  const withdraw = cash({
    type: 'WITHDRAW',
    amount: 1_000,
    platformId: 1,
    date: '2026-01-03',
  })
  const margin = optionPortfolio([sellToOpen], PUT_SYMBOL, 2, [deposit, withdraw])
  const marginPut = margin.holdings.find((item) => item.symbol === PUT_SYMBOL)!

  close(margin.summary.cashBalance, 14_499.35)
  assert.equal(marginPut.coverageStatus, 'NAKED_OR_MARGIN')
  assert.equal(marginPut.coveredQuantity, 0)
  assert.equal(marginPut.uncoveredQuantity, 1)
  close(marginPut.cashCollateralRequired, 15_000)
})

test('Cash-Secured Put 只使用同平台现金，其他平台余额不能充当担保', () => {
  const sellToOpen = tx({
    ...PUT_META,
    platformId: 1,
    type: 'SELL_TO_OPEN',
    quantity: 1,
    price: 5,
    fee: 0.65,
  })
  const result = optionPortfolio(
    [sellToOpen],
    PUT_SYMBOL,
    2,
    [cash({ type: 'DEPOSIT', amount: 15_000, platformId: 2 })],
  )
  const put = result.holdings.find((item) => item.symbol === PUT_SYMBOL)!

  assert.equal(put.coverageStatus, 'NAKED_OR_MARGIN')
  assert.equal(put.coveredQuantity, 0)
  assert.equal(put.uncoveredQuantity, 1)
  close(put.cashCollateralRequired, 15_000)
})

test('不同 Call 合约共享正股时不会重复宣称 Covered', () => {
  const secondCall = {
    ...CALL_META,
    symbol: 'AAPL  260220C00160000',
    expiry: '2026-02-20',
    strike: 160,
  }
  const result = aggregate({
    lots: buildLots([
      tx({ symbol: 'AAPL', type: 'BUY', quantity: 100, price: 100, tradeDate: '2026-01-01' }),
      tx({ ...CALL_META, type: 'SELL_TO_OPEN', quantity: 1, price: 5 }),
      tx({ ...secondCall, type: 'SELL_TO_OPEN', quantity: 1, price: 4 }),
    ]),
    quotes: new Map([
      [CALL_SYMBOL, quote(CALL_SYMBOL, 2)],
      [secondCall.symbol, quote(secondCall.symbol, 2)],
    ]),
    platformNames: new Map([[1, '券商 A']]),
    instrumentNames: new Map(),
  })
  const calls = result.holdings.filter((holding) => holding.assetClass === 'OPTION')

  assert.equal(calls.reduce((sum, holding) => sum + holding.coveredQuantity, 0), 1)
  assert.equal(calls.reduce((sum, holding) => sum + holding.uncoveredQuantity, 0), 1)
})

test('不同 Put 合约共享现金时不会重复宣称 Cash-Secured', () => {
  const secondPut = {
    ...PUT_META,
    symbol: 'AAPL  260220P00150000',
    expiry: '2026-02-20',
  }
  const transactions = [
    tx({ ...PUT_META, type: 'SELL_TO_OPEN', quantity: 1, price: 5 }),
    tx({ ...secondPut, type: 'SELL_TO_OPEN', quantity: 1, price: 4 }),
  ]
  const result = aggregate({
    lots: buildLots(transactions),
    quotes: new Map([
      [PUT_SYMBOL, quote(PUT_SYMBOL, 2)],
      [secondPut.symbol, quote(secondPut.symbol, 2)],
    ]),
    platformNames: new Map([[1, '券商 A']]),
    instrumentNames: new Map(),
    cash: computeCashLedger(transactions, [cash({ type: 'DEPOSIT', amount: 30_000 })]),
  })
  const puts = result.holdings.filter((holding) => holding.assetClass === 'OPTION')

  assert.equal(puts.reduce((sum, holding) => sum + holding.coveredQuantity, 0), 2)
  assert.equal(puts.reduce((sum, holding) => sum + holding.cashCollateralRequired, 0), 30_000)

  const insufficient = aggregate({
    lots: buildLots(transactions),
    quotes: new Map([
      [PUT_SYMBOL, quote(PUT_SYMBOL, 2)],
      [secondPut.symbol, quote(secondPut.symbol, 2)],
    ]),
    platformNames: new Map([[1, '券商 A']]),
    instrumentNames: new Map(),
    cash: computeCashLedger(transactions, [cash({ type: 'DEPOSIT', amount: 15_000 })]),
  })
  const insufficientPuts = insufficient.holdings.filter((holding) => holding.assetClass === 'OPTION')
  assert.equal(insufficientPuts.reduce((sum, holding) => sum + holding.coveredQuantity, 0), 1)
  assert.equal(insufficientPuts.reduce((sum, holding) => sum + holding.uncoveredQuantity, 0), 1)
})

test('同一合约跨平台一多一空即使净张数为零仍保留为 MIXED 持仓', () => {
  const transactions = [
    tx({ ...CALL_META, platformId: 1, type: 'BUY_TO_OPEN', quantity: 1, price: 5 }),
    tx({ ...CALL_META, platformId: 2, type: 'SELL_TO_OPEN', quantity: 1, price: 4 }),
  ]
  const result = aggregate({
    lots: buildLots(transactions),
    quotes: new Map([[CALL_SYMBOL, quote(CALL_SYMBOL, 3)]]),
    platformNames: new Map([[1, '券商 A'], [2, '券商 B']]),
    instrumentNames: new Map(),
    cash: computeCashLedger(transactions, [cash({ type: 'DEPOSIT', amount: 501, platformId: 1 })]),
  })
  const holding = result.holdings.find((item) => item.symbol === CALL_SYMBOL)!

  assert.ok(holding)
  assert.equal(holding.quantity, 0)
  assert.equal(holding.optionPosition, 'MIXED')
  assert.equal(holding.platforms.length, 2)
  assert.equal(holding.marketValue, 0)
  assert.deepEqual(
    result.platforms.map((platform) => [platform.platformId, platform.marketValue, platform.weight]),
    [
      [1, 300, 0.5],
      [2, -300, 0.5],
    ],
  )
})
