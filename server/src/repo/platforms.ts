import { db, nowIso } from '../db/index.js'
import type { Platform } from '../domain/types.js'
import { conflict, notFound } from '../util/http-error.js'

interface PlatformRow {
  id: number
  name: string
  note: string | null
  sort_order: number
  created_at: string
}

const toPlatform = (r: PlatformRow): Platform => ({
  id: r.id,
  name: r.name,
  note: r.note,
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

export function createPlatform(input: { name: string; note: string | null }): Platform {
  const existing = db.prepare('SELECT id FROM platforms WHERE name = ?').get(input.name)
  if (existing) throw conflict(`平台「${input.name}」已存在`)

  const maxOrder = db.prepare('SELECT COALESCE(MAX(sort_order), 0) AS m FROM platforms').get() as {
    m: number
  }
  const info = db
    .prepare(
      'INSERT INTO platforms (name, note, sort_order, created_at) VALUES (@name, @note, @sortOrder, @createdAt)',
    )
    .run({
      name: input.name,
      note: input.note,
      sortOrder: maxOrder.m + 1,
      createdAt: nowIso(),
    })
  return requirePlatform(Number(info.lastInsertRowid))
}

export function updatePlatform(
  id: number,
  patch: { name?: string; note?: string | null; sortOrder?: number },
): Platform {
  const current = requirePlatform(id)
  if (patch.name && patch.name !== current.name) {
    const dup = db.prepare('SELECT id FROM platforms WHERE name = ? AND id <> ?').get(patch.name, id)
    if (dup) throw conflict(`平台「${patch.name}」已存在`)
  }
  db.prepare('UPDATE platforms SET name = @name, note = @note, sort_order = @sortOrder WHERE id = @id').run({
    id,
    name: patch.name ?? current.name,
    note: patch.note === undefined ? current.note : patch.note,
    sortOrder: patch.sortOrder ?? current.sortOrder,
  })
  return requirePlatform(id)
}

export function deletePlatform(id: number): void {
  requirePlatform(id)
  const { c } = db
    .prepare('SELECT COUNT(*) AS c FROM transactions WHERE platform_id = ?')
    .get(id) as { c: number }
  if (c > 0) {
    throw conflict(`该平台下还有 ${c} 笔交易记录，请先删除或转移这些记录`, { transactionCount: c })
  }
  db.prepare('DELETE FROM platforms WHERE id = ?').run(id)
}
