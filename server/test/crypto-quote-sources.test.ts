import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  cryptoBinanceSource,
  fetchCryptoQuotes,
  hasAutoQuote,
  parseBinanceKlines,
  searchCryptoSymbols,
} from '../src/services/crypto-quote-sources.ts'

const USDT_QUOTE = {
  FormattedQuoteResult: {
    FormattedQuote: [{
      symbol: 'USDT.CM=',
      code: 0,
      last: '0.9995',
      previous_day_closing: '0.9990',
      name: 'Tether / USD Coin Metrics',
    }],
  },
}

const BNSOL_KLINES = [
  [1, '110', '114', '109', '112.5', '100', 2],
  [3, '112.5', '116', '111', '115', '100', 4],
]

test('Binance 日线解析当前价与已结束的昨日收盘', () => {
  assert.deepEqual(parseBinanceKlines(BNSOL_KLINES), { current: 115, previous: 112.5 })
  assert.equal(parseBinanceKlines([[1, '1', '1', '1', 'bad']]), null)
  assert.equal(parseBinanceKlines({}), null)
})

test('Binance 的 USDT 交易对按 USDT/USD 换算成美元', async (t) => {
  const requests: URL[] = []
  t.mock.method(globalThis, 'fetch', async (input) => {
    const url = new URL(String(input))
    requests.push(url)
    if (url.hostname === 'quote.cnbc.com') return Response.json(USDT_QUOTE)
    if (url.hostname === 'data-api.binance.vision') return Response.json(BNSOL_KLINES)
    return new Response('{}', { status: 404 })
  })

  const quotes = await cryptoBinanceSource.fetch(['BNSOL'])
  assert.equal(quotes.length, 1)
  assert.equal(quotes[0].symbol, 'BNSOL')
  assert.equal(quotes[0].price, 115 * 0.9995)
  assert.equal(quotes[0].prevClose, 112.5 * 0.999)
  assert.equal(quotes[0].source, 'binance')
  assert.equal(quotes[0].currency, 'USD')
  assert.equal(requests[1].searchParams.get('symbol'), 'BNSOLUSDT')
  assert.equal(requests[1].searchParams.get('interval'), '1d')
  assert.equal(requests[1].searchParams.get('limit'), '2')
})

test('CNBC 覆盖主流币，Binance 只补 CNBC 没有的币种', async (t) => {
  const cnbcRequests: string[][] = []
  t.mock.method(globalThis, 'fetch', async (input) => {
    const url = new URL(String(input))
    if (url.hostname === 'quote.cnbc.com') {
      const symbols = (url.searchParams.get('symbols') ?? '').split('|')
      cnbcRequests.push(symbols)
      if (symbols.includes('USDT.CM=')) return Response.json(USDT_QUOTE)
      return Response.json({
        FormattedQuoteResult: {
          FormattedQuote: [{
            symbol: 'BTC.CM=',
            code: 0,
            last: '70000',
            previous_day_closing: '69000',
            name: 'Bitcoin / USD Coin Metrics',
          }],
        },
      })
    }
    if (url.hostname === 'data-api.binance.vision') return Response.json(BNSOL_KLINES)
    return new Response('{}', { status: 404 })
  })

  const quotes = await fetchCryptoQuotes(['BTC', 'BNSOL'])
  assert.equal(quotes.get('BTC')?.source, 'cnbc')
  assert.equal(quotes.get('BNSOL')?.source, 'binance')
  assert.deepEqual(cnbcRequests, [['BTC.CM='], ['USDT.CM=']])
})

test('BNSOL 和 WBETH 属于可自动取价的候选币种', () => {
  assert.equal(hasAutoQuote('bnsol'), true)
  assert.equal(hasAutoQuote('WBETH'), true)
  assert.deepEqual(searchCryptoSymbols('BNSOL'), [
    { symbol: 'BNSOL', name: 'Binance Staked SOL' },
  ])
})
