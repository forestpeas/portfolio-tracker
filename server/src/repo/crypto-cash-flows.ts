import { db, nowIso } from '../db/index.js'
import type { CryptoCashFlow, CryptoCashFlowType } from '../domain/crypto.js'
import { notFound } from '../util/http-error.js'

interface CryptoCashRow {
  id: number
  type: CryptoCashFlowType
  amount: number
  date: string
  note: string | null
  created_at: string
  updated_at: string
}

function toCashFlow(r: CryptoCashRow): CryptoCashFlow {
  return {
    id: r.id,
    type: r.type,
    amount: r.amount,
    date: r.date,
    note: r.note,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }
}

/** 全部流水，新的在前。净投入要按全量算，所以不分页也不按日期截断 */
export function listCryptoCashFlows(): CryptoCashFlow[] {
  const rows = db
    .prepare('SELECT * FROM crypto_cash_flows ORDER BY date DESC, id DESC')
    .all() as CryptoCashRow[]
  return rows.map(toCashFlow)
}

export function getCryptoCashFlow(id: number): CryptoCashFlow | null {
  const row = db.prepare('SELECT * FROM crypto_cash_flows WHERE id = ?').get(id) as
    | CryptoCashRow
    | undefined
  return row ? toCashFlow(row) : null
}

export function requireCryptoCashFlow(id: number): CryptoCashFlow {
  const flow = getCryptoCashFlow(id)
  if (!flow) throw notFound(`加密出入金记录 ${id} 不存在`)
  return flow
}

export interface CryptoCashFlowInput {
  type: CryptoCashFlowType
  amount: number
  date: string
  note: string | null
}

export function insertCryptoCashFlow(input: CryptoCashFlowInput): CryptoCashFlow {
  const now = nowIso()
  const info = db
    .prepare(
      `INSERT INTO crypto_cash_flows (type, amount, date, note, created_at, updated_at)
       VALUES (@type, @amount, @date, @note, @now, @now)`,
    )
    .run({ ...input, now })
  return getCryptoCashFlow(Number(info.lastInsertRowid))!
}

export function updateCryptoCashFlow(id: number, input: CryptoCashFlowInput): CryptoCashFlow {
  db.prepare(
    `UPDATE crypto_cash_flows
     SET type = @type, amount = @amount, date = @date, note = @note, updated_at = @now
     WHERE id = @id`,
  ).run({ ...input, id, now: nowIso() })
  return getCryptoCashFlow(id)!
}

export function deleteCryptoCashFlow(id: number): void {
  db.prepare('DELETE FROM crypto_cash_flows WHERE id = ?').run(id)
}
