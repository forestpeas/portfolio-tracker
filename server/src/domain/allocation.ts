import type { PortfolioResponse } from './types.js'
import type { CryptoOverview } from './crypto.js'
import type { AllocationAsset, AllocationGroup, AllocationIssue, AllocationKind, AllocationResponse, AssetClassification } from './allocation-types.js'
import { CASH_EQUIVALENT_STOCKS, CASH_THEME_NAME } from './asset-classifications.js'
import { QTY_EPSILON, roundMoney, safeDiv } from '../util/num.js'

export const ALLOCATION_LABELS: Record<AllocationKind, string> = {
  STOCK: '股票', CRYPTO: '加密资产（非稳定币）', STABLECOIN: '稳定币', LONG_OPTION: '买入期权',
  SHORT_OPTION: '期权回补负债', CASH: '现金仓位', MARGIN: '融资欠款',
}
export interface AllocationInput {
  portfolio: PortfolioResponse | null
  crypto: CryptoOverview | null
  classifications: readonly AssetClassification[]
  issues?: AllocationIssue[]
}
/** 保留每个平台的资产或负债方向，随后才按资产合并。 */
export function buildAllocation(input: AllocationInput): AllocationResponse {
  const { portfolio, crypto } = input
  const classification = new Map(input.classifications.map((c) => [c.assetId, c]))
  const assets: AllocationAsset[] = []
  const issues = [...input.issues ?? []]
  const base = (id: string, symbol: string, name: string | null, kind: AllocationKind, classificationId: string | null): AllocationAsset => {
    const c = classificationId ? classification.get(classificationId) : undefined
    const isCash = kind === 'CASH' || kind === 'MARGIN'
    const isCrypto = kind === 'CRYPTO' || kind === 'STABLECOIN'
    return {
      id, symbol, name, kind, classificationId, side: kind === 'SHORT_OPTION' || kind === 'MARGIN' ? 'LIABILITY' : 'ASSET',
      value: null, weight: null, industry: isCash ? 'cash' : isCrypto ? 'crypto' : c?.industry ? `sector:${c.industry}` : 'unclassified',
      industryLabel: isCash ? '现金' : isCrypto ? '加密资产' : c?.industryLabel ?? '未分类',
      themes: c?.themes ?? [], parts: [], isManualPrice: false, quoteStale: false, priceUpdatedAt: null, uncoveredQuantity: 0,
    }
  }
  for (const h of portfolio?.holdings ?? []) {
    const open = h.platforms.filter((p) => Math.abs(p.quantity) > QTY_EPSILON)
    for (const side of h.assetClass === 'OPTION' ? ['LONG', 'SHORT'] as const : ['LONG'] as const) {
      const parts = open.filter((p) => side === 'SHORT' ? p.quantity < 0 : p.quantity > 0)
      if (!parts.length) continue
      const kind = h.assetClass === 'STOCK' ? CASH_EQUIVALENT_STOCKS.has(h.symbol) ? 'CASH' : 'STOCK'
        : side === 'SHORT' ? 'SHORT_OPTION' : 'LONG_OPTION'
      const cId = `STOCK:${h.underlyingSymbol ?? h.symbol}`
      const row = base(`${h.assetClass}:${h.symbol}${h.assetClass === 'OPTION' ? `:${side}` : ''}`, h.symbol, h.name, kind, cId)
      row.parts = parts.map((p) => ({ platformId: `platform:${p.platformId}`, platformName: p.platformName, quantity: Math.abs(p.quantity), value: p.marketValue === null ? null : Math.abs(p.marketValue), weight: null, uncoveredQuantity: p.uncoveredQuantity }))
      row.value = row.parts.some((p) => p.value === null) ? null : roundMoney(row.parts.reduce((sum, p) => sum + p.value!, 0))
      row.isManualPrice = h.isManualPrice
      row.quoteStale = h.quoteStale
      row.priceUpdatedAt = h.manualSetAt ?? h.quoteFetchedAt
      row.uncoveredQuantity = parts.reduce((sum, p) => sum + p.uncoveredQuantity, 0)
      assets.push(row)
    }
  }
  for (const p of portfolio?.platforms ?? []) {
    if (!p.cashTracked) {
      issues.push({ code: 'UNKNOWN_CASH', message: `${p.platformName}：现金未知，尚未计入，请补齐资金记录。`, href: '/funds', affectsValuation: true })
      continue
    }
    if (p.cashBalance === 0) continue
    const row = base(`CASH:${p.platformId}`, 'USD', p.platformName, p.cashBalance < 0 ? 'MARGIN' : 'CASH', null)
    row.value = Math.abs(p.cashBalance)
    row.parts = [{ platformId: `platform:${p.platformId}`, platformName: p.platformName, quantity: null, value: row.value, weight: null, uncoveredQuantity: 0 }]
    assets.push(row)
  }
  for (const h of crypto?.holdings ?? []) {
    if (h.quantity <= QTY_EPSILON) continue
    const id = `CRYPTO:${h.symbol}`
    const row = base(id, h.symbol, h.name, classification.get(id)?.stablecoin ? 'STABLECOIN' : 'CRYPTO', id)
    row.value = h.value
    row.parts = [{ platformId: 'crypto:unknown', platformName: '加密资产 · 未记录平台', quantity: h.quantity, value: h.value, weight: null, uncoveredQuantity: 0 }]
    row.isManualPrice = h.isManualPrice
    row.quoteStale = h.quoteStale
    row.priceUpdatedAt = h.manualSetAt ?? h.quoteFetchedAt
    assets.push(row)
  }
  if (crypto && crypto.snapshotDate === null) issues.push({
    code: 'NO_CRYPTO_SNAPSHOT',
    message: crypto.deposit > 0 || crypto.withdraw > 0 ? '已有加密出入金，但未录入持仓快照，加密资产尚未统计。' : '加密持仓未录入；统计范围仅含当前已记录的资产。',
    href: '/crypto', affectsValuation: crypto.deposit > 0 || crypto.withdraw > 0,
  })
  for (const row of assets) if (row.value === null) issues.push({
    code: 'MISSING_PRICE', message: `${row.symbol}：${row.side === 'LIABILITY' ? '回补负债' : '资产'}缺少价格，尚未计入。`,
    href: row.id.startsWith('CRYPTO:') ? '/crypto' : '/dashboard', affectsValuation: true,
  })
  const sum = (side: 'ASSET' | 'LIABILITY') => roundMoney(assets.filter((a) => a.side === side).reduce((s, a) => s + (a.value ?? 0), 0))
  const positiveAssets = sum('ASSET')
  const liabilities = sum('LIABILITY')
  for (const a of assets) {
    a.weight = a.side === 'ASSET' && a.value !== null ? safeDiv(a.value, positiveAssets) : null
    for (const p of a.parts) p.weight = a.side === 'ASSET' && p.value !== null ? safeDiv(p.value, positiveAssets) : null
  }
  assets.sort((a, b) => (b.value ?? -1) - (a.value ?? -1) || a.id.localeCompare(b.id))
  const groups = (keys: (a: AllocationAsset) => { id: string; label: string; value: number | null }[]): AllocationGroup[] => {
    const result = new Map<string, AllocationGroup>()
    for (const a of assets) for (const key of keys(a)) {
      const g = result.get(key.id) ?? {
        id: key.id, label: key.label, assets: 0, liabilities: 0, weight: null, count: 0, missingCount: 0,
        assetCount: 0, liabilityCount: 0, missingAssetCount: 0, missingLiabilityCount: 0, assetIds: [],
      }
      if (!g.assetIds.includes(a.id)) {
        g.assetIds.push(a.id)
        g.count++
        if (a.side === 'ASSET') g.assetCount++
        else g.liabilityCount++
        if (key.value === null) {
          g.missingCount++
          if (a.side === 'ASSET') g.missingAssetCount++
          else g.missingLiabilityCount++
        }
      }
      if (a.side === 'ASSET') g.assets += key.value ?? 0
      else g.liabilities += key.value ?? 0
      result.set(g.id, g)
    }
    return [...result.values()].map((g) => ({
      ...g, assets: roundMoney(g.assets), liabilities: roundMoney(g.liabilities),
      weight: g.assetCount > 0 && g.assetCount === g.missingAssetCount ? null : safeDiv(g.assets, positiveAssets),
    }))
      .sort((a, b) => b.assets - a.assets || b.liabilities - a.liabilities || a.id.localeCompare(b.id))
  }
  const positions = assets.filter((a) => a.side === 'ASSET' && a.kind !== 'CASH' && a.value !== null)
  const largest = positions[0]
  // 复用两本账的累计盈亏；缺价或收益未知时，不把部分金额当成合计。
  const stockPnl = portfolio && !portfolio.summary.hasMissingPrice ? portfolio.summary.totalPnl : null
  const cryptoPnl = crypto?.complete ? crypto.netGain : null
  const totalPnl = stockPnl !== null && cryptoPnl !== null ? roundMoney(stockPnl + cryptoPnl) : null
  return {
    summary: {
      positiveAssets, liabilities, netAssets: roundMoney(positiveAssets - liabilities), complete: !issues.some((i) => i.affectsValuation),
      stockPnl, cryptoPnl, totalPnl,
      largestHolding: largest ? { id: largest.id, symbol: largest.symbol, value: largest.value!, weight: largest.weight } : null,
      topFiveWeight: safeDiv(positions.slice(0, 5).reduce((s, a) => s + a.value!, 0), positiveAssets),
      cashWeight: safeDiv(assets.filter((a) => a.kind === 'CASH').reduce((s, a) => s + (a.value ?? 0), 0), positiveAssets),
      stablecoinWeight: safeDiv(assets.filter((a) => a.kind === 'STABLECOIN').reduce((s, a) => s + (a.value ?? 0), 0), positiveAssets),
    }, assets,
    distributions: {
      assetType: groups((a) => [{ id: a.kind, label: ALLOCATION_LABELS[a.kind], value: a.value }]),
      theme: groups((a) => a.themes.length
        ? a.themes.map((t) => ({ id: t.name === CASH_THEME_NAME ? 'cash' : String(t.id), label: t.name, value: a.value }))
        : [{ id: !a.classificationId && (a.kind === 'CASH' || a.kind === 'MARGIN') ? 'cash' : 'unclassified',
          label: !a.classificationId && (a.kind === 'CASH' || a.kind === 'MARGIN') ? CASH_THEME_NAME : '未分类', value: a.value }]),
    }, issues,
    sources: { stocksUpdatedAt: portfolio?.quotesUpdatedAt ?? null, cryptoUpdatedAt: crypto?.quotesUpdatedAt ?? null, cryptoSnapshotDate: crypto?.snapshotDate ?? null },
  }
}
