import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fetchQuotes, lookupSecurityTypes } from '../src/services/quote-sources.ts'

test('CNBC 用证券子类型识别 ETF，补分类时可处理缺价标的', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    FormattedQuoteResult: { FormattedQuote: [
      { symbol: 'AAPL', code: 0, type: 'STOCK', subType: 'Common Stock', last: '200' },
      { symbol: 'QQQ', code: 0, type: 'STOCK', subType: 'Exchange Traded Fund', last: '500' },
      { symbol: 'GLD', code: 0, type: 'STOCK', subType: 'Exchange Traded Fund', last: '--' },
      { symbol: 'NONE', code: 0, type: 'STOCK', last: '100' },
    ] },
  }))

  const quotes = await fetchQuotes(['AAPL', 'QQQ', 'NONE'])
  assert.equal(quotes.get('AAPL')?.securityType, 'STOCK')
  assert.equal(quotes.get('QQQ')?.securityType, 'ETF')
  assert.equal(quotes.get('NONE')?.securityType, null)
  assert.deepEqual(await lookupSecurityTypes(['GLD', 'NONE']), new Map([['GLD', 'ETF']]))
})

test('CNBC 漏掉 IEF 时，Nasdaq 股票端点不收录后改查 ETF', async (t) => {
  const assetClasses: (string | null)[] = []
  t.mock.method(globalThis, 'fetch', async (input) => {
    const url = new URL(String(input))
    if (url.hostname === 'quote.cnbc.com') return Response.json({})
    assert.equal(url.pathname, '/api/quote/IEF/info')
    const assetClass = url.searchParams.get('assetclass')
    assetClasses.push(assetClass)
    if (assetClass === 'stocks') {
      return Response.json({
        data: null,
        status: { rCode: 400, bCodeMessage: [{ code: 1001, errorMessage: 'Symbol not exists.' }] },
      })
    }
    return Response.json({
      data: { symbol: 'IEF', primaryData: { lastSalePrice: '$92.05', netChange: '+0.08' } },
    })
  })

  const quote = (await fetchQuotes(['IEF'])).get('IEF')
  assert.deepEqual(assetClasses, ['stocks', 'etf'])
  assert.equal(quote?.price, 92.05)
  assert.equal(quote?.source, 'nasdaq')
  assert.equal(quote?.securityType, 'ETF')
})

test('旧持仓补录可通过 Nasdaq 识别缺价的 ETF', async (t) => {
  t.mock.method(globalThis, 'fetch', async (input) => {
    const url = new URL(String(input))
    if (url.hostname === 'quote.cnbc.com') return Response.json({})
    if (url.searchParams.get('assetclass') === 'stocks') {
      return Response.json({ status: { bCodeMessage: [{ code: 1001 }] } })
    }
    return Response.json({ data: { symbol: 'IEF', primaryData: { lastSalePrice: 'N/A' } } })
  })

  assert.deepEqual(await lookupSecurityTypes(['IEF']), new Map([['IEF', 'ETF']]))
})
