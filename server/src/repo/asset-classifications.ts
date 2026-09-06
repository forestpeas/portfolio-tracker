import { db, nowIso } from '../db/index.js'
import { INDUSTRIES, industryLabel, resolveClassification, type ClassificationCandidate, type ClassificationRecord } from '../domain/asset-classifications.js'
import type { AssetTheme, ClassificationPatch, ClassificationResponse } from '../domain/allocation-types.js'
import { listInstruments } from './instruments.js'
import { getLatestCryptoSnapshot } from './crypto-snapshots.js'
import { badRequest, conflict, notFound } from '../util/http-error.js'
import { parseOccSymbol } from '../domain/options.js'

export interface IndustryCache { symbol: string; sector: string | null; fetched_at: string | null; attempted_at: string }
export function industryCache(): Map<string, IndustryCache> {
  return new Map((db.prepare('SELECT * FROM asset_industry_cache').all() as IndustryCache[]).map((r) => [r.symbol, r]))
}
export function cacheIndustries(symbols: string[], sectors: ReadonlyMap<string, string | null> | null): void {
  const at = nowIso()
  db.transaction(() => {
    for (const symbol of symbols) {
      if (sectors) {
        const sector = sectors.get(symbol) ?? null
        if (sector) db.prepare(`INSERT INTO asset_themes (name, builtin) VALUES (?, 1)
          ON CONFLICT(name) DO UPDATE SET builtin = 1`).run(industryLabel(sector))
        db.prepare(`INSERT INTO asset_industry_cache (symbol, sector, fetched_at, attempted_at) VALUES (?, ?, ?, ?)
          ON CONFLICT(symbol) DO UPDATE SET sector = excluded.sector, fetched_at = excluded.fetched_at, attempted_at = excluded.attempted_at`)
          .run(symbol, sector, at, at)
      } else {
        db.prepare(`INSERT INTO asset_industry_cache (symbol, attempted_at) VALUES (?, ?)
          ON CONFLICT(symbol) DO UPDATE SET attempted_at = excluded.attempted_at`).run(symbol, at)
      }
    }
  })()
}
export function classificationCandidates(): ClassificationCandidate[] {
  const candidates = new Map<string, ClassificationCandidate>()
  for (const i of listInstruments()) {
    const symbol = i.assetClass === 'OPTION' ? i.underlyingSymbol : i.symbol
    if (!symbol) continue
    const assetId = `STOCK:${symbol}`
    if (!candidates.has(assetId) || i.assetClass === 'STOCK') {
      candidates.set(assetId, { assetId, kind: 'STOCK', symbol, name: i.assetClass === 'STOCK' ? i.name : null })
    }
  }
  // 股票录入或导入后可能尚未取得任何行情元数据，交易代码仍必须可以分类。
  for (const row of db.prepare('SELECT DISTINCT symbol FROM transactions').all() as { symbol: string }[]) {
    const symbol = parseOccSymbol(row.symbol)?.underlyingSymbol ?? row.symbol
    const assetId = `STOCK:${symbol}`
    if (!candidates.has(assetId)) candidates.set(assetId, { assetId, kind: 'STOCK', symbol, name: null })
  }
  for (const h of getLatestCryptoSnapshot()?.holdings ?? []) {
    const assetId = `CRYPTO:${h.symbol}`
    candidates.set(assetId, { assetId, kind: 'CRYPTO', symbol: h.symbol, name: null })
  }
  // 已保存的分类即使暂时清仓也保留，重新持有时继续生效。
  for (const row of db.prepare('SELECT asset_id FROM asset_classifications').all() as { asset_id: string }[]) {
    if (candidates.has(row.asset_id)) continue
    const [kind, symbol] = row.asset_id.split(':') as ['STOCK' | 'CRYPTO', string]
    candidates.set(row.asset_id, { assetId: row.asset_id, kind, symbol, name: null })
  }
  return [...candidates.values()].sort((a, b) => a.assetId.localeCompare(b.assetId))
}
export function listThemes(): AssetTheme[] {
  return (db.prepare('SELECT * FROM asset_themes ORDER BY builtin DESC, id').all() as { id: number; name: string; builtin: number }[])
    .map((t) => ({ ...t, builtin: t.builtin === 1 }))
}
export function readClassifications(): ClassificationResponse {
  const records = new Map((db.prepare('SELECT * FROM asset_classifications').all() as ClassificationRecord[]).map((r) => [r.asset_id, r]))
  const members = new Map<string, number[]>()
  for (const r of db.prepare('SELECT * FROM asset_theme_members').all() as { asset_id: string; theme_id: number }[]) {
    members.set(r.asset_id, [...members.get(r.asset_id) ?? [], r.theme_id])
  }
  const cache = industryCache()
  const themes = listThemes()
  const items = classificationCandidates().map((c) => resolveClassification(c, records.get(c.assetId), cache.get(c.symbol), themes, members.get(c.assetId) ?? []))
  const industries = new Map(Object.entries(INDUSTRIES))
  for (const c of items) if (c.industry) industries.set(c.industry, c.industryLabel)
  return { items, themes, industries: [...industries].map(([value, label]) => ({ value, label })) }
}
export function patchClassifications(patch: ClassificationPatch): ClassificationResponse {
  return db.transaction(() => {
    const data = readClassifications()
    const candidates = new Map(data.items.map((c) => [c.assetId, c]))
    const ids = [...new Set(patch.assetIds)]
    for (const id of ids) {
      const c = candidates.get(id)
      if (!c) throw notFound(`资产 ${id} 不存在`)
      if (patch.industry && c.kind !== 'STOCK') throw badRequest('行业仅适用于股票及期权标的')
      if (patch.stablecoin && c.kind !== 'CRYPTO') throw badRequest('稳定币归类仅适用于加密资产')
    }
    for (const id of patch.themes?.ids ?? []) if (!data.themes.some((t) => t.id === id)) throw notFound(`主题 ${id} 不存在`)
    for (const assetId of ids) {
      db.prepare('INSERT OR IGNORE INTO asset_classifications (asset_id) VALUES (?)').run(assetId)
      if (patch.industry) {
        if (patch.industry.mode === 'MANUAL' && patch.industry.value) {
          db.prepare('INSERT OR IGNORE INTO asset_themes (name) VALUES (?)').run(industryLabel(patch.industry.value))
        }
        db.prepare('UPDATE asset_classifications SET industry_mode = ?, industry = ? WHERE asset_id = ?')
          .run(patch.industry.mode, patch.industry.mode === 'MANUAL' ? patch.industry.value ?? null : null, assetId)
      }
      if (patch.stablecoin) db.prepare('UPDATE asset_classifications SET stablecoin_mode = ?, stablecoin = ? WHERE asset_id = ?')
        .run(patch.stablecoin.mode, patch.stablecoin.value ? 1 : 0, assetId)
      if (patch.themes) {
        const { mode, ids: requested = [] } = patch.themes
        const current = candidates.get(assetId)!.themes.map((t) => t.id)
        const next = mode === 'REPLACE' ? requested : mode === 'ADD' ? [...new Set([...current, ...requested])]
          : mode === 'REMOVE' ? current.filter((id) => !requested.includes(id)) : []
        db.prepare('UPDATE asset_classifications SET themes_mode = ? WHERE asset_id = ?').run(mode === 'AUTO' ? 'AUTO' : 'MANUAL', assetId)
        if (mode === 'AUTO') db.prepare("UPDATE asset_classifications SET industry_mode = 'AUTO', industry = NULL WHERE asset_id = ?").run(assetId)
        db.prepare('DELETE FROM asset_theme_members WHERE asset_id = ?').run(assetId)
        for (const id of next) db.prepare('INSERT INTO asset_theme_members (asset_id, theme_id) VALUES (?, ?)').run(assetId, id)
      }
    }
    return readClassifications()
  })()
}
export function saveTheme(name: string, id?: number): AssetTheme {
  const themes = listThemes()
  const existing = themes.find((t) => t.id === id)
  if (id !== undefined && !existing) throw notFound('主题不存在')
  if (existing?.builtin) throw conflict('内置主题的名称保留，可在资产分类中调整成员')
  if (themes.some((t) => t.id !== id && t.name.toLocaleLowerCase() === name.toLocaleLowerCase())) throw conflict('已有同名主题')
  if (id !== undefined) db.prepare('UPDATE asset_themes SET name = ? WHERE id = ?').run(name, id)
  else id = Number(db.prepare('INSERT INTO asset_themes (name) VALUES (?)').run(name).lastInsertRowid)
  return { id, name, builtin: false }
}
export function deleteTheme(id: number): void {
  const theme = listThemes().find((t) => t.id === id)
  if (!theme) throw notFound('主题不存在')
  if (theme.builtin) throw conflict('内置主题不能删除，可在资产分类中移除成员')
  db.prepare('DELETE FROM asset_themes WHERE id = ?').run(id)
}
