import assert from 'node:assert/strict'
import { test } from 'node:test'
import { lookupIndustries } from '../src/services/quote-sources.ts'

test('空或异常股票清单应失败，精确行业查询不采用前缀或 N/A', async () => {
  const original = globalThis.fetch
  try {
    for (const data of [{}, { data: { rows: [] } }, { data: { rows: [{ name: 'invalid' }] } }]) {
      globalThis.fetch = async () => new Response(JSON.stringify(data), { status: 200 })
      await assert.rejects(() => lookupIndustries(['COIN']), /股票清单/)
    }
    globalThis.fetch = async () => new Response(JSON.stringify({ data: { rows: [
      { symbol: 'COIN', sector: 'Finance' }, { symbol: 'COINX', sector: 'Technology' }, { symbol: 'FOO', sector: 'N/A' },
    ] } }), { status: 200 })
    const result = await lookupIndustries(['COIN', 'FOO', 'CO'])
    assert.equal(result.get('COIN'), 'Finance')
    assert.equal(result.get('FOO'), null)
    assert.equal(result.has('CO'), false)
    assert.equal(result.has('COINX'), false)
  } finally { globalThis.fetch = original }
})
