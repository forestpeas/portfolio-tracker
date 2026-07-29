// 与后端 server/src/domain/types.ts 对应的前端类型
/**
 * EQUITY_AWARD = 已归属并到账的股权激励；price 是归属日每股公允价值
 * SPLIT = 拆股 / 合股；quantity 是换股比例，price 与 fee 恒为 0
 * BUY_TO_OPEN / SELL_TO_CLOSE = 期权多头的开仓与平仓
 * SELL_TO_OPEN / BUY_TO_CLOSE = 期权空头的开仓与回补
 * EXPIRE / EXERCISE / ASSIGN = 期权到期作废 / 行权 / 被指派；
 * quantity 是终结张数，price 与 fee 恒为 0
 *
 * BUY / SELL 只属于股票。期权必须用上面四个显式方向：同一个 BUY 既可能是
 * 建立多头也可能是回补空头，两者的成本、现金和盈亏算法完全相反。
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

/** 单个平台上的期权持仓方向；持仓为 0 或股票时为 null */
export type OptionPosition = 'LONG' | 'SHORT'

/**
 * 跨平台合并后的方向。同一张合约在一个平台多头、另一个平台空头时为 MIXED——
 * 这时净张数可能正好是 0，但两边都还没了结，不能当成已清仓。
 */
export type HoldingOptionPosition = OptionPosition | 'MIXED'

/**
 * 空头的覆盖状态。
 *
 * COVERED = 同平台持有足够正股的 Covered Call；
 * CASH_SECURED = 同平台有足够可靠现金覆盖潜在行权金额的 Cash-Secured Put；
 * NAKED_OR_MARGIN = 覆盖不足，靠保证金裸卖。系统不估算券商保证金数值，
 * 只标识这个事实。
 */
export type OptionCoverageStatus = 'COVERED' | 'CASH_SECURED' | 'NAKED_OR_MARGIN'

/**
 * 期权合约的展示字段，由后端从 OCC 代码拆解后一并返回。
 *
 * 股票行的这几个字段全是 null（multiplier 为 1），所以判断一行是不是期权
 * 只看 assetClass，不要靠 expiry 之类是否有值——将来若有别的资产类别
 * 复用这些字段，那种写法会静默地把它当成期权。
 */
export interface OptionFields {
  assetClass: AssetClass
  /** 一单位成交数量对应的基础份额；股票为 1，标准美股期权为 100 */
  multiplier: number
  underlyingSymbol: string | null
  expiry: string | null
  strike: number | null
  optionRight: OptionRight | null
}

/** 买卖之外的现金变动 */
export type CashFlowType = 'DEPOSIT' | 'WITHDRAW' | 'INTEREST' | 'FEE'

export interface Platform {
  id: number
  name: string
  note: string | null
  sortOrder: number
  createdAt: string
}

export interface Transaction extends OptionFields {
  id: number
  platformId: number
  symbol: string
  type: TransactionType
  /**
   * DIVIDEND 时为除权日，EQUITY_AWARD 时为归属/到账日，SPLIT 时为生效日，
   * 期权终结事件时为事件日
   */
  tradeDate: string
  /**
   * DIVIDEND 时为除权日持股数，EQUITY_AWARD 时为实际到账股数，
   * SPLIT 时为换股比例，期权为张数（一张对应 multiplier 股）
   */
  quantity: number
  /**
   * DIVIDEND 时为每股股息（含税），EQUITY_AWARD 时为归属日每股公允价值，
   * 期权开平仓为每股权利金；SPLIT 与期权终结事件恒为 0
   */
  price: number
  /** DIVIDEND 时为预扣税；EQUITY_AWARD、SPLIT 与期权终结事件固定为 0 */
  fee: number
  note: string | null
  createdAt: string
  updatedAt: string
}

export interface PlatformHolding extends OptionFields {
  platformId: number
  platformName: string
  /** 期权空头为负数：−1 表示卖出一张尚未了结的合约 */
  quantity: number
  optionPosition: OptionPosition | null
  avgCost: number
  /** 多头为正的成本，空头为负的净收权利金 */
  costBasis: number
  /** 空头未平仓部分开仓时实际收到的净权利金；多头与已了结为 0 */
  openingPremium: number
  /** 空头为负数，表示按当前权利金买回来要付多少（回补负债） */
  marketValue: number | null
  unrealizedPnl: number | null
  realizedPnl: number
  dividendIncome: number
  coverageStatus: OptionCoverageStatus | null
  /** 当前被同平台正股或现金覆盖的空头张数 */
  coveredQuantity: number
  uncoveredQuantity: number
  /** Covered Call 需要占用的同平台正股数量 */
  underlyingSharesRequired: number
  /** Cash-Secured Put 需要预留的潜在行权现金 */
  cashCollateralRequired: number
}

export interface Holding extends OptionFields {
  symbol: string
  name: string | null
  /** 跨平台净张数；同一合约两边方向相反时可能为 0 而仓位仍未了结 */
  quantity: number
  optionPosition: HoldingOptionPosition | null
  /** MIXED 时为 0：多空两段的开仓价平均出来不是任何一个真实价格 */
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
  dividendIncome: number
  dividendYield: number | null
  totalReturn: number | null
  /** 按市值绝对值算的敞口占比，0~1；空头不会因为市值为负而得到负占比 */
  weight: number | null
  isManualPrice: boolean
  /** 手动价的设置时间；期权只能手动定价，界面靠它说明「这个价有多旧」 */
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
  /** TWR 需要每日净值序列，尚未实现 */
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
