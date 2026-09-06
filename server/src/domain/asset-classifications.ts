import type { AssetClassification, AssetTheme, ClassificationKind, ClassificationMode } from './allocation-types.js'

export const INDUSTRIES: Record<string, string> = {
  Technology: '科技', Finance: '金融', Financials: '金融', Healthcare: '医疗健康',
  'Health Care': '医疗健康', Energy: '能源', Utilities: '公用事业',
  'Consumer Discretionary': '可选消费', 'Consumer Staples': '必需消费',
  'Consumer Cyclical': '周期消费', 'Consumer Defensive': '防御消费',
  Industrials: '工业', 'Basic Materials': '基础材料', Materials: '原材料',
  'Real Estate': '房地产', 'Communication Services': '通信服务', Telecommunications: '电信',
  'Consumer Services': '消费服务', 'Capital Goods': '资本品', Miscellaneous: '其他',
}
export const CRYPTO_THEME_NAME = '加密生态'
export const CASH_THEME_NAME = '现金仓位'
export const BLOCKCHAIN_STOCKS = new Set(['COIN', 'MSTR', 'CRCL', 'MARA', 'RIOT'])
export const CASH_EQUIVALENT_STOCKS = new Set(['SGOV'])
export const STABLECOINS = new Set(['USDT', 'USDC', 'DAI'])
export interface ClassificationRecord {
  asset_id: string
  industry_mode: ClassificationMode
  industry: string | null
  themes_mode: ClassificationMode
  stablecoin_mode: ClassificationMode
  stablecoin: number
}
export interface ClassificationCandidate { assetId: string; kind: ClassificationKind; symbol: string; name: string | null }
export function industryLabel(value: string | null): string { return value ? INDUSTRIES[value] ?? value : '未分类' }
export function resolveClassification(
  asset: ClassificationCandidate,
  record: ClassificationRecord | undefined,
  automatic: { sector: string | null; fetched_at: string | null } | undefined,
  themes: readonly AssetTheme[],
  assignedIds: readonly number[],
): AssetClassification {
  const automaticIndustry = asset.kind === 'STOCK' ? automatic?.sector ?? null : null
  const industry = asset.kind === 'CRYPTO' ? null
    : record?.industry_mode === 'MANUAL' ? record.industry : automaticIndustry
  const automaticTheme = asset.kind === 'CRYPTO' ? CRYPTO_THEME_NAME
    : record?.industry_mode === 'MANUAL' ? industry ? industryLabel(industry) : null
    : CASH_EQUIVALENT_STOCKS.has(asset.symbol) ? CASH_THEME_NAME
    : BLOCKCHAIN_STOCKS.has(asset.symbol) ? CRYPTO_THEME_NAME
    : industry ? industryLabel(industry) : null
  const automaticThemes = themes.filter((t) => t.name.toLocaleLowerCase() === automaticTheme?.toLocaleLowerCase())
  return {
    ...asset, industry, industryLabel: asset.kind === 'CRYPTO' ? '加密资产' : industryLabel(industry),
    automaticIndustry, industryMode: record?.industry_mode ?? 'AUTO',
    industryUpdatedAt: automatic?.fetched_at ?? null,
    themes: record?.themes_mode === 'MANUAL' ? themes.filter((t) => assignedIds.includes(t.id)) : automaticThemes,
    themesMode: record?.themes_mode ?? 'AUTO',
    stablecoin: asset.kind === 'CRYPTO' && (record?.stablecoin_mode === 'MANUAL' ? record.stablecoin === 1 : STABLECOINS.has(asset.symbol)),
    stablecoinMode: record?.stablecoin_mode ?? 'AUTO',
  }
}
