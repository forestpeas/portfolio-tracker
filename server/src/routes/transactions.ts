import { Router } from 'express'
import { availableQuantity, findOversell, type LotInput } from '../domain/positions.js'
import { validateTransactionInput } from '../domain/transaction-validation.js'
import type { TransactionType } from '../domain/types.js'
import { requirePlatform } from '../repo/platforms.js'
import {
  allLotInputs,
  deleteTransaction,
  insertTransaction,
  listTransactions,
  requireTransaction,
  updateTransaction,
  type TxInput,
} from '../repo/transactions.js'
import { ensureInstrumentMeta } from '../services/quotes.js'
import { getInstrument } from '../repo/instruments.js'
import { asyncHandler } from '../util/async-handler.js'
import { unprocessable } from '../util/http-error.js'
import {
  normalizeSymbol,
  optionalDate,
  optionalNumber,
  optionalString,
  requireDate,
  requireEnum,
  requireId,
  requireNumber,
} from '../util/validate.js'

export const transactionsRouter = Router()

const TX_TYPES = ['BUY', 'SELL', 'DIVIDEND', 'EQUITY_AWARD'] as const

function parseBody(body: unknown): TxInput {
  const b = (body ?? {}) as Record<string, unknown>
  const type = requireEnum<TransactionType>(b.type, '交易方向', TX_TYPES)
  return validateTransactionInput({
    platformId: requireId(b.platformId, '平台'),
    symbol: normalizeSymbol(b.symbol),
    type,
    tradeDate: requireDate(b.tradeDate, fieldNames(type).date),
    quantity: requireNumber(b.quantity, fieldNames(type).quantity, { exclusiveMin: 0 }),
    price: requireNumber(
      b.price,
      fieldNames(type).price,
      type === 'EQUITY_AWARD' ? { exclusiveMin: 0 } : { min: 0 },
    ),
    fee: optionalNumber(b.fee, fieldNames(type).fee, { min: 0 }) ?? 0,
    note: optionalString(b.note, '备注'),
  })
}

/** 同一组字段在买卖、分红、股权激励语境下含义不同，报错文案要跟着换。 */
function fieldNames(type: TransactionType) {
  const dividend = type === 'DIVIDEND'
  const award = type === 'EQUITY_AWARD'
  return {
    date: dividend ? '除权日' : award ? '归属日' : '交易日期',
    quantity: dividend ? '除权日持股数' : award ? '到账股数' : '数量',
    price: dividend ? '每股股息' : award ? '归属日每股公允价值' : '价格',
    fee: dividend ? '预扣税' : award ? '费用（股权激励必须为 0）' : '费用',
  }
}

/**
 * 把「改动后的完整流水集」整段重放，确认没有任何一笔卖出会把持仓打成负数。
 *
 * 之所以要整段重放而不是只查当前持仓：补录或改动一笔历史交易，
 * 可能让它之后的某笔卖出变得不成立。
 */
function assertNoOversell(candidate: LotInput, excludeId?: number): void {
  const others = allLotInputs().filter((t) => t.id !== excludeId)
  const issue = findOversell([...others, candidate])
  if (!issue) return

  const platform = requirePlatform(issue.platformId)
  const isThisOne = issue.transactionId === candidate.id
  throw unprocessable(
    isThisOne
      ? `卖出数量超过持仓：${issue.tradeDate} 在「${platform.name}」上 ${issue.symbol} 只有 ${issue.available} 股，无法卖出 ${issue.requested} 股`
      : `此改动会让 ${issue.tradeDate} 在「${platform.name}」上的一笔 ${issue.symbol} 卖出记录失效（届时只剩 ${issue.available} 股，却要卖 ${issue.requested} 股）`,
    issue,
  )
}

transactionsRouter.get('/', (req, res) => {
  const q = req.query
  const result = listTransactions({
    symbol: q.symbol ? normalizeSymbol(q.symbol) : undefined,
    platformId: q.platformId ? requireId(q.platformId, '平台') : undefined,
    from: optionalDate(q.from, '起始日期'),
    to: optionalDate(q.to, '截止日期'),
    type: q.type ? requireEnum<TransactionType>(q.type, '交易方向', TX_TYPES) : undefined,
    limit: optionalNumber(q.limit, '每页条数', { min: 1, max: 2000 }),
    offset: optionalNumber(q.offset, '偏移', { min: 0 }),
  })
  res.json(result)
})

/** 表单实时提示：某平台某标的在指定日期时的可卖股数 */
transactionsRouter.get('/available', (req, res) => {
  const symbol = normalizeSymbol(req.query.symbol)
  const platformId = requireId(req.query.platformId, '平台')
  const onDate = optionalDate(req.query.tradeDate, '交易日期')
  res.json({
    symbol,
    platformId,
    available: availableQuantity(allLotInputs(), symbol, platformId, onDate),
  })
})

transactionsRouter.post(
  '/',
  asyncHandler(async (req, res) => {
    const input = parseBody(req.body)
    requirePlatform(input.platformId)
    // id 用 Number.MAX_SAFE_INTEGER：同日排序时排在既有记录之后，与实际插入后一致
    assertNoOversell({ ...input, id: Number.MAX_SAFE_INTEGER })

    const created = insertTransaction(input)
    // 首次见到的代码补一次名称等元信息，失败不影响录入
    if (!getInstrument(input.symbol)) {
      await ensureInstrumentMeta(input.symbol).catch(() => {})
    }
    res.status(201).json(created)
  }),
)

transactionsRouter.patch('/:id', (req, res) => {
  const id = requireId(req.params.id, '交易 ID')
  const existing = requireTransaction(id)
  const b = (req.body ?? {}) as Record<string, unknown>
  const type = b.type === undefined ? existing.type : requireEnum<TransactionType>(b.type, '交易方向', TX_TYPES)
  const label = fieldNames(type)
  const merged: TxInput = validateTransactionInput({
    platformId: b.platformId === undefined ? existing.platformId : requireId(b.platformId, '平台'),
    symbol: b.symbol === undefined ? existing.symbol : normalizeSymbol(b.symbol),
    type,
    tradeDate: b.tradeDate === undefined ? existing.tradeDate : requireDate(b.tradeDate, label.date),
    quantity: b.quantity === undefined ? existing.quantity : requireNumber(b.quantity, label.quantity, { exclusiveMin: 0 }),
    price:
      b.price === undefined
        ? existing.price
        : requireNumber(
            b.price,
            label.price,
            type === 'EQUITY_AWARD' ? { exclusiveMin: 0 } : { min: 0 },
          ),
    fee: b.fee === undefined ? existing.fee : (optionalNumber(b.fee, label.fee, { min: 0 }) ?? 0),
    note: b.note === undefined ? existing.note : optionalString(b.note, '备注'),
  })
  requirePlatform(merged.platformId)
  // 把一笔买入改成分红同样会抽走股数，所以改成什么类型都要重放校验
  assertNoOversell({ ...merged, id }, id)
  res.json(updateTransaction(id, merged))
})

transactionsRouter.delete('/:id', (req, res) => {
  const id = requireId(req.params.id, '交易 ID')
  requireTransaction(id)
  // 删掉一笔买入同样可能让后面的卖出失效，所以删除也要校验
  const issue = findOversell(allLotInputs().filter((t) => t.id !== id))
  if (issue) {
    const platform = requirePlatform(issue.platformId)
    throw unprocessable(
      `删除后会让 ${issue.tradeDate} 在「${platform.name}」上的一笔 ${issue.symbol} 卖出记录失效（届时只剩 ${issue.available} 股，却要卖 ${issue.requested} 股）`,
      issue,
    )
  }
  deleteTransaction(id)
  res.status(204).end()
})
