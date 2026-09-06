export type ClassificationKind = 'STOCK' | 'CRYPTO'
export type ClassificationMode = 'AUTO' | 'MANUAL'
export interface AssetTheme { id: number; name: string; builtin: boolean }
export interface AssetClassification {
  assetId: string
  kind: ClassificationKind
  symbol: string
  name: string | null
  industry: string | null
  industryLabel: string
  automaticIndustry: string | null
  industryMode: ClassificationMode
  industryUpdatedAt: string | null
  themes: AssetTheme[]
  themesMode: ClassificationMode
  stablecoin: boolean
  stablecoinMode: ClassificationMode
}
export interface ClassificationResponse {
  items: AssetClassification[]
  themes: AssetTheme[]
  industries: { value: string; label: string }[]
}
export interface ClassificationPatch {
  assetIds: string[]
  industry?: { mode: ClassificationMode; value?: string | null }
  themes?: { mode: 'AUTO' | 'REPLACE' | 'ADD' | 'REMOVE'; ids?: number[] }
  stablecoin?: { mode: ClassificationMode; value?: boolean }
}
export type AllocationKind = 'STOCK' | 'CRYPTO' | 'STABLECOIN' | 'LONG_OPTION' | 'SHORT_OPTION' | 'CASH' | 'MARGIN'
export type AllocationDimension = 'assetType' | 'theme'
export interface AllocationPart {
  platformId: string
  platformName: string
  uncoveredQuantity: number
  quantity: number | null
  value: number | null
  weight: number | null
}
export interface AllocationAsset {
  id: string
  classificationId: string | null
  symbol: string
  name: string | null
  kind: AllocationKind
  side: 'ASSET' | 'LIABILITY'
  value: number | null
  weight: number | null
  industry: string
  industryLabel: string
  themes: AssetTheme[]
  parts: AllocationPart[]
  isManualPrice: boolean
  quoteStale: boolean
  priceUpdatedAt: string | null
  uncoveredQuantity: number
}
export interface AllocationGroup {
  id: string
  label: string
  assets: number
  liabilities: number
  weight: number | null
  count: number
  missingCount: number
  assetCount: number
  liabilityCount: number
  missingAssetCount: number
  missingLiabilityCount: number
  assetIds: string[]
}
export interface AllocationIssue {
  code: 'MISSING_PRICE' | 'UNKNOWN_CASH' | 'SOURCE_FAILED' | 'NO_CRYPTO_SNAPSHOT' | 'CLASSIFICATION_FAILED'
  message: string
  href: string
  affectsValuation: boolean
}
export interface AllocationResponse {
  summary: {
    positiveAssets: number
    liabilities: number
    netAssets: number
    stockPnl: number | null
    cryptoPnl: number | null
    totalPnl: number | null
    complete: boolean
    largestHolding: { id: string; symbol: string; value: number; weight: number | null } | null
    topFiveWeight: number | null
    cashWeight: number | null
    stablecoinWeight: number | null
  }
  assets: AllocationAsset[]
  distributions: Record<AllocationDimension, AllocationGroup[]>
  issues: AllocationIssue[]
  sources: { stocksUpdatedAt: string | null; cryptoUpdatedAt: string | null; cryptoSnapshotDate: string | null }
}
