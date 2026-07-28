/**
 * EQUITY_AWARD = 已归属并到账的股权激励；price 是归属日每股公允价值。
 * SPLIT = 拆股/合股；quantity 是换股比例（4:1 拆股为 4，1:10 合股为 0.1）。
 */
export type TransactionType = 'BUY' | 'SELL' | 'DIVIDEND' | 'EQUITY_AWARD' | 'SPLIT'

/** 买卖之外的现金变动。入金/利息为进账，出金/账户费用为出账。 */
export type CashFlowType = 'DEPOSIT' | 'WITHDRAW' | 'INTEREST' | 'FEE'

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
  /** 交易日期；DIVIDEND 时为除权日，EQUITY_AWARD 时为归属/到账日，SPLIT 时为生效日 */
  tradeDate: string // YYYY-MM-DD
  /** 股数；DIVIDEND 时为除权日持股数，EQUITY_AWARD 时为实际到账股数，SPLIT 时为比例 */
  quantity: number
  /** 每股成交价；DIVIDEND 时为每股股息，EQUITY_AWARD 时为归属日公允价值，SPLIT 固定为 0 */
  price: number
  /** 本笔费用合计；DIVIDEND 时为预扣税；EQUITY_AWARD 与 SPLIT 固定为 0 */
  fee: number
  note: string | null
  createdAt: string
  updatedAt: string
}

/** 一笔现金进出。金额恒为正，方向由 type 决定。 */
export interface CashFlow {
  id: number
  platformId: number
  type: CashFlowType
  /** 正数，方向看 type */
  amount: number
  date: string // YYYY-MM-DD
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
  /**
   * 累计现金分红（税后到手）。与买卖价差性质不同，单独一项，
   * 不计入 realizedPnl，也不冲减 costBasis。
   */
  dividendIncome: number
  /** 近 12 个月的分红，用于估算股息率 */
  dividendIncomeTtm: number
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
  dividendIncome: number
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
  /** 累计税后分红 */
  dividendIncome: number
  /** 近 12 个月分红 / 当前市值，缺市值或无分红时为 null */
  dividendYield: number | null
  /** 浮动 + 已实现 + 分红 */
  totalReturn: number | null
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
  /** 累计税后分红，含已清仓标的 */
  dividendIncome: number
  /** 浮动 + 已实现 + 分红 */
  totalPnl: number
  /** 现金余额，由入出金与买卖流水重放得出 */
  cashBalance: number
  /** 总资产 = 持仓市值 + 现金余额 */
  totalAssets: number
  /** 现金是否能从已录流水完整重建；false 时总资产不计入这段不可靠余额 */
  cashTracked: boolean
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
  dividendIncome: number
  /** 该平台的现金余额 */
  cashBalance: number
  /** 该平台总资产 = 市值 + 现金 */
  totalAssets: number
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
