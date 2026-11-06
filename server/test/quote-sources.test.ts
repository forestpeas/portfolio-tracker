import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fetchQuotes } from '../src/services/quote-sources.ts'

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
})
