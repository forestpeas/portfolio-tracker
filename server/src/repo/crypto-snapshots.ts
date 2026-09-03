import { db, nowIso } from '../db/index.js'
import { isZeroQty, type CryptoSnapshot, type CryptoSnapshotHolding } from '../domain/crypto.js'
import { conflict, notFound } from '../util/http-error.js'
import { roundMoney } from '../util/num.js'

interface SnapshotRow {
  id: number
  date: string
  note: string | null
  created_at: string
  updated_at: string
}

interface HoldingRow {
  snapshot_id: number
  symbol: string
  quantity: number
  frozen_price: number | null
}

function readHoldings(snapshotId: number): CryptoSnapshotHolding[] {
  const rows = db
    .prepare('SELECT * FROM crypto_snapshot_holdings WHERE snapshot_id = ? ORDER BY symbol')
    .all(snapshotId) as HoldingRow[]
  return rows.map((r) => ({ symbol: r.symbol, quantity: r.quantity, frozenPrice: r.frozen_price }))
}

/**
 * 按记录当时的价格算这份快照的总值。
 *
 * 与当前总资产不是同一个口径——一个用记录时的价，一个用实时价，两者相减没有意义。
 * 界面上必须分别标注「按记录当时的价格」和「按实时价」。
 */
function frozenTotal(holdings: readonly CryptoSnapshotHolding[]): {
  value: number
  complete: boolean
} {
  let value = 0
  let complete = true
  for (const h of holdings) {
    if (h.frozenPrice === null) {
      if (!isZeroQty(h.quantity)) {
        // 当时就没取到价。跳过而不是按 0 算，同时把 complete 打成 false——
        // 这个总值只是一个下限。零持仓不需要价格，仍算完整。
        complete = false
      }
      continue
    }
    value += h.quantity * h.frozenPrice
  }
  return { value: roundMoney(value), complete }
}

function toSnapshot(r: SnapshotRow): CryptoSnapshot {
  const holdings = readHoldings(r.id)
  const { value, complete } = frozenTotal(holdings)
  return {
    id: r.id,
    date: r.date,
    note: r.note,
    holdings,
    frozenValue: value,
    frozenComplete: complete,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }
}

/** 全部快照，新的在前 */
export function listCryptoSnapshots(): CryptoSnapshot[] {
  const rows = db
    .prepare('SELECT * FROM crypto_snapshots ORDER BY date DESC, id DESC')
    .all() as SnapshotRow[]
  return rows.map(toSnapshot)
}

/** 最新一份快照。它代表当前持仓，要用实时价重新估值 */
export function getLatestCryptoSnapshot(): CryptoSnapshot | null {
  const row = db
    .prepare('SELECT * FROM crypto_snapshots ORDER BY date DESC, id DESC LIMIT 1')
    .get() as SnapshotRow | undefined
  return row ? toSnapshot(row) : null
}

export function getCryptoSnapshot(id: number): CryptoSnapshot | null {
  const row = db.prepare('SELECT * FROM crypto_snapshots WHERE id = ?').get(id) as
    | SnapshotRow
    | undefined
  return row ? toSnapshot(row) : null
}

export function requireCryptoSnapshot(id: number): CryptoSnapshot {
  const snapshot = getCryptoSnapshot(id)
  if (!snapshot) throw notFound(`快照 ${id} 不存在`)
  return snapshot
}

export function findCryptoSnapshotByDate(date: string): CryptoSnapshot | null {
  const row = db.prepare('SELECT * FROM crypto_snapshots WHERE date = ?').get(date) as
    | SnapshotRow
    | undefined
  return row ? toSnapshot(row) : null
}

export interface CryptoSnapshotInput {
  date: string
  note: string | null
  holdings: readonly CryptoSnapshotHolding[]
}

/**
 * 整份替换快照的持仓，而不是逐条增删改。
 *
 * 快照记的是「此刻我有多少个币」这个整体状态，不是一串变更。用户编辑时删掉的行
 * 就该消失，留着做增量对账反而会把已经不持有的币种留在快照里。
 */
function replaceHoldings(snapshotId: number, holdings: readonly CryptoSnapshotHolding[]): void {
  db.prepare('DELETE FROM crypto_snapshot_holdings WHERE snapshot_id = ?').run(snapshotId)
  const stmt = db.prepare(
    `INSERT INTO crypto_snapshot_holdings (snapshot_id, symbol, quantity, frozen_price)
     VALUES (@snapshotId, @symbol, @quantity, @frozenPrice)`,
  )
  for (const h of holdings) {
    stmt.run({
      snapshotId,
      symbol: h.symbol,
      quantity: h.quantity,
      frozenPrice: h.frozenPrice,
    })
  }
}

/**
 * 新建快照。同一天已有快照时报冲突，让调用方决定是覆盖还是放弃——
 * 同日两份快照没有先后可言，谁代表「当天的持仓」会变成一个无解的问题。
 */
export const insertCryptoSnapshot = db.transaction((input: CryptoSnapshotInput): CryptoSnapshot => {
  if (findCryptoSnapshotByDate(input.date)) {
    throw conflict(`${input.date} 已有快照，请直接编辑那一份`)
  }
  const now = nowIso()
  const info = db
    .prepare(
      `INSERT INTO crypto_snapshots (date, note, created_at, updated_at)
       VALUES (@date, @note, @now, @now)`,
    )
    .run({ date: input.date, note: input.note, now })
  const id = Number(info.lastInsertRowid)
  replaceHoldings(id, input.holdings)
  return getCryptoSnapshot(id)!
})

export const updateCryptoSnapshot = db.transaction(
  (id: number, input: CryptoSnapshotInput): CryptoSnapshot => {
    const existing = findCryptoSnapshotByDate(input.date)
    if (existing && existing.id !== id) {
      throw conflict(`${input.date} 已有快照，请直接编辑那一份`)
    }
    db.prepare(
      'UPDATE crypto_snapshots SET date = @date, note = @note, updated_at = @now WHERE id = @id',
    ).run({ id, date: input.date, note: input.note, now: nowIso() })
    replaceHoldings(id, input.holdings)
    return getCryptoSnapshot(id)!
  },
)

/** 持仓行随快照一起删（外键 ON DELETE CASCADE） */
export function deleteCryptoSnapshot(id: number): void {
  db.prepare('DELETE FROM crypto_snapshots WHERE id = ?').run(id)
}
