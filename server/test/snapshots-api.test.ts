import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, test } from 'node:test'
import express, { type NextFunction, type Request, type Response } from 'express'
import type { AddressInfo } from 'node:net'

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'portfolio-snapshots-api-'))
process.env.PORTFOLIO_DB = path.join(tempDir, 'test.db')

const { db, migrate } = await import('../src/db/index.ts')
const { snapshotsRouter } = await import('../src/routes/snapshots.ts')
const { cashFlowsRouter } = await import('../src/routes/cash-flows.ts')
const { insertCashFlow } = await import('../src/repo/cash-flows.ts')
const { insertTransaction } = await import('../src/repo/transactions.ts')
const {
  drainSnapshotJobs,
  setHistoricalPriceProviderForTests,
  setMarketSplitProviderForTests,
} = await import('../src/services/snapshots.ts')
const { todayLocal } = await import('../src/util/date.ts')
const { HttpError } = await import('../src/util/http-error.ts')

let baseUrl = ''
let closeServer: (() => Promise<void>) | undefined
let platformId = 0

before(async () => {
  migrate()
  platformId = Number(db.prepare(
    `INSERT INTO platforms (name, note, sort_order, created_at)
     VALUES ('测试平台', NULL, 1, '2026-01-01T00:00:00.000Z')`,
  ).run().lastInsertRowid)
  db.prepare(
    `INSERT INTO instruments
       (symbol, name, exchange, currency, updated_at, asset_class, multiplier,
        underlying_symbol, expiry, strike, option_right)
     VALUES ('AAPL', 'Apple', 'NASDAQ', 'USD', 'x', 'STOCK', 1,
             NULL, NULL, NULL, NULL)`,
  ).run()
  insertCashFlow({
    platformId,
    type: 'DEPOSIT',
    amount: 1000,
    date: todayLocal(),
    note: null,
  })
  insertTransaction({
    platformId,
    symbol: 'AAPL',
    type: 'BUY',
    tradeDate: todayLocal(),
    quantity: 10,
    price: 50,
    fee: 0,
    note: null,
  })

  const app = express()
  app.use(express.json())
  app.use('/api/snapshots', snapshotsRouter)
  app.use('/api/cash-flows', cashFlowsRouter)
  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (error instanceof HttpError) {
      res.status(error.status).json({ error: error.message })
      return
    }
    res.status(500).json({ error: error instanceof Error ? error.message : String(error) })
  })
  const server = app.listen(0)
  await new Promise<void>((resolve, reject) => {
    server.once('listening', resolve)
    server.once('error', reject)
  })
  const address = server.address() as AddressInfo
  baseUrl = `http://127.0.0.1:${address.port}`
  closeServer = () => new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve())
  })
})

after(async () => {
  await closeServer?.()
  await drainSnapshotJobs()
  setHistoricalPriceProviderForTests(null)
  setMarketSplitProviderForTests(null)
  db.close()
  fs.rmSync(tempDir, { recursive: true, force: true })
})

async function json(pathname: string, init?: RequestInit) {
  const response = await fetch(`${baseUrl}${pathname}`, init)
  return { status: response.status, body: await response.json() as any }
}

test('空序列 GET 立即返回并在后台排队，不等待行情任务', async () => {
  await drainSnapshotJobs()
  db.prepare('DELETE FROM daily_snapshots').run()
  db.prepare('DELETE FROM daily_prices').run()
  db.prepare('DELETE FROM market_splits').run()
  db.prepare('DELETE FROM market_split_coverage').run()
  db.prepare('DELETE FROM transactions').run()
  db.prepare('DELETE FROM cash_flows').run()
  const yesterday = new Date(`${todayLocal()}T00:00:00Z`)
  yesterday.setUTCDate(yesterday.getUTCDate() - 1)
  const date = yesterday.toISOString().slice(0, 10)
  insertCashFlow({ platformId, type: 'DEPOSIT', amount: 1000, date, note: null })
  insertTransaction({
    platformId,
    symbol: 'AAPL',
    type: 'BUY',
    tradeDate: date,
    quantity: 10,
    price: 50,
    fee: 0,
    note: null,
  })
  let release!: () => void
  const blocked = new Promise<void>((resolve) => { release = resolve })
  let startedResolve!: () => void
  const started = new Promise<void>((resolve) => { startedResolve = resolve })
  setHistoricalPriceProviderForTests(async () => {
    startedResolve()
    await blocked
    return []
  })
  setMarketSplitProviderForTests(async (symbol, from, to) => ({
    symbol,
    splits: [],
    coveredFrom: from,
    coveredTo: to,
    source: 'test',
  }))
  const pending = json(`/api/snapshots?from=${date}&to=${date}`)
  const result = await Promise.race([
    pending,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error('GET 被后台任务阻塞')), 500)),
  ])
  assert.equal(result.status, 200)
  assert.equal(result.body.coverage.building, true)
  assert.deepEqual(result.body.items, [])
  await started

  const second = await json(`/api/snapshots?from=${date}&to=${date}`)
  assert.equal(second.body.coverage.building, true)
  release()
  await drainSnapshotJobs()
})

test('请求区间早于第一笔业务事实时不排空任务', async () => {
  await drainSnapshotJobs()
  db.prepare('DELETE FROM daily_snapshots').run()
  db.prepare('DELETE FROM transactions').run()
  db.prepare('DELETE FROM cash_flows').run()
  const today = todayLocal()
  insertCashFlow({ platformId, type: 'DEPOSIT', amount: 1000, date: today, note: null })
  let calls = 0
  setHistoricalPriceProviderForTests(async () => {
    calls += 1
    return []
  })
  const before = new Date(`${today}T00:00:00Z`)
  before.setUTCDate(before.getUTCDate() - 1)
  const beforeDate = before.toISOString().slice(0, 10)

  const result = await json(`/api/snapshots?from=${beforeDate}&to=${beforeDate}`)

  assert.equal(result.status, 200)
  assert.equal(result.body.coverage.building, false)
  assert.deepEqual(result.body.items, [])
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.equal(calls, 0)
})

test('重建接口返回 202，日期范围错误返回 422', async () => {
  setHistoricalPriceProviderForTests(async () => [])
  setMarketSplitProviderForTests(async (symbol, from, to) => ({
    symbol,
    splits: [],
    coveredFrom: from,
    coveredTo: to,
    source: 'test',
  }))
  const yesterday = new Date(`${todayLocal()}T00:00:00Z`)
  yesterday.setUTCDate(yesterday.getUTCDate() - 1)
  const date = yesterday.toISOString().slice(0, 10)
  const queued = await json('/api/snapshots/rebuild', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ from: date, to: date }),
  })
  assert.equal(queued.status, 202)
  await drainSnapshotJobs()

  const invalid = await json('/api/snapshots?from=2026-02-01&to=2026-01-01')
  assert.equal(invalid.status, 422)
  assert.match(invalid.body.error, /起始日期不能晚于截止日期/)

  const tomorrow = new Date(`${todayLocal()}T00:00:00Z`)
  tomorrow.setUTCDate(tomorrow.getUTCDate() + 1)
  const future = tomorrow.toISOString().slice(0, 10)
  for (const result of [
    await json(`/api/snapshots?to=${future}`),
    await json(`/api/snapshots?from=${future}`),
    await json('/api/snapshots/rebuild', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ to: future }),
    }),
    await json('/api/snapshots/rebuild', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ from: future }),
    }),
  ]) {
    assert.equal(result.status, 422)
    assert.match(result.body.error, /不能晚于/)
  }
})

test('GET 同时遇到缺失前缀和较晚失效点时，从更早起点完整补算', async () => {
  await drainSnapshotJobs()
  db.prepare('DELETE FROM daily_snapshots').run()
  db.prepare('DELETE FROM daily_prices').run()
  db.prepare('DELETE FROM market_splits').run()
  db.prepare('DELETE FROM market_split_coverage').run()
  db.prepare('DELETE FROM transactions').run()
  db.prepare('DELETE FROM cash_flows').run()
  db.prepare('DELETE FROM quotes').run()

  const today = todayLocal()
  const first = new Date(`${today}T00:00:00Z`)
  first.setUTCDate(first.getUTCDate() - 2)
  const firstDate = first.toISOString().slice(0, 10)
  const middle = new Date(`${today}T00:00:00Z`)
  middle.setUTCDate(middle.getUTCDate() - 1)
  const middleDate = middle.toISOString().slice(0, 10)
  insertCashFlow({ platformId, type: 'DEPOSIT', amount: 1000, date: firstDate, note: null })
  const fetchedAt = new Date().toISOString()
  for (const symbol of ['AAPL', 'SPY', 'QQQ']) {
    db.prepare(
      `INSERT INTO quotes (symbol, manual_price, manual_set_at)
       VALUES (?, 100, ?)`,
    ).run(symbol, fetchedAt)
  }
  db.prepare('UPDATE snapshot_state SET dirty_from = NULL').run()
  insertTransaction({
    platformId,
    symbol: 'AAPL',
    type: 'BUY',
    tradeDate: middleDate,
    quantity: 10,
    price: 50,
    fee: 0,
    note: null,
  })
  db.prepare(
    `INSERT INTO daily_snapshots (
       date, market_value, cost_basis, unrealized_pnl, realized_pnl,
       dividend_income, cash_balance, total_assets, cash_tracked,
       has_missing_price, generated_at
     ) VALUES (?, 1000, 500, 500, 0, 0, 0, 1000, 1, 0, ?)`,
  ).run(today, fetchedAt)
  assert.equal(
    (db.prepare('SELECT dirty_from FROM snapshot_state WHERE id = 1').get() as {
      dirty_from: string | null
    }).dirty_from,
    middleDate,
  )
  setHistoricalPriceProviderForTests(async (symbol, _assetClass, from, to) =>
    [from, to].filter((date, index, dates) => dates.indexOf(date) === index).map((date) => ({
      symbol,
      date,
      close: 100,
      source: 'test',
      priceBasis: 'SPLIT_ADJUSTED' as const,
      adjustedThrough: today,
    })))
  setMarketSplitProviderForTests(async (symbol, from, to) => ({
    symbol,
    splits: [],
    coveredFrom: from,
    coveredTo: to,
    source: 'test',
  }))

  const result = await json(`/api/snapshots?from=${firstDate}&to=${today}`)

  assert.equal(result.status, 200)
  assert.equal(result.body.coverage.from, today)
  assert.equal(result.body.coverage.building, true)
  await drainSnapshotJobs()
  const dates = (db.prepare(
    'SELECT date FROM daily_snapshots ORDER BY date',
  ).all() as { date: string }[]).map((row) => row.date)
  assert.deepEqual(dates, [firstDate, middleDate, today])
  setHistoricalPriceProviderForTests(null)
  setMarketSplitProviderForTests(null)
})

test('资金总览在历史快照重建期间返回明确的 TWR 原因', async () => {
  await drainSnapshotJobs()
  db.prepare('DELETE FROM daily_snapshots').run()
  db.prepare('DELETE FROM transactions').run()
  db.prepare('DELETE FROM cash_flows').run()
  db.prepare("UPDATE snapshot_state SET dirty_from = NULL").run()

  const past = new Date(`${todayLocal()}T00:00:00Z`)
  past.setUTCDate(past.getUTCDate() - 2)
  const tradeDate = past.toISOString().slice(0, 10)
  insertCashFlow({ platformId, type: 'DEPOSIT', amount: 1000, date: tradeDate, note: null })
  insertTransaction({
    platformId,
    symbol: 'AAPL',
    type: 'BUY',
    tradeDate,
    quantity: 10,
    price: 50,
    fee: 0,
    note: null,
  })
  const fetchedAt = new Date().toISOString()
  const upsertQuote = db.prepare(
    `INSERT INTO quotes (symbol, price, prev_close, market_time, fetched_at, source)
     VALUES (?, ?, ?, ?, ?, 'test')
     ON CONFLICT(symbol) DO UPDATE SET
       price = excluded.price, prev_close = excluded.prev_close,
       market_time = excluded.market_time, fetched_at = excluded.fetched_at,
       source = excluded.source, manual_price = NULL, manual_set_at = NULL`,
  )
  for (const symbol of ['AAPL', 'SPY', 'QQQ']) {
    upsertQuote.run(symbol, 100, 99, fetchedAt, fetchedAt)
  }
  db.prepare(
    'UPDATE quotes SET manual_price = 100, manual_set_at = ?',
  ).run(fetchedAt)
  db.prepare(
    `INSERT INTO daily_snapshots (
       date, market_value, cost_basis, unrealized_pnl, realized_pnl,
       dividend_income, cash_balance, total_assets, cash_tracked,
       has_missing_price, generated_at
     ) VALUES (?, 1000, 500, 500, 0, 0, 500, 1500, 1, 0, ?)`,
  ).run(todayLocal(), fetchedAt)
  // 模拟旧版本只积累了今天快照、但没有记录 dirty_from 的升级窗口。
  db.prepare('UPDATE snapshot_state SET dirty_from = NULL').run()

  let release!: () => void
  const blocked = new Promise<void>((resolve) => { release = resolve })
  let startedResolve!: () => void
  const started = new Promise<void>((resolve) => { startedResolve = resolve })
  setHistoricalPriceProviderForTests(async (symbol, _assetClass, from, to) => {
    startedResolve()
    await blocked
    return [from, to]
      .filter((date, index, dates) => dates.indexOf(date) === index)
      .map((date) => ({
        symbol,
        date,
        close: 100,
        source: 'test',
        priceBasis: 'SPLIT_ADJUSTED' as const,
        adjustedThrough: todayLocal(),
      }))
  })
  setMarketSplitProviderForTests(async (symbol, from, to) => ({
    symbol,
    splits: [],
    coveredFrom: from,
    coveredTo: to,
    source: 'test',
  }))
  try {
    const request = json('/api/cash-flows/overview')
    await started
    const result = await request
    assert.equal(result.status, 200)
    assert.equal(result.body.returns.twr, null)
    assert.equal(result.body.returns.twrUnavailable, 'PENDING_REBUILD')
  } finally {
    release()
    await drainSnapshotJobs()
    const recovered = await json('/api/cash-flows/overview')
    assert.equal(recovered.body.returns.twrUnavailable, null)
    assert.equal(recovered.body.returns.twr, 0.5)
    setHistoricalPriceProviderForTests(null)
    setMarketSplitProviderForTests(null)
  }
})

test('快照 API 返回按日期范围聚合的估值诊断', async () => {
  await drainSnapshotJobs()
  db.prepare('DELETE FROM snapshot_valuation_issues').run()
  db.prepare('DELETE FROM daily_snapshots').run()
  const insertSnapshot = db.prepare(
    `INSERT INTO daily_snapshots (
       date, market_value, cost_basis, unrealized_pnl, realized_pnl,
       dividend_income, cash_balance, total_assets, cash_tracked,
       has_missing_price, generated_at
     ) VALUES (?, 0, 0, 0, 0, 0, 0, 0, 1, 1, 'x')`,
  )
  const insertIssue = db.prepare(
    `INSERT INTO snapshot_valuation_issues (
       date, symbol, asset_class, reason, detail, action, retryable
     ) VALUES (?, 'SGOV', 'STOCK', 'SPLIT_COVERAGE_UNVERIFIED',
               'SGOV 缺少公司行动覆盖验证', '请检查证券代码或补录缺少的拆股流水', 0)`,
  )
  for (const date of ['2026-01-01', '2026-01-02']) {
    insertSnapshot.run(date)
    insertIssue.run(date)
  }
  db.prepare('UPDATE snapshot_state SET dirty_from = NULL').run()

  const response = await json('/api/snapshots?from=2026-01-01&to=2026-01-02')

  assert.deepEqual(response.body.valuationIssues, [{
    symbol: 'SGOV',
    assetClass: 'STOCK',
    reason: 'SPLIT_COVERAGE_UNVERIFIED',
    from: '2026-01-01',
    to: '2026-01-02',
    detail: 'SGOV 缺少公司行动覆盖验证',
    action: '请检查证券代码或补录缺少的拆股流水',
    retryable: false,
  }])
})

test('市场数据重试冷却期间不会被 GET 立即重新排队', async () => {
  await drainSnapshotJobs()
  db.prepare('DELETE FROM snapshot_valuation_issues').run()
  db.prepare('DELETE FROM daily_snapshots').run()
  db.prepare('DELETE FROM daily_prices').run()
  db.prepare('DELETE FROM market_splits').run()
  db.prepare('DELETE FROM market_split_coverage').run()
  db.prepare('DELETE FROM market_data_fetch_state').run()
  db.prepare('DELETE FROM transactions').run()
  db.prepare('DELETE FROM cash_flows').run()
  db.prepare('DELETE FROM quotes').run()
  db.prepare('UPDATE snapshot_state SET dirty_from = NULL').run()

  const today = todayLocal()
  const previous = new Date(`${today}T00:00:00Z`)
  previous.setUTCDate(previous.getUTCDate() - 1)
  const yesterday = previous.toISOString().slice(0, 10)
  insertCashFlow({ platformId, type: 'DEPOSIT', amount: 1000, date: yesterday, note: null })
  insertTransaction({
    platformId,
    symbol: 'AAPL',
    type: 'BUY',
    tradeDate: yesterday,
    quantity: 10,
    price: 50,
    fee: 0,
    note: null,
  })
  const fetchedAt = new Date().toISOString()
  for (const symbol of ['AAPL', 'SPY', 'QQQ']) {
    db.prepare(
      `INSERT INTO quotes (symbol, manual_price, manual_set_at)
       VALUES (?, 100, ?)`,
    ).run(symbol, fetchedAt)
  }

  setHistoricalPriceProviderForTests(async (symbol, _assetClass, from, to) =>
    [from, to].filter((date, index, dates) => dates.indexOf(date) === index).map((date) => ({
      symbol,
      date,
      close: 100,
      source: 'test',
      priceBasis: 'SPLIT_ADJUSTED' as const,
      adjustedThrough: today,
    })))
  let splitCalls = 0
  setMarketSplitProviderForTests(async () => {
    splitCalls += 1
    throw new Error('temporary split failure')
  })

  const first = await json(`/api/snapshots?from=${yesterday}&to=${today}`)
  assert.equal(first.body.coverage.building, true)
  await drainSnapshotJobs()
  assert.equal(splitCalls, 1)

  const coolingDown = await json(`/api/snapshots?from=${yesterday}&to=${today}`)
  assert.equal(coolingDown.body.coverage.building, false)
  assert.equal(coolingDown.body.coverage.dirtyFrom, null)
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.equal(splitCalls, 1)

  db.prepare(
    `UPDATE market_data_fetch_state SET next_retry_at = '2000-01-01T00:00:00.000Z'
     WHERE kind = 'SPLIT_COVERAGE' AND symbol = 'AAPL'`,
  ).run()
  setMarketSplitProviderForTests(async (symbol, from, to) => ({
    symbol,
    splits: [],
    coveredFrom: from,
    coveredTo: to,
    source: 'test',
  }))

  const retryDue = await json(`/api/snapshots?from=${yesterday}&to=${today}`)
  assert.equal(retryDue.body.coverage.building, true)
  await drainSnapshotJobs()
  const recovered = await json(`/api/snapshots?from=${yesterday}&to=${today}`)
  assert.equal(recovered.body.coverage.building, false)
  assert.equal(recovered.body.coverage.marketDataRetryFrom, null)
  setHistoricalPriceProviderForTests(null)
  setMarketSplitProviderForTests(null)
})
