import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  computeCryptoReturn,
  computeNetContribution,
  isZeroQty,
  latestFetchedAt,
  valueHoldings,
  type CryptoQuote,
} from '../src/domain/crypto.ts'

function quote(symbol: string, price: number | null, extra: Partial<CryptoQuote> = {}): CryptoQuote {
  return {
    symbol,
    name: symbol,
    price,
    prevClose: null,
    marketTime: null,
    fetchedAt: null,
    source: 'cnbc',
    isManual: false,
    manualSetAt: null,
    stale: false,
    ...extra,
  }
}

const AUTO = new Set(['BTC', 'ETH'])

test('净投入 = 入金 − 出金', () => {
  const result = computeNetContribution([
    { type: 'DEPOSIT', amount: 1000 },
    { type: 'DEPOSIT', amount: 500 },
    { type: 'WITHDRAW', amount: 300 },
  ])
  assert.equal(result.deposit, 1500)
  assert.equal(result.withdraw, 300)
  assert.equal(result.netContribution, 1200)
})

test('出金进了分母：翻倍后提走大半仍算赚', () => {
  // 投入 1000 → 涨到 2000 → 提走 1500，手上还剩 500。
  // 只按「入过 1000」算会得到 −50%，明明已经回本却报大亏。
  const { netContribution } = computeNetContribution([
    { type: 'DEPOSIT', amount: 1000 },
    { type: 'WITHDRAW', amount: 1500 },
  ])
  assert.equal(netContribution, -500)
  const result = computeCryptoReturn(500, netContribution)
  assert.equal(result.returnUnavailable, 'NEGATIVE_CONTRIBUTION')
  assert.equal(result.returnRate, null)
})

test('收益率 =（当前总资产 − 净投入）/ 净投入', () => {
  const result = computeCryptoReturn(1200, 1000)
  assert.equal(result.netGain, 200)
  assert.equal(result.returnRate, 0.2)
  assert.equal(result.returnUnavailable, null)
})

test('净投入为 0 时不返回 NaN，而是给出原因', () => {
  const result = computeCryptoReturn(500, 0)
  assert.equal(result.returnRate, null)
  assert.equal(result.netGain, null)
  assert.equal(result.returnUnavailable, 'NO_CONTRIBUTION')
})

test('没有快照比没有入金更根本，空账户先提示建立快照', () => {
  const result = computeCryptoReturn(null, 0)
  assert.equal(result.returnRate, null)
  assert.equal(result.netGain, null)
  assert.equal(result.returnUnavailable, 'NO_SNAPSHOT')
})

test('没有快照时收益率算不出来', () => {
  const result = computeCryptoReturn(null, 1000)
  assert.equal(result.returnRate, null)
  assert.equal(result.returnUnavailable, 'NO_SNAPSHOT')
})

test('取不到价的币种价值为 null，总资产标记不完整', () => {
  const quotes = new Map([
    ['BTC', quote('BTC', 100_000)],
    ['PEPE', quote('PEPE', null)],
  ])
  const result = valueHoldings(
    [
      { symbol: 'BTC', quantity: 0.5, frozenPrice: null },
      { symbol: 'PEPE', quantity: 1_000_000, frozenPrice: null },
    ],
    quotes,
    AUTO,
  )
  assert.equal(result.totalAssets, 50_000)
  assert.equal(result.complete, false)
  assert.equal(result.missingPriceCount, 1)
  assert.equal(result.holdings[1].value, null)
  // 缺价的币不该被悄悄按 0 算进总资产
  assert.equal(result.holdings[1].weight, null)
})

test('数量为 0 的持仓保留并显示为 $0，不算缺价', () => {
  const result = valueHoldings(
    [{ symbol: 'DOGE', quantity: 0, frozenPrice: null }],
    new Map([['DOGE', quote('DOGE', null)]]),
    AUTO,
  )
  assert.equal(result.holdings[0].value, 0)
  assert.equal(result.complete, true)
  assert.equal(result.missingPriceCount, 0)
})

test('占比按各币种价值除以总资产', () => {
  const result = valueHoldings(
    [
      { symbol: 'BTC', quantity: 1, frozenPrice: null },
      { symbol: 'ETH', quantity: 10, frozenPrice: null },
    ],
    new Map([
      ['BTC', quote('BTC', 60_000)],
      ['ETH', quote('ETH', 4_000)],
    ]),
    AUTO,
  )
  assert.equal(result.totalAssets, 100_000)
  assert.equal(result.holdings[0].weight, 0.6)
  assert.equal(result.holdings[1].weight, 0.4)
})

test('清单外的币种标记为没有自动行情', () => {
  const result = valueHoldings(
    [{ symbol: 'PEPE', quantity: 1, frozenPrice: null }],
    new Map([['PEPE', quote('PEPE', 1)]]),
    AUTO,
  )
  assert.equal(result.holdings[0].hasAutoQuote, false)
})

test('手动价与过期标记随行情带到持仓行上', () => {
  const result = valueHoldings(
    [
      { symbol: 'BTC', quantity: 1, frozenPrice: null },
      { symbol: 'ETH', quantity: 1, frozenPrice: null },
    ],
    new Map([
      ['BTC', quote('BTC', 100, { isManual: true, manualSetAt: '2026-09-01T00:00:00Z' })],
      ['ETH', quote('ETH', 50, { stale: true })],
    ]),
    AUTO,
  )
  assert.equal(result.holdings[0].isManualPrice, true)
  assert.equal(result.holdings[1].quoteStale, true)
})

test('总资产不完整时收益率照常计算', () => {
  // 数字本身有意义，只是偏低；界面另行提示它基于不完整的总资产
  const result = computeCryptoReturn(800, 1000)
  assert.equal(result.returnRate, -0.2)
  assert.equal(result.returnUnavailable, null)
})

test('小于 1e-9 的数量视为 0', () => {
  assert.equal(isZeroQty(0), true)
  assert.equal(isZeroQty(1e-10), true)
  assert.equal(isZeroQty(0.00000001), false)
})

test('行情更新时间取各币种里最新的那个', () => {
  const latest = latestFetchedAt([
    quote('BTC', 1, { fetchedAt: '2026-09-01T10:00:00Z' }),
    quote('ETH', 1, { fetchedAt: '2026-09-01T12:00:00Z' }),
    quote('SOL', 1, { fetchedAt: null }),
  ])
  assert.equal(latest, '2026-09-01T12:00:00Z')
})
