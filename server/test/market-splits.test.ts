import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, beforeEach, test } from 'node:test'

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'portfolio-market-splits-'))
process.env.PORTFOLIO_DB = path.join(tempDir, 'test.db')

const { db, migrate } = await import('../src/db/index.ts')
const {
  listMarketSplits,
  marketSplitCoverage,
  replaceMarketSplits,
} = await import('../src/repo/daily-snapshots.ts')
const {
  cacheMarketSplitHistory,
  fetchMarketSplitHistory,
  fetchMarketSplitHistoryWithFallback,
  MarketSplitHistoryUnavailableError,
  MarketSplitProtocolError,
  parseCompanySearchResult,
  parseMarketSplitPage,
  parseMassiveSplitHistory,
  parseMassiveTickerDetails,
  parseYahooSplitChart,
} = await import('../src/services/market-splits.ts')

before(() => migrate())

beforeEach(() => {
  db.prepare('DELETE FROM market_splits').run()
  db.prepare('DELETE FROM market_split_coverage').run()
})

after(() => {
  db.close()
  fs.rmSync(tempDir, { recursive: true, force: true })
})

test('公司代码查询只接受精确匹配的股票结果', () => {
  assert.equal(parseCompanySearchResult('BRK.B', [
    { identifier: 'BRK-B', url: 'berkshire-hathaway', type: 'stock' },
  ]), 'berkshire-hathaway')
  assert.equal(parseCompanySearchResult('SPY', [
    { identifier: 'SPY', url: 'spdr-sp-500-etf', type: 'etf' },
  ]), null)
  assert.equal(parseCompanySearchResult('AAPL', [
    { identifier: 'AAPLX', url: 'wrong', type: 'stock' },
  ]), null)
})

test('拆股历史页解析日期与任意比例，并验证标的身份', () => {
  const html = `
    <h1>Stock split history for Example (ABC)</h1>
    <h3>Stock split list</h3>
    <table><tbody>
      <tr><td>2024-06-10</td><td>10:1</td><td>x10</td></tr>
      <tr><td>2021-07-20</td><td>3:2</td><td>x1.5</td></tr>
    </tbody></table>`
  assert.deepEqual(parseMarketSplitPage('ABC', html, '2020-01-01', '2026-01-01'), {
    symbol: 'ABC',
    splits: [
      { date: '2021-07-20', ratio: 1.5, source: 'companiesmarketcap' },
      { date: '2024-06-10', ratio: 10, source: 'companiesmarketcap' },
    ],
    coveredFrom: '2020-01-01',
    coveredTo: '2026-01-01',
    source: 'companiesmarketcap',
  })
  assert.throws(
    () => parseMarketSplitPage('XYZ', html, '2020-01-01', '2026-01-01'),
    /不匹配/,
  )
})

test('无法完整解析拆股表时拒绝声明覆盖完整', () => {
  for (const row of [
    '<tr><td>2024-06-10</td><td>bad</td></tr>',
    '<tr><td>Jun 10, 2024</td><td>10:1</td></tr>',
    '<tr><td>06/10/2024</td><td>10:1</td></tr>',
  ]) {
    const html = `
      <h1>Stock split history for Example (ABC)</h1>
      <h3>Stock split list</h3>
      <table><tbody>${row}</tbody></table>`
    assert.throws(
      () => parseMarketSplitPage('ABC', html, '2020-01-01', '2026-01-01'),
      /无法解析/,
    )
  }
})

test('空拆股表不能冒充完整的从未拆股历史', () => {
  const html = `
    <h1>Stock split history for Example (ABC)</h1>
    <h3>Stock split list</h3>
    <table><tbody></tbody></table>`
  assert.throws(
    () => parseMarketSplitPage('ABC', html, '2020-01-01', '2026-01-01'),
    /表格为空/,
  )
})

test('从未拆股页面须用标题和页面代码双重确认标的', () => {
  const html = `
    <title>BlackRock (BLK) - Stock split history</title>
    <div class="company-code">BLK</div>
    <div class="profile-container">We have found no stock splits for this company<br/></div>`
  assert.deepEqual(parseMarketSplitPage('BLK', html, '2000-01-01', '2026-01-01'), {
    symbol: 'BLK',
    splits: [],
    coveredFrom: '2000-01-01',
    coveredTo: '2026-01-01',
    source: 'companiesmarketcap',
  })
  assert.throws(
    () => parseMarketSplitPage(
      'BLK',
      html.replace('class="company-code">BLK', 'class="company-code">BLA'),
      '2000-01-01',
      '2026-01-01',
    ),
    /不匹配/,
  )
})

test('畸形搜索 JSON 是可重试的协议错误，不会误判为永久未收录', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => new Response('{', {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  }))
  await assert.rejects(
    () => fetchMarketSplitHistory('AAPL', '2020-01-01', '2026-01-01'),
    (error: unknown) =>
      error instanceof MarketSplitProtocolError &&
      !(error instanceof MarketSplitHistoryUnavailableError),
  )
})

test('非数组搜索响应是可重试的协议错误', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => new Response('{}', {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  }))
  await assert.rejects(
    () => fetchMarketSplitHistory('AAPL', '2020-01-01', '2026-01-01'),
    MarketSplitProtocolError,
  )
})

test('公司已收录但拆股页返回 404 时由备用源验证覆盖', async (t) => {
  const previousKey = process.env.MASSIVE_API_KEY
  process.env.MASSIVE_API_KEY = 'test-key'
  t.after(() => {
    if (previousKey === undefined) delete process.env.MASSIVE_API_KEY
    else process.env.MASSIVE_API_KEY = previousKey
  })

  t.mock.method(globalThis, 'fetch', async (input) => {
    const url = new URL(String(input))
    switch (url.pathname) {
      case '/search.do':
        return Response.json([{ identifier: 'SOFI', type: 'stock', url: 'sofi' }])
      case '/sofi/stock-splits/':
        return new Response(null, { status: 404 })
      case '/v3/reference/tickers/SOFI':
        return Response.json({ status: 'OK', results: { ticker: 'SOFI', market: 'stocks' } })
      case '/v3/reference/splits':
        return Response.json({ status: 'OK', results: [] })
      default:
        throw new Error(`Unexpected path: ${url.pathname}`)
    }
  })
  assert.deepEqual(await fetchMarketSplitHistoryWithFallback('SOFI', '2026-03-27', '2026-12-09'), {
    symbol: 'SOFI',
    splits: [],
    coveredFrom: '2026-03-27',
    coveredTo: '2026-12-09',
    source: 'massive',
  })
})

test('已有覆盖满足窄请求时复用缓存，不调用供应商也不丢旧事件', async () => {
  replaceMarketSplits('AAPL', [
    { date: '2014-06-09', ratio: 7, source: 'test' },
    { date: '2020-08-31', ratio: 4, source: 'test' },
  ], {
    coveredFrom: '2010-01-01',
    coveredTo: '2026-01-01',
    source: 'test',
  })
  let calls = 0
  await cacheMarketSplitHistory('AAPL', '2020-01-01', '2025-01-01', async () => {
    calls += 1
    throw new Error('不应刷新已完整覆盖的缓存')
  })

  assert.equal(calls, 0)
  assert.deepEqual(listMarketSplits(['AAPL']).map(({ date, ratio }) => ({ date, ratio })), [
    { date: '2014-06-09', ratio: 7 },
    { date: '2020-08-31', ratio: 4 },
  ])
  assert.deepEqual(marketSplitCoverage(['AAPL']).get('AAPL'), {
    symbol: 'AAPL',
    coveredFrom: '2010-01-01',
    coveredTo: '2026-01-01',
    source: 'test',
  })
})

test('扩大覆盖时按新旧范围并集抓取并原子替换完整事件集', async () => {
  replaceMarketSplits('AAPL', [
    { date: '2020-08-31', ratio: 4, source: 'old' },
  ], {
    coveredFrom: '2020-01-01',
    coveredTo: '2025-01-01',
    source: 'old',
  })
  const requests: { from: string; to: string }[] = []
  await cacheMarketSplitHistory('AAPL', '2022-01-01', '2026-01-01', async (symbol, from, to) => {
    requests.push({ from, to })
    return {
      symbol,
      splits: [
        { date: '2020-08-31', ratio: 4, source: 'new' },
        { date: '2025-06-01', ratio: 2, source: 'new' },
      ],
      coveredFrom: from,
      coveredTo: to,
      source: 'new',
    }
  })

  assert.deepEqual(requests, [{ from: '2020-01-01', to: '2026-01-01' }])
  assert.deepEqual(listMarketSplits(['AAPL']).map(({ date, ratio, source }) => ({
    date,
    ratio,
    source,
  })), [
    { date: '2020-08-31', ratio: 4, source: 'new' },
    { date: '2025-06-01', ratio: 2, source: 'new' },
  ])
  assert.deepEqual(marketSplitCoverage(['AAPL']).get('AAPL'), {
    symbol: 'AAPL',
    coveredFrom: '2020-01-01',
    coveredTo: '2026-01-01',
    source: 'new',
  })
})

test('公司行动备用源可为 ETF 和未收录股票验证空拆股区间', () => {
  for (const symbol of ['SGOV', 'GOOGL']) {
    assert.deepEqual(parseYahooSplitChart(symbol, {
      chart: {
        error: null,
        result: [{
          meta: { symbol },
          timestamp: [
            Date.parse('2025-12-09T00:00:00Z') / 1000,
            Date.parse('2026-07-30T00:00:00Z') / 1000,
          ],
          events: {},
        }],
      },
    }, '2025-12-09', '2026-07-30'), {
      symbol,
      splits: [],
      coveredFrom: '2025-12-09',
      coveredTo: '2026-07-30',
      source: 'yahoo-chart',
    })
  }
})

test('公司行动备用源校验标的、交易日序列和拆股协议', () => {
  assert.throws(() => parseYahooSplitChart('SGOV', {
    chart: { error: null, result: [{ meta: { symbol: 'SPY' }, timestamp: [], events: {} }] },
  }, '2025-12-09', '2026-07-30'), /错误标的/)
  assert.throws(() => parseYahooSplitChart('SGOV', {
    chart: { error: null, result: [{ meta: { symbol: 'SGOV' }, events: {} }] },
  }, '2025-12-09', '2026-07-30'), /交易日序列/)
  assert.throws(() => parseYahooSplitChart('SGOV', {
    chart: {
      error: null,
      result: [{
        meta: { symbol: 'SGOV' },
        timestamp: [Date.parse('2025-12-09T00:00:00Z') / 1000],
        events: {},
      }],
    },
  }, '2025-12-09', '2026-07-30'), /未完整覆盖/)
})

test('合约行情 provider 的公司行动端点可验证空区间并解析拆股比例', () => {
  assert.doesNotThrow(() => parseMassiveTickerDetails('GOOGL', {
    status: 'OK', results: { ticker: 'GOOGL', market: 'stocks' },
  }))
  assert.throws(() => parseMassiveTickerDetails('GOOGL', {
    status: 'OK', results: { ticker: 'GOOG', market: 'stocks' },
  }), /错误标的/)
  assert.deepEqual(parseMassiveSplitHistory('GOOGL', {
    status: 'OK',
    results: [{
      ticker: 'GOOGL',
      execution_date: '2022-07-18',
      split_from: 1,
      split_to: 20,
    }],
  }, '2020-01-01', '2026-07-30'), {
    symbol: 'GOOGL',
    splits: [{ date: '2022-07-18', ratio: 20, source: 'massive' }],
    coveredFrom: '2020-01-01',
    coveredTo: '2026-07-30',
    source: 'massive',
  })
  assert.deepEqual(parseMassiveSplitHistory('SGOV', {
    status: 'OK', results: [],
  }, '2025-12-09', '2026-07-30').splits, [])
})
