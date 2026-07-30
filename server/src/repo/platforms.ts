import { db, nowIso } from '../db/index.js'
import type { AccountType, Platform } from '../domain/types.js'
import { conflict, notFound } from '../util/http-error.js'

interface PlatformRow {
  id: number
  name: string
  note: string | null
  account_type: AccountType
  sort_order: number
  created_at: string
}

const toPlatform = (r: PlatformRow): Platform => ({
  id: r.id,
  name: r.name,
  note: r.note,
  accountType: r.account_type,
  sortOrder: r.sort_order,
  createdAt: r.created_at,
})

export function listPlatforms(): Platform[] {
  const rows = db
    .prepare('SELECT * FROM platforms ORDER BY sort_order ASC, id ASC')
    .all() as PlatformRow[]
  return rows.map(toPlatform)
}

export function getPlatform(id: number): Platform | null {
  const row = db.prepare('SELECT * FROM platforms WHERE id = ?').get(id) as PlatformRow | undefined
  return row ? toPlatform(row) : null
}

export function requirePlatform(id: number): Platform {
  const p = getPlatform(id)
  if (!p) throw notFound(`平台 #${id} 不存在`)
  return p
}

export function createPlatform(input: {
  name: string
  note: string | null
  accountType?: AccountType
}): Platform {
  const existing = db.prepare('SELECT id FROM platforms WHERE name = ?').get(input.name)
  if (existing) throw conflict(`平台「${input.name}」已存在`)

  const maxOrder = db.prepare('SELECT COALESCE(MAX(sort_order), 0) AS m FROM platforms').get() as {
    m: number
  }
  const info = db
    .prepare(
      `INSERT INTO platforms (name, note, account_type, sort_order, created_at)
       VALUES (@name, @note, @accountType, @sortOrder, @createdAt)`,
    )
    .run({
      name: input.name,
      note: input.note,
      accountType: input.accountType ?? 'CASH',
      sortOrder: maxOrder.m + 1,
      createdAt: nowIso(),
    })
  return requirePlatform(Number(info.lastInsertRowid))
}

export function updatePlatform(
  id: number,
  patch: {
    name?: string
    note?: string | null
    accountType?: AccountType
    sortOrder?: number
  },
): Platform {
  const current = requirePlatform(id)
  if (patch.name && patch.name !== current.name) {
    const dup = db.prepare('SELECT id FROM platforms WHERE name = ? AND id <> ?').get(patch.name, id)
    if (dup) throw conflict(`平台「${patch.name}」已存在`)
  }
  db.prepare(
    `UPDATE platforms SET
       name = @name,
       note = @note,
       account_type = @accountType,
       sort_order = @sortOrder
     WHERE id = @id`,
  ).run({
    id,
    name: patch.name ?? current.name,
    note: patch.note === undefined ? current.note : patch.note,
    accountType: patch.accountType ?? current.accountType,
    sortOrder: patch.sortOrder ?? current.sortOrder,
  })
  return requirePlatform(id)
}

/**
 * 删除平台。名下还有任何记录都不让删——交易和资金记录都带外键指向平台，
 * 硬删会留下悬空引用，而这两类记录的历史都是不可再生的。
 */
export function deletePlatform(id: number): void {
  requirePlatform(id)
  const { c } = db
    .prepare('SELECT COUNT(*) AS c FROM transactions WHERE platform_id = ?')
    .get(id) as { c: number }
  const { f } = db
    .prepare('SELECT COUNT(*) AS f FROM cash_flows WHERE platform_id = ?')
    .get(id) as { f: number }
  if (c > 0 || f > 0) {
    const parts: string[] = []
    if (c > 0) parts.push(`${c} 笔交易记录`)
    if (f > 0) parts.push(`${f} 笔资金记录`)
    throw conflict(`该平台下还有${parts.join('和')}，请先删除或转移这些记录`, {
      transactionCount: c,
      cashFlowCount: f,
    })
  }
  db.prepare('DELETE FROM platforms WHERE id = ?').run(id)
}
