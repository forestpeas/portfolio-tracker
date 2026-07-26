import { db, nowIso } from '../db/index.js'
import type { Instrument } from '../domain/types.js'

interface InstrumentRow {
  symbol: string
  name: string | null
  exchange: string | null
  currency: string
  updated_at: string
}

const toInstrument = (r: InstrumentRow): Instrument => ({
  symbol: r.symbol,
  name: r.name,
  exchange: r.exchange,
  currency: r.currency,
  updatedAt: r.updated_at,
})

export function listInstruments(): Instrument[] {
  const rows = db.prepare('SELECT * FROM instruments ORDER BY symbol').all() as InstrumentRow[]
  return rows.map(toInstrument)
}

export function getInstrument(symbol: string): Instrument | null {
  const row = db.prepare('SELECT * FROM instruments WHERE symbol = ?').get(symbol) as
    | InstrumentRow
    | undefined
  return row ? toInstrument(row) : null
}

export function nameMap(): Map<string, string | null> {
  return new Map(listInstruments().map((i) => [i.symbol, i.name]))
}

/** 名称等元信息只在为空时补写，不覆盖用户可能改过的内容 */
export function upsertInstrument(input: {
  symbol: string
  name?: string | null
  exchange?: string | null
  currency?: string | null
}): void {
  const existing = getInstrument(input.symbol)
  if (!existing) {
    db.prepare(
      `INSERT INTO instruments (symbol, name, exchange, currency, updated_at)
       VALUES (@symbol, @name, @exchange, @currency, @updatedAt)`,
    ).run({
      symbol: input.symbol,
      name: input.name ?? null,
      exchange: input.exchange ?? null,
      currency: input.currency ?? 'USD',
      updatedAt: nowIso(),
    })
    return
  }
  db.prepare(
    `UPDATE instruments SET name = @name, exchange = @exchange, currency = @currency, updated_at = @updatedAt
     WHERE symbol = @symbol`,
  ).run({
    symbol: input.symbol,
    name: input.name ?? existing.name,
    exchange: input.exchange ?? existing.exchange,
    currency: input.currency ?? existing.currency,
    updatedAt: nowIso(),
  })
}
