/**
 * EQUITY_AWARD = 已归属并到账的股权激励；price 是归属日每股公允价值。
 * SPLIT = 拆股/合股；quantity 是换股比例（4:1 拆股为 4，1:10 合股为 0.1）。
 * BUY_TO_OPEN / SELL_TO_CLOSE = 期权多头的开仓与平仓。
 * SELL_TO_OPEN / BUY_TO_CLOSE = 期权空头的开仓与回补。
 * EXPIRE / EXERCISE / ASSIGN = 期权终结事件；quantity 是终结张数，price 与 fee 为 0。
 */
export type TransactionType =
  | 'BUY'
  | 'SELL'
  | 'DIVIDEND'
  | 'EQUITY_AWARD'
  | 'SPLIT'
  | 'EXPIRE'
  | 'EXERCISE'
  | 'BUY_TO_OPEN'
  | 'SELL_TO_CLOSE'
  | 'SELL_TO_OPEN'
  | 'BUY_TO_CLOSE'
  | 'ASSIGN'

export type AssetClass = 'STOCK' | 'OPTION'

export type OptionRight = 'CALL' | 'PUT'

export type OptionPosition = 'LONG' | 'SHORT'

export type HoldingOptionPosition = OptionPosition | 'MIXED'

export type OptionCoverageStatus = 'COVERED' | 'CASH_SECURED' | 'NAKED_OR_MARGIN'

/** 买卖之外的现金变动。入金/利息为进账，出金/账户费用为出账。 */
export type CashFlowType = 'DEPOSIT' | 'WITHDRAW' | 'INTEREST' | 'FEE'

export type AccountType = 'CASH' | 'MARGIN'

export interface Platform {
  id: number
  name: string
  note: string | null
  /** CASH 账户不允许无来源的负现金；MARGIN 账户把负现金作为融资负债。 */
  accountType: AccountType
  sortOrder: number
  createdAt: string
}

export type SecurityType = 'STOCK' | 'ETF'

export interface Instrument {
  securityType: SecurityType | null
  symbol: string
  name: string | null
  exchange: string | null
  currency: string
  assetClass: AssetClass
  /** 一单位成交数量对应的基础份额；股票为 1，标准美股期权为 100。 */
  multiplier: number
  underlyingSymbol: string | null
  expiry: string | null
  strike: number | null
  optionRight: OptionRight | null
  updatedAt: string
}

export interface Transaction {
  id: number
  platformId: number
  symbol: string
  assetClass: AssetClass
  multiplier: number
  underlyingSymbol: string | null
  expiry: string | null
  strike: number | null
  optionRight: OptionRight | null
  type: TransactionType
  /** 交易日期；分红为除权日，股权激励为归属日，拆合股为生效日，期权终结为事件日 */
  tradeDate: string // YYYY-MM-DD
  /** 股票为股数，期权为张数；分红为除权日持股数，拆合股为换股比例 */
  quantity: number
  /** 股票为每股成交价，期权为每股权利金；拆合股和期权终结事件固定为 0 */
  price: number
  /** 本笔费用合计；分红为预扣税；股权激励、拆合股和期权终结事件固定为 0 */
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
  assetClass: AssetClass
  multiplier: number
  underlyingSymbol: string | null
  expiry: string | null
  strike: number | null
  optionRight: OptionRight | null
  quantity: number
  /** 期权多头/空头方向；股票和已平仓期权为 null。 */
  optionPosition: OptionPosition | null
  /** 加权平均开仓价（已按开仓费用调整），持仓为 0 时为 0。 */
  avgCost: number
  /**
   * 剩余持仓的开仓价值。多头为正的成本，空头为负的净收权利金，
   * 因而始终满足 costBasis = quantity * avgCost * multiplier。
   */
  costBasis: number
  /** 空头未平仓部分在开仓时实际收到的净权利金；多头和已平仓期权为 0。 */
  openingPremium: number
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
  assetClass: AssetClass
  multiplier: number
  underlyingSymbol: string | null
  expiry: string | null
  strike: number | null
  optionRight: OptionRight | null
  quantity: number
  optionPosition: OptionPosition | null
  avgCost: number
  costBasis: number
  openingPremium: number
  marketValue: number | null
  unrealizedPnl: number | null
  realizedPnl: number
  dividendIncome: number
  coverageStatus: OptionCoverageStatus | null
  /** 当前被同平台正股或现金覆盖的空头张数。 */
  coveredQuantity: number
  uncoveredQuantity: number
  /** Covered Call 需要占用的同平台正股数量。 */
  underlyingSharesRequired: number
  /** Cash-Secured Put 需要预留的潜在行权现金。 */
  cashCollateralRequired: number
}

/** 跨平台合并后的标的持仓 */
export interface Holding {
  symbol: string
  name: string | null
  assetClass: AssetClass
  multiplier: number
  underlyingSymbol: string | null
  expiry: string | null
  strike: number | null
  optionRight: OptionRight | null
  quantity: number
  optionPosition: HoldingOptionPosition | null
  avgCost: number
  costBasis: number
  openingPremium: number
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
  /** 市值绝对值 / 总资产。总资产含已确认现金，非正时占比为空。 */
  weight: number | null
  isManualPrice: boolean
  manualSetAt: string | null
  quoteStale: boolean
  quoteFetchedAt: string | null
  coverageStatus: OptionCoverageStatus | null
  coveredQuantity: number
  uncoveredQuantity: number
  underlyingSharesRequired: number
  cashCollateralRequired: number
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
  /** 现金余额，由入出金与买卖流水重放得出；只含现金可信的平台 */
  cashBalance: number
  /** 总资产 = 持仓市值 + 现金余额 */
  totalAssets: number
  /** 全部平台的现金都能从已录流水完整重建 */
  cashTracked: boolean
  /**
   * 部分平台的现金可信、部分不可信。此时 cashBalance 只含可信的那些平台，
   * 总资产是一个有下限含义的部分值：缺的是别的平台还没录的现金。
   * 与 cashTracked 互斥，两者都为 false 表示没有任何一个平台的现金可信。
   */
  cashPartial: boolean
  holdingCount: number
  /** 存在缺价标的时为 true，前端提示总额不完整 */
  hasMissingPrice: boolean
}

export type SnapshotValuationIssueReason =
  | 'PRICE_NOT_FOUND'
  | 'OPTION_HISTORY_UNAVAILABLE'
  | 'SPLIT_COVERAGE_UNVERIFIED'
  | 'SPLIT_CONFLICT'
  | 'STALE_PRICE_EXCEEDED'
  | 'PENDING_RETRY'

export interface SnapshotValuationIssueRange {
  symbol: string
  assetClass: AssetClass
  reason: SnapshotValuationIssueReason
  from: string
  to: string
  detail: string
  action: string
  retryable: boolean
}

export interface PlatformBreakdown {
  platformId: number
  platformName: string
  marketValue: number
  costBasis: number
  unrealizedPnl: number
  realizedPnl: number
  dividendIncome: number
  /** 该平台的现金余额；cashTracked 为 false 时这个数是未知而不是 0 */
  cashBalance: number
  /**
   * 该平台的现金能否从已录流水完整重建。
   * false 表示它还缺入金或期初余额记录，cashBalance 与 totalAssets 都不含它的现金。
   */
  cashTracked: boolean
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
