import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, test } from 'node:test'
import express, { type NextFunction, type Request, type Response } from 'express'
import type { AddressInfo } from 'node:net'

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'portfolio-crypto-'))
process.env.PORTFOLIO_DB = path.join(tempDir, 'test.db')

const { db, migrate } = await import('../src/db/index.ts')
const { cryptoRouter } = await import('../src/routes/crypto.ts')
const { HttpError } = await import('../src/util/http-error.ts')

let baseUrl = ''
let closeServer: (() => Promise<void>) | undefined

before(async () => {
  migrate()
  const app = express()
  app.use(express.json())
  app.use('/api/crypto', cryptoRouter)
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
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  closeServer = () =>
    new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()))
    })
})

after(async () => {
  await closeServer?.()
  db.close()
  fs.rmSync(tempDir, { recursive: true, force: true })
})

async function json(pathname: string, init?: RequestInit): Promise<{ status: number; body: any }> {
  const response = await fetch(`${baseUrl}${pathname}`, init)
  return {
    status: response.status,
    body: response.status === 204 ? null : await response.json(),
  }
}

function post(pathname: string, body: unknown) {
  return json(pathname, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

function put(pathname: string, body: unknown) {
  return json(pathname, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

test('加密的表与股票的表完全分开', () => {
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'crypto%'")
    .all()
    .map((r: any) => r.name)
    .sort()
  assert.deepEqual(tables, [
    'crypto_cash_flows',
    'crypto_quotes',
    'crypto_snapshot_holdings',
    'crypto_snapshots',
  ])
  // 股票的 transactions / instruments 不该被这次迁移动过
  const txColumns = db
    .prepare('PRAGMA table_info(transactions)')
    .all()
    .map((r: any) => r.name)
  assert.equal(txColumns.includes('asset_class'), false)
})

test('出入金增删改查', async () => {
  const created = await post('/api/crypto/cash-flows', {
    type: 'DEPOSIT',
    amount: 1000,
    date: '2026-01-05',
    note: '首次入金',
  })
  assert.equal(created.status, 201)
  assert.equal(created.body.type, 'DEPOSIT')
  assert.equal(created.body.amount, 1000)

  const patched = await json(`/api/crypto/cash-flows/${created.body.id}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ amount: 1200 }),
  })
  assert.equal(patched.status, 200)
  assert.equal(patched.body.amount, 1200)
  // 没传的字段保持原样
  assert.equal(patched.body.note, '首次入金')

  const listed = await json('/api/crypto/cash-flows')
  assert.equal(listed.body.items.length, 1)

  const removed = await json(`/api/crypto/cash-flows/${created.body.id}`, { method: 'DELETE' })
  assert.equal(removed.status, 204)
  assert.equal((await json('/api/crypto/cash-flows')).body.items.length, 0)
})

test('金额必须为正，方向由类型决定', async () => {
  const negative = await post('/api/crypto/cash-flows', {
    type: 'WITHDRAW',
    amount: -100,
    date: '2026-01-05',
  })
  assert.equal(negative.status, 400)
  assert.match(negative.body.error, /出金金额/)
})

test('快照按日期唯一，同日重复创建报冲突', async () => {
  const first = await post('/api/crypto/snapshots', {
    date: '2026-02-01',
    holdings: [{ symbol: 'BTC', quantity: 0.5, manualPrice: 100000 }],
  })
  assert.equal(first.status, 201)

  const duplicate = await post('/api/crypto/snapshots', {
    date: '2026-02-01',
    holdings: [{ symbol: 'ETH', quantity: 2, manualPrice: 4000 }],
  })
  assert.equal(duplicate.status, 409)

  await json(`/api/crypto/snapshots/${first.body.id}`, { method: 'DELETE' })
})

test('手填单价原样冻结进快照，历史总值按它计算', async () => {
  const created = await post('/api/crypto/snapshots', {
    date: '2026-03-01',
    note: '手填价',
    holdings: [
      { symbol: 'BTC', quantity: 0.5, manualPrice: 100000 },
      { symbol: 'ETH', quantity: 10, manualPrice: 4000 },
    ],
  })
  assert.equal(created.status, 201)
  assert.equal(created.body.frozenValue, 90000)
  assert.equal(created.body.frozenComplete, true)
  const btc = created.body.holdings.find((h: any) => h.symbol === 'BTC')
  assert.equal(btc.frozenPrice, 100000)

  // 历史快照的总值不随行情变动——它记的是当时的价格
  const listed = await json('/api/crypto/snapshots')
  const same = listed.body.items.find((s: any) => s.id === created.body.id)
  assert.equal(same.frozenValue, 90000)

  await json(`/api/crypto/snapshots/${created.body.id}`, { method: 'DELETE' })
})

test('编辑快照整份替换持仓，删掉的币种不再留在快照里', async () => {
  const created = await post('/api/crypto/snapshots', {
    date: '2026-04-01',
    holdings: [
      { symbol: 'BTC', quantity: 1, manualPrice: 100000 },
      { symbol: 'DOGE', quantity: 1000, manualPrice: 0.2 },
    ],
  })
  assert.equal(created.body.holdings.length, 2)

  const updated = await put(`/api/crypto/snapshots/${created.body.id}`, {
    date: '2026-04-01',
    holdings: [{ symbol: 'BTC', quantity: 2, manualPrice: 100000 }],
  })
  assert.equal(updated.status, 200)
  assert.equal(updated.body.holdings.length, 1)
  assert.equal(updated.body.frozenValue, 200000)

  await json(`/api/crypto/snapshots/${created.body.id}`, { method: 'DELETE' })
})

test('编辑历史快照不会用当前行情填补原来的缺价', async () => {
  const attemptedAt = new Date().toISOString()
  db.prepare(
    `INSERT INTO crypto_quotes (symbol, last_attempt_at)
     VALUES ('BTC', ?)
     ON CONFLICT(symbol) DO UPDATE SET price = NULL, fetched_at = NULL, last_attempt_at = excluded.last_attempt_at`,
  ).run(attemptedAt)
  const created = await post('/api/crypto/snapshots', {
    date: '2026-04-02',
    holdings: [{ symbol: 'BTC', quantity: 1 }],
  })
  assert.equal(created.status, 201)
  assert.equal(created.body.holdings[0].frozenPrice, null)

  db.prepare(
    `UPDATE crypto_quotes
     SET price = 90000, fetched_at = ?, last_attempt_at = ?
     WHERE symbol = 'BTC'`,
  ).run(attemptedAt, attemptedAt)
  const updated = await put(`/api/crypto/snapshots/${created.body.id}`, {
    date: '2026-04-02',
    note: '只改备注',
    holdings: [{ symbol: 'BTC', quantity: 1 }],
  })
  assert.equal(updated.status, 200)
  assert.equal(updated.body.holdings[0].frozenPrice, null)
  assert.equal(updated.body.frozenComplete, false)

  await json(`/api/crypto/snapshots/${created.body.id}`, { method: 'DELETE' })
  db.prepare("DELETE FROM crypto_quotes WHERE symbol = 'BTC'").run()
})

test('零数量持仓不需要价格，历史快照仍然完整', async () => {
  const created = await post('/api/crypto/snapshots', {
    date: '2026-04-03',
    holdings: [{ symbol: 'ZZZ', quantity: 0 }],
  })
  assert.equal(created.status, 201)
  assert.equal(created.body.holdings[0].frozenPrice, null)
  assert.equal(created.body.frozenValue, 0)
  assert.equal(created.body.frozenComplete, true)
  await json(`/api/crypto/snapshots/${created.body.id}`, { method: 'DELETE' })
})

test('删除快照连带删掉它的持仓行', async () => {
  const created = await post('/api/crypto/snapshots', {
    date: '2026-05-01',
    holdings: [{ symbol: 'BTC', quantity: 1, manualPrice: 100000 }],
  })
  await json(`/api/crypto/snapshots/${created.body.id}`, { method: 'DELETE' })
  const orphans = db
    .prepare('SELECT COUNT(*) AS n FROM crypto_snapshot_holdings WHERE snapshot_id = ?')
    .get(created.body.id) as { n: number }
  assert.equal(orphans.n, 0)
})

test('同一份快照里币种不能重复', async () => {
  const created = await post('/api/crypto/snapshots', {
    date: '2026-06-01',
    holdings: [
      { symbol: 'BTC', quantity: 1, manualPrice: 100000 },
      { symbol: 'btc', quantity: 2, manualPrice: 100000 },
    ],
  })
  assert.equal(created.status, 400)
  assert.match(created.body.error, /重复/)
})

test('币种符号统一大写，裸符号不带 -USD', async () => {
  const created = await post('/api/crypto/snapshots', {
    date: '2026-06-02',
    holdings: [{ symbol: 'btc', quantity: 1, manualPrice: 100000 }],
  })
  assert.equal(created.body.holdings[0].symbol, 'BTC')
  await json(`/api/crypto/snapshots/${created.body.id}`, { method: 'DELETE' })
})

test('总览：最新快照按实时价估值，配上净投入与收益率', async () => {
  await post('/api/crypto/cash-flows', { type: 'DEPOSIT', amount: 1000, date: '2026-07-01' })
  // 手动价让这条用例不依赖网络
  await put('/api/crypto/quotes/BTC/manual-price', { price: 60000 })
  const created = await post('/api/crypto/snapshots', {
    date: '2026-07-02',
    holdings: [{ symbol: 'BTC', quantity: 0.02, manualPrice: 50000 }],
  })

  const overview = await json('/api/crypto/overview')
  assert.equal(overview.status, 200)
  // 快照里冻结的是 50000，但当前估值走实时（这里是手动）价 60000
  assert.equal(overview.body.totalAssets, 1200)
  assert.equal(overview.body.netContribution, 1000)
  assert.equal(overview.body.netGain, 200)
  assert.equal(overview.body.returnRate, 0.2)
  assert.equal(overview.body.complete, true)
  assert.equal(overview.body.snapshotDate, '2026-07-02')
  assert.equal(overview.body.holdings[0].isManualPrice, true)
  assert.equal(overview.body.holdings[0].hasAutoQuote, true)

  await json(`/api/crypto/snapshots/${created.body.id}`, { method: 'DELETE' })
  await json('/api/crypto/quotes/BTC/manual-price', { method: 'DELETE' })
  for (const flow of (await json('/api/crypto/cash-flows')).body.items) {
    await json(`/api/crypto/cash-flows/${flow.id}`, { method: 'DELETE' })
  }
})

test('没有快照时总资产为 null，收益率给出待建快照的原因', async () => {
  await post('/api/crypto/cash-flows', { type: 'DEPOSIT', amount: 1000, date: '2026-08-01' })
  const overview = await json('/api/crypto/overview')
  assert.equal(overview.body.totalAssets, null)
  assert.equal(overview.body.returnRate, null)
  assert.equal(overview.body.returnUnavailable, 'NO_SNAPSHOT')
  assert.deepEqual(overview.body.holdings, [])
  for (const flow of (await json('/api/crypto/cash-flows')).body.items) {
    await json(`/api/crypto/cash-flows/${flow.id}`, { method: 'DELETE' })
  }
})

test('空账户没有快照也没有出入金时，首要原因仍是待建快照', async () => {
  const overview = await json('/api/crypto/overview')
  assert.equal(overview.status, 200)
  assert.equal(overview.body.totalAssets, null)
  assert.equal(overview.body.netContribution, 0)
  assert.equal(overview.body.returnUnavailable, 'NO_SNAPSHOT')
})

test('一笔出入金都没录时收益率不返回 NaN', async () => {
  await put('/api/crypto/quotes/BTC/manual-price', { price: 60000 })
  const created = await post('/api/crypto/snapshots', {
    date: '2026-08-02',
    holdings: [{ symbol: 'BTC', quantity: 1, manualPrice: 60000 }],
  })
  const overview = await json('/api/crypto/overview')
  assert.equal(overview.body.totalAssets, 60000)
  assert.equal(overview.body.returnRate, null)
  assert.equal(overview.body.returnUnavailable, 'NO_CONTRIBUTION')
  await json(`/api/crypto/snapshots/${created.body.id}`, { method: 'DELETE' })
  await json('/api/crypto/quotes/BTC/manual-price', { method: 'DELETE' })
})

test('取不到价的币种让总资产标记为不完整', async () => {
  // ZZZ 不在内置清单里，也没有手动价，三级取价全落空
  const created = await post('/api/crypto/snapshots', {
    date: '2026-08-03',
    holdings: [
      { symbol: 'BTC', quantity: 1, manualPrice: 60000 },
      { symbol: 'ZZZ', quantity: 100 },
    ],
  })
  assert.equal(created.status, 201)
  // 缺价的币种存 null 而不是 0
  assert.equal(created.body.holdings.find((h: any) => h.symbol === 'ZZZ').frozenPrice, null)
  assert.equal(created.body.frozenComplete, false)

  await put('/api/crypto/quotes/BTC/manual-price', { price: 60000 })
  const overview = await json('/api/crypto/overview')
  assert.equal(overview.body.complete, false)
  assert.equal(overview.body.missingPriceCount, 1)
  // 缺价的币不被按 0 算进总资产
  assert.equal(overview.body.totalAssets, 60000)
  assert.equal(overview.body.holdings.find((h: any) => h.symbol === 'ZZZ').value, null)

  await json(`/api/crypto/snapshots/${created.body.id}`, { method: 'DELETE' })
  await json('/api/crypto/quotes/BTC/manual-price', { method: 'DELETE' })
})

test('提交前预览把缺价的币种当场点出来', async () => {
  const preview = await post('/api/crypto/snapshots/preview', {
    holdings: [
      { symbol: 'BTC', quantity: 0.5, manualPrice: 100000 },
      { symbol: 'ZZZ', quantity: 10 },
    ],
  })
  assert.equal(preview.status, 200)
  assert.equal(preview.body.total, 50000)
  assert.equal(preview.body.complete, false)
  assert.deepEqual(preview.body.missingSymbols, ['ZZZ'])
})

test('手动价优先于自动行情，清除后回到自动', async () => {
  const set = await put('/api/crypto/quotes/ETH/manual-price', { price: 1234.5 })
  assert.equal(set.status, 200)
  assert.equal(set.body.price, 1234.5)
  assert.equal(set.body.isManual, true)
  // 手动价永不算过期——它是用户刚刚亲手填的
  assert.equal(set.body.stale, false)

  const cleared = await json('/api/crypto/quotes/ETH/manual-price', { method: 'DELETE' })
  assert.equal(cleared.status, 204)
})

test('清除不存在的行情记录返回 404', async () => {
  const cleared = await json('/api/crypto/quotes/QQQQ/manual-price', { method: 'DELETE' })
  assert.equal(cleared.status, 404)
})

test('币种候选只在内置清单里匹配，代码前缀优先', async () => {
  const result = await json('/api/crypto/search?q=BT')
  assert.equal(result.body.items[0].symbol, 'BTC')
  assert.equal(result.body.items[0].name, 'Bitcoin')

  const all = await json('/api/crypto/search')
  assert.equal(all.body.items.length, 20)
  // 裸符号，不带 -USD
  assert.equal(
    all.body.items.every((i: any) => !i.symbol.includes('-')),
    true,
  )
})
