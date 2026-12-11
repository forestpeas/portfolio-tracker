import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  fetchHistoricalPrices,
  massiveOptionTicker,
  nasdaqRows,
  parseMassiveOptionAggregates,
  parseNasdaqHistoricalRows,
} from '../src/services/historical-quotes.ts'
import {
  massiveRetryAfterMs,
  resetMassiveClientForTests,
} from '../src/services/massive-client.ts'

const TODAY_UTC = new Date().toISOString().slice(0, 10)

function yearsBefore(date: string, years: number): string {
  const value = new Date(`${date}T00:00:00Z`)
  const month = value.getUTCMonth()
  value.setUTCFullYear(value.getUTCFullYear() - years)
  if (value.getUTCMonth() !== month) value.setUTCDate(0)
  return value.toISOString().slice(0, 10)
}

test('Nasdaq 历史行情解析金额、日期、乱序与重复日', () => {
  assert.deepEqual(parseNasdaqHistoricalRows('AAPL', [
    { date: '07/29/2026', close: '$101.25' },
    { date: 'bad', close: '$99.00' },
    { date: '07/28/2026', close: '$1,000.50' },
    { date: '07/29/2026', close: '$102.00' },
    { date: '07/27/2026', close: 'N/A' },
  ], '2026-07-29'), [
    { symbol: 'AAPL', date: '2026-07-28', close: 1000.5, source: 'nasdaq', priceBasis: 'SPLIT_ADJUSTED', adjustedThrough: '2026-07-29' },
    { symbol: 'AAPL', date: '2026-07-29', close: 102, source: 'nasdaq', priceBasis: 'SPLIT_ADJUSTED', adjustedThrough: '2026-07-29' },
  ])
})

test('Nasdaq 明确空数组是无交易日，缺失 rows 则视为供应商协议失败', () => {
  assert.deepEqual(nasdaqRows({
    status: { rCode: 200 },
    data: { tradesTable: { rows: [] } },
  }), [])
  assert.throws(
    () => nasdaqRows({ status: { rCode: 200 }, data: { tradesTable: { rows: null } } }),
    /缺少日线数据/,
  )
})

test('股票端点明确不收录时才回退 ETF，临时故障不会被空结果吞掉', async (t) => {
  const calls: string[] = []
  t.mock.method(globalThis, 'fetch', async (input) => {
    const url = new URL(String(input))
    const assetclass = url.searchParams.get('assetclass')!
    calls.push(assetclass)
    if (assetclass === 'stocks') {
      return Response.json({
        data: null,
        status: {
          rCode: 400,
          bCodeMessage: [{ code: 1001, errorMessage: 'Symbol not exists.' }],
        },
      })
    }
    return Response.json({
      data: {
        totalRecords: 1,
        tradesTable: { rows: [{ date: '07/28/2026', close: '123.45' }] },
      },
      status: { rCode: 200 },
    })
  })

  const prices = await fetchHistoricalPrices('VTI', 'STOCK', '2026-07-28', '2026-07-28')
  assert.deepEqual(calls, ['stocks', 'etf'])
  assert.deepEqual(prices.map(({ symbol, date, close }) => ({ symbol, date, close })), [
    { symbol: 'VTI', date: '2026-07-28', close: 123.45 },
  ])

  calls.length = 0
  t.mock.restoreAll()
  t.mock.method(globalThis, 'fetch', async () => {
    calls.push('stocks')
    return new Response('{}', { status: 503 })
  })
  await assert.rejects(
    () => fetchHistoricalPrices('AAPL', 'STOCK', '2026-07-28', '2026-07-28'),
    /HTTP 503/,
  )
  assert.deepEqual(calls, ['stocks', 'stocks'])
})

test('Nasdaq 首次请求超时或连接中断时，重试同一请求并返回日线', async (t) => {
  const errors = [
    new DOMException('The operation timed out', 'TimeoutError'),
    new TypeError('fetch failed', { cause: Object.assign(new Error('connection reset'), { code: 'ECONNRESET' }) }),
  ]
  for (const error of errors) {
    const requests: string[] = []
    const signals: (AbortSignal | null | undefined)[] = []
    t.mock.method(globalThis, 'fetch', async (input, init) => {
      requests.push(String(input))
      signals.push(init?.signal)
      if (requests.length === 1) throw error
      return Response.json({
        data: { tradesTable: { rows: [{ date: '12/09/2026', close: '$100' }] } },
        status: { rCode: 200 },
      })
    })

    const prices = await fetchHistoricalPrices('DUOL', 'STOCK', '2026-08-31', '2026-12-09')
    assert.deepEqual(prices.map(({ date, close }) => ({ date, close })), [
      { date: '2026-12-09', close: 100 },
    ])
    assert.equal(requests.length, 2)
    assert.equal(requests[0], requests[1])
    assert.ok(signals[0] && signals[1])
    assert.notEqual(signals[0], signals[1])
    t.mock.restoreAll()
  }
})

test('Nasdaq 限流时直接交给快照任务的重试机制', async (t) => {
  const fetchMock = t.mock.method(globalThis, 'fetch', async () =>
    new Response(null, { status: 429 }),
  )
  await assert.rejects(
    () => fetchHistoricalPrices('SPY', 'ETF', '2026-12-09', '2026-12-09'),
    /HTTP 429/,
  )
  assert.equal(fetchMock.mock.callCount(), 1)
})

test('旧窄窗口只发一个以当前日期为截止日的请求，并裁剪范围外日线', async (t) => {
  const requests: URL[] = []
  t.mock.method(globalThis, 'fetch', async (input) => {
    const url = new URL(String(input))
    requests.push(url)
    return Response.json({
      data: {
        totalRecords: 3,
        tradesTable: { rows: [
          { date: '07/29/2025', close: '$210.00' },
          { date: '07/28/2025', close: '$200.00' },
          { date: '07/25/2025', close: '$190.00' },
        ] },
      },
      status: { rCode: 200 },
    })
  })

  const prices = await fetchHistoricalPrices('AAPL', 'STOCK', '2025-07-28', '2025-07-28')
  assert.equal(requests.length, 1)
  assert.equal(requests[0].searchParams.get('todate'), TODAY_UTC)
  assert.equal(requests[0].searchParams.get('fromdate'), yearsBefore(TODAY_UTC, 10))
  assert.deepEqual(prices.map(({ date, close }) => ({ date, close })), [
    { date: '2025-07-28', close: 200 },
  ])
})

test('超长目标范围不会拆出纯旧窗口，早于十年窗口时保留调用方起点', async (t) => {
  const requests: URL[] = []
  t.mock.method(globalThis, 'fetch', async (input) => {
    requests.push(new URL(String(input)))
    return Response.json({
      data: { totalRecords: 0, tradesTable: { rows: [] } },
      status: { rCode: 200 },
    })
  })

  const prices = await fetchHistoricalPrices('SPY', 'ETF', '2000-01-01', '2025-12-31')
  assert.deepEqual(prices, [])
  assert.equal(requests.length, 1)
  assert.equal(requests[0].searchParams.get('fromdate'), '2000-01-01')
  assert.equal(requests[0].searchParams.get('todate'), TODAY_UTC)
})

test('美东尚未跨天时，Nasdaq 日线的复权截止日仍是美东当天', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-10T03:00:00Z') })
  t.mock.method(globalThis, 'fetch', async (input) => {
    assert.equal(new URL(String(input)).searchParams.get('todate'), '2026-12-10')
    return Response.json({
      data: { totalRecords: 1, tradesTable: { rows: [{ date: '12/08/2026', close: '100' }] } },
      status: { rCode: 200 },
    })
  })
  const prices = await fetchHistoricalPrices('AAPL', 'STOCK', '2026-12-08', '2026-12-08')
  assert.equal(prices[0].adjustedThrough, '2026-12-09')
})

test('当前锚点请求仍返回 rows=null 时视为协议失败，交给上层重试', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    data: { totalRecords: 0, tradesTable: { rows: null } },
    status: { rCode: 200 },
  }))

  await assert.rejects(
    () => fetchHistoricalPrices('AAPL', 'STOCK', '2025-07-28', '2025-07-28'),
    /缺少日线数据/,
  )
})

test('Nasdaq 错标、截断或全畸形响应视为可重试协议失败', async (t) => {
  for (const payload of [
    {
      data: {
        symbol: 'MSFT',
        totalRecords: 1,
        tradesTable: { rows: [{ date: '07/28/2026', close: '100' }] },
      },
      status: { rCode: 200 },
    },
    {
      data: { symbol: 'AAPL', totalRecords: 5001, tradesTable: { rows: [] } },
      status: { rCode: 200 },
    },
    {
      data: {
        symbol: 'AAPL',
        totalRecords: 1,
        tradesTable: { rows: [{ date: 'bad', close: 'N/A' }] },
      },
      status: { rCode: 200 },
    },
  ]) {
    t.mock.method(globalThis, 'fetch', async () => Response.json(payload))
    await assert.rejects(
      () => fetchHistoricalPrices('AAPL', 'STOCK', '2026-07-28', '2026-07-28'),
      /错误标的|请求上限|无法解析/,
    )
    t.mock.restoreAll()
  }
})

test('OCC 代码转换为合约级 provider ticker，保留根代码并移除填充空格', () => {
  assert.equal(massiveOptionTicker('CRCL  251205P00065000'), 'O:CRCL251205P00065000')
  assert.throws(() => massiveOptionTicker('CRCL'), /OCC/)
})

test('期权日线只接受匹配合约的未复权真实收盘价', () => {
  const symbol = 'CRCL  251205P00065000'
  assert.deepEqual(parseMassiveOptionAggregates(symbol, {
    ticker: 'O:CRCL251205P00065000',
    adjusted: false,
    status: 'OK',
    resultsCount: 2,
    results: [
      { c: 4.5, t: Date.parse('2025-12-01T05:00:00Z') },
      { c: 5.25, t: Date.parse('2025-12-02T05:00:00Z') },
    ],
  }, '2025-12-01', '2025-12-02'), [
    {
      symbol,
      date: '2025-12-01',
      close: 4.5,
      source: 'massive',
      priceBasis: 'RAW',
      adjustedThrough: null,
    },
    {
      symbol,
      date: '2025-12-02',
      close: 5.25,
      source: 'massive',
      priceBasis: 'RAW',
      adjustedThrough: null,
    },
  ])
  assert.throws(
    () => parseMassiveOptionAggregates(symbol, {
      ticker: 'O:OTHER251205P00065000', adjusted: false, status: 'OK', results: [],
    }, '2025-12-01', '2025-12-02'),
    /错误合约/,
  )
  assert.throws(
    () => parseMassiveOptionAggregates(symbol, {
      ticker: 'O:CRCL251205P00065000', adjusted: true, status: 'OK', results: [],
    }, '2025-12-01', '2025-12-02'),
    /未复权/,
  )
})

test('Massive 限流等待时间支持秒数、HTTP 日期和缺省回退', () => {
  const now = Date.parse('2026-07-30T12:00:00Z')
  assert.equal(massiveRetryAfterMs(new Headers({ 'Retry-After': '15' }), now), 15_000)
  assert.equal(massiveRetryAfterMs(
    new Headers({ 'Retry-After': 'Thu, 30 Jul 2026 12:00:20 GMT' }),
    now,
  ), 20_000)
  assert.equal(massiveRetryAfterMs(new Headers(), now), 60_000)
  assert.equal(massiveRetryAfterMs(new Headers({ 'Retry-After': 'invalid' }), now), 60_000)
})

test('期权日线遇到 429 时按响应头退避后重试', async (t) => {
  const previousKey = process.env.MASSIVE_API_KEY
  process.env.MASSIVE_API_KEY = 'test-key'
  let calls = 0
  t.mock.method(globalThis, 'fetch', async () => {
    calls += 1
    if (calls === 1) {
      return Response.json({ error: 'rate limited' }, {
        status: 429,
        headers: { 'Retry-After': '0' },
      })
    }
    return Response.json({
      ticker: 'O:CRCL251205P00065000',
      adjusted: false,
      status: 'OK',
      resultsCount: 1,
      results: [{ c: 4.5, t: Date.parse('2025-12-01T05:00:00Z') }],
    })
  })

  try {
    const prices = await fetchHistoricalPrices(
      'CRCL  251205P00065000',
      'OPTION',
      '2025-12-01',
      '2025-12-01',
    )
    assert.equal(calls, 2)
    assert.deepEqual(prices.map(({ date, close }) => ({ date, close })), [
      { date: '2025-12-01', close: 4.5 },
    ])
  } finally {
    resetMassiveClientForTests()
    if (previousKey === undefined) delete process.env.MASSIVE_API_KEY
    else process.env.MASSIVE_API_KEY = previousKey
  }
})
