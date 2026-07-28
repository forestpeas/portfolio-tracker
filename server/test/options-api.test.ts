import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, test } from 'node:test'
import express, { type NextFunction, type Request, type Response } from 'express'
import type { AddressInfo } from 'node:net'

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'portfolio-options-api-'))
process.env.PORTFOLIO_DB = path.join(tempDir, 'test.db')

const { db, migrate } = await import('../src/db/index.ts')
const { transactionsRouter } = await import('../src/routes/transactions.ts')
const { quotesRouter } = await import('../src/routes/quotes.ts')
const { portfolioRouter } = await import('../src/routes/portfolio.ts')
const { getQuotes } = await import('../src/services/quotes.ts')
const { allLotInputs, getTransaction } = await import('../src/repo/transactions.ts')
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
      type: 'BUY',
      tradeDate: '2026-01-02',
      quantity: 1,
      price: 5,
      fee: 0.65,
      ...input,
    }),
  })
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
    { type: 'BUY', quantity: 0.5 },
    { type: 'SELL', quantity: 1.25 },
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

test('普通股票代码筛选同时返回以它为正股的期权流水', async () => {
  const optionSymbol = 'GOOG  280121C00200000'
  upsertInstrument({ symbol: 'GOOG' })
  const stock = await createTransaction({ symbol: 'GOOG', tradeDate: '2027-02-01' })
  const option = await createTransaction({ symbol: optionSymbol, tradeDate: '2027-02-02' })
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
})

test('把现有买入改为终结事件时不能沿用原成交价', async () => {
  upsertInstrument({ symbol: 'MSFT' })
  const created = await createTransaction({
    symbol: 'MSFT',
    tradeDate: '2026-02-01',
    quantity: 2,
    price: 100,
    fee: 0,
  })
  assert.equal(created.status, 201)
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
})

test('读取缺少标的元数据的流水时只把严格合法的 OCC 代码识别为期权', async () => {
  const insert = db.prepare(
    `INSERT INTO transactions
       (platform_id, symbol, type, trade_date, quantity, price, fee, note, created_at, updated_at)
     VALUES (@platformId, @symbol, 'BUY', '2026-03-01', 1, 2, 0, NULL, 'x', 'x')`,
  )
  const option = insert.run({ platformId, symbol: 'MSFT  271218P00005125' })

  const validResult = getTransaction(Number(option.lastInsertRowid))
  assert.ok(validResult)
  assert.equal(validResult.assetClass, 'OPTION')
  assert.equal(validResult.multiplier, 100)
  assert.equal(validResult.underlyingSymbol, 'MSFT')
  assert.equal(validResult.expiry, '2027-12-18')
  assert.equal(validResult.strike, 5.125)
  assert.equal(validResult.optionRight, 'PUT')

  const validLotInput = allLotInputs().find((item) => item.id === Number(option.lastInsertRowid))
  assert.ok(validLotInput)
  assert.equal(validLotInput.assetClass, 'OPTION')
  assert.equal(validLotInput.multiplier, 100)

  const manual = await json(`/api/quotes/${encodeURIComponent('MSFT  271218P00005125')}/manual`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ price: 3 }),
  })
  assert.equal(manual.status, 200)
  const detail = await json(
    `/api/portfolio/holdings/${encodeURIComponent('MSFT  271218P00005125')}`,
  )
  assert.equal(detail.status, 200)
  assert.equal(detail.body.holding.costBasis, 200)
  assert.equal(detail.body.holding.marketValue, 300)

  const invalid = insert.run({ platformId, symbol: 'MSFT  271332P00005125' })
  const invalidResult = getTransaction(Number(invalid.lastInsertRowid))
  assert.ok(invalidResult)
  assert.equal(invalidResult.assetClass, 'STOCK')
  assert.equal(invalidResult.multiplier, 1)
  assert.equal(invalidResult.underlyingSymbol, null)
  assert.equal(invalidResult.expiry, null)
  assert.equal(invalidResult.strike, null)
  assert.equal(invalidResult.optionRight, null)
})

test('期权无手动价时忽略历史自动缓存，也不请求股票行情源', async () => {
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
    assert.equal(externalCalls, 0)
    assert.equal(quote.price, null)
    assert.equal(quote.prevClose, null)
    assert.equal(quote.fetchedAt, null)
    assert.equal(quote.source, null)
    assert.equal(quote.isManual, false)
    assert.equal(quote.stale, false)

    db.prepare(
      `UPDATE quotes SET manual_price = 7, manual_set_at = '2026-01-11T00:00:00.000Z'
       WHERE symbol = ?`,
    ).run(OPTION_SYMBOL)
    quote = (await getQuotes([OPTION_SYMBOL], { refresh: true })).get(OPTION_SYMBOL)
    assert.ok(quote)
    assert.equal(quote.price, 7)
    assert.equal(quote.prevClose, null)
    assert.equal(quote.fetchedAt, null)
    assert.equal(quote.source, 'manual')
    assert.equal(externalCalls, 0)
  } finally {
    globalThis.fetch = originalFetch
  }
})
