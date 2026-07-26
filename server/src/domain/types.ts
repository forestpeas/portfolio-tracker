export type TransactionType = 'BUY' | 'SELL'

export interface Platform {
  id: number
  name: string
  note: string | null
  sortOrder: number
  createdAt: string
}

export interface Instrument {
  symbol: string
  name: string | null
  exchange: string | null
  currency: string
  updatedAt: string
}

export interface Transaction {
  id: number
  platformId: number
  symbol: string
  type: TransactionType
  tradeDate: string // YYYY-MM-DD
  quantity: number
  price: number
  fee: number
  note: string | null
  createdAt: string
  updatedAt: string
}

/** 某个标的在某个平台上的持仓（由流水派生，不落库） */
export interface Lot {
  symbol: string
  platformId: number
  quantity: number
  /** 加权平均成本（含买入费用），持仓为 0 时为 0 */
  avgCost: number
  /** 剩余持仓的总成本 = quantity * avgCost */
  costBasis: number
  /** 累计已实现盈亏（已扣除买卖两端费用） */
  realizedPnl: number
  /** 累计买入股数 / 卖出股数，用于展示 */
  totalBought: number
  totalSold: number
  transactionCount: number
  firstTradeDate: string | null
  lastTradeDate: string | null
}

export interface Quote {
  symbol: string
  /** 生效价格：手动价优先，否则为抓取价 */
  price: number | null
  prevClose: number | null
  marketTime: string | null
  fetchedAt: string | null
  source: string | null
  isManual: boolean
  manualSetAt: string | null
  /** 抓取失败、只能用旧缓存时为 true */
  stale: boolean
}

/** 单个标的在某平台上的持仓明细（面向展示） */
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

/** 跨平台合并后的标的持仓 */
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
  /** 市值占总市值比例，0~1 */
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
  /** 浮动 + 已实现 */
  totalPnl: number
  holdingCount: number
  /** 存在缺价标的时为 true，前端提示总额不完整 */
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
  /** 已清仓（当前持股为 0）但有已实现盈亏的标的 */
  closedHoldings: Holding[]
  platforms: PlatformBreakdown[]
  quotesUpdatedAt: string | null
}
