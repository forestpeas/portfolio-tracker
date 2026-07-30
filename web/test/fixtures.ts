import type {
  DailySnapshot,
  SnapshotSeries,
  SnapshotValuationIssue,
  SnapshotValuationIssueReason,
} from '../src/types'

/**
 * 一份「什么问题都没有」的快照序列，用例只覆盖自己关心的那几个字段。
 *
 * 手写整个 SnapshotSeries 有三十多个字段，每加一个用例都要抄一遍；抄漏一个
 * 就得到一个后端永远不会返回的形状，测试于是在验证一件不存在的事。
 *
 * coverage 单独摊平一层：它自己就有十来个字段，跟着外层一起 Partial 的话，
 * 用例想改一个 gaps 就得把另外十个抄一遍。
 */
export function snapshotSeries(
  patch: Partial<Omit<SnapshotSeries, 'coverage'>> & {
    coverage?: Partial<SnapshotSeries['coverage']>
  } = {},
): SnapshotSeries {
  const { coverage, ...rest } = patch
  return {
    items: [],
    portfolio: [],
    benchmarks: { SPY: [], QQQ: [] },
    benchmarkReturnType: 'PRICE_RETURN',
    rangeReturns: { today: null, week: null, month: null, year: null, all: null },
    twr: { value: null, unavailable: null },
    valuationIssues: [],
    ...rest,
    coverage: {
      from: '2026-01-02',
      to: '2026-03-31',
      reliableFrom: '2026-01-02',
      building: false,
      gaps: [],
      firstCommonDate: '2026-01-02',
      dirtyFrom: null,
      recordedFrom: '2026-01-02',
      calculationFrom: '2026-01-02',
      valuationIssuesPendingFrom: null,
      marketDataRetryFrom: null,
      benchmarks: {
        SPY: { from: null, to: null, available: true, unavailable: null },
        QQQ: { from: null, to: null, available: true, unavailable: null },
      },
      ...coverage,
    },
  }
}

/** 默认是一条不可自动恢复的期权历史缺价——环境里最常见、也最需要人工介入的那种 */
export function valuationIssue(
  patch: Partial<SnapshotValuationIssue> = {},
): SnapshotValuationIssue {
  const reason: SnapshotValuationIssueReason = patch.reason ?? 'OPTION_HISTORY_UNAVAILABLE'
  return {
    symbol: 'AAPL  260116C00150000',
    assetClass: 'OPTION',
    from: '2026-02-02',
    to: '2026-02-06',
    detail: 'AAPL  260116C00150000 缓存中没有真实的历史期权收盘价',
    action: '请配置历史期权行情 provider，或按合约和日期补录真实收盘价',
    retryable: false,
    ...patch,
    reason,
  }
}

export function dailySnapshot(patch: Partial<DailySnapshot> = {}): DailySnapshot {
  return {
    date: '2026-02-02',
    marketValue: 1000,
    costBasis: 900,
    unrealizedPnl: 100,
    realizedPnl: 0,
    dividendIncome: 0,
    cashBalance: 100,
    totalAssets: 1100,
    cashTracked: true,
    hasMissingPrice: false,
    generatedAt: '2026-02-03T00:00:00Z',
    ...patch,
  }
}
