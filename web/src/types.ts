// 与后端 server/src/domain/types.ts 对应的前端类型
export type TransactionType = 'BUY' | 'SELL' | 'DIVIDEND'

/** 买卖之外的现金变动 */
export type CashFlowType = 'DEPOSIT' | 'WITHDRAW' | 'INTEREST' | 'FEE'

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
  /** DIVIDEND 时为除权日 */
  tradeDate: string
  /** DIVIDEND 时为除权日持股数 */
  quantity: number
  /** DIVIDEND 时为每股股息（含税） */
  price: number
  /** DIVIDEND 时为预扣税 */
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
  dividendIncome: number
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
  dividendIncome: number
  dividendYield: number | null
  totalReturn: number | null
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
  dividendIncome: number
  totalPnl: number
  /** 现金余额，由入出金与买卖流水重放得出 */
  cashBalance: number
  /** 总资产 = 持仓市值 + 现金余额 */
  totalAssets: number
  /** 是否录过现金流水。没录过时现金只是买卖净额 */
  cashTracked: boolean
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
  dividendIncome: number
  cashBalance: number
  totalAssets: number
  weight: number | null
  holdingCount: number
}

export interface CashFlow {
  id: number
  platformId: number
  type: CashFlowType
  /** 正数，方向由 type 决定 */
  amount: number
  date: string
  note: string | null
  createdAt: string
  updatedAt: string
}

/** XIRR 算不出来时的原因 */
export type XirrUnavailable = 'NO_FLOWS' | 'NO_TIME_SPAN' | 'NO_SOLUTION'

export interface ReturnsResult {
  /** 年化资金回报率，0.2 表示 20% */
  xirr: number | null
  xirrUnavailable: XirrUnavailable | null
  /** 简单收益率 =（期末总资产 − 净入金）/ 净入金 */
  simpleReturn: number | null
  netContribution: number
  endingValue: number
  netGain: number
  flowCount: number
  firstFlowDate: string | null
  asOf: string
  /** TWR 需要每日净值序列，尚未实现（ROADMAP #6） */
  twr: null
}

export interface CashLedgerView {
  balance: number
  deposit: number
  withdraw: number
  interest: number
  fee: number
  buyCost: number
  sellProceeds: number
  dividend: number
  netContribution: number
  /** 是否录过现金流水 */
  tracked: boolean
}

export interface FundsOverview {
  ledger: CashLedgerView
  returns: ReturnsResult
  marketValue: number
  totalAssets: number
  hasMissingPrice: boolean
  platforms: {
    platformId: number
    platformName: string
    marketValue: number
    cashBalance: number
    totalAssets: number
  }[]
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
