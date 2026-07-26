import { db, nowIso } from '../db/index.js'
import type { Transaction, TransactionType } from '../domain/types.js'
import type { LotInput } from '../domain/positions.js'
import { notFound } from '../util/http-error.js'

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
}

const toTx = (r: TxRow): Transaction => ({
  id: r.id,
  platformId: r.platform_id,
  symbol: r.symbol,
  type: r.type,
  tradeDate: r.trade_date,
  quantity: r.quantity,
  price: r.price,
  fee: r.fee,
  note: r.note,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
})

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
    clauses.push('symbol = @symbol')
    params.symbol = f.symbol
  }
  if (f.platformId !== undefined) {
    clauses.push('platform_id = @platformId')
    params.platformId = f.platformId
  }
  if (f.from) {
    clauses.push('trade_date >= @from')
    params.from = f.from
  }
  if (f.to) {
    clauses.push('trade_date <= @to')
    params.to = f.to
  }
  if (f.type) {
    clauses.push('type = @type')
    params.type = f.type
  }
  return { sql: clauses.length ? `WHERE ${clauses.join(' AND ')}` : '', params }
}

export function listTransactions(f: TxFilter = {}): { items: Transaction[]; total: number } {
  const { sql: where, params } = buildWhere(f)
  const { c } = db.prepare(`SELECT COUNT(*) AS c FROM transactions ${where}`).get(params) as {
    c: number
  }
  const limit = f.limit ?? 500
  const offset = f.offset ?? 0
  const rows = db
    .prepare(
      `SELECT * FROM transactions ${where} ORDER BY trade_date DESC, id DESC LIMIT @limit OFFSET @offset`,
    )
    .all({ ...params, limit, offset }) as TxRow[]
  return { items: rows.map(toTx), total: c }
}

/** 全量流水，供持仓计算与校验用（单用户体量下一次性读没有压力） */
export function allLotInputs(): LotInput[] {
  const rows = db
    .prepare(
      'SELECT id, platform_id, symbol, type, trade_date, quantity, price, fee FROM transactions',
    )
    .all() as Omit<TxRow, 'note' | 'created_at' | 'updated_at'>[]
  return rows.map((r) => ({
    id: r.id,
    platformId: r.platform_id,
    symbol: r.symbol,
    type: r.type,
    tradeDate: r.trade_date,
    quantity: r.quantity,
    price: r.price,
    fee: r.fee,
  }))
}

export function getTransaction(id: number): Transaction | null {
  const row = db.prepare('SELECT * FROM transactions WHERE id = ?').get(id) as TxRow | undefined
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

export function insertTransaction(input: TxInput): Transaction {
  const ts = nowIso()
  const info = db
    .prepare(
      `INSERT INTO transactions (platform_id, symbol, type, trade_date, quantity, price, fee, note, created_at, updated_at)
       VALUES (@platformId, @symbol, @type, @tradeDate, @quantity, @price, @fee, @note, @createdAt, @updatedAt)`,
    )
    .run({ ...input, createdAt: ts, updatedAt: ts })
  return requireTransaction(Number(info.lastInsertRowid))
}

export function updateTransaction(id: number, input: TxInput): Transaction {
  db.prepare(
    `UPDATE transactions SET platform_id = @platformId, symbol = @symbol, type = @type,
       trade_date = @tradeDate, quantity = @quantity, price = @price, fee = @fee,
       note = @note, updated_at = @updatedAt
     WHERE id = @id`,
  ).run({ ...input, id, updatedAt: nowIso() })
  return requireTransaction(id)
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
