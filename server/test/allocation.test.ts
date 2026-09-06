import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildAllocation } from '../src/domain/allocation.ts'
import { aggregate } from '../src/domain/aggregate.ts'
import { buildLots, type LotInput } from '../src/domain/positions.ts'
import { computeCashLedger } from '../src/domain/returns.ts'
import { resolveClassification } from '../src/domain/asset-classifications.ts'
import type { CryptoOverview } from '../src/domain/crypto.ts'
import type { Quote } from '../src/domain/types.ts'

const option = 'COIN  270115C00300000'
const themes = [
  { id: 1, name: '加密生态', builtin: true }, { id: 2, name: '成长', builtin: false },
  { id: 3, name: '金融', builtin: true }, { id: 4, name: '科技', builtin: true },
  { id: 5, name: '现金仓位', builtin: true },
]
const classification = (kind: 'STOCK' | 'CRYPTO', symbol: string) => resolveClassification(
  { kind, symbol, assetId: `${kind}:${symbol}`, name: null }, undefined,
  { sector: 'Finance', fetched_at: null }, themes, [],
)
const tx = (input: Partial<LotInput> & Pick<LotInput, 'type' | 'symbol' | 'quantity'>): LotInput => ({
  id: 1, platformId: 1, tradeDate: '2026-01-01', price: 10, fee: 0, ...input,
} as LotInput)
function portfolio() {
  const transactions = [
    tx({ symbol: 'COIN', type: 'BUY', quantity: 10 }),
    tx({ id: 2, platformId: 2, symbol: 'COIN', type: 'BUY', quantity: 5 }),
    tx({ id: 3, symbol: option, type: 'BUY_TO_OPEN', quantity: 1, price: 2, assetClass: 'OPTION', multiplier: 100, underlyingSymbol: 'COIN', expiry: '2027-01-15', strike: 300, optionRight: 'CALL' }),
    tx({ id: 4, platformId: 2, symbol: option, type: 'SELL_TO_OPEN', quantity: 1, price: 2, assetClass: 'OPTION', multiplier: 100, underlyingSymbol: 'COIN', expiry: '2027-01-15', strike: 300, optionRight: 'CALL' }),
  ]
  const quotes = new Map(['COIN', option].map((symbol) => [symbol, { symbol, price: symbol === 'COIN' ? 20 : 3, prevClose: 20, marketTime: null, fetchedAt: null, source: 'manual', isManual: true, manualSetAt: '2026-09-01T00:00:00Z', stale: false } satisfies Quote]))
  return aggregate({ lots: buildLots(transactions), quotes, platformNames: new Map([[1, '现金券商'], [2, '融资券商']]), instrumentNames: new Map(), cash: computeCashLedger(transactions, [{ platformId: 1, type: 'DEPOSIT', amount: 1000, date: '2025-12-31' }, { platformId: 2, type: 'WITHDRAW', amount: 500, date: '2026-01-02' }], { marginAccountPlatformIds: new Set([2]) }) })
}
function crypto(): CryptoOverview {
  return {
    snapshotId: 1, snapshotDate: '2026-09-01', totalAssets: 399, complete: true, missingPriceCount: 0, deposit: 400, withdraw: 0, netContribution: 400,
    netGain: -1, returnRate: -0.0025, returnUnavailable: null, quotesUpdatedAt: null,
    holdings: [['BTC', 1, 300], ['USDC', 100, 0.99]].map(([symbol, quantity, price]) => ({ symbol: String(symbol), name: null, quantity: Number(quantity), price: Number(price), value: Number(quantity) * Number(price), weight: null, isManualPrice: false, manualSetAt: null, quoteStale: false, quoteFetchedAt: null, hasAutoQuote: true })),
  }
}
test('混合组合可核对，跨平台期权多空分别计资产与负债', () => {
  const p = portfolio(), c = crypto()
  const result = buildAllocation({ portfolio: p, crypto: c, classifications: [classification('STOCK', 'COIN'), classification('CRYPTO', 'BTC'), classification('CRYPTO', 'USDC')] })
  assert.equal(result.summary.positiveAssets, 1699)
  assert.equal(result.summary.liabilities, 650)
  assert.equal(result.summary.netAssets, p.summary.totalAssets + c.totalAssets!)
  assert.equal(result.summary.netAssets, 1049)
  assert.equal(result.summary.stockPnl, p.summary.totalPnl)
  assert.equal(result.summary.cryptoPnl, -1)
  assert.equal(result.summary.totalPnl, 149)
  assert.equal(result.assets.find((a) => a.kind === 'LONG_OPTION')?.value, 300)
  assert.equal(result.assets.find((a) => a.kind === 'SHORT_OPTION')?.value, 300)
  assert.equal(result.assets.find((a) => a.kind === 'STABLECOIN')?.value, 99)
  assert.equal(result.assets.find((a) => a.kind === 'STOCK')?.parts.length, 2)
  for (const dimension of ['assetType', 'theme'] as const) {
    assert.ok(Math.abs(result.distributions[dimension].reduce((s, g) => s + g.weight!, 0) - 1) < 1e-10)
  }
  assert.equal(result.distributions.theme[0].assets, 999)
  assert.equal(result.distributions.theme[0].liabilities, 300)
  assert.ok(result.summary.largestHolding?.symbol !== 'USD')
})
test('盈亏合计不把缺价、缺记录或加载失败当成零，现金未知不影响持仓盈亏', () => {
  const p = portfolio(), c = crypto()
  for (const input of [
    { portfolio: null, crypto: c },
    { portfolio: p, crypto: null },
    { portfolio: { ...p, summary: { ...p.summary, hasMissingPrice: true } }, crypto: c },
    { portfolio: p, crypto: { ...c, complete: false } },
    { portfolio: p, crypto: { ...c, netGain: null } },
  ]) {
    assert.equal(buildAllocation({ ...input, classifications: [] }).summary.totalPnl, null)
  }
  p.platforms.forEach((platform) => { platform.cashTracked = false })
  const result = buildAllocation({ portfolio: p, crypto: c, classifications: [] })
  assert.equal(result.summary.complete, false)
  assert.equal(result.summary.totalPnl, 149)
})
test('合计包含已清仓股票的已实现盈亏和分红，并按金额精度舍入', () => {
  const transactions = [
    tx({ symbol: 'COIN', type: 'BUY', quantity: 10 }),
    tx({ id: 2, symbol: 'COIN', type: 'DIVIDEND', quantity: 10, price: 0.5 }),
    tx({ id: 3, symbol: 'COIN', type: 'SELL', quantity: 10, price: 12 }),
  ]
  const p = aggregate({ lots: buildLots(transactions), quotes: new Map(), platformNames: new Map([[1, '券商']]), instrumentNames: new Map() })
  const c = crypto(); c.netGain = -25.1
  const result = buildAllocation({ portfolio: p, crypto: c, classifications: [] })
  assert.equal(result.summary.stockPnl, 25)
  assert.equal(result.summary.totalPnl, -0.1)
})
test('主题可重叠，股票和同名加密资产保持独立身份', () => {
  const c = crypto()
  c.holdings[0].symbol = 'COIN'
  const coin = classification('STOCK', 'COIN')
  coin.themes = themes.slice(0, 2)
  const result = buildAllocation({ portfolio: portfolio(), crypto: c, classifications: [coin, classification('CRYPTO', 'COIN'), classification('CRYPTO', 'USDC')] })
  assert.ok(result.assets.some((a) => a.id === 'STOCK:COIN'))
  assert.ok(result.assets.some((a) => a.id === 'CRYPTO:COIN'))
  assert.equal(result.distributions.theme.find((g) => g.id === '2')?.assets, 600)
  assert.equal(result.distributions.theme.find((g) => g.id === '2')?.count, 3)
  assert.ok(result.distributions.theme.reduce((sum, group) => sum + (group.weight ?? 0), 0) > 1)
})
test('缺价负债和未知现金不消失，已有融资欠款仍保留', () => {
  const p = portfolio()
  p.platforms[0].cashTracked = false
  p.holdings.find((h) => h.assetClass === 'OPTION')!.platforms.forEach((part) => { part.marketValue = null })
  const result = buildAllocation({ portfolio: p, crypto: crypto(), classifications: [] })
  assert.equal(result.summary.complete, false)
  assert.equal(result.summary.liabilities, 350)
  assert.equal(result.assets.find((a) => a.kind === 'SHORT_OPTION')?.value, null)
  assert.ok(result.issues.some((i) => i.message.includes('回补负债')))
  assert.ok(result.issues.some((i) => i.code === 'UNKNOWN_CASH'))
  assert.equal(result.summary.cashWeight, 0)
  const debt = result.distributions.assetType.find((g) => g.id === 'SHORT_OPTION')!
  assert.equal(debt.assetCount, 0)
  assert.equal(debt.liabilityCount, 1)
  assert.equal(debt.missingLiabilityCount, 1)
  assert.equal(result.distributions.assetType.find((g) => g.id === 'LONG_OPTION')?.weight, null)
  const unclassified = result.distributions.theme.find((g) => g.id === 'unclassified')!
  assert.equal(unclassified.assets, 699)
  assert.equal(unclassified.missingAssetCount, 1)
  assert.equal(unclassified.missingLiabilityCount, 1)
})
test('负净资产、只有负债和零资产不会产生无穷占比', () => {
  const p = portfolio()
  p.holdings = []
  p.platforms = p.platforms.filter((p) => p.cashBalance < 0)
  const c = crypto(); c.holdings = []; c.totalAssets = 0
  const result = buildAllocation({ portfolio: p, crypto: c, classifications: [] })
  assert.equal(result.summary.netAssets, -350)
  assert.equal(result.summary.topFiveWeight, null)
  assert.equal(result.distributions.assetType[0].weight, null)
  assert.ok(!JSON.stringify(result).includes('NaN'))
})
test('无快照区别于空快照，零数量币种不参与统计', () => {
  const c = crypto(); c.snapshotDate = null; c.holdings = []
  const noSnapshot = buildAllocation({ portfolio: null, crypto: c, classifications: [] })
  assert.equal(noSnapshot.summary.complete, false)
  c.deposit = 0
  assert.equal(buildAllocation({ portfolio: null, crypto: c, classifications: [] }).summary.complete, true)
  c.snapshotDate = '2026-09-01'; c.holdings = crypto().holdings.map((h) => ({ ...h, quantity: 0, value: 0, price: null }))
  const empty = buildAllocation({ portfolio: null, crypto: c, classifications: [] })
  assert.equal(empty.assets.length, 0)
  assert.equal(empty.issues.length, 0)
})
test('单侧源失败标记不完整，保留另一侧与价格来源', () => {
  const c = crypto(); c.holdings[0].quoteStale = true
  const result = buildAllocation({ portfolio: null, crypto: c, classifications: [], issues: [{ code: 'SOURCE_FAILED', message: '股票加载失败', href: '/dashboard', affectsValuation: true }] })
  assert.equal(result.summary.complete, false)
  assert.equal(result.summary.positiveAssets, 399)
  assert.equal(result.assets[0].quoteStale, true)
})
test('手工清空覆盖自动分类，恢复自动才重新填回', () => {
  const candidate = { assetId: 'STOCK:COIN', kind: 'STOCK' as const, symbol: 'COIN', name: null }
  const record = { asset_id: candidate.assetId, industry_mode: 'MANUAL' as const, industry: null, themes_mode: 'MANUAL' as const, stablecoin_mode: 'AUTO' as const, stablecoin: 0 }
  const resolved = resolveClassification(candidate, record, { sector: 'Finance', fetched_at: null }, themes, [])
  assert.equal(resolved.industry, null)
  assert.deepEqual(resolved.themes, [])
  const automatic = resolveClassification(candidate, undefined, { sector: 'Finance', fetched_at: null }, themes, [])
  assert.equal(automatic.industryLabel, '金融')
  assert.equal(automatic.themes[0].id, 1)
})

test('行业来源成为默认主题，加密公司与币种归入同一加密生态', () => {
  assert.deepEqual(classification('STOCK', 'AAPL').themes.map((t) => t.name), ['金融'])
  for (const [kind, symbol] of [['STOCK', 'MSTR'], ['STOCK', 'CRCL'], ['CRYPTO', 'BTC']] as const) {
    assert.deepEqual(classification(kind, symbol).themes.map((t) => t.name), ['加密生态'])
  }
  assert.deepEqual(classification('STOCK', 'SGOV').themes.map((t) => t.name), ['现金仓位'])
})

test('手动主题优先于旧行业，旧行业可转成主题且手动清空继续保留', () => {
  const candidate = { assetId: 'STOCK:MSTR', kind: 'STOCK' as const, symbol: 'MSTR', name: null }
  const record = { asset_id: candidate.assetId, industry_mode: 'MANUAL' as const, industry: 'Technology', themes_mode: 'AUTO' as const, stablecoin_mode: 'AUTO' as const, stablecoin: 0 }
  assert.deepEqual(resolveClassification(candidate, record, { sector: 'Finance', fetched_at: null }, themes, []).themes.map((t) => t.name), ['科技'])
  assert.deepEqual(resolveClassification(candidate, { ...record, themes_mode: 'MANUAL' }, undefined, themes, [2]).themes.map((t) => t.name), ['成长'])
  assert.deepEqual(resolveClassification(candidate, { ...record, industry: null }, undefined, themes, []).themes, [])
})

function sgovPortfolio() {
  const p = portfolio()
  for (const holding of p.holdings) {
    holding.symbol = holding.symbol.replace('COIN', 'SGOV')
    if (holding.assetClass === 'OPTION') holding.underlyingSymbol = 'SGOV'
  }
  return p
}

test('SGOV现货计入现金仓位且不重复计值，SGOV期权仍按资产和负债统计', () => {
  const p = sgovPortfolio()
  const result = buildAllocation({ portfolio: p, crypto: crypto(), classifications: [classification('STOCK', 'SGOV'), classification('CRYPTO', 'BTC'), classification('CRYPTO', 'USDC')] })
  assert.equal(result.summary.positiveAssets, 1699)
  assert.equal(result.summary.liabilities, 650)
  assert.equal(result.assets.find((a) => a.id === 'STOCK:SGOV')?.kind, 'CASH')
  assert.equal(result.distributions.assetType.find((g) => g.id === 'CASH')?.assets, 1000)
  assert.equal(result.summary.cashWeight, 1000 / 1699)
  assert.equal(result.summary.topFiveWeight, 699 / 1699)
  assert.notEqual(result.summary.largestHolding?.symbol, 'SGOV')
  assert.equal(result.assets.find((a) => a.kind === 'LONG_OPTION')?.value, 300)
  assert.equal(result.assets.find((a) => a.kind === 'SHORT_OPTION')?.value, 300)
  const cash = result.distributions.theme.find((g) => g.id === 'cash')!
  assert.equal(cash.assets, 1300)
  assert.equal(cash.liabilities, 650)
  assert.equal(cash.assetCount, 3)
})

test('SGOV缺价仍显示现金资产，已知现金占比不受空值污染', () => {
  const p = sgovPortfolio()
  p.holdings.find((h) => h.assetClass === 'STOCK')!.platforms.forEach((part) => { part.marketValue = null })
  const result = buildAllocation({ portfolio: p, crypto: crypto(), classifications: [classification('STOCK', 'SGOV')] })
  assert.equal(result.summary.complete, false)
  assert.equal(result.assets.find((a) => a.id === 'STOCK:SGOV')?.value, null)
  assert.equal(result.summary.cashWeight, 700 / 1399)
  assert.equal(result.distributions.theme.find((g) => g.id === 'cash')?.missingAssetCount, 1)
  assert.ok(result.issues.some((i) => i.code === 'MISSING_PRICE' && i.message.startsWith('SGOV：')))
})
