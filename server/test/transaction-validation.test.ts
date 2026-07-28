import assert from 'node:assert/strict'
import { test } from 'node:test'
import { validateTransactionInput } from '../src/domain/transaction-validation.ts'
import { HttpError } from '../src/util/http-error.ts'

test('PATCH 合并后的股权激励不能沿用旧记录的零价格', () => {
  assert.throws(
    () =>
      validateTransactionInput({
        type: 'EQUITY_AWARD',
        quantity: 10,
        price: 0,
        fee: 0,
      }),
    (error: unknown) =>
      error instanceof HttpError &&
      error.status === 422 &&
      error.message === '归属日每股公允价值必须大于 0',
  )
})

test('合法股权激励可通过完整对象校验', () => {
  const input = { type: 'EQUITY_AWARD' as const, quantity: 10, price: 80, fee: 0 }
  assert.equal(validateTransactionInput(input), input)
})
