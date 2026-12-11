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

/**
 * 账户的记账口径，决定负现金怎么解释。
 *
 * CASH = 现金账户：花出去的钱必须有来源，出现负余额说明入金或期初余额没录全，
 * 那段余额不可信，不计入总资产。
 * MARGIN = 融资账户：负现金是向券商借的钱，是一笔真实的负债，照实计入净资产。
 */
export type AccountType = 'CASH' | 'MARGIN'

export interface Platform {
  id: number
  name: string
  note: string | null
  accountType: AccountType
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
  /** 手动价的设置时间；用于区分用户估值与自动行情。 */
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
  /** 现金余额，由入出金与买卖流水重放得出；只含现金可信的平台 */
  cashBalance: number
  /** 总资产 = 持仓市值 + 现金余额 */
  totalAssets: number
  /** 全部平台的现金都能从已录流水完整重建 */
  cashTracked: boolean
  /**
   * 部分平台的现金可信、部分不可信。此时总资产含着可信平台的现金，
   * 是一个「至少这么多」的部分值——缺的是其余平台还没录的现金。
   * 融资账户的负现金属于可信的一档，所以这个数不会把欠券商的钱藏掉。
   */
  cashPartial: boolean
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
  /** false 表示这个平台的现金还缺记录，cashBalance 是未知而不是 0 */
  cashTracked: boolean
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

/**
 * TWR 算不出来时的原因。
 *
 * NOT_ENOUGH_SNAPSHOTS = 每日快照不足两天，还没有可链接的收益期
 * INCOMPLETE_SNAPSHOTS = 区间内有快照缺现金或缺价格，净值本身不可信
 * MISSING_FLOW_BOUNDARY = 跨多日的缺口里发生了入出金，无法判断资金进入前后的表现
 * NON_POSITIVE_BASE = 某个收益期的期初净值为零或负数，除不出收益率
 * PENDING_REBUILD = 快照正在重建，等重建完成就有值，与数据本身残缺是两回事
 */
export type TwrUnavailable =
  | 'NOT_ENOUGH_SNAPSHOTS'
  | 'INCOMPLETE_SNAPSHOTS'
  | 'MISSING_FLOW_BOUNDARY'
  | 'NON_POSITIVE_BASE'
  | 'PENDING_REBUILD'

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
  /** 时间加权收益率，剔除入金、出金与股权激励的时点影响 */
  twr: number | null
  twrUnavailable: TwrUnavailable | null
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
  /** 已采信的现金合计；只含现金可信的平台 */
  cashBalance: number
  /** 全部平台的现金都可信 */
  cashTracked: boolean
  /** 部分平台可信：总资产含着这些平台的现金，是个下限 */
  cashPartial: boolean
  hasMissingPrice: boolean
  platforms: {
    platformId: number
    platformName: string
    marketValue: number
    cashBalance: number
    /** false 表示这个平台的现金还缺记录，cashBalance 是未知而不是 0 */
    cashTracked: boolean
    totalAssets: number
  }[]
}

export type HoldingSecurityTypes = Record<string, 'STOCK' | 'ETF' | undefined>

export interface PortfolioResponse {
  summary: PortfolioSummary
  holdings: Holding[]
  closedHoldings: Holding[]
  platforms: PlatformBreakdown[]
  quotesUpdatedAt: string | null
  securityTypes?: HoldingSecurityTypes
}

export interface SymbolSearchResult {
  symbol: string
  name: string | null
  exchange: string | null
  type: string | null
}

/** 每日收盘后固化的一份净值快照 */
export interface DailySnapshot {
  date: string
  marketValue: number
  costBasis: number
  unrealizedPnl: number
  realizedPnl: number
  dividendIncome: number
  cashBalance: number
  totalAssets: number
  /** 现金能否从已录流水完整重建；false 表示这天的总资产不可信 */
  cashTracked: boolean
  hasMissingPrice: boolean
  generatedAt: string
}

export type RangeKey = 'today' | 'week' | 'month' | 'year' | 'all'

/** 各区间的时间加权收益率；本周从周一算起 */
export interface RangeReturns {
  today: number | null
  week: number | null
  month: number | null
  year: number | null
  all: number | null
}

export interface TwrResult {
  value: number | null
  unavailable: TwrUnavailable | null
}

/** 对比基准。指数本身不含分红，只反映价格涨跌 */
export type BenchmarkSymbol = 'SPY' | 'QQQ'

/**
 * NO_DATA = 供应商没有这段区间的数据
 * PENDING_RETRY = 上次抓取失败已排队重试，等重试成功曲线就会出现
 */
export type BenchmarkUnavailable = 'NO_DATA' | 'PENDING_RETRY'

export interface BenchmarkCoverage {
  from: string | null
  to: string | null
  available: boolean
  unavailable: BenchmarkUnavailable | null
}

/** 归一化后的曲线点，起点恒为 100 */
export interface CurvePoint {
  date: string
  value: number
}

/**
 * 某个标的在某段日期里估不出市值的原因。
 *
 * PRICE_NOT_FOUND = 缓存里没有这段区间的历史收盘价
 * OPTION_HISTORY_UNAVAILABLE = 没有历史期权行情源，且没有补录过真实收盘价。
 * 这一档不会被自动恢复：期权日线要按合约取，没有 provider 就永远抓不到。
 * SPLIT_COVERAGE_UNVERIFIED = 拿不到公司行动历史，无法确认这段区间没漏拆股。
 * 缺的是「拆股覆盖验证」，不是价格——补一个手工价并不能让它变可信。
 * SPLIT_CONFLICT = 市场拆股记录与本地拆股流水对不上，供应商的调整价还原不回来
 * STALE_PRICE_EXCEEDED = 有旧价格，但离这天太远，超过了允许结转的期限
 * PENDING_RETRY = 上次抓取失败已排队重试，等重试成功就有值
 */
export type SnapshotValuationIssueReason =
  | 'PRICE_NOT_FOUND'
  | 'OPTION_HISTORY_UNAVAILABLE'
  | 'SPLIT_COVERAGE_UNVERIFIED'
  | 'SPLIT_CONFLICT'
  | 'STALE_PRICE_EXCEEDED'
  | 'PENDING_RETRY'

/** 同一个标的、同一个原因的连续日期会被后端折成一段 */
export interface SnapshotValuationIssue {
  /** 股票代码，或期权的 21 字符 OCC 代码 */
  symbol: string
  assetClass: AssetClass
  reason: SnapshotValuationIssueReason
  from: string
  /** 含当天；与 from 相同表示只影响一天 */
  to: string
  /** 后端给的具体情况，含标的、日期或供应商报错 */
  detail: string
  /** 后端给的操作建议，直接可展示 */
  action: string
  /** 系统会自己重试，用户不需要动手 */
  retryable: boolean
}

/** 用户为某个合约某一天补录的真实收盘价 */
export interface ManualHistoricalPrice {
  symbol: string
  date: string
  close: number
  note: string | null
  createdAt: string
  updatedAt: string
}

export interface SnapshotSeries {
  items: DailySnapshot[]
  /**
   * 组合曲线，用逐日 TWR 链接后归一到 100，所以入金不会被画成收益。
   * 与基准没有共同起点、或中途缺口里发生过入出金时为空数组——
   * 这不是「还在加载」，而是这段区间画不出可信的曲线。
   */
  portfolio: CurvePoint[]
  benchmarks: Record<BenchmarkSymbol, CurvePoint[]>
  /** 基准只算价格收益，不含分红再投；与组合的全收益口径不完全可比 */
  benchmarkReturnType: 'PRICE_RETURN'
  rangeReturns: RangeReturns
  twr: TwrResult
  /**
   * 逐标的、逐段的估值问题。空数组表示没有已诊断的问题——但不等于没有问题，
   * 老快照可能还没生成诊断，那时看 coverage.valuationIssuesPendingFrom。
   */
  valuationIssues: SnapshotValuationIssue[]
  coverage: {
    from: string | null
    to: string | null
    /** 最后一个不完整快照之后的起点，曲线从这天起才可信 */
    reliableFrom: string | null
    /** 后台正在补算快照，稍后重取会有更完整的结果 */
    building: boolean
    /** 缺现金或缺价格的快照日期 */
    gaps: string[]
    /** 组合与基准的共同起点，也是归一化基准日 */
    firstCommonDate: string | null
    /** 历史流水被改动后需要从这天起重算 */
    dirtyFrom: string | null
    /** 第一笔业务事实（交易或资金流水）的日期 */
    recordedFrom: string | null
    /** 参与 TWR 与区间收益计算的快照起点，不受请求区间裁剪 */
    calculationFrom: string | null
    /**
     * 从这天起有缺价快照还没生成逐标的诊断，后端正在补算。
     * 这段时间 valuationIssues 会比实际问题少，不能据此说「没有问题」。
     */
    valuationIssuesPendingFrom: string | null
    /** 从这天起有行情抓取失败正在排队重试 */
    marketDataRetryFrom: string | null
    benchmarks: Record<BenchmarkSymbol, BenchmarkCoverage>
  }
}

export interface SnapshotStatus {
  building: boolean
}

export interface SnapshotRebuildResult {
  queued: boolean
  building: boolean
}

// ---- 加密货币 ----
//
// 与股票的类型完全分开。加密这边持仓不是从交易流水重放出来的，而是用户手记的快照，
// 因此没有成本价、没有已实现/未实现盈亏、没有分平台，只有一个收益率口径。

export type CryptoCashFlowType = 'DEPOSIT' | 'WITHDRAW'

export interface CryptoCashFlow {
  id: number
  type: CryptoCashFlowType
  /** 正数，方向看 type */
  amount: number
  date: string
  note: string | null
  createdAt: string
  updatedAt: string
}

export interface CryptoSnapshotHolding {
  /** 裸币种符号，如 BTC，不带 -USD */
  symbol: string
  quantity: number
  /** 记录当时的单价。当时也没取到价时为 null，不是 0 */
  frozenPrice: number | null
}

export interface CryptoSnapshot {
  id: number
  date: string
  note: string | null
  holdings: CryptoSnapshotHolding[]
  /** 按记录当时的价格算出的总值。与当前总资产口径不同，两者不能相减 */
  frozenValue: number
  /** 有币种当时没取到价时为 false，frozenValue 只是一个下限 */
  frozenComplete: boolean
  createdAt: string
  updatedAt: string
}

export interface CryptoHolding {
  symbol: string
  name: string | null
  quantity: number
  price: number | null
  /** 取不到价时为 null，界面上必须显示成「未取到价」而不是 $0 */
  value: number | null
  weight: number | null
  isManualPrice: boolean
  manualSetAt: string | null
  quoteStale: boolean
  quoteFetchedAt: string | null
  /** 在内置清单内，即有自动行情；清单外的币种只能手填单价 */
  hasAutoQuote: boolean
}

/** 收益率算不出来的原因。后端不返回 NaN，只返回 null 加原因 */
export type CryptoReturnUnavailable = 'NO_CONTRIBUTION' | 'NEGATIVE_CONTRIBUTION' | 'NO_SNAPSHOT'

export interface CryptoOverview {
  snapshotDate: string | null
  snapshotId: number | null
  /** 最新快照的数量 × 实时价 */
  totalAssets: number | null
  /** 所有持有中的币种都取到了价 */
  complete: boolean
  missingPriceCount: number
  deposit: number
  withdraw: number
  netContribution: number
  netGain: number | null
  returnRate: number | null
  returnUnavailable: CryptoReturnUnavailable | null
  holdings: CryptoHolding[]
  quotesUpdatedAt: string | null
}

export interface CryptoAssetOption {
  symbol: string
  name: string
}

export interface CryptoSnapshotPreview {
  total: number
  complete: boolean
  /** 取不到价的币种。提交前是唯一能发现并手填的时机 */
  missingSymbols: string[]
  rows: { symbol: string; quantity: number; price: number | null; value: number | null }[]
}

export interface CryptoQuote {
  symbol: string
  name: string | null
  price: number | null
  prevClose: number | null
  marketTime: string | null
  fetchedAt: string | null
  source: string | null
  isManual: boolean
  manualSetAt: string | null
  stale: boolean
}
