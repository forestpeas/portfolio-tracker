import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, test } from 'node:test'

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'portfolio-snapshots-'))
process.env.PORTFOLIO_DB = path.join(tempDir, 'test.db')

const { db, migrate } = await import('../src/db/index.ts')
const {
  addBenchmarkRetryRange,
  benchmarkRetryRange,
  clearBenchmarkRetryRange,
  getDailySnapshot,
  listDailyPrices,
  listDailySnapshots,
  listSnapshotValuationIssueRanges,
  marketDataRetryPlan,
  marketDataFetchStates,
  replaceMarketSplits,
  setMarketDataFetchState,
  snapshotState,
  upsertDailyPrices,
  upsertDailySnapshot,
} = await import('../src/repo/daily-snapshots.ts')
const { insertCashFlow, updateCashFlow, deleteCashFlow } = await import('../src/repo/cash-flows.ts')
const { insertTransaction, updateTransaction, deleteTransaction } = await import('../src/repo/transactions.ts')
const { MarketSplitHistoryUnavailableError } = await import('../src/services/market-splits.ts')
const {
  currentTwr,
  drainSnapshotJobs,
  getSnapshotSeries,
  queueTodaySnapshot,
  queueSnapshotRebuild,
  rebuildSnapshotFromCachedPrices,
  rebuildSnapshots,
  resetSnapshotRuntimeStateForTests,
  setHistoricalPriceProviderForTests,
  setMarketSplitProviderForTests,
} = await import('../src/services/snapshots.ts')
const { earliestUndiagnosedMissingSnapshot } = await import('../src/repo/daily-snapshots.ts')

let platformId = 0
let secondPlatformId = 0

before(() => {
  migrate()
  platformId = Number(db.prepare(
    `INSERT INTO platforms (name, note, sort_order, created_at)
     VALUES ('测试平台', NULL, 1, '2026-01-01T00:00:00.000Z')`,
  ).run().lastInsertRowid)
  secondPlatformId = Number(db.prepare(
    `INSERT INTO platforms (name, note, sort_order, created_at)
     VALUES ('测试平台 2', NULL, 2, '2026-01-01T00:00:00.000Z')`,
  ).run().lastInsertRowid)
  db.prepare(
    `INSERT INTO instruments
       (symbol, name, exchange, currency, updated_at, asset_class, multiplier,
        underlying_symbol, expiry, strike, option_right)
     VALUES ('AAPL', 'Apple', 'NASDAQ', 'USD', 'x', 'STOCK', 1,
             NULL, NULL, NULL, NULL)`,
  ).run()
})

after(async () => {
  await drainSnapshotJobs()
  resetSnapshotRuntimeStateForTests()
  setHistoricalPriceProviderForTests(null)
  setMarketSplitProviderForTests(null)
  db.close()
  fs.rmSync(tempDir, { recursive: true, force: true })
})

function seedSnapshot(
  date: string,
  totalAssets = 1,
  overrides: Partial<Parameters<typeof upsertDailySnapshot>[0]> = {},
): void {
  upsertDailySnapshot({
    date,
    marketValue: totalAssets,
    costBasis: 1,
    unrealizedPnl: totalAssets - 1,
    realizedPnl: 0,
    dividendIncome: 0,
    cashBalance: 0,
    totalAssets,
    cashTracked: true,
    hasMissingPrice: false,
    ...overrides,
  })
}

function resetFixture(): void {
  resetSnapshotRuntimeStateForTests()
  db.prepare('DELETE FROM daily_snapshots').run()
  db.prepare('DELETE FROM daily_prices').run()
  db.prepare('DELETE FROM market_splits').run()
  db.prepare('DELETE FROM market_split_coverage').run()
  db.prepare('DELETE FROM transactions').run()
  db.prepare('DELETE FROM cash_flows').run()
  db.prepare('DELETE FROM quotes').run()
  db.prepare('DELETE FROM manual_historical_prices').run()
  db.prepare('DELETE FROM market_data_fetch_state').run()
  db.prepare("DELETE FROM instruments WHERE symbol <> 'AAPL'").run()
  db.prepare('UPDATE snapshot_state SET dirty_from = NULL').run()
  db.prepare('UPDATE benchmark_price_state SET retry_from = NULL, retry_to = NULL').run()
}

function dateFromToday(days: number): string {
  const date = new Date(`${new Date().toLocaleDateString('en-CA')}T00:00:00Z`)
  date.setUTCDate(date.getUTCDate() + days)
  return date.toISOString().slice(0, 10)
}

function seedFreshQuotes(symbols: readonly string[]): void {
  const fetchedAt = new Date().toISOString()
  const statement = db.prepare(
    `INSERT INTO quotes (symbol, price, prev_close, market_time, fetched_at, source)
     VALUES (?, 100, 99, ?, ?, 'test')`,
  )
  for (const symbol of symbols) statement.run(symbol, fetchedAt, fetchedAt)
}

function seedManualQuotes(symbols: readonly string[]): void {
  const setAt = new Date().toISOString()
  const statement = db.prepare(
    `INSERT INTO quotes (symbol, manual_price, manual_set_at)
     VALUES (?, 100, ?)
     ON CONFLICT(symbol) DO UPDATE SET
       manual_price = excluded.manual_price,
       manual_set_at = excluded.manual_set_at`,
  )
  for (const symbol of symbols) statement.run(symbol, setAt)
}

function splitInput(tradeDate: string, ratio: number, targetPlatformId = platformId) {
  return {
    platformId: targetPlatformId,
    symbol: 'AAPL',
    type: 'SPLIT' as const,
    tradeDate,
    quantity: ratio,
    price: 0,
    fee: 0,
    note: null,
  }
}

function txInput(tradeDate: string) {
  return {
    platformId,
    symbol: 'AAPL',
    type: 'BUY' as const,
    tradeDate,
    quantity: 10,
    price: 50,
    fee: 1,
    note: null,
  }
}

function splitHistory(
  symbol: string,
  from: string,
  to: string,
  splits: { date: string; ratio: number }[] = [],
) {
  return {
    symbol,
    coveredFrom: from,
    coveredTo: to,
    source: 'test',
    splits: splits.map((split) => ({ ...split, source: 'test' })),
  }
}

function seedMarketSplits(
  symbol: string,
  from: string,
  to: string,
  splits: { date: string; ratio: number }[] = [],
): void {
  replaceMarketSplits(
    symbol,
    splits.map((split) => ({ ...split, source: 'test' })),
    { coveredFrom: from, coveredTo: to, source: 'test' },
  )
}

function close(actual: number, expected: number): void {
  assert.ok(Math.abs(actual - expected) < 0.005, `expected ${expected}, got ${actual}`)
}

test('空账户忽略调用方给出的历史起点，不生成无意义快照', async () => {
  resetFixture()
  let historicalCalls = 0
  setHistoricalPriceProviderForTests(async () => {
    historicalCalls += 1
    return []
  })

  const result = await rebuildSnapshots({ from: '0001-01-01', to: dateFromToday(0) })

  assert.deepEqual(result, {
    generated: 0,
    from: null,
    to: dateFromToday(0),
    completed: true,
  })
  assert.equal(historicalCalls, 0)
  assert.deepEqual(listDailySnapshots(), [])
  assert.equal(snapshotState().dirtyFrom, null)
  setHistoricalPriceProviderForTests(null)
})

test('只有未来流水时不生成今天的空快照，也不把 TWR 标成重建中', async () => {
  resetFixture()
  const future = dateFromToday(1)
  insertCashFlow({ platformId, type: 'DEPOSIT', amount: 1000, date: future, note: null })
  let historicalCalls = 0
  setHistoricalPriceProviderForTests(async () => {
    historicalCalls += 1
    return []
  })

  queueTodaySnapshot()
  await drainSnapshotJobs()

  assert.equal(historicalCalls, 0)
  assert.deepEqual(listDailySnapshots(), [])
  assert.deepEqual(currentTwr(), {
    value: null,
    unavailable: 'NOT_ENOUGH_SNAPSHOTS',
  })
  setHistoricalPriceProviderForTests(null)
})

test('009 迁移创建受约束的日价与快照表，同日写入幂等覆盖', () => {
  upsertDailyPrices([
    { symbol: 'AAPL', date: '2026-01-02', close: 60, source: 'test', priceBasis: 'RAW', adjustedThrough: null },
    { symbol: 'AAPL', date: '2026-01-02', close: 61, source: 'test-2', priceBasis: 'RAW', adjustedThrough: null },
  ])
  const prices = listDailyPrices(['AAPL'], '2026-01-01', '2026-01-03')
  assert.equal(prices.length, 1)
  assert.equal(prices[0].close, 61)

  seedSnapshot('2026-01-02')
  const replaced = upsertDailySnapshot({
    date: '2026-01-02',
    marketValue: 2,
    costBasis: 1,
    unrealizedPnl: 1,
    realizedPnl: 0,
    dividendIncome: 0,
    cashBalance: 0,
    totalAssets: 2,
    cashTracked: true,
    hasMissingPrice: false,
  })
  assert.equal(listDailySnapshots('2026-01-02', '2026-01-02').length, 1)
  assert.equal(replaced.marketValue, 2)
  assert.throws(
    () => db.prepare(
      `INSERT INTO daily_prices (
         symbol, date, close, source, price_basis, adjusted_through, fetched_at
       ) VALUES ('BAD', '2026/01/01', 1, 'test', 'RAW', NULL, 'x')`,
    ).run(),
    /CHECK constraint/,
  )
})

test('基准重试包络清除中段时不丢失右侧待重试区间', () => {
  resetFixture()
  addBenchmarkRetryRange('SPY', '2026-01-01', '2026-01-10')

  clearBenchmarkRetryRange('SPY', '2026-01-04', '2026-01-06')

  assert.deepEqual(benchmarkRetryRange('SPY'), {
    from: '2026-01-01',
    to: '2026-01-10',
  })
})

test('单日快照严格截断未来流水，并按日价算出市值、成本、浮盈与现金', () => {
  db.prepare('DELETE FROM daily_snapshots').run()
  db.prepare('DELETE FROM transactions').run()
  db.prepare('DELETE FROM cash_flows').run()
  insertCashFlow({
    platformId,
    type: 'DEPOSIT',
    amount: 1000,
    date: '2026-01-01',
    note: null,
  })
  insertTransaction(txInput('2026-01-02'))
  insertTransaction({ ...txInput('2026-01-04'), quantity: 1, price: 100 })
  upsertDailyPrices([
    { symbol: 'AAPL', date: '2026-01-03', close: 60, source: 'test', priceBasis: 'RAW', adjustedThrough: null },
  ])

  const result = rebuildSnapshotFromCachedPrices('2026-01-03')
  close(result.marketValue, 600)
  close(result.costBasis, 501)
  close(result.unrealizedPnl, 99)
  close(result.realizedPnl, 0)
  close(result.cashBalance, 499)
  close(result.totalAssets, 1099)
  assert.equal(result.cashTracked, true)
  assert.equal(result.hasMissingPrice, false)
})

test('缺日价或现金来源不足时保留明确的不完整标记', () => {
  db.prepare('DELETE FROM daily_snapshots').run()
  db.prepare('DELETE FROM transactions').run()
  db.prepare('DELETE FROM cash_flows').run()
  db.prepare("DELETE FROM daily_prices WHERE symbol = 'AAPL'").run()
  insertTransaction(txInput('2026-02-01'))
  const missing = rebuildSnapshotFromCachedPrices('2026-02-02')
  assert.equal(missing.cashTracked, false)
  assert.equal(missing.hasMissingPrice, true)
  assert.equal(missing.cashBalance, 0, '不可靠的买卖净额不能伪装成现金余额')
})

test('拆股调整历史价按市场事件去重，拆股日不会产生虚假倍增', () => {
  db.prepare('DELETE FROM daily_snapshots').run()
  db.prepare('DELETE FROM transactions').run()
  db.prepare('DELETE FROM cash_flows').run()
  db.prepare("DELETE FROM daily_prices WHERE symbol = 'AAPL'").run()
  for (const id of [platformId, secondPlatformId]) {
    insertCashFlow({ platformId: id, type: 'DEPOSIT', amount: 20000, date: '2020-08-01', note: null })
  }
  insertTransaction({ ...txInput('2020-08-01'), quantity: 10, price: 100, fee: 0 })
  insertTransaction({ ...txInput('2020-08-01'), platformId: secondPlatformId, quantity: 20, price: 100, fee: 0 })
  for (const id of [platformId, secondPlatformId]) {
    insertTransaction({
      platformId: id,
      symbol: 'AAPL',
      type: 'SPLIT',
      tradeDate: '2020-08-31',
      quantity: 4,
      price: 0,
      fee: 0,
      note: null,
    })
  }
  upsertDailyPrices([
    {
      symbol: 'AAPL',
      date: '2020-08-28',
      close: 124.8075,
      source: 'nasdaq',
      priceBasis: 'SPLIT_ADJUSTED',
      adjustedThrough: '2026-07-29',
    },
    {
      symbol: 'AAPL',
      date: '2020-08-31',
      close: 129.04,
      source: 'nasdaq',
      priceBasis: 'SPLIT_ADJUSTED',
      adjustedThrough: '2026-07-29',
    },
  ])
  seedMarketSplits('AAPL', '2020-08-01', '2026-07-29', [
    { date: '2020-08-31', ratio: 4 },
  ])

  close(rebuildSnapshotFromCachedPrices('2020-08-28').marketValue, 14976.9)
  close(rebuildSnapshotFromCachedPrices('2020-08-31').marketValue, 15484.8)
})

test('拆股日若只能向前沿用拆股前交易日价格，快照明确标记缺价', () => {
  db.prepare('DELETE FROM daily_snapshots').run()
  db.prepare("DELETE FROM daily_prices WHERE symbol = 'AAPL'").run()
  upsertDailyPrices([{
    symbol: 'AAPL',
    date: '2020-08-28',
    close: 124.8075,
    source: 'nasdaq',
    priceBasis: 'SPLIT_ADJUSTED',
    adjustedThrough: '2026-07-29',
  }])
  assert.equal(rebuildSnapshotFromCachedPrices('2020-08-31').hasMissingPrice, true)
})

test('同一标的同日拆股比例冲突时不输出伪造市值', () => {
  db.prepare('DELETE FROM daily_snapshots').run()
  const split = db.prepare(
    `SELECT id FROM transactions
     WHERE platform_id = ? AND symbol = 'AAPL' AND type = 'SPLIT'`,
  ).get(secondPlatformId) as { id: number }
  updateTransaction(split.id, {
    platformId: secondPlatformId,
    symbol: 'AAPL',
    type: 'SPLIT',
    tradeDate: '2020-08-31',
    quantity: 5,
    price: 0,
    fee: 0,
    note: null,
  })
  upsertDailyPrices([{
    symbol: 'AAPL',
    date: '2020-08-31',
    close: 129.04,
    source: 'nasdaq',
    priceBasis: 'SPLIT_ADJUSTED',
    adjustedThrough: '2026-07-29',
  }])
  assert.equal(rebuildSnapshotFromCachedPrices('2020-08-31').hasMissingPrice, true)
})

test('市场拆股漏录时从生效日标记不完整，生效日前仍能正确还原原始价格', () => {
  resetFixture()
  insertCashFlow({ platformId, type: 'DEPOSIT', amount: 10000, date: '2020-08-01', note: null })
  insertTransaction({ ...txInput('2020-08-01'), quantity: 10, price: 100, fee: 0 })
  upsertDailyPrices([{
    symbol: 'AAPL',
    date: '2020-08-28',
    close: 124.8075,
    source: 'nasdaq',
    priceBasis: 'SPLIT_ADJUSTED',
    adjustedThrough: '2026-07-29',
  }, {
    symbol: 'AAPL',
    date: '2020-08-31',
    close: 129.04,
    source: 'nasdaq',
    priceBasis: 'SPLIT_ADJUSTED',
    adjustedThrough: '2026-07-29',
  }])
  seedMarketSplits('AAPL', '2020-08-01', '2026-07-29', [
    { date: '2020-08-31', ratio: 4 },
  ])

  close(rebuildSnapshotFromCachedPrices('2020-08-28').marketValue, 4992.3)
  assert.equal(rebuildSnapshotFromCachedPrices('2020-08-31').hasMissingPrice, true)
})

test('已知拆股流水缺失时 RAW 新价也不能掩盖持仓数量错误', () => {
  resetFixture()
  insertCashFlow({ platformId, type: 'DEPOSIT', amount: 10000, date: '2020-08-01', note: null })
  insertTransaction({ ...txInput('2020-08-01'), quantity: 10, price: 100, fee: 0 })
  upsertDailyPrices([{
    symbol: 'AAPL',
    date: '2020-08-31',
    close: 129.04,
    source: 'current',
    priceBasis: 'RAW',
    adjustedThrough: null,
  }])
  seedMarketSplits('AAPL', '2020-08-01', '2026-07-29', [
    { date: '2020-08-31', ratio: 4 },
  ])

  assert.equal(rebuildSnapshotFromCachedPrices('2020-08-31').hasMissingPrice, true)
})

test('完全清仓后的市场拆股不会要求不存在的流水，旧持仓仍按原始价格估值', () => {
  resetFixture()
  insertCashFlow({ platformId, type: 'DEPOSIT', amount: 10000, date: '2020-01-01', note: null })
  insertTransaction({ ...txInput('2020-01-01'), quantity: 10, price: 100, fee: 0 })
  insertTransaction({ ...txInput('2020-06-01'), type: 'SELL', quantity: 10, price: 110, fee: 0 })
  upsertDailyPrices([{
    symbol: 'AAPL',
    date: '2020-05-29',
    close: 25,
    source: 'nasdaq',
    priceBasis: 'SPLIT_ADJUSTED',
    adjustedThrough: '2026-07-29',
  }])
  seedMarketSplits('AAPL', '2020-01-01', '2026-07-29', [
    { date: '2020-08-31', ratio: 4 },
  ])

  close(rebuildSnapshotFromCachedPrices('2020-05-29').marketValue, 1000)
  assert.equal(rebuildSnapshotFromCachedPrices('2020-09-01').hasMissingPrice, false)
})

test('后买入的标的只需自己的持仓期有拆股历史，不受更早买入标的的起点牵连', () => {
  resetFixture()
  insertCashFlow({ platformId, type: 'DEPOSIT', amount: 10000, date: '2020-01-02', note: null })
  insertTransaction({ ...txInput('2020-01-02'), quantity: 10, price: 100, fee: 0 })
  insertTransaction({
    ...txInput('2024-03-05'),
    symbol: 'MSFT',
    quantity: 5,
    price: 400,
    fee: 0,
  })
  upsertDailyPrices([{
    symbol: 'AAPL',
    date: '2024-06-03',
    close: 200,
    source: 'nasdaq',
    priceBasis: 'SPLIT_ADJUSTED',
    adjustedThrough: '2026-07-29',
  }, {
    symbol: 'MSFT',
    date: '2024-06-03',
    close: 420,
    source: 'nasdaq',
    priceBasis: 'SPLIT_ADJUSTED',
    adjustedThrough: '2026-07-29',
  }])
  // 拆股历史按各标的自己的首笔交易日抓取，MSFT 的覆盖不会早于 2024-03-05。
  seedMarketSplits('AAPL', '2020-01-02', '2026-07-29')
  seedMarketSplits('MSFT', '2024-03-05', '2026-07-29')

  const snapshot = rebuildSnapshotFromCachedPrices('2024-06-03')
  assert.equal(snapshot.hasMissingPrice, false)
  close(snapshot.marketValue, 10 * 200 + 5 * 420)
})

test('后买入标的自身持仓期的拆股历史有缺口时仍按缺价处理', () => {
  resetFixture()
  insertCashFlow({ platformId, type: 'DEPOSIT', amount: 10000, date: '2020-01-02', note: null })
  insertTransaction({ ...txInput('2020-01-02'), quantity: 10, price: 100, fee: 0 })
  insertTransaction({
    ...txInput('2024-03-05'),
    symbol: 'MSFT',
    quantity: 5,
    price: 400,
    fee: 0,
  })
  upsertDailyPrices([{
    symbol: 'AAPL',
    date: '2024-06-03',
    close: 200,
    source: 'nasdaq',
    priceBasis: 'SPLIT_ADJUSTED',
    adjustedThrough: '2026-07-29',
  }, {
    symbol: 'MSFT',
    date: '2024-06-03',
    close: 420,
    source: 'nasdaq',
    priceBasis: 'SPLIT_ADJUSTED',
    adjustedThrough: '2026-07-29',
  }])
  seedMarketSplits('AAPL', '2020-01-02', '2026-07-29')
  seedMarketSplits('MSFT', '2024-03-06', '2026-07-29')

  assert.equal(rebuildSnapshotFromCachedPrices('2024-06-03').hasMissingPrice, true)
})

test('超过七天的旧收盘价不会被无限向前填充', () => {
  db.prepare('DELETE FROM daily_snapshots').run()
  db.prepare('DELETE FROM transactions').run()
  db.prepare('DELETE FROM cash_flows').run()
  db.prepare("DELETE FROM daily_prices WHERE symbol = 'AAPL'").run()
  insertCashFlow({ platformId, type: 'DEPOSIT', amount: 1000, date: '2026-05-01', note: null })
  insertTransaction({ ...txInput('2026-05-01'), fee: 0 })
  upsertDailyPrices([{
    symbol: 'AAPL',
    date: '2026-05-01',
    close: 60,
    source: 'test',
    priceBasis: 'RAW',
    adjustedThrough: null,
  }])
  assert.equal(rebuildSnapshotFromCachedPrices('2026-05-10').hasMissingPrice, true)
})

test('交易增删改从最早受影响日失效，数据库直写也不会绕过', () => {
  db.prepare('DELETE FROM daily_snapshots').run()
  db.prepare('DELETE FROM transactions').run()
  for (const date of ['2026-03-01', '2026-03-02', '2026-03-03', '2026-03-04']) seedSnapshot(date)

  const inserted = insertTransaction(txInput('2026-03-03'))
  assert.deepEqual(listDailySnapshots().map((item) => item.date), ['2026-03-01', '2026-03-02'])

  for (const date of ['2026-03-03', '2026-03-04']) seedSnapshot(date)
  updateTransaction(inserted.id, { ...txInput('2026-03-04'), quantity: 9 })
  assert.deepEqual(listDailySnapshots().map((item) => item.date), ['2026-03-01', '2026-03-02'])

  for (const date of ['2026-03-03', '2026-03-04']) seedSnapshot(date)
  deleteTransaction(inserted.id)
  assert.deepEqual(listDailySnapshots().map((item) => item.date), ['2026-03-01', '2026-03-02', '2026-03-03'])

  seedSnapshot('2026-03-04')
  db.prepare(
    `INSERT INTO transactions
       (platform_id, symbol, type, trade_date, quantity, price, fee, note, created_at, updated_at)
     VALUES (?, 'AAPL', 'BUY', '2026-03-02', 1, 1, 0, NULL, 'x', 'x')`,
  ).run(platformId)
  assert.deepEqual(listDailySnapshots().map((item) => item.date), ['2026-03-01'])
})

test('资金流水增删改同样按最早受影响日失效', () => {
  db.prepare('DELETE FROM daily_snapshots').run()
  db.prepare('DELETE FROM cash_flows').run()
  for (const date of ['2026-04-01', '2026-04-02', '2026-04-03']) seedSnapshot(date)
  const flow = insertCashFlow({
    platformId,
    type: 'DEPOSIT',
    amount: 100,
    date: '2026-04-02',
    note: null,
  })
  assert.deepEqual(listDailySnapshots().map((item) => item.date), ['2026-04-01'])

  for (const date of ['2026-04-02', '2026-04-03']) seedSnapshot(date)
  updateCashFlow(flow.id, { platformId, type: 'DEPOSIT', amount: 120, date: '2026-04-03', note: null })
  assert.deepEqual(listDailySnapshots().map((item) => item.date), ['2026-04-01'])

  for (const date of ['2026-04-02', '2026-04-03']) seedSnapshot(date)
  deleteCashFlow(flow.id)
  assert.deepEqual(listDailySnapshots().map((item) => item.date), ['2026-04-01', '2026-04-02'])
  assert.equal(getDailySnapshot('2026-04-03'), null)
})

test('更新早期拆股会从旧持仓起点失效，并保留已有的更早失效日', () => {
  resetFixture()
  insertCashFlow({ platformId, type: 'DEPOSIT', amount: 1000, date: '2020-08-01', note: null })
  insertTransaction({ ...txInput('2020-08-01'), fee: 0 })
  const split = insertTransaction(splitInput('2020-08-31', 4))
  for (const date of ['2020-07-01', '2020-08-01', '2020-08-31', '2021-01-01']) {
    seedSnapshot(date)
  }
  db.prepare("UPDATE snapshot_state SET dirty_from = '2020-07-01'").run()

  updateTransaction(split.id, splitInput('2021-01-01', 4))

  assert.equal(snapshotState().dirtyFrom, '2020-07-01')
  assert.deepEqual(listDailySnapshots().map((item) => item.date), ['2020-07-01'])
})

test('缺少某个平台的拆股或同平台重复拆股时，历史估值明确标记不完整', () => {
  resetFixture()
  for (const id of [platformId, secondPlatformId]) {
    insertCashFlow({ platformId: id, type: 'DEPOSIT', amount: 1000, date: '2020-08-01', note: null })
    insertTransaction({ ...txInput('2020-08-01'), platformId: id, fee: 0 })
  }
  insertTransaction(splitInput('2020-08-31', 4))
  upsertDailyPrices([{
    symbol: 'AAPL',
    date: '2020-08-28',
    close: 124.8075,
    source: 'nasdaq',
    priceBasis: 'SPLIT_ADJUSTED',
    adjustedThrough: '2026-07-29',
  }])
  assert.equal(rebuildSnapshotFromCachedPrices('2020-08-31').hasMissingPrice, true)

  insertTransaction(splitInput('2020-08-31', 4, secondPlatformId))
  insertTransaction(splitInput('2020-08-31', 4, secondPlatformId))
  assert.equal(rebuildSnapshotFromCachedPrices('2020-08-31').hasMissingPrice, true)
})

test('历史子区间重建不会清除失效状态，覆盖到今天后才清除', async () => {
  resetFixture()
  const past = dateFromToday(-2)
  const yesterday = dateFromToday(-1)
  const today = dateFromToday(0)
  insertCashFlow({ platformId, type: 'DEPOSIT', amount: 1000, date: past, note: null })
  insertTransaction({ ...txInput(past), fee: 0 })
  setHistoricalPriceProviderForTests(async (symbol, _assetClass, from, to) =>
    [from, to].filter((date, index, dates) => dates.indexOf(date) === index).map((date) => ({
      symbol,
      date,
      close: 100,
      source: 'test',
      priceBasis: 'SPLIT_ADJUSTED' as const,
      adjustedThrough: today,
    })))
  setMarketSplitProviderForTests(async (symbol, from, to) => splitHistory(symbol, from, to))
  seedFreshQuotes(['AAPL', 'SPY', 'QQQ'])

  await rebuildSnapshots({ from: past, to: yesterday })
  assert.equal(snapshotState().dirtyFrom, past)
  assert.equal(currentTwr().unavailable, 'PENDING_REBUILD')

  await rebuildSnapshots({ from: past, to: today })
  assert.equal(snapshotState().dirtyFrom, null)
  assert.ok(getDailySnapshot(today))
  setHistoricalPriceProviderForTests(null)
  setMarketSplitProviderForTests(null)
})

test('历史行情临时缺失时完成快照重建，并用独立状态等待重试', async () => {
  resetFixture()
  const past = dateFromToday(-2)
  const yesterday = dateFromToday(-1)
  const today = dateFromToday(0)
  insertCashFlow({ platformId, type: 'DEPOSIT', amount: 1000, date: past, note: null })
  insertTransaction({ ...txInput(past), fee: 0 })
  seedFreshQuotes(['AAPL', 'SPY', 'QQQ'])
  let attempts = 0
  setHistoricalPriceProviderForTests(async (symbol) => {
    if (symbol === 'AAPL') attempts += 1
    throw new DOMException('The operation was aborted due to timeout', 'TimeoutError')
  })
  setMarketSplitProviderForTests(async (symbol, from, to) => splitHistory(symbol, from, to))

  queueTodaySnapshot()
  queueTodaySnapshot()
  await drainSnapshotJobs()

  assert.equal(attempts, 1, '相同范围的自动重建不应在超时后立即再跑一遍')
  assert.equal(getDailySnapshot(yesterday)?.hasMissingPrice, true)
  assert.equal(snapshotState().dirtyFrom, null)
  const state = marketDataFetchStates('HISTORICAL_PRICE', ['AAPL']).get('AAPL')
  assert.equal(state?.status, 'PENDING_RETRY')
  assert.ok(Date.parse(state?.nextRetryAt ?? '') > Date.now())
  setHistoricalPriceProviderForTests(null)
  setMarketSplitProviderForTests(null)
})

test('行情重试只保留仍与实际持仓区间相交的失败', () => {
  resetFixture()
  const past = dateFromToday(-2)
  const today = dateFromToday(0)
  setMarketDataFetchState({
    kind: 'HISTORICAL_PRICE',
    symbol: 'AAPL',
    requestedFrom: past,
    requestedTo: today,
    status: 'PENDING_RETRY',
    provider: 'nasdaq',
    lastError: 'temporary',
    retryCount: 1,
    nextRetryAt: new Date(Date.now() + 60_000).toISOString(),
  })

  const required = new Map([['AAPL', [{ from: past, to: today }]]])
  const plan = marketDataRetryPlan(['PENDING_RETRY'], today, required)
  assert.equal(plan?.from, past)
  assert.ok(Date.parse(plan?.retryAt ?? '') > Date.now())

  assert.equal(marketDataRetryPlan(['PENDING_RETRY'], today, new Map()), null)
  assert.equal(
    marketDataRetryPlan(
      ['PENDING_RETRY'],
      today,
      new Map([['AAPL', [{ from: dateFromToday(1), to: dateFromToday(2) }]]]),
    ),
    null,
  )
})

test('到达 next_retry_at 后会自动唤醒历史行情重建', async () => {
  resetFixture()
  const past = dateFromToday(-2)
  const yesterday = dateFromToday(-1)
  const today = dateFromToday(0)
  insertCashFlow({ platformId, type: 'DEPOSIT', amount: 1000, date: past, note: null })
  insertTransaction({ ...txInput(past), fee: 0 })
  seedFreshQuotes(['AAPL', 'SPY', 'QQQ'])
  setMarketSplitProviderForTests(async (symbol, from, to) => splitHistory(symbol, from, to))
  setHistoricalPriceProviderForTests(async (symbol, _assetClass, from, to) =>
    [from, to].filter((date, index, dates) => dates.indexOf(date) === index).map((date) => ({
      symbol,
      date,
      close: 100,
      source: 'test',
      priceBasis: 'SPLIT_ADJUSTED' as const,
      adjustedThrough: today,
    })))
  await rebuildSnapshots({ from: past, to: today })

  let retried = false
  setHistoricalPriceProviderForTests(async (symbol, _assetClass, from, to) => {
    if (symbol === 'AAPL' && from === past && to === yesterday) retried = true
    return [from, to].filter((date, index, dates) => dates.indexOf(date) === index).map((date) => ({
      symbol,
      date,
      close: 101,
      source: 'test-retry',
      priceBasis: 'SPLIT_ADJUSTED' as const,
      adjustedThrough: today,
    }))
  })
  setMarketDataFetchState({
    kind: 'HISTORICAL_PRICE',
    symbol: 'AAPL',
    requestedFrom: past,
    requestedTo: yesterday,
    status: 'PENDING_RETRY',
    provider: 'nasdaq',
    lastError: 'temporary',
    retryCount: 1,
    nextRetryAt: new Date(Date.now() + 25).toISOString(),
  })

  queueTodaySnapshot()
  await new Promise((resolve) => setTimeout(resolve, 75))
  await drainSnapshotJobs()

  assert.equal(retried, true)
  assert.equal(marketDataFetchStates('HISTORICAL_PRICE', ['AAPL']).get('AAPL')?.status, 'VERIFIED')
  setHistoricalPriceProviderForTests(null)
  setMarketSplitProviderForTests(null)
})

test('窄范围重建从最早业务日起验证拆股，但只抓本轮价格且失败从本轮起点重试', async () => {
  resetFixture()
  const firstTrade = dateFromToday(-30)
  const rebuildFrom = dateFromToday(-2)
  const yesterday = dateFromToday(-1)
  const today = dateFromToday(0)
  insertCashFlow({ platformId, type: 'DEPOSIT', amount: 1000, date: firstTrade, note: null })
  insertTransaction({ ...txInput(firstTrade), fee: 0 })
  db.prepare('UPDATE snapshot_state SET dirty_from = NULL').run()
  seedFreshQuotes(['AAPL', 'SPY', 'QQQ'])

  const priceCalls: { symbol: string; from: string; to: string }[] = []
  setHistoricalPriceProviderForTests(async (symbol, _assetClass, from, to) => {
    priceCalls.push({ symbol, from, to })
    return [from, to]
      .filter((date, index, dates) => dates.indexOf(date) === index)
      .map((date) => ({
        symbol,
        date,
        close: 100,
        source: 'test',
        priceBasis: 'SPLIT_ADJUSTED' as const,
        adjustedThrough: today,
      }))
  })
  const splitCalls: { symbol: string; from: string; to: string }[] = []
  setMarketSplitProviderForTests(async (symbol, from, to) => {
    splitCalls.push({ symbol, from, to })
    return splitHistory(symbol, from, to)
  })

  await rebuildSnapshots({ from: rebuildFrom, to: today })

  assert.deepEqual(splitCalls, [{ symbol: 'AAPL', from: firstTrade, to: today }])
  assert.deepEqual(
    priceCalls.find((call) => call.symbol === 'AAPL'),
    { symbol: 'AAPL', from: rebuildFrom, to: yesterday },
  )

  resetFixture()
  insertCashFlow({ platformId, type: 'DEPOSIT', amount: 1000, date: firstTrade, note: null })
  insertTransaction({ ...txInput(firstTrade), fee: 0 })
  db.prepare('UPDATE snapshot_state SET dirty_from = NULL').run()
  seedFreshQuotes(['AAPL', 'SPY', 'QQQ'])
  setHistoricalPriceProviderForTests(async (symbol, _assetClass, from, to) =>
    [from, to].filter((date, index, dates) => dates.indexOf(date) === index).map((date) => ({
      symbol,
      date,
      close: 100,
      source: 'test',
      priceBasis: 'SPLIT_ADJUSTED' as const,
      adjustedThrough: today,
    })))
  setMarketSplitProviderForTests(async () => { throw new Error('temporary split failure') })

  await rebuildSnapshots({ from: rebuildFrom, to: today })

  assert.equal(snapshotState().dirtyFrom, null)
  const splitState = marketDataFetchStates('SPLIT_COVERAGE', ['AAPL']).get('AAPL')
  assert.equal(splitState?.status, 'PENDING_RETRY')
  assert.ok(Date.parse(splitState?.nextRetryAt ?? '') > Date.now())
  setHistoricalPriceProviderForTests(null)
  setMarketSplitProviderForTests(null)
})

test('单个基准失败不污染组合 dirty、TWR 或另一个基准曲线', async () => {
  for (const failedBenchmark of ['SPY', 'QQQ'] as const) {
    resetFixture()
    const otherBenchmark = failedBenchmark === 'SPY' ? 'QQQ' : 'SPY'
    const past = dateFromToday(-2)
    const yesterday = dateFromToday(-1)
    const today = dateFromToday(0)
    insertCashFlow({ platformId, type: 'DEPOSIT', amount: 1000, date: past, note: null })
    insertTransaction({ ...txInput(past), fee: 0 })
    db.prepare('UPDATE snapshot_state SET dirty_from = NULL').run()
    seedManualQuotes(['AAPL', 'SPY', 'QQQ'])
    setHistoricalPriceProviderForTests(async (symbol, _assetClass, from, to) => {
      if (symbol === failedBenchmark) throw new Error(`${symbol} temporary failure`)
      return [from, to]
        .filter((date, index, dates) => dates.indexOf(date) === index)
        .map((date) => ({
          symbol,
          date,
          close: date === from ? 100 : 110,
          source: 'test',
          priceBasis: 'SPLIT_ADJUSTED' as const,
          adjustedThrough: today,
        }))
    })
    setMarketSplitProviderForTests(async (symbol, from, to) => splitHistory(symbol, from, to))

    await rebuildSnapshots({ from: past, to: today })

    const series = getSnapshotSeries(past, today)
    assert.equal(snapshotState().dirtyFrom, null)
    assert.notEqual(series.twr.unavailable, 'PENDING_REBUILD')
    assert.ok(series.portfolio.length > 0)
    assert.deepEqual(series.benchmarks[failedBenchmark], [])
    assert.ok(series.benchmarks[otherBenchmark].length > 0)
    assert.deepEqual(series.coverage.benchmarks[failedBenchmark], {
      from: null,
      to: null,
      available: false,
      unavailable: 'PENDING_RETRY',
    })
    assert.equal(series.coverage.benchmarks[otherBenchmark].available, true)
    assert.equal(series.coverage.benchmarks[otherBenchmark].unavailable, null)
    assert.equal(series.coverage.benchmarks[otherBenchmark].to, today)
  }
  setHistoricalPriceProviderForTests(null)
  setMarketSplitProviderForTests(null)
})

test('基准重试成功后 coverage 恢复可用', async () => {
  resetFixture()
  const past = dateFromToday(-2)
  const today = dateFromToday(0)
  insertCashFlow({ platformId, type: 'DEPOSIT', amount: 1000, date: past, note: null })
  insertTransaction({ ...txInput(past), fee: 0 })
  db.prepare('UPDATE snapshot_state SET dirty_from = NULL').run()
  seedManualQuotes(['AAPL', 'SPY', 'QQQ'])
  setMarketSplitProviderForTests(async (symbol, from, to) => splitHistory(symbol, from, to))
  setHistoricalPriceProviderForTests(async (symbol, _assetClass, from, to) => {
    if (symbol === 'SPY') throw new Error('temporary')
    return [{
      symbol,
      date: from,
      close: 100,
      source: 'test',
      priceBasis: 'SPLIT_ADJUSTED',
      adjustedThrough: today,
    }]
  })
  await rebuildSnapshots({ from: past, to: today })
  assert.equal(getSnapshotSeries(past, today).coverage.benchmarks.SPY.unavailable, 'PENDING_RETRY')

  setHistoricalPriceProviderForTests(async (symbol, _assetClass, from) => [{
    symbol,
    date: from,
    close: 100,
    source: 'test',
    priceBasis: 'SPLIT_ADJUSTED',
    adjustedThrough: today,
  }])
  await rebuildSnapshots({ from: past, to: today })

  const recovered = getSnapshotSeries(past, today)
  assert.equal(recovered.coverage.benchmarks.SPY.available, true)
  assert.equal(recovered.coverage.benchmarks.SPY.unavailable, null)
  assert.ok(recovered.benchmarks.SPY.length > 0)
  assert.equal(snapshotState().dirtyFrom, null)
  setHistoricalPriceProviderForTests(null)
  setMarketSplitProviderForTests(null)
})

test('基准临时失败状态持久化，模拟进程重启后仍会继续补抓', async () => {
  resetFixture()
  const past = dateFromToday(-2)
  const today = dateFromToday(0)
  insertCashFlow({ platformId, type: 'DEPOSIT', amount: 1000, date: past, note: null })
  insertTransaction({ ...txInput(past), fee: 0 })
  seedManualQuotes(['AAPL', 'SPY', 'QQQ'])
  setMarketSplitProviderForTests(async (symbol, from, to) => splitHistory(symbol, from, to))
  setHistoricalPriceProviderForTests(async (symbol, _assetClass, from) => {
    if (symbol === 'SPY') throw new Error('temporary')
    return [{
      symbol,
      date: from,
      close: 100,
      source: 'test',
      priceBasis: 'SPLIT_ADJUSTED',
      adjustedThrough: today,
    }]
  })
  await rebuildSnapshots({ from: past, to: today })
  assert.equal(getSnapshotSeries(past, today).coverage.benchmarks.SPY.unavailable, 'PENDING_RETRY')

  // 运行时状态重置模拟进程重启；待重试范围仍由数据库保存。
  resetSnapshotRuntimeStateForTests()
  assert.equal(getSnapshotSeries(past, today).coverage.benchmarks.SPY.unavailable, 'PENDING_RETRY')

  setHistoricalPriceProviderForTests(async (symbol, _assetClass, from) => [{
    symbol,
    date: from,
    close: 100,
    source: 'test',
    priceBasis: 'SPLIT_ADJUSTED',
    adjustedThrough: today,
  }])
  queueTodaySnapshot()
  await drainSnapshotJobs()

  assert.equal(getSnapshotSeries(past, today).coverage.benchmarks.SPY.unavailable, null)
  setHistoricalPriceProviderForTests(null)
  setMarketSplitProviderForTests(null)
})

test('今日单个基准 stale 会等待重试，但组合快照和 TWR 保持可靠', async () => {
  resetFixture()
  const yesterday = dateFromToday(-1)
  const today = dateFromToday(0)
  insertCashFlow({ platformId, type: 'DEPOSIT', amount: 1000, date: yesterday, note: null })
  insertTransaction({ ...txInput(yesterday), fee: 0 })
  db.prepare('UPDATE snapshot_state SET dirty_from = NULL').run()
  seedManualQuotes(['AAPL', 'QQQ'])
  seedFreshQuotes(['SPY'])
  upsertDailyPrices([
    { symbol: 'AAPL', date: yesterday, close: 100, source: 'test', priceBasis: 'RAW', adjustedThrough: null },
    { symbol: 'SPY', date: yesterday, close: 100, source: 'test', priceBasis: 'RAW', adjustedThrough: null },
    { symbol: 'QQQ', date: yesterday, close: 100, source: 'test', priceBasis: 'RAW', adjustedThrough: null },
  ])
  seedSnapshot(yesterday, 1500)
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => new Response('{}', { status: 503 })
  try {
    await rebuildSnapshots({ from: today, to: today })

    const pending = getSnapshotSeries(yesterday, today)
    assert.equal(getDailySnapshot(today)?.hasMissingPrice, false)
    assert.equal(snapshotState().dirtyFrom, null)
    assert.notEqual(pending.twr.unavailable, 'PENDING_REBUILD')
    assert.equal(pending.coverage.benchmarks.SPY.unavailable, 'PENDING_RETRY')
    assert.equal(pending.coverage.benchmarks.QQQ.unavailable, null)

    seedManualQuotes(['SPY'])
    queueTodaySnapshot()
    await drainSnapshotJobs()

    const recovered = getSnapshotSeries(yesterday, today)
    assert.equal(recovered.coverage.benchmarks.SPY.available, true)
    assert.equal(recovered.coverage.benchmarks.SPY.unavailable, null)
    assert.equal(recovered.coverage.benchmarks.SPY.to, today)
    assert.equal(snapshotState().dirtyFrom, null)
  } finally {
    globalThis.fetch = originalFetch
    setHistoricalPriceProviderForTests(null)
    setMarketSplitProviderForTests(null)
  }
})

test('供应商成功返回空历史不会形成自动重建热循环', async () => {
  resetFixture()
  const past = dateFromToday(-2)
  const today = dateFromToday(0)
  insertCashFlow({ platformId, type: 'DEPOSIT', amount: 1000, date: past, note: null })
  insertTransaction({ ...txInput(past), fee: 0 })
  seedFreshQuotes(['AAPL', 'SPY', 'QQQ'])
  setHistoricalPriceProviderForTests(async () => [])
  setMarketSplitProviderForTests(async (symbol, from, to) => splitHistory(symbol, from, to))

  await rebuildSnapshots({ from: past, to: today })

  assert.equal(getDailySnapshot(past)?.hasMissingPrice, true)
  assert.equal(snapshotState().dirtyFrom, null)
  setHistoricalPriceProviderForTests(null)
  setMarketSplitProviderForTests(null)
})

test('RAW 日价不依赖公司行动覆盖，拆股源未收录时仍生成可靠快照', async () => {
  resetFixture()
  const past = dateFromToday(-2)
  const yesterday = dateFromToday(-1)
  const today = dateFromToday(0)
  insertCashFlow({ platformId, type: 'DEPOSIT', amount: 1000, date: past, note: null })
  insertTransaction({ ...txInput(past), fee: 0 })
  db.prepare('UPDATE snapshot_state SET dirty_from = NULL').run()
  upsertDailyPrices([{
    symbol: 'AAPL',
    date: past,
    close: 100,
    source: 'accumulated-current',
    priceBasis: 'RAW',
    adjustedThrough: null,
  }])
  seedManualQuotes(['AAPL', 'SPY', 'QQQ'])
  setHistoricalPriceProviderForTests(async () => [])
  setMarketSplitProviderForTests(async (symbol) => {
    throw new MarketSplitHistoryUnavailableError(`no split history for ${symbol}`)
  })

  await rebuildSnapshots({ from: past, to: today })

  assert.equal(getDailySnapshot(past)?.hasMissingPrice, false)
  assert.equal(getDailySnapshot(yesterday)?.hasMissingPrice, false)
  assert.equal(getDailySnapshot(today)?.hasMissingPrice, false)
  assert.equal(snapshotState().dirtyFrom, null)
  setHistoricalPriceProviderForTests(null)
  setMarketSplitProviderForTests(null)
})

test('历史回填保留 RAW 原价并同时缓存正式拆股调整收盘价', async () => {
  resetFixture()
  const past = dateFromToday(-2)
  const today = dateFromToday(0)
  insertCashFlow({ platformId, type: 'DEPOSIT', amount: 1000, date: past, note: null })
  insertTransaction({ ...txInput(past), fee: 0 })
  db.prepare('UPDATE snapshot_state SET dirty_from = NULL').run()
  upsertDailyPrices([{
    symbol: 'AAPL',
    date: past,
    close: 100,
    source: 'accumulated-current',
    priceBasis: 'RAW',
    adjustedThrough: null,
  }])
  seedManualQuotes(['AAPL', 'SPY', 'QQQ'])
  setHistoricalPriceProviderForTests(async (symbol, _assetClass, from) => [{
    symbol,
    date: from,
    close: 25,
    source: 'historical-adjusted',
    priceBasis: 'SPLIT_ADJUSTED',
    adjustedThrough: today,
  }])
  setMarketSplitProviderForTests(async (symbol) => {
    throw new MarketSplitHistoryUnavailableError(`no split history for ${symbol}`)
  })

  await rebuildSnapshots({ from: past, to: today })

  const accumulated = listDailyPrices(['AAPL'], past, past)
  assert.equal(accumulated.length, 2)
  assert.deepEqual(accumulated.map((price) => ({
    basis: price.priceBasis,
    close: price.close,
    source: price.source,
  })), [
    { basis: 'SPLIT_ADJUSTED', close: 25, source: 'historical-adjusted' },
    { basis: 'RAW', close: 100, source: 'accumulated-current' },
  ])
  assert.equal(getDailySnapshot(past)?.hasMissingPrice, false)
  assert.equal(snapshotState().dirtyFrom, null)
  setHistoricalPriceProviderForTests(null)
  setMarketSplitProviderForTests(null)
})

test('公司行动覆盖完整时同日正式收盘价优先于访问时盘中 RAW', () => {
  resetFixture()
  insertCashFlow({ platformId, type: 'DEPOSIT', amount: 1000, date: '2026-01-01', note: null })
  insertTransaction({ ...txInput('2026-01-01'), fee: 0 })
  upsertDailyPrices([
    {
      symbol: 'AAPL',
      date: '2026-01-02',
      close: 90,
      source: 'accumulated-current',
      priceBasis: 'RAW',
      adjustedThrough: null,
    },
    {
      symbol: 'AAPL',
      date: '2026-01-02',
      close: 100,
      source: 'historical-adjusted',
      priceBasis: 'SPLIT_ADJUSTED',
      adjustedThrough: '2026-01-03',
    },
  ])
  seedMarketSplits('AAPL', '2026-01-01', '2026-01-03')

  const snapshot = rebuildSnapshotFromCachedPrices('2026-01-02')

  close(snapshot.marketValue, 1000)
  assert.equal(snapshot.hasMissingPrice, false)
})

test('公司行动不可验证时同日 RAW 仍可为正式调整价兜底', () => {
  resetFixture()
  insertCashFlow({ platformId, type: 'DEPOSIT', amount: 1000, date: '2026-01-01', note: null })
  insertTransaction({ ...txInput('2026-01-01'), fee: 0 })
  upsertDailyPrices([
    {
      symbol: 'AAPL',
      date: '2026-01-02',
      close: 90,
      source: 'accumulated-current',
      priceBasis: 'RAW',
      adjustedThrough: null,
    },
    {
      symbol: 'AAPL',
      date: '2026-01-02',
      close: 100,
      source: 'historical-adjusted',
      priceBasis: 'SPLIT_ADJUSTED',
      adjustedThrough: '2026-01-03',
    },
  ])

  const snapshot = rebuildSnapshotFromCachedPrices('2026-01-02')

  close(snapshot.marketValue, 900)
  assert.equal(snapshot.hasMissingPrice, false)
})

test('用户已录拆股会阻止拆股前 RAW 价格沿用到生效日', async () => {
  resetFixture()
  const past = dateFromToday(-2)
  const yesterday = dateFromToday(-1)
  const today = dateFromToday(0)
  insertCashFlow({ platformId, type: 'DEPOSIT', amount: 1000, date: past, note: null })
  insertTransaction({ ...txInput(past), fee: 0 })
  insertTransaction(splitInput(yesterday, 2))
  upsertDailyPrices([{
    symbol: 'AAPL',
    date: past,
    close: 100,
    source: 'accumulated-current',
    priceBasis: 'RAW',
    adjustedThrough: null,
  }])
  seedManualQuotes(['AAPL', 'SPY', 'QQQ'])
  setHistoricalPriceProviderForTests(async () => [])
  setMarketSplitProviderForTests(async (symbol) => {
    throw new MarketSplitHistoryUnavailableError(`no split history for ${symbol}`)
  })

  await rebuildSnapshots({ from: past, to: today })

  assert.equal(getDailySnapshot(past)?.hasMissingPrice, false)
  assert.equal(getDailySnapshot(yesterday)?.hasMissingPrice, true)
  setHistoricalPriceProviderForTests(null)
  setMarketSplitProviderForTests(null)
})

test('期权历史估值会调用合约级 provider，空结果保留缺口但不持续触发重建', async () => {
  resetFixture()
  const past = dateFromToday(-2)
  const today = dateFromToday(0)
  const option = 'AAPL  260829C00100000'
  db.prepare(
    `INSERT INTO instruments
       (symbol, name, exchange, currency, updated_at, asset_class, multiplier,
        underlying_symbol, expiry, strike, option_right)
     VALUES (?, 'AAPL Call', 'OPRA', 'USD', 'x', 'OPTION', 100,
             'AAPL', '2026-08-29', 100, 'CALL')`,
  ).run(option)
  insertCashFlow({ platformId, type: 'DEPOSIT', amount: 1000, date: past, note: null })
  insertTransaction({
    platformId,
    symbol: option,
    type: 'BUY_TO_OPEN',
    tradeDate: past,
    quantity: 1,
    price: 2,
    fee: 0,
    note: null,
  })
  seedFreshQuotes(['SPY', 'QQQ'])
  let optionHistoryCalls = 0
  setHistoricalPriceProviderForTests(async (symbol) => {
    if (symbol === option) optionHistoryCalls += 1
    return []
  })

  await rebuildSnapshots({ from: past, to: today })

  assert.equal(optionHistoryCalls, 1)
  assert.equal(getDailySnapshot(past)?.hasMissingPrice, true)
  assert.equal(snapshotState().dirtyFrom, null)
  setHistoricalPriceProviderForTests(null)
})

test('期权历史行情只抓实际持仓区间，平仓后不再要求价格', async () => {
  resetFixture()
  const option = 'AAPL  260829C00100000'
  db.prepare(
    `INSERT INTO instruments
       (symbol, name, exchange, currency, updated_at, asset_class, multiplier,
        underlying_symbol, expiry, strike, option_right)
     VALUES (?, 'AAPL Call', 'OPRA', 'USD', 'x', 'OPTION', 100,
             'AAPL', '2026-08-29', 100, 'CALL')`,
  ).run(option)
  insertCashFlow({ platformId, type: 'DEPOSIT', amount: 1000, date: '2026-01-01', note: null })
  insertTransaction({
    platformId, symbol: option, type: 'BUY_TO_OPEN', tradeDate: '2026-01-02',
    quantity: 1, price: 2, fee: 0, note: null,
  })
  insertTransaction({
    platformId, symbol: option, type: 'SELL_TO_CLOSE', tradeDate: '2026-01-04',
    quantity: 1, price: 3, fee: 0, note: null,
  })
  const calls: { symbol: string; from: string; to: string }[] = []
  setHistoricalPriceProviderForTests(async (symbol, _assetClass, from, to) => {
    if (symbol === option) calls.push({ symbol, from, to })
    return symbol === option ? [{
      symbol,
      date: '2026-01-02',
      close: 2.5,
      source: 'test-option-close',
      priceBasis: 'RAW',
      adjustedThrough: null,
    }] : []
  })
  setMarketSplitProviderForTests(async (symbol, from, to) => splitHistory(symbol, from, to))

  await rebuildSnapshots({ from: '2026-01-01', to: '2026-01-08' })

  assert.deepEqual(calls, [{ symbol: option, from: '2026-01-02', to: '2026-01-03' }])
  assert.equal(getDailySnapshot('2026-01-03')?.hasMissingPrice, false)
  assert.equal(getDailySnapshot('2026-01-05')?.hasMissingPrice, false)
  setHistoricalPriceProviderForTests(null)
  setMarketSplitProviderForTests(null)
})

test('重建起点恰好是平仓日时不再抓已经结束的期权行情', async () => {
  resetFixture()
  const option = 'AAPL  260829C00100000'
  insertCashFlow({ platformId, type: 'DEPOSIT', amount: 1000, date: '2026-01-01', note: null })
  insertTransaction({
    platformId, symbol: option, type: 'BUY_TO_OPEN', tradeDate: '2026-01-02',
    quantity: 1, price: 2, fee: 0, note: null,
  })
  insertTransaction({
    platformId, symbol: option, type: 'SELL_TO_CLOSE', tradeDate: '2026-01-04',
    quantity: 1, price: 3, fee: 0, note: null,
  })
  const optionCalls: string[] = []
  setHistoricalPriceProviderForTests(async (symbol) => {
    if (symbol === option) optionCalls.push(symbol)
    return []
  })
  setMarketSplitProviderForTests(async (symbol, from, to) => splitHistory(symbol, from, to))

  await rebuildSnapshots({ from: '2026-01-04', to: '2026-01-08' })

  assert.deepEqual(optionCalls, [])
  assert.equal(getDailySnapshot('2026-01-04')?.hasMissingPrice, false)
  setHistoricalPriceProviderForTests(null)
  setMarketSplitProviderForTests(null)
})

test('到期、行权和指派当日结束期权持仓，不再要求终结日行情', async () => {
  for (const scenario of [
    { symbol: 'AAPL  260829C00100000', open: 'BUY_TO_OPEN', terminal: 'EXPIRE' },
    { symbol: 'AAPL  260829C00110000', open: 'BUY_TO_OPEN', terminal: 'EXERCISE' },
    { symbol: 'AAPL  260829P00100000', open: 'SELL_TO_OPEN', terminal: 'ASSIGN' },
  ] as const) {
    resetFixture()
    insertCashFlow({ platformId, type: 'DEPOSIT', amount: 1000, date: '2026-01-01', note: null })
    insertTransaction({
      platformId, symbol: scenario.symbol, type: scenario.open, tradeDate: '2026-01-02',
      quantity: 1, price: 2, fee: 0, note: null,
    })
    insertTransaction({
      platformId, symbol: scenario.symbol, type: scenario.terminal, tradeDate: '2026-01-04',
      quantity: 1, price: 0, fee: 0, note: null,
    })
    const calls: { from: string; to: string }[] = []
    setHistoricalPriceProviderForTests(async (symbol, _assetClass, from, to) => {
      if (symbol === scenario.symbol) calls.push({ from, to })
      return []
    })
    setMarketSplitProviderForTests(async (symbol, from, to) => splitHistory(symbol, from, to))

    await rebuildSnapshots({ from: '2026-01-01', to: '2026-01-08' })

    assert.deepEqual(calls, [{ from: '2026-01-02', to: '2026-01-03' }])
    assert.equal(getDailySnapshot('2026-01-04')?.hasMissingPrice, false)
  }
  setHistoricalPriceProviderForTests(null)
  setMarketSplitProviderForTests(null)
})

test('同一合约后段抓取成功不会覆盖前段持仓区间的失败状态', async () => {
  resetFixture()
  const option = 'AAPL  260829C00100000'
  insertCashFlow({ platformId, type: 'DEPOSIT', amount: 1000, date: '2026-01-01', note: null })
  for (const [type, tradeDate] of [
    ['BUY_TO_OPEN', '2026-01-02'],
    ['SELL_TO_CLOSE', '2026-01-04'],
    ['BUY_TO_OPEN', '2026-01-07'],
    ['SELL_TO_CLOSE', '2026-01-09'],
  ] as const) {
    insertTransaction({
      platformId, symbol: option, type, tradeDate, quantity: 1, price: 2, fee: 0, note: null,
    })
  }
  setHistoricalPriceProviderForTests(async (symbol, _assetClass, from, to) => {
    if (symbol !== option) return []
    if (from === '2026-01-02') throw new Error('temporary first span failure')
    return [{
      symbol, date: from, close: 2.5, source: 'test-option-close',
      priceBasis: 'RAW', adjustedThrough: null,
    }]
  })
  setMarketSplitProviderForTests(async (symbol, from, to) => splitHistory(symbol, from, to))

  await rebuildSnapshots({ from: '2026-01-01', to: '2026-01-10' })

  const state = marketDataFetchStates('HISTORICAL_PRICE', [option]).get(option)
  assert.equal(state?.status, 'PENDING_RETRY')
  assert.equal(state?.requestedFrom, '2026-01-02')
  assert.match(state?.lastError ?? '', /first span failure/)
  setHistoricalPriceProviderForTests(null)
  setMarketSplitProviderForTests(null)
})

test('按合约日期补录的历史价可生成可靠期权快照并触发后续失效', () => {
  resetFixture()
  const option = 'AAPL  260829C00100000'
  db.prepare(
    `INSERT INTO instruments
       (symbol, name, exchange, currency, updated_at, asset_class, multiplier,
        underlying_symbol, expiry, strike, option_right)
     VALUES (?, 'AAPL Call', 'OPRA', 'USD', 'x', 'OPTION', 100,
             'AAPL', '2026-08-29', 100, 'CALL')`,
  ).run(option)
  insertCashFlow({ platformId, type: 'DEPOSIT', amount: 1000, date: '2026-01-01', note: null })
  insertTransaction({
    platformId, symbol: option, type: 'BUY_TO_OPEN', tradeDate: '2026-01-02',
    quantity: 1, price: 2, fee: 0, note: null,
  })
  db.prepare(
    `INSERT INTO manual_historical_prices
       (symbol, date, close, note, created_at, updated_at)
     VALUES (?, '2026-01-02', 2.5, 'broker statement', 'x', 'x')`,
  ).run(option)
  db.prepare('UPDATE snapshot_state SET dirty_from = NULL').run()

  const snapshot = rebuildSnapshotFromCachedPrices('2026-01-02')

  assert.equal(snapshot.hasMissingPrice, false)
  close(snapshot.marketValue, 250)
  db.prepare(
    `UPDATE manual_historical_prices SET close = 3, updated_at = 'y'
     WHERE symbol = ? AND date = '2026-01-02'`,
  ).run(option)
  assert.equal(snapshotState().dirtyFrom, '2026-01-02')
  assert.equal(getDailySnapshot('2026-01-02'), null)
})

test('当前手动价缓存不能冒充历史收盘价，必须按合约和日期补录', () => {
  resetFixture()
  const option = 'AAPL  260829C00100000'
  insertCashFlow({ platformId, type: 'DEPOSIT', amount: 1000, date: '2026-01-01', note: null })
  insertTransaction({
    platformId, symbol: option, type: 'BUY_TO_OPEN', tradeDate: '2026-01-02',
    quantity: 1, price: 2, fee: 0, note: null,
  })
  upsertDailyPrices([{
    symbol: option,
    date: '2026-01-02',
    close: 9.99,
    source: 'manual',
    priceBasis: 'RAW',
    adjustedThrough: null,
  }])

  const snapshot = rebuildSnapshotFromCachedPrices('2026-01-02')

  assert.equal(snapshot.hasMissingPrice, true)
  assert.equal(snapshot.marketValue, 0)
  assert.equal(listSnapshotValuationIssueRanges('2026-01-02', '2026-01-02')[0]?.reason,
    'OPTION_HISTORY_UNAVAILABLE')
})

test('缺行情诊断按连续日期聚合并区分期权原因', () => {
  resetFixture()
  const option = 'AAPL  260829C00100000'
  db.prepare(
    `INSERT INTO instruments
       (symbol, name, exchange, currency, updated_at, asset_class, multiplier,
        underlying_symbol, expiry, strike, option_right)
     VALUES (?, 'AAPL Call', 'OPRA', 'USD', 'x', 'OPTION', 100,
             'AAPL', '2026-08-29', 100, 'CALL')`,
  ).run(option)
  insertCashFlow({ platformId, type: 'DEPOSIT', amount: 1000, date: '2026-01-01', note: null })
  insertTransaction({
    platformId, symbol: option, type: 'BUY_TO_OPEN', tradeDate: '2026-01-02',
    quantity: 1, price: 2, fee: 0, note: null,
  })

  rebuildSnapshotFromCachedPrices('2026-01-02')
  rebuildSnapshotFromCachedPrices('2026-01-03')

  assert.deepEqual(listSnapshotValuationIssueRanges('2026-01-01', '2026-01-04'), [{
    symbol: option,
    assetClass: 'OPTION',
    reason: 'OPTION_HISTORY_UNAVAILABLE',
    from: '2026-01-02',
    to: '2026-01-03',
    detail: `${option} 缓存中没有真实的历史期权收盘价`,
    action: '请配置历史期权行情 provider，或按合约和日期补录真实收盘价',
    retryable: false,
  }])
})

test('升级前只有缺价布尔标记的快照会被识别为待补诊断', () => {
  resetFixture()
  seedSnapshot('2026-01-02', 0, { hasMissingPrice: true })
  seedSnapshot('2026-01-03', 0, { hasMissingPrice: true })
  db.prepare(
    `INSERT INTO snapshot_valuation_issues (
       date, symbol, asset_class, reason, detail, action, retryable
     ) VALUES ('2026-01-03', 'AAPL', 'STOCK', 'PRICE_NOT_FOUND',
               'AAPL 缺少历史收盘价', '请刷新历史行情', 0)`,
  ).run()

  assert.equal(
    earliestUndiagnosedMissingSnapshot('2026-01-01', '2026-01-04'),
    '2026-01-02',
  )
})

test('指定展示起点只裁剪返回明细，区间收益仍按完整历史的标准边界计算', () => {
  resetFixture()
  insertCashFlow({
    platformId,
    type: 'DEPOSIT',
    amount: 100,
    date: '2026-07-26',
    note: null,
  })
  for (const [date, value] of [
    ['2026-07-26', 100],
    ['2026-07-27', 105],
    ['2026-07-28', 108],
    ['2026-07-29', 110],
  ] as const) seedSnapshot(date, value)
  db.prepare("UPDATE snapshot_state SET dirty_from = NULL").run()

  const series = getSnapshotSeries('2026-07-28', '2026-07-29')
  close(series.rangeReturns.week!, 0.1)
  close(series.rangeReturns.all!, 0.1)
  assert.deepEqual(series.items.map((item) => item.date), ['2026-07-28', '2026-07-29'])
})

test('缺失历史前缀时收益保持重建中，并从首笔业务事实自动补齐', async () => {
  resetFixture()
  const past = dateFromToday(-2)
  const yesterday = dateFromToday(-1)
  const today = dateFromToday(0)
  insertCashFlow({ platformId, type: 'DEPOSIT', amount: 1000, date: past, note: null })
  seedSnapshot(yesterday, 1000)
  seedSnapshot(today, 1000)
  db.prepare('UPDATE snapshot_state SET dirty_from = NULL').run()
  seedManualQuotes(['SPY', 'QQQ'])
  setHistoricalPriceProviderForTests(async (symbol, _assetClass, from, to) =>
    [from, to].filter((date, index, dates) => dates.indexOf(date) === index).map((date) => ({
      symbol,
      date,
      close: 100,
      source: 'test',
      priceBasis: 'SPLIT_ADJUSTED' as const,
      adjustedThrough: today,
    })))
  setMarketSplitProviderForTests(async (symbol, from, to) => splitHistory(symbol, from, to))

  const pending = getSnapshotSeries(today, today)
  assert.deepEqual(pending.twr, { value: null, unavailable: 'PENDING_REBUILD' })
  assert.deepEqual(pending.rangeReturns, {
    today: null,
    week: null,
    month: null,
    year: null,
    all: null,
  })
  assert.equal(pending.coverage.calculationFrom, yesterday)

  queueTodaySnapshot()
  assert.equal(currentTwr().unavailable, 'PENDING_REBUILD')
  await drainSnapshotJobs()

  assert.deepEqual(listDailySnapshots().map((snapshot) => snapshot.date), [past, yesterday, today])
  const recovered = currentTwr()
  assert.equal(recovered.unavailable, null)
  close(recovered.value!, 0)
  setHistoricalPriceProviderForTests(null)
  setMarketSplitProviderForTests(null)
})

test('任一历史快照不完整时全历史 TWR 不会静默变成后缀收益', () => {
  resetFixture()
  seedSnapshot('2026-07-27', 100, { hasMissingPrice: true })
  seedSnapshot('2026-07-28', 101)
  seedSnapshot('2026-07-29', 102, { hasMissingPrice: true })
  db.prepare("UPDATE snapshot_state SET dirty_from = NULL").run()

  const series = getSnapshotSeries(undefined, '2026-07-29')
  assert.deepEqual(series.twr, { value: null, unavailable: 'INCOMPLETE_SNAPSHOTS' })
  seedSnapshot('2026-07-29', 102)
  const recovered = getSnapshotSeries(undefined, '2026-07-29')
  assert.deepEqual(recovered.twr, { value: null, unavailable: 'INCOMPLETE_SNAPSHOTS' })
  assert.equal(recovered.rangeReturns.all, null)
  assert.deepEqual(recovered.portfolio, [
    { date: '2026-07-28', value: 100 },
    { date: '2026-07-29', value: 102 / 101 * 100 },
  ])
})

test('今日行情 stale 时不沿用昨日价格冒充可靠快照', async () => {
  resetFixture()
  const yesterday = dateFromToday(-1)
  const today = dateFromToday(0)
  insertCashFlow({ platformId, type: 'DEPOSIT', amount: 1000, date: yesterday, note: null })
  insertTransaction({ ...txInput(yesterday), fee: 0 })
  upsertDailyPrices([{
    symbol: 'AAPL',
    date: yesterday,
    close: 100,
    source: 'test',
    priceBasis: 'RAW',
    adjustedThrough: null,
  }])
  seedFreshQuotes(['AAPL', 'SPY', 'QQQ'])
  db.prepare('UPDATE snapshot_state SET dirty_from = NULL').run()
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => new Response('{}', { status: 503 })
  try {
    await rebuildSnapshots({ from: today, to: today })
    assert.equal(getDailySnapshot(today)?.hasMissingPrice, true)
    assert.equal(snapshotState().dirtyFrom, null)
    const state = marketDataFetchStates('HISTORICAL_PRICE', ['AAPL']).get('AAPL')
    assert.equal(state?.status, 'PENDING_RETRY')
    assert.ok(Date.parse(state?.nextRetryAt ?? '') > Date.now())
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('重建期间流水变化会自动续跑到最新 revision', async () => {
  resetFixture()
  const yesterday = dateFromToday(-1)
  const today = dateFromToday(0)
  insertCashFlow({ platformId, type: 'DEPOSIT', amount: 1000, date: yesterday, note: null })
  insertTransaction({ ...txInput(yesterday), fee: 0 })
  seedFreshQuotes(['AAPL', 'SPY', 'QQQ'])
  let release!: () => void
  const blocked = new Promise<void>((resolve) => { release = resolve })
  let calls = 0
  setHistoricalPriceProviderForTests(async (symbol) => {
    calls += 1
    if (calls === 1) await blocked
    return [{
      symbol,
      date: yesterday,
      close: 100,
      source: 'test',
      priceBasis: 'SPLIT_ADJUSTED',
      adjustedThrough: today,
    }]
  })
  setMarketSplitProviderForTests(async (symbol, from, to) => splitHistory(symbol, from, to))

  queueSnapshotRebuild({ from: yesterday, to: today })
  await new Promise<void>((resolve) => setImmediate(resolve))
  insertCashFlow({ platformId, type: 'INTEREST', amount: 1, date: today, note: null })
  release()
  await drainSnapshotJobs()

  assert.equal(snapshotState().dirtyFrom, null)
  assert.ok(getDailySnapshot(today))
  assert.ok(calls > 3, 'revision 改变后应发起第二轮历史行情与快照重建')
  setHistoricalPriceProviderForTests(null)
  setMarketSplitProviderForTests(null)
})

test('未来标的流水不会产生反向公司行动区间或污染当前重建状态', async () => {
  resetFixture()
  const past = dateFromToday(-2)
  const today = dateFromToday(0)
  const future = dateFromToday(1)
  insertCashFlow({ platformId, type: 'DEPOSIT', amount: 2000, date: past, note: null })
  insertTransaction({ ...txInput(past), fee: 0 })
  insertTransaction({
    ...txInput(future),
    symbol: 'MSFT',
    quantity: 1,
    price: 100,
    fee: 0,
  })
  seedManualQuotes(['AAPL', 'SPY', 'QQQ'])
  setHistoricalPriceProviderForTests(async (symbol, _assetClass, from, to) =>
    [from, to].filter((date, index, dates) => dates.indexOf(date) === index).map((date) => ({
      symbol,
      date,
      close: 100,
      source: 'test',
      priceBasis: 'SPLIT_ADJUSTED' as const,
      adjustedThrough: today,
    })))
  const splitCalls: { symbol: string; from: string; to: string }[] = []
  setMarketSplitProviderForTests(async (symbol, from, to) => {
    assert.ok(from <= to, `${symbol} 收到反向公司行动区间 ${from}..${to}`)
    splitCalls.push({ symbol, from, to })
    return splitHistory(symbol, from, to)
  })

  await rebuildSnapshots({ from: past, to: today })

  assert.equal(snapshotState().dirtyFrom, null)
  assert.ok(getDailySnapshot(today))
  assert.equal(splitCalls.some((call) => call.symbol === 'MSFT'), false)
  setHistoricalPriceProviderForTests(null)
  setMarketSplitProviderForTests(null)
})

test('删除最早业务事实后，完整重建仍能清除更早的失效起点', async () => {
  resetFixture()
  const earlier = dateFromToday(-2)
  const later = dateFromToday(-1)
  const today = dateFromToday(0)
  const oldFlow = insertCashFlow({
    platformId,
    type: 'DEPOSIT',
    amount: 100,
    date: earlier,
    note: null,
  })
  insertCashFlow({ platformId, type: 'DEPOSIT', amount: 100, date: later, note: null })
  deleteCashFlow(oldFlow.id)
  seedFreshQuotes(['SPY', 'QQQ'])
  setHistoricalPriceProviderForTests(async (symbol) => [{
    symbol,
    date: later,
    close: 100,
    source: 'test',
    priceBasis: 'SPLIT_ADJUSTED',
    adjustedThrough: today,
  }])
  setMarketSplitProviderForTests(async (symbol, from, to) => splitHistory(symbol, from, to))

  await rebuildSnapshots({ to: today })

  assert.equal(snapshotState().dirtyFrom, null)
  assert.equal(getDailySnapshot(earlier), null)
  assert.ok(getDailySnapshot(today))
  setHistoricalPriceProviderForTests(null)
  setMarketSplitProviderForTests(null)
})
