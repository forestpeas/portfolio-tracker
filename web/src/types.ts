// 与后端 server/src/domain/types.ts 对应的前端类型
export type TransactionType = 'BUY' | 'SELL'

export interface Platform {
  id: number
  name: string
  note: string | null
  sortOrder: number
  createdAt: string
}

export interface Transaction {
  id: number
  platformId: number
  symbol: string
  type: TransactionType
  tradeDate: string
  quantity: number
  price: number
  fee: number
  note: string | null
  createdAt: string
  updatedAt: string
}

export interface PlatformHolding {
  platformId: number
  platformName: string
  quantity: number
  avgCost: number
  costBasis: number
  marketValue: number | null
  unrealizedPnl: number | null
  realizedPnl: number
}

export interface Holding {
  symbol: string
  name: string | null
  quantity: number
  avgCost: number
  costBasis: number
  price: number | null
  prevClose: number | null
  marketValue: number | null
  unrealizedPnl: number | null
  unrealizedPnlPct: number | null
  dayChange: number | null
  dayChangePct: number | null
  realizedPnl: number
  weight: number | null
  isManualPrice: boolean
  quoteStale: boolean
  quoteFetchedAt: string | null
  platforms: PlatformHolding[]
}

export interface PortfolioSummary {
  marketValue: number
  costBasis: number
  unrealizedPnl: number
  unrealizedPnlPct: number | null
  dayChange: number
  dayChangePct: number | null
  realizedPnl: number
  totalPnl: number
  holdingCount: number
  hasMissingPrice: boolean
}

export interface PlatformBreakdown {
  platformId: number
  platformName: string
  marketValue: number
  costBasis: number
  unrealizedPnl: number
  realizedPnl: number
  weight: number | null
  holdingCount: number
}

export interface PortfolioResponse {
  summary: PortfolioSummary
  holdings: Holding[]
  closedHoldings: Holding[]
  platforms: PlatformBreakdown[]
  quotesUpdatedAt: string | null
}

export interface SymbolSearchResult {
  symbol: string
  name: string | null
  exchange: string | null
  type: string | null
}
