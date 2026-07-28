import { db, nowIso } from '../db/index.js'
import { buildOccSymbol, parseOccSymbol } from '../domain/options.js'
import type { AssetClass, Instrument, OptionRight } from '../domain/types.js'

interface InstrumentRow {
  symbol: string
  name: string | null
  exchange: string | null
  currency: string
  asset_class: AssetClass
  multiplier: number
  underlying_symbol: string | null
  expiry: string | null
  strike: number | null
  option_right: OptionRight | null
  updated_at: string
}

const toInstrument = (r: InstrumentRow): Instrument => ({
  symbol: r.symbol,
  name: r.name,
  exchange: r.exchange,
  currency: r.currency,
  assetClass: r.asset_class,
  multiplier: r.multiplier,
  underlyingSymbol: r.underlying_symbol,
  expiry: r.expiry,
  strike: r.strike,
  optionRight: r.option_right,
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

export interface InstrumentInput {
  symbol: string
  name?: string | null
  exchange?: string | null
  currency?: string | null
  assetClass?: AssetClass
  multiplier?: number
  underlyingSymbol?: string | null
  expiry?: string | null
  strike?: number | null
  optionRight?: OptionRight | null
}

/** 名称等元信息只在为空时补写，不覆盖用户可能改过的内容 */
export function upsertInstrument(input: InstrumentInput): void {
  const existing = getInstrument(input.symbol)
  if (!existing) {
    db.prepare(
      `INSERT INTO instruments (
         symbol, name, exchange, currency, asset_class, multiplier,
         underlying_symbol, expiry, strike, option_right, updated_at
       ) VALUES (
         @symbol, @name, @exchange, @currency, @assetClass, @multiplier,
         @underlyingSymbol, @expiry, @strike, @optionRight, @updatedAt
       )`,
    ).run({
      symbol: input.symbol,
      name: input.name ?? null,
      exchange: input.exchange ?? null,
      currency: input.currency ?? 'USD',
      assetClass: input.assetClass ?? 'STOCK',
      multiplier: input.multiplier ?? 1,
      underlyingSymbol: input.underlyingSymbol ?? null,
      expiry: input.expiry ?? null,
      strike: input.strike ?? null,
      optionRight: input.optionRight ?? null,
      updatedAt: nowIso(),
    })
    return
  }
  db.prepare(
    `UPDATE instruments SET
       name = @name,
       exchange = @exchange,
       currency = @currency,
       asset_class = @assetClass,
       multiplier = @multiplier,
       underlying_symbol = @underlyingSymbol,
       expiry = @expiry,
       strike = @strike,
       option_right = @optionRight,
       updated_at = @updatedAt
     WHERE symbol = @symbol`,
  ).run({
    symbol: input.symbol,
    name: input.name ?? existing.name,
    exchange: input.exchange ?? existing.exchange,
    currency: input.currency ?? existing.currency,
    assetClass: input.assetClass ?? existing.assetClass,
    multiplier: input.multiplier ?? existing.multiplier,
    underlyingSymbol: input.underlyingSymbol ?? existing.underlyingSymbol,
    expiry: input.expiry ?? existing.expiry,
    strike: input.strike ?? existing.strike,
    optionRight: input.optionRight ?? existing.optionRight,
    updatedAt: nowIso(),
  })
}

export interface OptionInstrumentInput {
  symbol: string
  underlyingSymbol: string
  expiry: string
  strike: number
  optionRight: OptionRight
  name?: string | null
  exchange?: string | null
  currency?: string | null
}

/**
 * OCC 合约首次写入流水时同步固化合约属性，确保后续成本、行情和市值都使用 100 倍乘数。
 */
export function upsertOptionInstrument(input: OptionInstrumentInput): void {
  const parsed = parseOccSymbol(input.symbol)
  if (
    parsed === null ||
    buildOccSymbol(parsed) !== input.symbol ||
    parsed.underlyingSymbol !== input.underlyingSymbol ||
    parsed.expiry !== input.expiry ||
    parsed.strike !== input.strike ||
    parsed.optionRight !== input.optionRight
  ) {
    throw new TypeError('期权合约元数据必须与 OCC 代码一致')
  }
  upsertInstrument({
    ...input,
    assetClass: 'OPTION',
    multiplier: 100,
  })
}
