import { db, nowIso } from '../db/index.js'
import type { CashFlow, CashFlowType } from '../domain/types.js'
import type { CashFlowInput as CashFlowCalcInput } from '../domain/returns.js'
import { notFound } from '../util/http-error.js'

interface CashRow {
  id: number
  platform_id: number
  type: CashFlowType
  amount: number
  date: string
  note: string | null
  created_at: string
  updated_at: string
}

const toCashFlow = (r: CashRow): CashFlow => ({
  id: r.id,
  platformId: r.platform_id,
  type: r.type,
  amount: r.amount,
  date: r.date,
  note: r.note,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
})

export interface CashFlowFilter {
  platformId?: number
  from?: string
  to?: string
  type?: CashFlowType
  limit?: number
  offset?: number
}

function buildWhere(f: CashFlowFilter): { sql: string; params: Record<string, unknown> } {
  const clauses: string[] = []
  const params: Record<string, unknown> = {}
  if (f.platformId !== undefined) {
    clauses.push('platform_id = @platformId')
    params.platformId = f.platformId
  }
  if (f.from) {
    clauses.push('date >= @from')
    params.from = f.from
  }
  if (f.to) {
    clauses.push('date <= @to')
    params.to = f.to
  }
  if (f.type) {
    clauses.push('type = @type')
    params.type = f.type
  }
  return { sql: clauses.length ? `WHERE ${clauses.join(' AND ')}` : '', params }
}

export function listCashFlows(f: CashFlowFilter = {}): { items: CashFlow[]; total: number } {
  const { sql: where, params } = buildWhere(f)
  const { c } = db.prepare(`SELECT COUNT(*) AS c FROM cash_flows ${where}`).get(params) as {
    c: number
  }
  const limit = f.limit ?? 500
  const offset = f.offset ?? 0
  const rows = db
    .prepare(`SELECT * FROM cash_flows ${where} ORDER BY date DESC, id DESC LIMIT @limit OFFSET @offset`)
    .all({ ...params, limit, offset }) as CashRow[]
  return { items: rows.map(toCashFlow), total: c }
}

/** 全量现金流，供余额与 XIRR 计算用 */
export function allCashFlowInputs(): CashFlowCalcInput[] {
  const rows = db
    .prepare('SELECT platform_id, type, amount, date FROM cash_flows ORDER BY date ASC, id ASC')
    .all() as Pick<CashRow, 'platform_id' | 'type' | 'amount' | 'date'>[]
  return rows.map((r) => ({
    platformId: r.platform_id,
    type: r.type,
    amount: r.amount,
    date: r.date,
  }))
}

export function getCashFlow(id: number): CashFlow | null {
  const row = db.prepare('SELECT * FROM cash_flows WHERE id = ?').get(id) as CashRow | undefined
  return row ? toCashFlow(row) : null
}

export function requireCashFlow(id: number): CashFlow {
  const f = getCashFlow(id)
  if (!f) throw notFound(`资金记录 #${id} 不存在`)
  return f
}

export interface CashFlowInput {
  platformId: number
  type: CashFlowType
  amount: number
  date: string
  note: string | null
}

export function insertCashFlow(input: CashFlowInput): CashFlow {
  const ts = nowIso()
  const info = db
    .prepare(
      `INSERT INTO cash_flows (platform_id, type, amount, date, note, created_at, updated_at)
       VALUES (@platformId, @type, @amount, @date, @note, @createdAt, @updatedAt)`,
    )
    .run({ ...input, createdAt: ts, updatedAt: ts })
  return requireCashFlow(Number(info.lastInsertRowid))
}

export function updateCashFlow(id: number, input: CashFlowInput): CashFlow {
  db.prepare(
    `UPDATE cash_flows SET platform_id = @platformId, type = @type, amount = @amount,
       date = @date, note = @note, updated_at = @updatedAt
     WHERE id = @id`,
  ).run({ ...input, id, updatedAt: nowIso() })
  return requireCashFlow(id)
}

export function deleteCashFlow(id: number): void {
  requireCashFlow(id)
  db.prepare('DELETE FROM cash_flows WHERE id = ?').run(id)
}

export function countCashFlowsByPlatform(platformId: number): number {
  const { c } = db
    .prepare('SELECT COUNT(*) AS c FROM cash_flows WHERE platform_id = ?')
    .get(platformId) as { c: number }
  return c
}
