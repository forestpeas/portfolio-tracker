import type { LotInput } from './positions.js'
import { unprocessable } from '../util/http-error.js'

type ValidatableTransaction = Pick<LotInput, 'type' | 'quantity' | 'price' | 'fee'>

/**
 * 需要在字段合并后检查的跨字段约束。
 *
 * POST 和 PATCH 都走这里，避免 PATCH 只校验本次显式提交的字段，继而把旧值与
 * 新类型拼成一个本来不允许创建的对象。
 */
export function validateTransactionInput<T extends ValidatableTransaction>(input: T): T {
  if (input.type === 'DIVIDEND' && input.fee > input.quantity * input.price) {
    throw unprocessable(
      `预扣税（${input.fee}）不能超过股息总额（${input.quantity} 股 × ${input.price} = ${input.quantity * input.price}）`,
    )
  }
  if (input.type === 'EQUITY_AWARD' && input.price <= 0) {
    throw unprocessable('归属日每股公允价值必须大于 0')
  }
  if (input.type === 'EQUITY_AWARD' && input.fee !== 0) {
    throw unprocessable(
      '股权激励入账不产生买入费用；如有税款，请在备注中记录，MVP 暂不单独核算税款',
    )
  }
  if (input.type === 'SPLIT' && input.price !== 0) {
    throw unprocessable('拆股/合股不产生成交价格，价格必须为 0')
  }
  if (input.type === 'SPLIT' && input.fee !== 0) {
    throw unprocessable('拆股/合股不产生交易费用，费用必须为 0')
  }
  if ((input.type === 'EXPIRE' || input.type === 'EXERCISE') && input.price !== 0) {
    throw unprocessable('期权到期或行权事件不产生成交价格，价格必须为 0')
  }
  if ((input.type === 'EXPIRE' || input.type === 'EXERCISE') && input.fee !== 0) {
    throw unprocessable('期权到期或行权事件不产生交易费用，费用必须为 0')
  }
  return input
}
