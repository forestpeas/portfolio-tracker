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
import { parseOccSymbol } from '../domain/options.js'
import { asyncHandler } from '../util/async-handler.js'
import { db } from '../db/index.js'
import { unprocessable } from '../util/http-error.js'
import {
  normalizeInstrumentSymbol,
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

const TX_TYPES = [
  'BUY',
  'SELL',
  'DIVIDEND',
  'EQUITY_AWARD',
  'SPLIT',
  'EXPIRE',
  'EXERCISE',
  'BUY_TO_OPEN',
  'SELL_TO_CLOSE',
  'SELL_TO_OPEN',
  'BUY_TO_CLOSE',
  'ASSIGN',
] as const

const AVAILABILITY_TYPES = [
  'SELL',
  'SELL_TO_CLOSE',
  'BUY_TO_CLOSE',
  'EXPIRE',
  'EXERCISE',
  'ASSIGN',
] as const

function parseBody(body: unknown): TxInput {
  const b = (body ?? {}) as Record<string, unknown>
  const type = requireEnum<TransactionType>(b.type, '交易方向', TX_TYPES)
  const symbol = normalizeInstrumentSymbol(b.symbol)
  return validateTransactionInput({
    platformId: requireId(b.platformId, '平台'),
    symbol,
    multiplier: optionContract(symbol) ? 100 : 1,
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

/** 同一组字段在不同事件语境下含义不同，报错文案要跟着换。 */
function fieldNames(type: TransactionType) {
  const dividend = type === 'DIVIDEND'
  const award = type === 'EQUITY_AWARD'
  const split = type === 'SPLIT'
  const terminal = type === 'EXPIRE' || type === 'EXERCISE' || type === 'ASSIGN'
  return {
    date: dividend ? '除权日' : award ? '归属日' : split ? '生效日' : terminal ? '事件日期' : '交易日期',
    quantity: dividend ? '除权日持股数' : award ? '到账股数' : split ? '拆股/合股比例' : terminal ? '终结张数' : '数量',
    price: dividend ? '每股股息' : award ? '归属日每股公允价值' : split ? '价格（拆股/合股必须为 0）' : terminal ? '价格（期权终结事件必须为 0）' : '价格',
    fee: dividend ? '预扣税' : award ? '费用（股权激励必须为 0）' : split ? '费用（拆股/合股必须为 0）' : terminal ? '费用（期权终结事件必须为 0）' : '费用',
  }
}

function optionContract(symbol: string) {
  return parseOccSymbol(symbol)
}

function assertTypeMatchesInstrument(input: Pick<TxInput, 'symbol' | 'type' | 'quantity'>): void {
  const option = optionContract(input.symbol)
  const terminal = input.type === 'EXPIRE' || input.type === 'EXERCISE' || input.type === 'ASSIGN'
  const optionTrade = input.type === 'BUY_TO_OPEN' || input.type === 'SELL_TO_CLOSE' ||
    input.type === 'SELL_TO_OPEN' || input.type === 'BUY_TO_CLOSE'
  if (terminal && !option) {
    throw unprocessable('期权终结事件只能用于标准 OCC 期权合约')
  }
  if (optionTrade && !option) {
    throw unprocessable('期权开仓或平仓方向只能用于标准 OCC 期权合约')
  }
  if (option && (input.type === 'BUY' || input.type === 'SELL')) {
    throw unprocessable('期权交易必须明确选择买入开仓、卖出平仓、卖出开仓或买入平仓')
  }
  if (option && (input.type === 'DIVIDEND' || input.type === 'EQUITY_AWARD' || input.type === 'SPLIT')) {
    throw unprocessable('期权合约不支持分红、股权激励或拆股事件')
  }
  if (option && !Number.isInteger(input.quantity)) {
    throw unprocessable('标准美股期权必须按整张录入，张数不能包含小数')
  }
}

/**
 * 把「改动后的完整流水集」整段重放，确认股票不会超卖、期权方向不会越过零点。
 *
 * 之所以要整段重放而不是只查当前持仓：补录或改动一笔历史交易，
 * 可能让它之后的某笔平仓或终结事件变得不成立。
 */
function assertNoOversell(candidate: LotInput, excludeId?: number): void {
  const others = allLotInputs().filter((t) => t.id !== excludeId)
  const issue = findOversell([...others, candidate])
  if (!issue) return

  const platform = requirePlatform(issue.platformId)
  const isThisOne = issue.transactionId === candidate.id
  const unit = optionContract(issue.symbol) ? '张' : '股'
  const positionLabel = issue.reason === 'INSUFFICIENT_SHORT' ? '空头持仓' : '持仓'
  const action = candidate.type === 'EXPIRE'
    ? '到期数量'
    : candidate.type === 'EXERCISE'
      ? '行权数量'
      : candidate.type === 'ASSIGN'
        ? '指派数量'
        : candidate.type === 'BUY_TO_CLOSE'
          ? '买入平仓数量'
          : candidate.type === 'SELL_TO_CLOSE'
            ? '卖出平仓数量'
            : '交易数量'
  throw unprocessable(
    isThisOne
      ? issue.reason === 'OPEN_AGAINST_POSITION'
        ? `${issue.tradeDate} 在「${platform.name}」上 ${issue.symbol} 尚有反向持仓，必须先平仓归零后再开仓`
        : `${action}超过${positionLabel}：${issue.tradeDate} 在「${platform.name}」上 ${issue.symbol} 只有 ${issue.available} ${unit}，无法处理 ${issue.requested} ${unit}`
      : `此改动会让 ${issue.tradeDate} 在「${platform.name}」上的一笔 ${issue.symbol} 减仓记录失效（届时只剩 ${issue.available} ${unit}，却要处理 ${issue.requested} ${unit}）`,
    issue,
  )
}

/** SPLIT 是已有持仓上的市场事件，不能用来凭空创建一个 0 股流水。 */
function assertSplitAppliesToHolding(candidate: LotInput, excludeId?: number): void {
  if (candidate.type !== 'SPLIT') return
  const before = allLotInputs().filter(
    (t) => t.id !== excludeId && t.tradeDate < candidate.tradeDate,
  )
  if (availableQuantity(before, candidate.symbol, candidate.platformId) > 0) return
  const platform = requirePlatform(candidate.platformId)
  throw unprocessable(
    `${candidate.tradeDate} 生效前「${platform.name}」没有持有 ${candidate.symbol}，无法记录拆股/合股`,
  )
}

transactionsRouter.get('/', (req, res) => {
  const q = req.query
  const result = listTransactions({
    symbol: q.symbol ? normalizeInstrumentSymbol(q.symbol) : undefined,
    platformId: q.platformId ? requireId(q.platformId, '平台') : undefined,
    from: optionalDate(q.from, '起始日期'),
    to: optionalDate(q.to, '截止日期'),
    type: q.type ? requireEnum<TransactionType>(q.type, '交易方向', TX_TYPES) : undefined,
    limit: optionalNumber(q.limit, '每页条数', { min: 1, max: 2000 }),
    offset: optionalNumber(q.offset, '偏移', { min: 0 }),
  })
  res.json(result)
})

/** 表单实时提示：某平台某标的在指定日期时按减仓方向可处理的数量 */
transactionsRouter.get('/available', (req, res) => {
  const symbol = normalizeInstrumentSymbol(req.query.symbol)
  const platformId = requireId(req.query.platformId, '平台')
  const onDate = optionalDate(req.query.tradeDate, '交易日期')
  const type = req.query.type
    ? requireEnum<TransactionType>(req.query.type, '减仓方向', AVAILABILITY_TYPES)
    : undefined
  const excludeId = req.query.excludeId
    ? requireId(req.query.excludeId, '排除的交易 ID')
    : undefined
  const transactions = excludeId === undefined
    ? allLotInputs()
    : allLotInputs().filter((transaction) => transaction.id !== excludeId)
  res.json({
    symbol,
    platformId,
    available: availableQuantity(transactions, symbol, platformId, onDate, type),
  })
})

/**
 * 在拆股生效日前持有该标的的每个平台各写一笔 SPLIT。
 *
 * 拆股是市场事件，但持仓按平台独立重放；批量写入能避免用户漏掉某个平台。
 * 同一事务内完成，且按平台 ID 排序写入，使同日流水顺序稳定。
 */
transactionsRouter.post('/split', (req, res) => {
  const b = (req.body ?? {}) as Record<string, unknown>
  const symbol = normalizeSymbol(b.symbol)
  const tradeDate = requireDate(b.tradeDate, '生效日')
  const ratio = requireNumber(b.ratio, '拆股/合股比例', { exclusiveMin: 0 })
  const note = optionalString(b.note, '备注')
  const all = allLotInputs()
  const platformIds = [...new Set(all.map((t) => t.platformId))]
    .filter((platformId) =>
      availableQuantity(
        all.filter((t) => t.tradeDate < tradeDate),
        symbol,
        platformId,
      ) > 0,
    )
    .sort((a, b) => a - b)

  if (platformIds.length === 0) {
    throw unprocessable(`${tradeDate} 没有任何平台持有 ${symbol}，无法记录拆股/合股`)
  }

  // 合股可能让既有的后续卖出变成超量卖出；先逐平台试算，全部通过再原子写入。
  for (const [index, platformId] of platformIds.entries()) {
    assertNoOversell({
      id: Number.MAX_SAFE_INTEGER - platformIds.length + index,
      platformId,
      symbol,
      type: 'SPLIT',
      tradeDate,
      quantity: ratio,
      price: 0,
      fee: 0,
    })
  }

  const created = db.transaction(() =>
    platformIds.map((platformId) => insertTransaction({
      platformId,
      symbol,
      type: 'SPLIT',
      tradeDate,
      quantity: ratio,
      price: 0,
      fee: 0,
      note,
    })),
  )()

  res.status(201).json({ items: created, total: created.length })
})

transactionsRouter.post(
  '/',
  asyncHandler(async (req, res) => {
    const input = parseBody(req.body)
    requirePlatform(input.platformId)
    assertTypeMatchesInstrument(input)
    // id 用 Number.MAX_SAFE_INTEGER：同日排序时排在既有记录之后，与实际插入后一致
    const candidate = { ...input, id: Number.MAX_SAFE_INTEGER }
    assertSplitAppliesToHolding(candidate)
    assertNoOversell(candidate)

    const created = insertTransaction(input)
    // 首次见到的代码补一次名称等元信息，失败不影响录入
    if (!optionContract(input.symbol) && !getInstrument(input.symbol)) {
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
    symbol: b.symbol === undefined ? existing.symbol : normalizeInstrumentSymbol(b.symbol),
    multiplier: optionContract(
      b.symbol === undefined ? existing.symbol : normalizeInstrumentSymbol(b.symbol),
    ) ? 100 : 1,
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
  assertTypeMatchesInstrument(merged)
  // 把一笔买入改成分红同样会抽走股数，所以改成什么类型都要重放校验
  const candidate = { ...merged, id }
  assertSplitAppliesToHolding(candidate, id)
  assertNoOversell(candidate, id)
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
      `删除后会让 ${issue.tradeDate} 在「${platform.name}」上的一笔 ${issue.symbol} 减仓记录失效（届时只剩 ${issue.available}，却要处理 ${issue.requested}）`,
      issue,
    )
  }
  deleteTransaction(id)
  res.status(204).end()
})
