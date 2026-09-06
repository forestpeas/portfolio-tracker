import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, test } from 'node:test'
import express, { type Request, type Response, type NextFunction } from 'express'
import type { AddressInfo } from 'node:net'
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'allocation-api-'))
process.env.PORTFOLIO_DB = path.join(temp, 'test.db')
const { db, migrate } = await import('../src/db/index.ts')
const { allocationRouter, classificationsRouter, themesRouter } = await import('../src/routes/allocation.ts')
const { upsertInstrument } = await import('../src/repo/instruments.ts')
const { cacheIndustries } = await import('../src/repo/asset-classifications.ts')
const { HttpError } = await import('../src/util/http-error.ts')
let base = '', close: () => Promise<void>
before(async () => {
  migrate()
  upsertInstrument({ symbol: 'SOL' }); upsertInstrument({ symbol: 'COIN' }); upsertInstrument({ symbol: 'CRCL' }); upsertInstrument({ symbol: 'MSTR' })
  db.prepare("INSERT INTO platforms (name, created_at) VALUES ('仅用于分类测试', '2026-09-01')").run()
  db.prepare("INSERT INTO transactions (platform_id, symbol, type, trade_date, quantity, price, fee, created_at, updated_at) VALUES (1, 'NO_METADATA', 'BUY', '2026-09-01', 1, 10, 0, '2026-09-01', '2026-09-01')").run()
  upsertInstrument({ symbol: 'ONLY  270115C00100000', assetClass: 'OPTION', underlyingSymbol: 'ONLY', multiplier: 100, expiry: '2027-01-15', strike: 100, optionRight: 'CALL' })
  db.prepare("INSERT INTO crypto_snapshots (date, created_at, updated_at) VALUES ('2026-09-01', '2026-09-01', '2026-09-01')").run()
  db.prepare("INSERT INTO crypto_snapshot_holdings (snapshot_id, symbol, quantity) VALUES (1, 'SOL', 1), (1, 'USDC', 10)").run()
  db.prepare("INSERT INTO crypto_quotes (symbol, manual_price, manual_set_at) VALUES ('SOL', 100, '2026-09-01'), ('USDC', 0.99, '2026-09-01')").run()
  cacheIndustries(['SOL', 'COIN', 'ONLY'], new Map([['COIN', 'Finance'], ['SOL', 'Technology'], ['ONLY', 'Energy']]))
  const app = express(); app.use(express.json()); app.use('/allocation', allocationRouter); app.use('/classifications', classificationsRouter); app.use('/themes', themesRouter)
  app.use((e: unknown, _req: Request, res: Response, _next: NextFunction) => { res.status(e instanceof HttpError ? e.status : 500).json({ error: e instanceof Error ? e.message : String(e) }) })
  const server = app.listen(0); await new Promise<void>((r) => server.once('listening', r))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  close = () => new Promise<void>((resolve, reject) => server.close((e) => e ? reject(e) : resolve()))
})
after(async () => { await close(); db.close(); fs.rmSync(temp, { force: true, recursive: true }) })
async function request(url: string, method = 'GET', body?: unknown) {
  const res = await fetch(base + url, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
  return { status: res.status, body: res.status === 204 ? null : await res.json() }
}
test('迁移可重入，候选包含同名资产与仅期权标的', async () => {
  migrate()
  const { body } = await request('/classifications')
  assert.ok(body.items.some((c: any) => c.assetId === 'STOCK:SOL'))
  assert.ok(body.items.some((c: any) => c.assetId === 'CRYPTO:SOL'))
  assert.ok(body.items.some((c: any) => c.assetId === 'STOCK:NO_METADATA'))
  assert.equal(body.items.find((c: any) => c.assetId === 'STOCK:ONLY').industry, 'Energy')
  assert.deepEqual(body.items.find((c: any) => c.assetId === 'STOCK:ONLY').themes.map((t: any) => t.name), ['能源'])
  for (const assetId of ['STOCK:CRCL', 'STOCK:MSTR', 'CRYPTO:SOL']) {
    assert.deepEqual(body.items.find((c: any) => c.assetId === assetId).themes.map((t: any) => t.name), ['加密生态'])
  }
  assert.equal((await request('/allocation?cached=1')).body.summary.positiveAssets, 109.9)
})
test('批量验证失败原子回滚，非法类型不会改动任何资产', async () => {
  const result = await request('/classifications', 'PATCH', { assetIds: ['STOCK:COIN', 'CRYPTO:SOL'], industry: { mode: 'MANUAL', value: '自选行业' } })
  assert.equal(result.status, 400)
  assert.equal(db.prepare("SELECT * FROM asset_classifications WHERE asset_id = 'STOCK:COIN'").get(), undefined)
  assert.equal((await request('/classifications', 'PATCH', { assetIds: ['STOCK:COIN', 'STOCK:MISSING'], themes: { mode: 'REPLACE', ids: [] } })).status, 404)
  assert.equal((await request('/classifications', 'PATCH', { assetIds: ['STOCK:COIN'], stablecoin: { mode: 'MANUAL', value: 'yes' } })).status, 400)
})
test('手工清空和恢复自动独立，稳定币覆盖只作用于加密', async () => {
  const patch = { assetIds: ['STOCK:COIN'], industry: { mode: 'MANUAL', value: null }, themes: { mode: 'REPLACE', ids: [] } }
  assert.equal((await request('/classifications', 'PATCH', patch)).status, 200)
  cacheIndustries(['COIN'], new Map([['COIN', 'Technology']]))
  let c = (await request('/classifications')).body.items.find((c: any) => c.assetId === 'STOCK:COIN')
  assert.equal(c.industry, null); assert.deepEqual(c.themes, [])
  c = (await request('/classifications', 'PATCH', { assetIds: ['STOCK:COIN'], industry: { mode: 'AUTO' }, themes: { mode: 'AUTO' } })).body.items.find((c: any) => c.assetId === 'STOCK:COIN')
  assert.equal(c.industry, 'Technology'); assert.equal(c.themes.length, 1)
  await request('/classifications', 'PATCH', { assetIds: ['CRYPTO:SOL'], stablecoin: { mode: 'MANUAL', value: true } })
  let data = (await request('/allocation?cached=1')).body
  assert.equal(data.assets.find((a: any) => a.id === 'CRYPTO:SOL').kind, 'STABLECOIN')
  await request('/classifications', 'PATCH', { assetIds: ['CRYPTO:SOL'], stablecoin: { mode: 'AUTO' } })
  data = (await request('/allocation?cached=1')).body
  assert.equal(data.assets.find((a: any) => a.id === 'CRYPTO:SOL').kind, 'CRYPTO')
})
test('主题创建、批量增删、改名和删除清理；内置定义保留', async () => {
  const created = await request('/themes', 'POST', { name: '长期配置' }); assert.equal(created.status, 201)
  const id = created.body.id
  assert.equal((await request('/themes', 'POST', { name: '长期配置' })).status, 409)
  await request('/classifications', 'PATCH', { assetIds: ['STOCK:SOL', 'CRYPTO:SOL'], themes: { mode: 'ADD', ids: [id, id] } })
  assert.equal((await request('/classifications')).body.items.find((c: any) => c.assetId === 'CRYPTO:SOL').themes.length, 2)
  await request('/classifications', 'PATCH', { assetIds: ['STOCK:SOL'], themes: { mode: 'REMOVE', ids: [id] } })
  assert.equal((await request('/themes/' + id, 'PATCH', { name: '长线' })).body.name, '长线')
  assert.equal((await request('/themes/' + id, 'DELETE')).status, 204)
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM asset_theme_members WHERE theme_id = ?').get(id) as any).n, 0)
  assert.equal((await request('/themes/1', 'DELETE')).status, 409)
  assert.equal((await request('/themes/1', 'PATCH', { name: '更名' })).status, 409)
})
test('行业源失败时保留上次成功缓存', async () => {
  cacheIndustries(['ONLY'], null)
  const c = (await request('/classifications')).body.items.find((c: any) => c.assetId === 'STOCK:ONLY')
  assert.equal(c.industry, 'Energy')
  assert.deepEqual(c.themes.map((t: any) => t.name), ['能源'])
})

test('刷新默认主题不会覆盖人工选择，恢复自动会清除旧手动行业', async () => {
  const theme = await request('/themes', 'POST', { name: '自定义组合' })
  await request('/classifications', 'PATCH', { assetIds: ['STOCK:ONLY'], industry: { mode: 'MANUAL', value: '自选行业' }, themes: { mode: 'REPLACE', ids: [theme.body.id] } })
  cacheIndustries(['ONLY'], new Map([['ONLY', 'Technology']]))
  let c = (await request('/classifications')).body.items.find((c: any) => c.assetId === 'STOCK:ONLY')
  assert.deepEqual(c.themes.map((t: any) => t.name), ['自定义组合'])
  c = (await request('/classifications', 'PATCH', { assetIds: ['STOCK:ONLY'], themes: { mode: 'AUTO' } })).body.items.find((c: any) => c.assetId === 'STOCK:ONLY')
  assert.equal(c.industryMode, 'AUTO')
  assert.equal(c.themesMode, 'AUTO')
  assert.deepEqual(c.themes.map((t: any) => t.name), ['科技'])
  cacheIndustries(['ONLY'], new Map([['ONLY', '新来源行业']]))
  c = (await request('/classifications')).body.items.find((c: any) => c.assetId === 'STOCK:ONLY')
  assert.deepEqual(c.themes.map((t: any) => t.name), ['新来源行业'])
})

test('自动来源接纳同名自建主题后保留身份和成员，并保护主题定义', async () => {
  upsertInstrument({ symbol: 'AUTOSECTOR' })
  const created = await request('/themes', 'POST', { name: 'Space Economy' })
  assert.equal(created.status, 201)
  const id = created.body.id
  await request('/classifications', 'PATCH', { assetIds: ['STOCK:SOL'], themes: { mode: 'REPLACE', ids: [id] } })
  cacheIndustries(['AUTOSECTOR'], new Map([['AUTOSECTOR', 'SPACE ECONOMY']]))
  const data = (await request('/classifications')).body
  const automatic = data.items.find((c: any) => c.assetId === 'STOCK:AUTOSECTOR')
  const manual = data.items.find((c: any) => c.assetId === 'STOCK:SOL')
  assert.deepEqual(automatic.themes, [{ id, name: 'Space Economy', builtin: true }])
  assert.deepEqual(manual.themes, automatic.themes)
  assert.equal(manual.themesMode, 'MANUAL')
  assert.equal((await request('/themes/' + id, 'PATCH', { name: 'Changed' })).status, 409)
  assert.equal((await request('/themes/' + id, 'DELETE')).status, 409)
  const after = (await request('/classifications')).body.items.find((c: any) => c.assetId === 'STOCK:AUTOSECTOR')
  assert.deepEqual(after.themes, automatic.themes)
})
