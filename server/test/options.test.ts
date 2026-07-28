import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  buildOccSymbol,
  isOccSymbol,
  isPlainStockSymbol,
  normalizeOccSymbol,
  parseOccSymbol,
} from '../src/domain/options.ts'

const AAPL_CALL = 'AAPL  260116C00150000'

test('解析 OCC 标准代码', () => {
  assert.deepEqual(parseOccSymbol(AAPL_CALL), {
    underlyingSymbol: 'AAPL',
    expiry: '2026-01-16',
    strike: 150,
    optionRight: 'CALL',
  })
  assert.deepEqual(parseOccSymbol('MSFT  271218P00005125'), {
    underlyingSymbol: 'MSFT',
    expiry: '2027-12-18',
    strike: 5.125,
    optionRight: 'PUT',
  })
})

test('从合约字段构造固定 21 字符的 OCC 标准代码', () => {
  assert.equal(
    buildOccSymbol({
      underlyingSymbol: 'aapl',
      expiry: '2026-01-16',
      strike: 150,
      optionRight: 'CALL',
    }),
    AAPL_CALL,
  )
  assert.equal(
    buildOccSymbol({
      underlyingSymbol: 'MSFT',
      expiry: '2027-12-18',
      strike: 5.125,
      optionRight: 'PUT',
    }),
    'MSFT  271218P00005125',
  )
})

test('解析和构造可以无损往返', () => {
  const contract = parseOccSymbol(AAPL_CALL)
  assert.ok(contract)
  assert.equal(buildOccSymbol(contract), AAPL_CALL)
  assert.equal(normalizeOccSymbol(AAPL_CALL), AAPL_CALL)
  assert.equal(isOccSymbol(AAPL_CALL), true)
})

test('拒绝长度、填充、大小写或字段不规范的机器码', () => {
  const invalid = [
    'AAPL 260116C00150000',
    'AAPL   260116C00150000',
    'AAPL__260116C00150000',
    ' AAPL 260116C00150000',
    'aapl  260116C00150000',
    'AAPL  260116c00150000',
    'AAPL  260116X00150000',
    'AAPL  260116C0015000A',
    'BRK.B 271218P00005125',
  ]
  for (const symbol of invalid) {
    assert.equal(parseOccSymbol(symbol), null, symbol)
    assert.equal(isOccSymbol(symbol), false, symbol)
  }
  assert.throws(() => normalizeOccSymbol(invalid[0]), /不是有效的 OCC 期权代码/)
})

test('拒绝不存在或 OCC 无法表达的到期日', () => {
  assert.equal(parseOccSymbol('AAPL  260229C00150000'), null)
  assert.equal(parseOccSymbol('AAPL  261332C00150000'), null)
  assert.throws(
    () =>
      buildOccSymbol({
        underlyingSymbol: 'AAPL',
        expiry: '2026-02-29',
        strike: 150,
        optionRight: 'CALL',
      }),
    /有效日期/,
  )
  assert.throws(
    () =>
      buildOccSymbol({
        underlyingSymbol: 'AAPL',
        expiry: '2100-01-01',
        strike: 150,
        optionRight: 'CALL',
      }),
    /2000 到 2099/,
  )
})

test('行权价必须为正数、最多三位小数并适配八位编码', () => {
  for (const strike of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 1.0001, 100_000]) {
    assert.throws(
      () =>
        buildOccSymbol({
          underlyingSymbol: 'AAPL',
          expiry: '2026-01-16',
          strike,
          optionRight: 'CALL',
        }),
      /行权价/,
    )
  }
  assert.equal(
    buildOccSymbol({
      underlyingSymbol: 'AAPL',
      expiry: '2026-01-16',
      strike: 1.001,
      optionRight: 'CALL',
    }),
    'AAPL  260116C00001001',
  )
  assert.equal(parseOccSymbol('AAPL  260116C00000000'), null)
  assert.throws(
    () =>
      buildOccSymbol({
        underlyingSymbol: 'BRK.B',
        expiry: '2027-12-18',
        strike: 5.125,
        optionRight: 'PUT',
      }),
    /正股代码/,
  )
})

test('普通股票代码识别与 OCC 机器码互斥', () => {
  for (const symbol of ['AAPL', 'BRK.B', 'BF-B', '7203', 'ABC^', 'EUR=']) {
    assert.equal(isPlainStockSymbol(symbol), true, symbol)
  }
  for (const symbol of ['', 'aapl', 'AAPL ', 'AAPL  260116C00150000', 'AAPL/']) {
    assert.equal(isPlainStockSymbol(symbol), false, symbol)
  }
})
