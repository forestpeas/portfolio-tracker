// 与后端 server/src/domain/types.ts 对应的前端类型
/**
 * EQUITY_AWARD = 已归属并到账的股权激励；price 是归属日每股公允价值
 * SPLIT = 拆股 / 合股；quantity 是换股比例，price 与 fee 恒为 0
 */
export type TransactionType = 'BUY' | 'SELL' | 'DIVIDEND' | 'EQUITY_AWARD' | 'SPLIT'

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
  /** DIVIDEND 时为除权日，EQUITY_AWARD 时为归属/到账日，SPLIT 时为生效日 */
  tradeDate: string
  /** DIVIDEND 时为除权日持股数，EQUITY_AWARD 时为实际到账股数，SPLIT 时为换股比例 */
  quantity: number
  /** DIVIDEND 时为每股股息（含税），EQUITY_AWARD 时为归属日每股公允价值；SPLIT 恒为 0 */
  price: number
  /** DIVIDEND 时为预扣税；EQUITY_AWARD 与 SPLIT 固定为 0 */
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
  /** 现金是否能从已录流水完整重建；false 时总资产不计入这段不可靠余额 */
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
export type XirrUnavailable =
  | 'NO_FLOWS'
  | 'NO_TIME_SPAN'
  | 'INCOMPLETE_ASSETS'
  | 'NO_SOLUTION'

export interface ReturnsResult {
  /** 年化资金回报率，0.2 表示 20% */
  xirr: number | null
  xirrUnavailable: XirrUnavailable | null
  /** 简单收益率 =（期末总资产 − 总投入）/ 总投入 */
  simpleReturn: number | null
  /** 现金净入金 = 入金 − 出金。不含股权激励，语义与资金流水一致 */
  netContribution: number
  /** 股权激励投入 = 到账股数 × 归属日每股公允价值 */
  equityAwardContribution: number
  /** 总投入 = 现金净入金 + 股权激励投入，收益率的分母 */
  totalContribution: number
  endingValue: number
  netGain: number | null
  flowCount: number
  /** 第一笔现金投入或股权激励归属日期 */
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
  /** 现金是否能从已录流水完整重建；false 表示仍有支出缺少资金来源 */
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
