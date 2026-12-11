import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, test } from 'node:test'
import express, { type NextFunction, type Request, type Response } from 'express'
import type { AddressInfo } from 'node:net'

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'portfolio-options-api-'))
process.env.PORTFOLIO_DB = path.join(tempDir, 'test.db')

const { db, migrate, nowIso } = await import('../src/db/index.ts')
const { transactionsRouter } = await import('../src/routes/transactions.ts')
const { quotesRouter } = await import('../src/routes/quotes.ts')
const { portfolioRouter } = await import('../src/routes/portfolio.ts')
const { getQuotes } = await import('../src/services/quotes.ts')
const { drainSnapshotJobs } = await import('../src/services/snapshots.ts')
const { upsertInstrument } = await import('../src/repo/instruments.ts')
const { HttpError } = await import('../src/util/http-error.ts')

const OPTION_SYMBOL = 'AAPL  260116C00150000'
const encodedOption = encodeURIComponent(OPTION_SYMBOL)
let baseUrl = ''
let closeServer: (() => Promise<void>) | undefined
let platformId = 0

before(async () => {
  migrate()
  const platform = db
    .prepare(
      `INSERT INTO platforms (name, note, sort_order, created_at)
       VALUES ('测试平台', NULL, 1, '2026-01-01T00:00:00.000Z')`,
    )
    .run()
  platformId = Number(platform.lastInsertRowid)

  const app = express()
  app.use(express.json())
  app.use('/api/transactions', transactionsRouter)
  app.use('/api/quotes', quotesRouter)
  app.use('/api/portfolio', portfolioRouter)
  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (error instanceof HttpError) {
      res.status(error.status).json({ error: error.message, details: error.details })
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
  db.close()
  fs.rmSync(tempDir, { recursive: true, force: true })
})

async function json(pathname: string, init?: RequestInit): Promise<{ status: number; body: any }> {
  const response = await fetch(`${baseUrl}${pathname}`, init)
  return { status: response.status, body: await response.json() }
}

async function createTransaction(input: Record<string, unknown>) {
  return json('/api/transactions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      platformId,
      symbol: OPTION_SYMBOL,
      type: 'BUY_TO_OPEN',
      tradeDate: '2026-01-02',
      quantity: 1,
      price: 5,
      fee: 0.65,
      ...input,
    }),
  })
}

function close(actual: number, expected: number, message?: string): void {
  assert.ok(
    Math.abs(actual - expected) < 0.005,
    message ?? `expected ${expected}, got ${actual}`,
  )
}

test('OCC 代码通过 URL 路径和查询参数往返，手动价驱动 100 倍估值', async () => {
  const created = await createTransaction({})
  assert.equal(created.status, 201)
  assert.equal(created.body.symbol, OPTION_SYMBOL)
  assert.equal(created.body.assetClass, 'OPTION')
  assert.equal(created.body.multiplier, 100)

  const manual = await json(`/api/quotes/${encodedOption}/manual`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ price: 8 }),
  })
  assert.equal(manual.status, 200)
  assert.equal(manual.body.symbol, OPTION_SYMBOL)
  assert.equal(manual.body.price, 8)
  assert.equal(manual.body.isManual, true)
  assert.equal(typeof manual.body.manualSetAt, 'string')

  const available = await json(
    `/api/transactions/available?symbol=${encodedOption}&platformId=${platformId}`,
  )
  assert.deepEqual(available.body, { symbol: OPTION_SYMBOL, platformId, available: 1 })

  const filtered = await json(`/api/transactions?symbol=${encodedOption}`)
  assert.equal(filtered.status, 200)
  assert.equal(filtered.body.total, 1)
  assert.equal(filtered.body.items[0].symbol, OPTION_SYMBOL)

  const detail = await json(`/api/portfolio/holdings/${encodedOption}`)
  assert.equal(detail.status, 200)
  assert.equal(detail.body.holding.symbol, OPTION_SYMBOL)
  assert.equal(detail.body.holding.marketValue, 800)
  assert.equal(detail.body.holding.unrealizedPnl, 299.35)
  assert.equal(detail.body.holding.manualSetAt, manual.body.manualSetAt)

  const portfolio = await json('/api/portfolio')
  assert.equal(portfolio.status, 200)
  assert.equal(portfolio.body.quotesUpdatedAt, manual.body.manualSetAt)
})

test('已清仓标的保留手动价展示，并可从持仓行清除', async () => {
  const symbol = 'MSFT  290119C00400000'
  const encoded = encodeURIComponent(symbol)
  const opened = await createTransaction({ symbol, quantity: 1, price: 4 })
  assert.equal(opened.status, 201)
  const closed = await createTransaction({
    symbol,
    type: 'SELL_TO_CLOSE',
    tradeDate: '2026-01-03',
    quantity: 1,
    price: 6,
  })
  assert.equal(closed.status, 201)

  const manual = await json(`/api/quotes/${encoded}/manual`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ price: 7.5 }),
  })
  assert.equal(manual.status, 200)

  let portfolio = await json('/api/portfolio')
  let holding = portfolio.body.closedHoldings.find((item: { symbol: string }) => item.symbol === symbol)
  assert.ok(holding)
  assert.equal(holding.price, 7.5)
  assert.equal(holding.isManualPrice, true)
  assert.equal(holding.manualSetAt, manual.body.manualSetAt)

  const detail = await json(`/api/portfolio/holdings/${encoded}`)
  assert.equal(detail.status, 200)
  assert.equal(detail.body.holding.price, 7.5)
  assert.equal(detail.body.holding.isManualPrice, true)

  const cleared = await fetch(`${baseUrl}/api/quotes/${encoded}/manual`, { method: 'DELETE' })
  assert.equal(cleared.status, 204)
  portfolio = await json('/api/portfolio')
  holding = portfolio.body.closedHoldings.find((item: { symbol: string }) => item.symbol === symbol)
  assert.ok(holding)
  assert.equal(holding.isManualPrice, false)
})

test('可按 OCC 合约和日期增删查手工历史收盘价', async () => {
  upsertInstrument({
    symbol: OPTION_SYMBOL,
    assetClass: 'OPTION',
    multiplier: 100,
    underlyingSymbol: 'AAPL',
    expiry: '2026-01-16',
    strike: 150,
    optionRight: 'CALL',
  })
  const written = await json(`/api/quotes/${encodedOption}/history/2026-01-05/manual`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ price: 6.25, note: 'broker statement' }),
  })
  assert.equal(written.status, 200)
  assert.equal(written.body.symbol, OPTION_SYMBOL)
  assert.equal(written.body.date, '2026-01-05')
  assert.equal(written.body.close, 6.25)
  assert.equal(written.body.note, 'broker statement')

  const zero = await json(`/api/quotes/${encodedOption}/history/2026-01-06/manual`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ price: 0 }),
  })
  assert.equal(zero.status, 400)

  const listed = await json(`/api/quotes/${encodedOption}/history/manual?from=2026-01-05&to=2026-01-05`)
  assert.equal(listed.status, 200)
  assert.equal(listed.body.items.length, 1)
  assert.equal(listed.body.items[0].close, 6.25)

  const deleted = await fetch(
    `${baseUrl}/api/quotes/${encodedOption}/history/2026-01-05/manual`,
    { method: 'DELETE' },
  )
  assert.equal(deleted.status, 204)
})

test('期权终结事件拒绝错误标的、非零价格费用和超量数量', async () => {
  const stock = await createTransaction({ symbol: 'MSFT', type: 'EXPIRE', price: 0, fee: 0 })
  assert.equal(stock.status, 422)
  assert.match(stock.body.error, /只能用于标准 OCC/)

  for (const input of [
    { type: 'EXPIRE', price: 1, fee: 0 },
    { type: 'EXERCISE', price: 0, fee: 1 },
  ]) {
    const result = await createTransaction(input)
    assert.equal(result.status, 422)
  }

  const excess = await createTransaction({
    type: 'EXPIRE',
    tradeDate: '2026-01-16',
    quantity: 2,
    price: 0,
    fee: 0,
  })
  assert.equal(excess.status, 422)
  assert.match(excess.body.error, /超过持仓/)
})

test('标准期权拒绝小数张数', async () => {
  for (const input of [
    { type: 'BUY_TO_OPEN', quantity: 0.5 },
    { type: 'SELL_TO_CLOSE', quantity: 1.25 },
    { type: 'EXPIRE', quantity: 0.5, price: 0, fee: 0 },
  ]) {
    const result = await createTransaction(input)
    assert.equal(result.status, 422)
    assert.match(result.body.error, /必须按整张录入/)
  }
})

test('可用张数查询可排除正在编辑的流水', async () => {
  const symbol = 'AMZN  280121C00200000'
  const created = await createTransaction({ symbol, tradeDate: '2027-01-02' })
  assert.equal(created.status, 201)

  const encoded = encodeURIComponent(symbol)
  const current = await json(
    `/api/transactions/available?symbol=${encoded}&platformId=${platformId}&tradeDate=2027-01-02`,
  )
  assert.equal(current.body.available, 1)

  const excluding = await json(
    `/api/transactions/available?symbol=${encoded}&platformId=${platformId}&tradeDate=2027-01-02&excludeId=${created.body.id}`,
  )
  assert.equal(excluding.body.available, 0)
})

test('可用张数查询按期权平仓或终结方向区分多头与空头', async () => {
  const shortSymbol = 'ADBE  290119P00400000'
  const longSymbol = 'ADBE  290119C00400000'
  const transactionIds: number[] = []
  try {
    const shortOpen = await createTransaction({
      symbol: shortSymbol,
      type: 'SELL_TO_OPEN',
      tradeDate: '2028-01-02',
      quantity: 2,
    })
    assert.equal(shortOpen.status, 201)
    transactionIds.push(shortOpen.body.id)

    const shortClose = await createTransaction({
      symbol: shortSymbol,
      type: 'BUY_TO_CLOSE',
      tradeDate: '2028-01-03',
      quantity: 1,
      price: 2,
    })
    assert.equal(shortClose.status, 201)
    transactionIds.push(shortClose.body.id)

    const encodedShort = encodeURIComponent(shortSymbol)
    const shortCases = [
      [undefined, 0],
      ['BUY_TO_CLOSE', 1],
      ['ASSIGN', 1],
      ['EXPIRE', 1],
      ['SELL_TO_CLOSE', 0],
      ['EXERCISE', 0],
      ['SELL', 0],
    ] as const
    for (const [type, expected] of shortCases) {
      const suffix = type ? `&type=${type}` : ''
      const result = await json(
        `/api/transactions/available?symbol=${encodedShort}&platformId=${platformId}${suffix}`,
      )
      assert.equal(result.status, 200)
      assert.equal(result.body.available, expected, type ?? '未传方向')
    }

    const excludingClose = await json(
      `/api/transactions/available?symbol=${encodedShort}&platformId=${platformId}` +
      `&type=BUY_TO_CLOSE&excludeId=${shortClose.body.id}`,
    )
    assert.equal(excludingClose.status, 200)
    assert.equal(excludingClose.body.available, 2)

    const longOpen = await createTransaction({
      symbol: longSymbol,
      type: 'BUY_TO_OPEN',
      tradeDate: '2028-01-02',
      quantity: 2,
    })
    assert.equal(longOpen.status, 201)
    transactionIds.push(longOpen.body.id)

    const encodedLong = encodeURIComponent(longSymbol)
    for (const type of ['SELL', 'SELL_TO_CLOSE', 'EXERCISE', 'EXPIRE'] as const) {
      const result = await json(
        `/api/transactions/available?symbol=${encodedLong}&platformId=${platformId}&type=${type}`,
      )
      assert.equal(result.status, 200)
      assert.equal(result.body.available, 2, type)
    }
    for (const type of ['BUY_TO_CLOSE', 'ASSIGN'] as const) {
      const result = await json(
        `/api/transactions/available?symbol=${encodedLong}&platformId=${platformId}&type=${type}`,
      )
      assert.equal(result.status, 200)
      assert.equal(result.body.available, 0, type)
    }

    const openingDirection = await json(
      `/api/transactions/available?symbol=${encodedLong}&platformId=${platformId}&type=SELL_TO_OPEN`,
    )
    assert.equal(openingDirection.status, 400)
    assert.match(openingDirection.body.error, /减仓方向 只能是/)
  } finally {
    const remove = db.prepare('DELETE FROM transactions WHERE id = ?')
    for (const id of transactionIds) remove.run(id)
  }
})

test('普通股票代码筛选同时返回以它为正股的期权流水', async () => {
  const optionSymbol = 'GOOG  280121C00200000'
  upsertInstrument({ symbol: 'GOOG' })
  const stock = await createTransaction({ symbol: 'GOOG', type: 'BUY', tradeDate: '2027-02-01' })
  const option = await createTransaction({ symbol: optionSymbol, tradeDate: '2027-02-02' })
  try {
    assert.equal(stock.status, 201)
    assert.equal(option.status, 201)

    const byUnderlying = await json('/api/transactions?symbol=GOOG')
    assert.equal(byUnderlying.status, 200)
    assert.equal(byUnderlying.body.total, 2)
    assert.deepEqual(
      new Set(byUnderlying.body.items.map((item: { symbol: string }) => item.symbol)),
      new Set(['GOOG', optionSymbol]),
    )

    const exactOption = await json(
      `/api/transactions?symbol=${encodeURIComponent(optionSymbol)}`,
    )
    assert.equal(exactOption.status, 200)
    assert.equal(exactOption.body.total, 1)
    assert.equal(exactOption.body.items[0].symbol, optionSymbol)
  } finally {
    if (stock.status === 201) {
      db.prepare('DELETE FROM transactions WHERE id = ?').run(stock.body.id)
    }
    if (option.status === 201) {
      db.prepare('DELETE FROM transactions WHERE id = ?').run(option.body.id)
    }
  }
})

test('把现有买入改为终结事件时不能沿用原成交价', async () => {
  upsertInstrument({ symbol: 'MSFT' })
  const created = await createTransaction({
    symbol: 'MSFT',
    type: 'BUY',
    tradeDate: '2026-02-01',
    quantity: 2,
    price: 100,
    fee: 0,
  })
  assert.equal(created.status, 201)
  try {
    assert.equal(created.body.assetClass, 'STOCK')
    assert.equal(created.body.multiplier, 1)
    assert.equal(created.body.underlyingSymbol, null)
    assert.equal(created.body.expiry, null)
    assert.equal(created.body.strike, null)
    assert.equal(created.body.optionRight, null)

    const patched = await json(`/api/transactions/${created.body.id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ symbol: OPTION_SYMBOL, type: 'EXPIRE' }),
    })
    assert.equal(patched.status, 422)
    assert.match(patched.body.error, /价格必须为 0/)
  } finally {
    db.prepare('DELETE FROM transactions WHERE id = ?').run(created.body.id)
  }
})

test('数据库拒绝重新写入缺少元数据的 OCC BUY，非 OCC 代码仍按股票保存', () => {
  const insert = db.prepare(
    `INSERT INTO transactions
       (platform_id, symbol, type, trade_date, quantity, price, fee, note, created_at, updated_at)
     VALUES (@platformId, @symbol, 'BUY', '2026-03-01', 1, 2, 0, NULL, 'x', 'x')`,
  )
  assert.throws(
    () => insert.run({ platformId, symbol: 'MSFT  271218P00005125' }),
    /CHECK constraint/,
  )

  const invalid = insert.run({ platformId, symbol: 'MSFT  271332P00005125' })
  try {
    const invalidResult = db.prepare('SELECT symbol, type FROM transactions WHERE id = ?')
      .get(invalid.lastInsertRowid)
    assert.deepEqual(invalidResult, { symbol: 'MSFT  271332P00005125', type: 'BUY' })
  } finally {
    db.prepare('DELETE FROM transactions WHERE id = ?').run(invalid.lastInsertRowid)
  }
})

test('期权无手动价时用合约级日线刷新，失败则退回旧自动缓存', async () => {
  const cleared = await fetch(`${baseUrl}/api/quotes/${encodedOption}/manual`, { method: 'DELETE' })
  assert.equal(cleared.status, 204)
  db.prepare(
    `UPDATE quotes SET price = 99, prev_close = 98, fetched_at = '2026-01-10T00:00:00.000Z',
       source = 'legacy-stock-source' WHERE symbol = ?`,
  ).run(OPTION_SYMBOL)

  const originalFetch = globalThis.fetch
  let externalCalls = 0
  globalThis.fetch = (async () => {
    externalCalls += 1
    throw new Error('期权不应请求股票行情源')
  }) as typeof fetch
  try {
    let quote = (await getQuotes([OPTION_SYMBOL], { refresh: true })).get(OPTION_SYMBOL)
    assert.ok(quote)
    assert.equal(quote.price, 99)
    assert.equal(quote.prevClose, 98)
    assert.equal(quote.fetchedAt, '2026-01-10T00:00:00.000Z')
    assert.equal(quote.source, 'legacy-stock-source')
    assert.equal(quote.isManual, false)
    assert.equal(quote.stale, true)

    db.prepare(
      `UPDATE quotes SET manual_price = 7, manual_set_at = '2026-01-11T00:00:00.000Z'
       WHERE symbol = ?`,
    ).run(OPTION_SYMBOL)
    quote = (await getQuotes([OPTION_SYMBOL], { refresh: true })).get(OPTION_SYMBOL)
    assert.ok(quote)
    assert.equal(quote.price, 7)
    assert.equal(quote.prevClose, 98)
    assert.equal(quote.fetchedAt, '2026-01-10T00:00:00.000Z')
    assert.equal(quote.source, 'manual')
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('卖出开仓、买入平仓与指派通过 API 落库并使用显式方向', async () => {
  const symbol = 'META  280121P00400000'
  const opened = await createTransaction({
    symbol,
    type: 'SELL_TO_OPEN',
    tradeDate: '2027-01-02',
    quantity: 1,
    price: 5,
    fee: 0.65,
  })
  assert.equal(opened.status, 201)
  assert.equal(opened.body.type, 'SELL_TO_OPEN')

  const filtered = await json('/api/transactions?type=SELL_TO_OPEN')
  assert.equal(filtered.status, 200)
  assert.ok(filtered.body.items.some((item: { id: number }) => item.id === opened.body.id))

  const excessive = await createTransaction({
    symbol,
    type: 'BUY_TO_CLOSE',
    tradeDate: '2027-01-03',
    quantity: 2,
    price: 2,
    fee: 0.65,
  })
  assert.equal(excessive.status, 422)

  const assigned = await createTransaction({
    symbol,
    type: 'ASSIGN',
    tradeDate: '2028-01-21',
    quantity: 1,
    price: 0,
    fee: 0,
  })
  assert.equal(assigned.status, 201)
  assert.equal(assigned.body.type, 'ASSIGN')
})

test('卖出开仓后成功买入平仓，API 返回归零持仓、已实现盈利和净现金', async () => {
  const symbol = 'CRM   290119P00200000'
  const encoded = encodeURIComponent(symbol)
  const funding = db.prepare(
    `INSERT INTO cash_flows
       (platform_id, type, amount, date, note, created_at, updated_at)
     VALUES (?, 'DEPOSIT', 1000000, '2020-01-01', '测试期初资金', 'x', 'x')`,
  ).run(platformId)
  try {
    const before = await json('/api/portfolio')
    assert.equal(before.status, 200)
    assert.equal(before.body.summary.cashTracked, true)

    const opened = await createTransaction({
      symbol,
      type: 'SELL_TO_OPEN',
      tradeDate: '2028-01-02',
      quantity: 1,
      price: 5,
      fee: 0.65,
    })
    assert.equal(opened.status, 201)

    const afterOpen = await json('/api/portfolio')
    assert.equal(afterOpen.status, 200)
    close(
      afterOpen.body.summary.cashBalance - before.body.summary.cashBalance,
      499.35,
    )

    const closed = await createTransaction({
      symbol,
      type: 'BUY_TO_CLOSE',
      tradeDate: '2028-01-03',
      quantity: 1,
      price: 2,
      fee: 0.65,
    })
    assert.equal(closed.status, 201)
    assert.equal(closed.body.type, 'BUY_TO_CLOSE')

    const detail = await json(`/api/portfolio/holdings/${encoded}`)
    assert.equal(detail.status, 200)
    assert.equal(detail.body.holding.quantity, 0)
    assert.equal(detail.body.holding.costBasis, 0)
    close(detail.body.holding.realizedPnl, 298.7)

    const afterClose = await json('/api/portfolio')
    assert.equal(afterClose.status, 200)
    close(
      afterClose.body.summary.cashBalance - before.body.summary.cashBalance,
      298.7,
    )
  } finally {
    db.prepare('DELETE FROM cash_flows WHERE id = ?').run(funding.lastInsertRowid)
  }
})

test('删除或修改卖出开仓时会重放并保护后续买入平仓', async () => {
  const deleteSymbol = 'ORCL  290119P00200000'
  const deleteOpen = await createTransaction({
    symbol: deleteSymbol,
    type: 'SELL_TO_OPEN',
    tradeDate: '2028-02-01',
    quantity: 1,
  })
  assert.equal(deleteOpen.status, 201)
  const deleteClose = await createTransaction({
    symbol: deleteSymbol,
    type: 'BUY_TO_CLOSE',
    tradeDate: '2028-02-02',
    quantity: 1,
    price: 2,
  })
  assert.equal(deleteClose.status, 201)

  const deleted = await json(`/api/transactions/${deleteOpen.body.id}`, {
    method: 'DELETE',
  })
  assert.equal(deleted.status, 422)
  assert.match(deleted.body.error, /失效/)

  const quantitySymbol = 'INTC  290119P00050000'
  const quantityOpen = await createTransaction({
    symbol: quantitySymbol,
    type: 'SELL_TO_OPEN',
    tradeDate: '2028-03-01',
    quantity: 2,
  })
  assert.equal(quantityOpen.status, 201)
  const quantityClose = await createTransaction({
    symbol: quantitySymbol,
    type: 'BUY_TO_CLOSE',
    tradeDate: '2028-03-02',
    quantity: 2,
    price: 2,
  })
  assert.equal(quantityClose.status, 201)

  const reduced = await json(`/api/transactions/${quantityOpen.body.id}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ quantity: 1 }),
  })
  assert.equal(reduced.status, 422)
  assert.match(reduced.body.error, /失效/)
})

test('把买入平仓日期改到卖出开仓之前时 API 拒绝', async () => {
  const symbol = 'QCOM  290119P00200000'
  const opened = await createTransaction({
    symbol,
    type: 'SELL_TO_OPEN',
    tradeDate: '2028-04-02',
    quantity: 1,
  })
  assert.equal(opened.status, 201)
  const closed = await createTransaction({
    symbol,
    type: 'BUY_TO_CLOSE',
    tradeDate: '2028-04-03',
    quantity: 1,
    price: 2,
  })
  assert.equal(closed.status, 201)

  const movedEarlier = await json(`/api/transactions/${closed.body.id}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ tradeDate: '2028-04-01' }),
  })
  assert.equal(movedEarlier.status, 422)
  assert.match(movedEarlier.body.error, /买入平仓数量超过空头持仓/)
})

test('股票拒绝期权方向，期权拒绝含糊 BUY/SELL 和方向错误的终结事件', async () => {
  const stockOptionAction = await createTransaction({ symbol: 'IBM', type: 'SELL_TO_OPEN' })
  assert.equal(stockOptionAction.status, 422)

  const ambiguousOption = await createTransaction({ type: 'BUY' })
  assert.equal(ambiguousOption.status, 422)
  assert.match(ambiguousOption.body.error, /必须明确选择/)

  const symbol = 'NFLX  280121C00800000'
  const long = await createTransaction({ symbol, type: 'BUY_TO_OPEN', tradeDate: '2027-01-02' })
  assert.equal(long.status, 201)
  const assignLong = await createTransaction({
    symbol,
    type: 'ASSIGN',
    tradeDate: '2028-01-21',
    price: 0,
    fee: 0,
  })
  assert.equal(assignLong.status, 422)

  const shortSymbol = 'NFLX  280121P00800000'
  const short = await createTransaction({
    symbol: shortSymbol,
    type: 'SELL_TO_OPEN',
    tradeDate: '2027-01-02',
  })
  assert.equal(short.status, 201)
  const exerciseShort = await createTransaction({
    symbol: shortSymbol,
    type: 'EXERCISE',
    tradeDate: '2028-01-21',
    price: 0,
    fee: 0,
  })
  assert.equal(exerciseShort.status, 422)
})

test('卖出开仓费用超过权利金总额时 API 拒绝', async () => {
  const result = await createTransaction({
    symbol: 'AMD   280121P00150000',
    type: 'SELL_TO_OPEN',
    price: 0.01,
    fee: 1.01,
  })
  assert.equal(result.status, 422)
  assert.match(result.body.error, /费用不能超过收到的权利金/)
})

/** 换成计数用的 fetch，跑完自动还原 */
async function countingFetch(
  handler: (url: string) => Promise<Response>,
  body: (calls: () => number) => Promise<void>,
): Promise<void> {
  const originalFetch = globalThis.fetch
  let calls = 0
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    calls += 1
    return handler(String(input))
  }) as typeof fetch
  try {
    await body(() => calls)
  } finally {
    globalThis.fetch = originalFetch
  }
}

test('早已过期的合约一次网络请求都不发，仍退回旧缓存价', async () => {
  const expired = 'SPY   200117C00300000'
  db.prepare(
    `INSERT INTO quotes (symbol, price, prev_close, fetched_at, source)
     VALUES (?, 12.5, 13, '2020-01-16T21:00:00.000Z', 'massive')`,
  ).run(expired)

  await countingFetch(
    async () => {
      throw new Error('过期合约不该发起任何请求')
    },
    async (calls) => {
      const quote = (await getQuotes([expired], { refresh: true })).get(expired)
      assert.ok(quote)
      assert.equal(calls(), 0)
      assert.equal(quote.price, 12.5)
      assert.equal(quote.stale, true)
    },
  )

  // 没抓过就不该留下尝试记录，否则等于把「不用抓」伪装成「抓过了」
  const row = db.prepare('SELECT last_attempt_at FROM quotes WHERE symbol = ?').get(expired) as
    { last_attempt_at: string | null }
  assert.equal(row.last_attempt_at, null)
})

test('抓不到价的代码进入静默期，普通读取不重试但强制刷新仍会重试', async () => {
  const missing = 'ZZTESTNOQUOTE'

  await countingFetch(
    async () => {
      throw new Error('数据源不可用')
    },
    async (calls) => {
      const first = (await getQuotes([missing])).get(missing)
      assert.ok(first)
      assert.equal(first.price, null)
      assert.equal(first.stale, true)
      const afterFirst = calls()
      assert.ok(afterFirst > 0, '第一次应当真的去抓')

      // 普通页面读取不该重跑一遍刚刚失败的抓取
      await getQuotes([missing])
      assert.equal(calls(), afterFirst)

      const attempted = db
        .prepare('SELECT last_attempt_at FROM quotes WHERE symbol = ?')
        .get(missing) as { last_attempt_at: string | null }
      assert.ok(attempted.last_attempt_at, '失败也要记下尝试时间')

      // 用户主动刷新代表明确要求重试，不能被失败静默期拦住
      await getQuotes([missing], { refresh: true })
      const afterRefresh = calls()
      assert.ok(afterRefresh > afterFirst, '强制刷新应当立即重新抓取')

      // 把尝试时间推回 20 分钟前，静默期一过就该重新尝试
      db.prepare('UPDATE quotes SET last_attempt_at = ? WHERE symbol = ?').run(
        new Date(Date.now() - 20 * 60 * 1000).toISOString(),
        missing,
      )
      await getQuotes([missing])
      assert.ok(calls() > afterRefresh, '静默期结束后普通读取应当重新抓取')
    },
  )
})

test('静默期不影响有价代码的强制刷新', async () => {
  const symbol = 'ZZTESTREFRESH'
  db.prepare(
    `INSERT INTO quotes (symbol, price, prev_close, fetched_at, last_attempt_at, source)
     VALUES (?, 100, 99, ?, ?, 'cnbc')`,
  ).run(symbol, nowIso(), nowIso())

  await countingFetch(
    async (url) => {
      if (!url.includes('quote.cnbc.com')) throw new Error(`不该请求 ${url}`)
      return new Response(
        JSON.stringify({
          FormattedQuoteResult: {
            FormattedQuote: [
              { code: 0, symbol, last: '111.25', previous_day_closing: '100', currencyCode: 'USD' },
            ],
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    },
    async (calls) => {
      const quote = (await getQuotes([symbol], { refresh: true })).get(symbol)
      assert.ok(quote)
      assert.equal(calls(), 1)
      assert.equal(quote.price, 111.25)
      assert.equal(quote.stale, false)
    },
  )
})

test('总览先返回，已清仓标的分类由单独的请求补录', async (t) => {
  upsertInstrument({ symbol: 'IEF' })
  assert.equal((await createTransaction({ symbol: 'IEF', type: 'BUY' })).status, 201)
  assert.equal((await createTransaction({ symbol: 'IEF', type: 'SELL', tradeDate: '2026-01-03' })).status, 201)

  const realFetch = globalThis.fetch
  let lookups = 0
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const url = new URL(String(input))
    if (url.origin === baseUrl) return realFetch(input, init)
    if (url.searchParams.get('symbols')?.split('|').includes('IEF')) {
      lookups += 1
      return Response.json({ FormattedQuoteResult: { FormattedQuote: [
        { symbol: 'IEF', code: 0, type: 'ETF' },
      ] } })
    }
    return Response.json({})
  })

  const portfolio = await json('/api/portfolio?securityTypes=1')
  assert.equal(portfolio.status, 200)
  assert.ok(portfolio.body.closedHoldings.some((holding: { symbol: string }) => holding.symbol === 'IEF'))
  assert.equal(lookups, 0)
  assert.equal(portfolio.body.securityTypes.IEF, undefined)

  assert.equal((await json('/api/portfolio/security-types')).status, 200)
  assert.equal(lookups, 0)
  const enriched = await json('/api/portfolio/security-types?includeClosed=1')
  assert.equal(enriched.status, 200)
  assert.equal(enriched.body.IEF, 'ETF')
  assert.equal(lookups, 1)

  const reloaded = await json('/api/portfolio?securityTypes=1')
  assert.equal(reloaded.body.securityTypes.IEF, 'ETF')
  assert.equal(lookups, 1)
})
