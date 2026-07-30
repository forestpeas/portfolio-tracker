import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, test } from 'node:test'
import express, { type NextFunction, type Request, type Response } from 'express'
import type { AddressInfo } from 'node:net'

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'portfolio-platforms-'))
process.env.PORTFOLIO_DB = path.join(tempDir, 'test.db')

const { db, migrate } = await import('../src/db/index.ts')
const { platformsRouter } = await import('../src/routes/platforms.ts')
const { HttpError } = await import('../src/util/http-error.ts')

let baseUrl = ''
let closeServer: (() => Promise<void>) | undefined

before(async () => {
  migrate()
  const app = express()
  app.use(express.json())
  app.use('/api/platforms', platformsRouter)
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

test('平台默认为现金账户，可显式设为融资账户', async () => {
  const created = await json('/api/platforms', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: '盈立', note: 'uSmart' }),
  })
  assert.equal(created.status, 201)
  assert.equal(created.body.accountType, 'CASH')

  const updated = await json(`/api/platforms/${created.body.id}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ accountType: 'MARGIN' }),
  })
  assert.equal(updated.status, 200)
  assert.equal(updated.body.name, '盈立')
  assert.equal(updated.body.note, 'uSmart')
  assert.equal(updated.body.accountType, 'MARGIN')

  const listed = await json('/api/platforms')
  assert.equal(listed.status, 200)
  assert.equal(listed.body.items[0].accountType, 'MARGIN')
})

test('账户类型拒绝约定值之外的输入', async () => {
  const response = await json('/api/platforms', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: '错误平台', accountType: 'CREDIT' }),
  })
  assert.equal(response.status, 400)
  assert.equal(response.body.error, '账户类型 只能是 CASH / MARGIN')
})

test('切换账户类型会从该平台第一笔记录起失效快照', async () => {
  const created = await json('/api/platforms', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: '融资测试' }),
  })
  const id = created.body.id as number
  db.prepare(
    `INSERT INTO cash_flows
       (platform_id, type, amount, date, note, created_at, updated_at)
     VALUES (?, 'DEPOSIT', 1000, '2026-02-01', NULL, 'x', 'x')`,
  ).run(id)
  db.prepare(
    `INSERT INTO daily_snapshots
       (date, market_value, cost_basis, unrealized_pnl, realized_pnl,
        dividend_income, cash_balance, total_assets, cash_tracked,
        has_missing_price, generated_at)
     VALUES ('2026-01-31', 0, 0, 0, 0, 0, 0, 0, 1, 0, 'x'),
            ('2026-02-01', 0, 0, 0, 0, 0, 1000, 1000, 1, 0, 'x'),
            ('2026-02-02', 0, 0, 0, 0, 0, 1000, 1000, 1, 0, 'x')`,
  ).run()
  db.prepare('UPDATE snapshot_state SET dirty_from = NULL').run()
  const beforeRevision = (db.prepare(
    'SELECT revision FROM snapshot_state WHERE id = 1',
  ).get() as { revision: number }).revision

  const updated = await json(`/api/platforms/${id}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ accountType: 'MARGIN' }),
  })
  assert.equal(updated.status, 200)

  const state = db.prepare(
    'SELECT revision, dirty_from FROM snapshot_state WHERE id = 1',
  ).get() as { revision: number; dirty_from: string | null }
  assert.equal(state.revision, beforeRevision + 1)
  assert.equal(state.dirty_from, '2026-02-01')
  assert.deepEqual(
    db.prepare('SELECT date FROM daily_snapshots ORDER BY date').all(),
    [{ date: '2026-01-31' }],
  )
})
