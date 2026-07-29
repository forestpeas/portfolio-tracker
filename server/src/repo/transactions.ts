import { db, nowIso } from '../db/index.js'
import type {
  AssetClass,
  OptionRight,
  Transaction,
  TransactionType,
} from '../domain/types.js'
import type { LotInput } from '../domain/positions.js'
import { parseOccSymbol } from '../domain/options.js'
import { upsertOptionInstrument } from './instruments.js'
import { notFound, unprocessable } from '../util/http-error.js'

interface TxRow {
  id: number
  platform_id: number
  symbol: string
  type: TransactionType
  trade_date: string
  quantity: number
  price: number
  fee: number
  note: string | null
  created_at: string
  updated_at: string
  asset_class: AssetClass | null
  multiplier: number | null
  underlying_symbol: string | null
  expiry: string | null
  strike: number | null
  option_right: OptionRight | null
}

const TX_SELECT = `
  SELECT
    t.*,
    i.asset_class,
    i.multiplier,
    i.underlying_symbol,
    i.expiry,
    i.strike,
    i.option_right
  FROM transactions t
  LEFT JOIN instruments i ON i.symbol = t.symbol
`

const TX_COUNT_FROM = `
  FROM transactions t
  LEFT JOIN instruments i ON i.symbol = t.symbol
`

const toTx = (r: TxRow): Transaction => {
  // 合法 OCC 代码本身就是完整合约标识。即使旧库尚未补 instruments 元数据，
  // 读取时也必须使用期权乘数；普通股票则不能从代码形状猜测期权字段。
  const option = parseOccSymbol(r.symbol)
  return {
    id: r.id,
    platformId: r.platform_id,
    symbol: r.symbol,
    assetClass: option ? 'OPTION' : (r.asset_class ?? 'STOCK'),
    multiplier: option ? 100 : (r.multiplier ?? 1),
    underlyingSymbol: option?.underlyingSymbol ?? r.underlying_symbol,
    expiry: option?.expiry ?? r.expiry,
    strike: option?.strike ?? r.strike,
    optionRight: option?.optionRight ?? r.option_right,
    type: r.type,
    tradeDate: r.trade_date,
    quantity: r.quantity,
    price: r.price,
    fee: r.fee,
    note: r.note,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }
}

export interface TxFilter {
  symbol?: string
  platformId?: number
  from?: string
  to?: string
  type?: TransactionType
  limit?: number
  offset?: number
}

function buildWhere(f: TxFilter): { sql: string; params: Record<string, unknown> } {
  const clauses: string[] = []
  const params: Record<string, unknown> = {}
  if (f.symbol) {
    // 完整 OCC 代码仍精确匹配；输入普通股票代码时，同时匹配以它为正股的期权合约。
    clauses.push('(t.symbol = @symbol OR (i.asset_class = \'OPTION\' AND i.underlying_symbol = @symbol))')
    params.symbol = f.symbol
  }
  if (f.platformId !== undefined) {
    clauses.push('t.platform_id = @platformId')
    params.platformId = f.platformId
  }
  if (f.from) {
    clauses.push('t.trade_date >= @from')
    params.from = f.from
  }
  if (f.to) {
    clauses.push('t.trade_date <= @to')
    params.to = f.to
  }
  if (f.type) {
    clauses.push('t.type = @type')
    params.type = f.type
  }
  return { sql: clauses.length ? `WHERE ${clauses.join(' AND ')}` : '', params }
}

export function listTransactions(f: TxFilter = {}): { items: Transaction[]; total: number } {
  const { sql: where, params } = buildWhere(f)
  const { c } = db.prepare(`SELECT COUNT(*) AS c ${TX_COUNT_FROM} ${where}`).get(params) as {
    c: number
  }
  const limit = f.limit ?? 500
  const offset = f.offset ?? 0
  const rows = db
    .prepare(
      `${TX_SELECT} ${where}
       ORDER BY t.trade_date DESC, t.id DESC
       LIMIT @limit OFFSET @offset`,
    )
    .all({ ...params, limit, offset }) as TxRow[]
  return { items: rows.map(toTx), total: c }
}

/** 全量流水，供持仓计算与校验用（单用户体量下一次性读没有压力） */
export function allLotInputs(): LotInput[] {
  const rows = db
    .prepare(
      TX_SELECT,
    )
    .all() as TxRow[]
  return rows.map((r) => {
    const transaction = toTx(r)
    return {
      id: transaction.id,
      platformId: transaction.platformId,
      symbol: transaction.symbol,
      type: transaction.type,
      tradeDate: transaction.tradeDate,
      quantity: transaction.quantity,
      price: transaction.price,
      fee: transaction.fee,
      assetClass: transaction.assetClass,
      multiplier: transaction.multiplier,
      underlyingSymbol: transaction.underlyingSymbol,
      expiry: transaction.expiry,
      strike: transaction.strike,
      optionRight: transaction.optionRight,
    }
  })
}

export function getTransaction(id: number): Transaction | null {
  const row = db.prepare(`${TX_SELECT} WHERE t.id = ?`).get(id) as TxRow | undefined
  return row ? toTx(row) : null
}

export function requireTransaction(id: number): Transaction {
  const t = getTransaction(id)
  if (!t) throw notFound(`交易记录 #${id} 不存在`)
  return t
}

export interface TxInput {
  platformId: number
  symbol: string
  type: TransactionType
  tradeDate: string
  quantity: number
  price: number
  fee: number
  note: string | null
}

function prepareInstrument(input: TxInput): void {
  const option = parseOccSymbol(input.symbol)
  const terminal = input.type === 'EXPIRE' || input.type === 'EXERCISE' || input.type === 'ASSIGN'
  const optionTrade = input.type === 'BUY_TO_OPEN' || input.type === 'SELL_TO_CLOSE' ||
    input.type === 'SELL_TO_OPEN' || input.type === 'BUY_TO_CLOSE'
  if (terminal && option === null) {
    throw unprocessable('期权终结事件只能用于标准 OCC 期权合约')
  }
  if (optionTrade && option === null) {
    throw unprocessable('期权开仓或平仓方向只能用于标准 OCC 期权合约')
  }
  if (option !== null && (input.type === 'BUY' || input.type === 'SELL')) {
    throw unprocessable('期权交易必须明确选择买入开仓、卖出平仓、卖出开仓或买入平仓')
  }
  if (
    option !== null &&
    (input.type === 'DIVIDEND' || input.type === 'EQUITY_AWARD' || input.type === 'SPLIT')
  ) {
    throw unprocessable('期权合约不支持分红、股权激励或拆股事件')
  }
  if (option !== null && !Number.isInteger(input.quantity)) {
    throw unprocessable('标准美股期权必须按整张录入，张数不能包含小数')
  }
  if (
    option !== null &&
    input.type === 'SELL_TO_OPEN' &&
    input.fee > input.quantity * input.price * 100
  ) {
    throw unprocessable('卖出开仓费用不能超过收到的权利金总额')
  }
  if (option !== null) upsertOptionInstrument({ symbol: input.symbol, ...option })
}

export function insertTransaction(input: TxInput): Transaction {
  return db.transaction(() => {
    prepareInstrument(input)
    const ts = nowIso()
    const info = db
      .prepare(
        `INSERT INTO transactions (platform_id, symbol, type, trade_date, quantity, price, fee, note, created_at, updated_at)
         VALUES (@platformId, @symbol, @type, @tradeDate, @quantity, @price, @fee, @note, @createdAt, @updatedAt)`,
      )
      .run({ ...input, createdAt: ts, updatedAt: ts })
    return requireTransaction(Number(info.lastInsertRowid))
  })()
}

export function updateTransaction(id: number, input: TxInput): Transaction {
  return db.transaction(() => {
    prepareInstrument(input)
    db.prepare(
      `UPDATE transactions SET platform_id = @platformId, symbol = @symbol, type = @type,
         trade_date = @tradeDate, quantity = @quantity, price = @price, fee = @fee,
         note = @note, updated_at = @updatedAt
       WHERE id = @id`,
    ).run({ ...input, id, updatedAt: nowIso() })
    return requireTransaction(id)
  })()
}

export function deleteTransaction(id: number): void {
  requireTransaction(id)
  db.prepare('DELETE FROM transactions WHERE id = ?').run(id)
}

/** 出现在流水里的全部标的代码 */
export function distinctSymbols(): string[] {
  const rows = db.prepare('SELECT DISTINCT symbol FROM transactions ORDER BY symbol').all() as {
    symbol: string
  }[]
  return rows.map((r) => r.symbol)
}
