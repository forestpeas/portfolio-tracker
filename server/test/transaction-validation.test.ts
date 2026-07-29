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

test('拆股/合股只能携带比例，价格和费用必须为 0', () => {
  const input = { type: 'SPLIT' as const, quantity: 4, price: 0, fee: 0 }
  assert.equal(validateTransactionInput(input), input)
  assert.throws(
    () => validateTransactionInput({ ...input, price: 1 }),
    (error: unknown) =>
      error instanceof HttpError &&
      error.status === 422 &&
      error.message === '拆股/合股不产生成交价格，价格必须为 0',
  )
  assert.throws(
    () => validateTransactionInput({ ...input, fee: 1 }),
    (error: unknown) =>
      error instanceof HttpError &&
      error.status === 422 &&
      error.message === '拆股/合股不产生交易费用，费用必须为 0',
  )
})

test('期权到期与行权事件的价格和费用必须为 0', () => {
  for (const type of ['EXPIRE', 'EXERCISE'] as const) {
    const input = { type, quantity: 1, price: 0, fee: 0 }
    assert.equal(validateTransactionInput(input), input)
    assert.throws(
      () => validateTransactionInput({ ...input, price: 1 }),
      (error: unknown) =>
        error instanceof HttpError &&
        error.status === 422 &&
      error.message === '期权到期、行权或指派事件不产生成交价格，价格必须为 0',
    )
    assert.throws(
      () => validateTransactionInput({ ...input, fee: 1 }),
      (error: unknown) =>
        error instanceof HttpError &&
        error.status === 422 &&
      error.message === '期权到期、行权或指派事件不产生交易费用，费用必须为 0',
    )
  }
})

test('卖出开仓费用不能超过权利金总额', () => {
  const input = {
    type: 'SELL_TO_OPEN' as const,
    quantity: 1,
    price: 0.01,
    fee: 1,
    multiplier: 100,
  }
  assert.equal(validateTransactionInput(input), input)
  assert.throws(
    () => validateTransactionInput({ ...input, fee: 1.01 }),
    (error: unknown) =>
      error instanceof HttpError &&
      error.status === 422 &&
      error.message === '卖出开仓费用不能超过收到的权利金总额',
  )
})
