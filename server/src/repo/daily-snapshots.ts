import { db, nowIso } from '../db/index.js'
import type {
  AssetClass,
  SnapshotValuationIssueRange,
  SnapshotValuationIssueReason,
} from '../domain/types.js'

export interface DailyPrice {
  symbol: string
  date: string
  close: number
  source: string
  priceBasis: 'RAW' | 'SPLIT_ADJUSTED'
  adjustedThrough: string | null
  fetchedAt: string
}

export interface MarketSplit {
  symbol: string
  date: string
  ratio: number
  source: string
}

export interface MarketSplitCoverage {
  symbol: string
  coveredFrom: string
  coveredTo: string
  source: string
}

export type MarketDataKind = 'HISTORICAL_PRICE' | 'SPLIT_COVERAGE'
export type MarketDataFetchStatus =
  | 'VERIFIED'
  | 'NOT_FOUND'
  | 'SOURCE_UNAVAILABLE'
  | 'PENDING_RETRY'
  | 'PROTOCOL_ERROR'

export interface MarketDataFetchState {
  kind: MarketDataKind
  symbol: string
  requestedFrom: string
  requestedTo: string
  status: MarketDataFetchStatus
  provider: string | null
  lastError: string | null
  retryCount: number
  nextRetryAt: string | null
  updatedAt: string
}

export interface MarketDataRequiredRange {
  from: string
  to: string
}

export interface MarketDataRetryPlan {
  from: string
  retryAt: string
}

export function setMarketDataFetchState(input: Omit<MarketDataFetchState, 'updatedAt'>): void {
  db.prepare(
    `INSERT INTO market_data_fetch_state (
       kind, symbol, requested_from, requested_to, status, provider,
       last_error, retry_count, next_retry_at, updated_at
     ) VALUES (
       @kind, @symbol, @requestedFrom, @requestedTo, @status, @provider,
       @lastError, @retryCount, @nextRetryAt, @updatedAt
     )
     ON CONFLICT(kind, symbol) DO UPDATE SET
       requested_from = excluded.requested_from,
       requested_to = excluded.requested_to,
       status = excluded.status,
       provider = excluded.provider,
       last_error = excluded.last_error,
       retry_count = excluded.retry_count,
       next_retry_at = excluded.next_retry_at,
       updated_at = excluded.updated_at`,
  ).run({ ...input, updatedAt: nowIso() })
}

export function marketDataFetchStates(
  kind: MarketDataKind,
  symbols: readonly string[],
): Map<string, MarketDataFetchState> {
  const unique = [...new Set(symbols)]
  if (unique.length === 0) return new Map()
  const placeholders = unique.map(() => '?').join(', ')
  const rows = db.prepare(
    `SELECT kind, symbol, requested_from, requested_to, status, provider,
            last_error, retry_count, next_retry_at, updated_at
     FROM market_data_fetch_state
     WHERE kind = ? AND symbol IN (${placeholders})`,
  ).all(kind, ...unique) as {
    kind: MarketDataKind
    symbol: string
    requested_from: string
    requested_to: string
    status: MarketDataFetchStatus
    provider: string | null
    last_error: string | null
    retry_count: number
    next_retry_at: string | null
    updated_at: string
  }[]
  return new Map(rows.map((row) => [row.symbol, {
    kind: row.kind,
    symbol: row.symbol,
    requestedFrom: row.requested_from,
    requestedTo: row.requested_to,
    status: row.status,
    provider: row.provider,
    lastError: row.last_error,
    retryCount: row.retry_count,
    nextRetryAt: row.next_retry_at,
    updatedAt: row.updated_at,
  }]))
}

export function earliestMarketDataFetchFrom(
  statuses: readonly MarketDataFetchStatus[],
  through: string,
  requiredRanges: ReadonlyMap<string, readonly MarketDataRequiredRange[]>,
): string | null {
  const plan = marketDataRetryPlan(statuses, through, requiredRanges)
  return plan !== null && plan.retryAt <= nowIso() ? plan.from : null
}

/**
 * 只为仍与实际持仓区间相交的失败安排重试。标的最后一笔业务被删除后，遗留状态
 * 不得继续唤醒整本组合；同一代码后来重新买入时，也不能把已经无关的旧区间带回来。
 */
export function marketDataRetryPlan(
  statuses: readonly MarketDataFetchStatus[],
  through: string,
  requiredRanges: ReadonlyMap<string, readonly MarketDataRequiredRange[]>,
): MarketDataRetryPlan | null {
  if (statuses.length === 0 || requiredRanges.size === 0) return null
  const placeholders = statuses.map(() => '?').join(', ')
  const rows = db.prepare(
    `SELECT symbol, requested_from, requested_to, next_retry_at, updated_at
     FROM market_data_fetch_state
     WHERE status IN (${placeholders})
       AND requested_from <= ?
     ORDER BY next_retry_at, requested_from`,
  ).all(...statuses, through) as {
    symbol: string
    requested_from: string
    requested_to: string
    next_retry_at: string | null
    updated_at: string
  }[]

  let plan: MarketDataRetryPlan | null = null
  for (const row of rows) {
    const ranges = requiredRanges.get(row.symbol) ?? []
    for (const range of ranges) {
      const intersectionFrom = row.requested_from > range.from ? row.requested_from : range.from
      const boundedTo = range.to < through ? range.to : through
      const intersectionTo = row.requested_to < boundedTo ? row.requested_to : boundedTo
      if (intersectionFrom > intersectionTo) continue

      const retryAt = row.next_retry_at ?? row.updated_at
      if (
        plan === null || retryAt < plan.retryAt ||
        (retryAt === plan.retryAt && intersectionFrom < plan.from)
      ) {
        plan = { from: intersectionFrom, retryAt }
      }
    }
  }
  return plan
}

/** 公司行动与覆盖范围必须一起写入，避免把一次不完整抓取误当成完整历史。 */
export function replaceMarketSplits(
  symbol: string,
  splits: readonly Omit<MarketSplit, 'symbol'>[],
  coverage: Omit<MarketSplitCoverage, 'symbol'>,
): void {
  const fetchedAt = nowIso()
  db.transaction(() => {
    db.prepare('DELETE FROM market_splits WHERE symbol = ?').run(symbol)
    const insert = db.prepare(
      `INSERT INTO market_splits (symbol, date, ratio, source, fetched_at)
       VALUES (@symbol, @date, @ratio, @source, @fetchedAt)`,
    )
    for (const split of splits) insert.run({ symbol, ...split, fetchedAt })
    db.prepare(
      `INSERT INTO market_split_coverage (
         symbol, covered_from, covered_to, source, fetched_at
       ) VALUES (@symbol, @coveredFrom, @coveredTo, @source, @fetchedAt)
       ON CONFLICT(symbol) DO UPDATE SET
         covered_from = excluded.covered_from,
         covered_to = excluded.covered_to,
         source = excluded.source,
         fetched_at = excluded.fetched_at`,
    ).run({ symbol, ...coverage, fetchedAt })
  })()
}

export function listMarketSplits(symbols: readonly string[]): MarketSplit[] {
  const unique = [...new Set(symbols)]
  if (unique.length === 0) return []
  const placeholders = unique.map(() => '?').join(', ')
  return db.prepare(
    `SELECT symbol, date, ratio, source
     FROM market_splits
     WHERE symbol IN (${placeholders})
     ORDER BY symbol, date`,
  ).all(...unique) as MarketSplit[]
}

export function marketSplitCoverage(
  symbols: readonly string[],
): Map<string, MarketSplitCoverage> {
  const unique = [...new Set(symbols)]
  if (unique.length === 0) return new Map()
  const placeholders = unique.map(() => '?').join(', ')
  const rows = db.prepare(
    `SELECT symbol, covered_from, covered_to, source
     FROM market_split_coverage
     WHERE symbol IN (${placeholders})`,
  ).all(...unique) as {
    symbol: string
    covered_from: string
    covered_to: string
    source: string
  }[]
  return new Map(rows.map((row) => [row.symbol, {
    symbol: row.symbol,
    coveredFrom: row.covered_from,
    coveredTo: row.covered_to,
    source: row.source,
  }]))
}

interface DailyPriceRow {
  symbol: string
  date: string
  close: number
  source: string
  price_basis: 'RAW' | 'SPLIT_ADJUSTED'
  adjusted_through: string | null
  fetched_at: string
}

function toDailyPrice(row: DailyPriceRow): DailyPrice {
  return {
    symbol: row.symbol,
    date: row.date,
    close: row.close,
    source: row.source,
    priceBasis: row.price_basis,
    adjustedThrough: row.adjusted_through,
    fetchedAt: row.fetched_at,
  }
}

export function upsertDailyPrices(
  prices: readonly Omit<DailyPrice, 'fetchedAt'>[],
): void {
  if (prices.length === 0) return
  const fetchedAt = nowIso()
  const statement = db.prepare(
    `INSERT INTO daily_prices (
       symbol, date, close, source, price_basis, adjusted_through, fetched_at
     ) VALUES (
       @symbol, @date, @close, @source, @priceBasis, @adjustedThrough, @fetchedAt
     )
     ON CONFLICT(symbol, date, price_basis) DO UPDATE SET
       close = excluded.close,
       source = excluded.source,
       price_basis = excluded.price_basis,
       adjusted_through = excluded.adjusted_through,
       fetched_at = excluded.fetched_at`,
  )
  db.transaction(() => {
    for (const price of prices) statement.run({ ...price, fetchedAt })
  })()
}

export function listDailyPrices(
  symbols: readonly string[],
  from: string,
  to: string,
): DailyPrice[] {
  const unique = [...new Set(symbols)]
  if (unique.length === 0) return []
  const placeholders = unique.map(() => '?').join(', ')
  const rows = db.prepare(
    `SELECT symbol, date, close, source, price_basis, adjusted_through, fetched_at
     FROM daily_prices
     WHERE symbol IN (${placeholders}) AND date >= ? AND date <= ?
     ORDER BY date ASC, symbol ASC, CASE price_basis WHEN 'SPLIT_ADJUSTED' THEN 0 ELSE 1 END`,
  ).all(...unique, from, to) as DailyPriceRow[]
  return rows.map(toDailyPrice)
}

export function priceCandidatesOnOrBefore(
  symbols: readonly string[],
  date: string,
  oldestDate: string,
): Map<string, DailyPrice[]> {
  const unique = [...new Set(symbols)]
  if (unique.length === 0) return new Map()
  const placeholders = unique.map(() => '?').join(', ')
  const rows = db.prepare(
    `SELECT symbol, date, close, source, price_basis, adjusted_through, fetched_at
     FROM daily_prices
     WHERE symbol IN (${placeholders}) AND date >= ? AND date <= ?
     ORDER BY symbol ASC, date DESC,
              CASE price_basis WHEN 'SPLIT_ADJUSTED' THEN 0 ELSE 1 END`,
  ).all(...unique, oldestDate, date) as DailyPriceRow[]
  const result = new Map<string, DailyPrice[]>()
  for (const row of rows) {
    const prices = result.get(row.symbol) ?? []
    prices.push(toDailyPrice(row))
    result.set(row.symbol, prices)
  }
  return result
}

export function manualPriceCandidatesOnOrBefore(
  symbols: readonly string[],
  date: string,
  oldestDate: string,
): Map<string, DailyPrice[]> {
  const unique = [...new Set(symbols)]
  if (unique.length === 0) return new Map()
  const placeholders = unique.map(() => '?').join(', ')
  const rows = db.prepare(
    `SELECT symbol, date, close, updated_at
     FROM manual_historical_prices
     WHERE symbol IN (${placeholders}) AND date >= ? AND date <= ?
     ORDER BY symbol, date DESC`,
  ).all(...unique, oldestDate, date) as {
    symbol: string
    date: string
    close: number
    updated_at: string
  }[]
  const result = new Map<string, DailyPrice[]>()
  for (const row of rows) {
    const prices = result.get(row.symbol) ?? []
    prices.push({
      symbol: row.symbol,
      date: row.date,
      close: row.close,
      source: 'manual-historical',
      priceBasis: 'RAW',
      adjustedThrough: null,
      fetchedAt: row.updated_at,
    })
    result.set(row.symbol, prices)
  }
  return result
}

export function latestPriceDatesOnOrBefore(
  symbols: readonly string[],
  date: string,
): Map<string, string> {
  const unique = [...new Set(symbols)]
  if (unique.length === 0) return new Map()
  const placeholders = unique.map(() => '?').join(', ')
  const rows = db.prepare(
    `SELECT symbol, MAX(date) AS date FROM (
       SELECT symbol, date FROM daily_prices
       WHERE symbol IN (${placeholders}) AND date <= ?
       UNION ALL
       SELECT symbol, date FROM manual_historical_prices
       WHERE symbol IN (${placeholders}) AND date <= ?
     ) GROUP BY symbol`,
  ).all(...unique, date, ...unique, date) as { symbol: string; date: string }[]
  return new Map(rows.map((row) => [row.symbol, row.date]))
}

export interface ManualHistoricalPrice {
  symbol: string
  date: string
  close: number
  note: string | null
  createdAt: string
  updatedAt: string
}

export function listManualHistoricalPrices(
  symbol?: string,
  from?: string,
  to?: string,
): ManualHistoricalPrice[] {
  const clauses: string[] = []
  const params: string[] = []
  if (symbol !== undefined) {
    clauses.push('symbol = ?')
    params.push(symbol)
  }
  if (from !== undefined) {
    clauses.push('date >= ?')
    params.push(from)
  }
  if (to !== undefined) {
    clauses.push('date <= ?')
    params.push(to)
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
  const rows = db.prepare(
    `SELECT symbol, date, close, note, created_at, updated_at
     FROM manual_historical_prices ${where}
     ORDER BY symbol, date`,
  ).all(...params) as {
    symbol: string
    date: string
    close: number
    note: string | null
    created_at: string
    updated_at: string
  }[]
  return rows.map((row) => ({
    symbol: row.symbol,
    date: row.date,
    close: row.close,
    note: row.note,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }))
}

export function setManualHistoricalPrice(
  symbol: string,
  date: string,
  close: number,
  note: string | null,
): ManualHistoricalPrice {
  if (!Number.isFinite(close) || close <= 0) {
    throw new RangeError('手工历史收盘价必须大于 0')
  }
  const now = nowIso()
  db.prepare(
    `INSERT INTO manual_historical_prices (
       symbol, date, close, note, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(symbol, date) DO UPDATE SET
       close = excluded.close,
       note = excluded.note,
       updated_at = excluded.updated_at`,
  ).run(symbol, date, close, note, now, now)
  return listManualHistoricalPrices(symbol, date, date)[0]
}

export function deleteManualHistoricalPrice(symbol: string, date: string): boolean {
  return db.prepare(
    'DELETE FROM manual_historical_prices WHERE symbol = ? AND date = ?',
  ).run(symbol, date).changes > 0
}

export interface SnapshotValuationIssue {
  date: string
  symbol: string
  assetClass: AssetClass
  reason: SnapshotValuationIssueReason
  detail: string
  action: string
  retryable: boolean
}

export function replaceSnapshotValuationIssues(
  date: string,
  issues: readonly Omit<SnapshotValuationIssue, 'date'>[],
): void {
  db.transaction(() => {
    db.prepare('DELETE FROM snapshot_valuation_issues WHERE date = ?').run(date)
    const insert = db.prepare(
      `INSERT INTO snapshot_valuation_issues (
         date, symbol, asset_class, reason, detail, action, retryable
       ) VALUES (@date, @symbol, @assetClass, @reason, @detail, @action, @retryable)`,
    )
    for (const issue of issues) {
      insert.run({ ...issue, date, retryable: issue.retryable ? 1 : 0 })
    }
  })()
}

export function listSnapshotValuationIssueRanges(
  from?: string,
  to?: string,
): SnapshotValuationIssueRange[] {
  const clauses: string[] = []
  const params: string[] = []
  if (from !== undefined) {
    clauses.push('date >= ?')
    params.push(from)
  }
  if (to !== undefined) {
    clauses.push('date <= ?')
    params.push(to)
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
  const rows = db.prepare(
    `SELECT date, symbol, asset_class, reason, detail, action, retryable
     FROM snapshot_valuation_issues ${where}
     ORDER BY symbol, reason, detail, action, retryable, date`,
  ).all(...params) as {
    date: string
    symbol: string
    asset_class: AssetClass
    reason: SnapshotValuationIssueReason
    detail: string
    action: string
    retryable: number
  }[]
  const result: SnapshotValuationIssueRange[] = []
  for (const row of rows) {
    const previous = result.at(-1)
    if (
      previous &&
      previous.symbol === row.symbol &&
      previous.assetClass === row.asset_class &&
      previous.reason === row.reason &&
      previous.detail === row.detail &&
      previous.action === row.action &&
      previous.retryable === (row.retryable === 1) &&
      addOneDay(previous.to) === row.date
    ) {
      previous.to = row.date
    } else {
      result.push({
        symbol: row.symbol,
        assetClass: row.asset_class,
        reason: row.reason,
        from: row.date,
        to: row.date,
        detail: row.detail,
        action: row.action,
        retryable: row.retryable === 1,
      })
    }
  }
  return result
}

/** 找出升级前遗留的缺价快照；它们只有布尔标记，还没有可操作的逐标的原因。 */
export function earliestUndiagnosedMissingSnapshot(
  from?: string,
  to?: string,
): string | null {
  const clauses = [
    'snapshot.has_missing_price = 1',
    `NOT EXISTS (
       SELECT 1 FROM snapshot_valuation_issues issue
       WHERE issue.date = snapshot.date
     )`,
  ]
  const params: string[] = []
  if (from !== undefined) {
    clauses.push('snapshot.date >= ?')
    params.push(from)
  }
  if (to !== undefined) {
    clauses.push('snapshot.date <= ?')
    params.push(to)
  }
  const row = db.prepare(
    `SELECT MIN(snapshot.date) AS date
     FROM daily_snapshots snapshot
     WHERE ${clauses.join(' AND ')}`,
  ).get(...params) as { date: string | null }
  return row.date
}

function addOneDay(date: string): string {
  const value = new Date(`${date}T00:00:00Z`)
  value.setUTCDate(value.getUTCDate() + 1)
  return value.toISOString().slice(0, 10)
}

export interface BenchmarkRetryRange {
  from: string
  to: string
}

export function benchmarkRetryRange(symbol: 'SPY' | 'QQQ'): BenchmarkRetryRange | null {
  const row = db.prepare(
    'SELECT retry_from, retry_to FROM benchmark_price_state WHERE symbol = ?',
  ).get(symbol) as { retry_from: string | null; retry_to: string | null }
  return row.retry_from === null || row.retry_to === null
    ? null
    : { from: row.retry_from, to: row.retry_to }
}

export function addBenchmarkRetryRange(
  symbol: 'SPY' | 'QQQ',
  from: string,
  to: string,
): void {
  db.prepare(
    `UPDATE benchmark_price_state SET
       retry_from = CASE WHEN retry_from IS NULL OR @from < retry_from THEN @from ELSE retry_from END,
       retry_to = CASE WHEN retry_to IS NULL OR @to > retry_to THEN @to ELSE retry_to END
     WHERE symbol = @symbol`,
  ).run({ symbol, from, to })
}

export function clearBenchmarkRetryRange(
  symbol: 'SPY' | 'QQQ',
  from: string,
  to: string,
): void {
  const retry = benchmarkRetryRange(symbol)
  if (retry === null || to < retry.from || from > retry.to) return
  if (from <= retry.from && to >= retry.to) {
    db.prepare(
      'UPDATE benchmark_price_state SET retry_from = NULL, retry_to = NULL WHERE symbol = ?',
    ).run(symbol)
    return
  }
  if (from <= retry.from) {
    db.prepare(
      `UPDATE benchmark_price_state SET retry_from = date(@to, '+1 day') WHERE symbol = @symbol`,
    ).run({ symbol, to })
    return
  }
  if (to >= retry.to) {
    db.prepare(
      `UPDATE benchmark_price_state SET retry_to = date(@from, '-1 day') WHERE symbol = @symbol`,
    ).run({ symbol, from })
    return
  }
  // 单行状态无法表示清除中段后剩下的两个区间。保留原包络会重复抓取已成功
  // 的中段，但不会静默丢掉任一仍待重试的边缘。
}

export interface DailySnapshot {
  date: string
  marketValue: number
  costBasis: number
  unrealizedPnl: number
  realizedPnl: number
  dividendIncome: number
  cashBalance: number
  totalAssets: number
  cashTracked: boolean
  hasMissingPrice: boolean
  generatedAt: string
}

interface DailySnapshotRow {
  date: string
  market_value: number
  cost_basis: number
  unrealized_pnl: number
  realized_pnl: number
  dividend_income: number
  cash_balance: number
  total_assets: number
  cash_tracked: number
  has_missing_price: number
  generated_at: string
}

function toDailySnapshot(row: DailySnapshotRow): DailySnapshot {
  return {
    date: row.date,
    marketValue: row.market_value,
    costBasis: row.cost_basis,
    unrealizedPnl: row.unrealized_pnl,
    realizedPnl: row.realized_pnl,
    dividendIncome: row.dividend_income,
    cashBalance: row.cash_balance,
    totalAssets: row.total_assets,
    cashTracked: row.cash_tracked === 1,
    hasMissingPrice: row.has_missing_price === 1,
    generatedAt: row.generated_at,
  }
}

export function upsertDailySnapshot(
  snapshot: Omit<DailySnapshot, 'generatedAt'>,
): DailySnapshot {
  const generatedAt = nowIso()
  db.prepare(
    `INSERT INTO daily_snapshots (
       date, market_value, cost_basis, unrealized_pnl, realized_pnl,
       dividend_income, cash_balance, total_assets, cash_tracked,
       has_missing_price, generated_at
     ) VALUES (
       @date, @marketValue, @costBasis, @unrealizedPnl, @realizedPnl,
       @dividendIncome, @cashBalance, @totalAssets, @cashTracked,
       @hasMissingPrice, @generatedAt
     )
     ON CONFLICT(date) DO UPDATE SET
       market_value = excluded.market_value,
       cost_basis = excluded.cost_basis,
       unrealized_pnl = excluded.unrealized_pnl,
       realized_pnl = excluded.realized_pnl,
       dividend_income = excluded.dividend_income,
       cash_balance = excluded.cash_balance,
       total_assets = excluded.total_assets,
       cash_tracked = excluded.cash_tracked,
       has_missing_price = excluded.has_missing_price,
       generated_at = excluded.generated_at`,
  ).run({
    ...snapshot,
    cashTracked: snapshot.cashTracked ? 1 : 0,
    hasMissingPrice: snapshot.hasMissingPrice ? 1 : 0,
    generatedAt,
  })
  return getDailySnapshot(snapshot.date)!
}

export function upsertDailySnapshotIfRevision(
  snapshot: Omit<DailySnapshot, 'generatedAt'>,
  revision: number,
  issues: readonly Omit<SnapshotValuationIssue, 'date'>[] = [],
): DailySnapshot | null {
  return db.transaction(() => {
    if (snapshotRevision() !== revision) return null
    const result = upsertDailySnapshot(snapshot)
    replaceSnapshotValuationIssues(snapshot.date, issues)
    return result
  })()
}

export function getDailySnapshot(date: string): DailySnapshot | null {
  const row = db.prepare(
    'SELECT * FROM daily_snapshots WHERE date = ?',
  ).get(date) as DailySnapshotRow | undefined
  return row ? toDailySnapshot(row) : null
}

export function listDailySnapshots(from?: string, to?: string): DailySnapshot[] {
  const clauses: string[] = []
  const params: string[] = []
  if (from) {
    clauses.push('date >= ?')
    params.push(from)
  }
  if (to) {
    clauses.push('date <= ?')
    params.push(to)
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''
  const rows = db.prepare(
    `SELECT * FROM daily_snapshots ${where} ORDER BY date ASC`,
  ).all(...params) as DailySnapshotRow[]
  return rows.map(toDailySnapshot)
}

/** 历史流水改变后，旧组合快照不再代表同一份账本，必须从该日向后重建。 */
export function invalidateDailySnapshotsFrom(date: string): number {
  return db.transaction(() => {
    db.prepare(
      `UPDATE snapshot_state SET
         revision = revision + 1,
         dirty_from = CASE WHEN dirty_from IS NULL OR @date < dirty_from THEN @date ELSE dirty_from END
       WHERE id = 1`,
    ).run({ date })
    return db.prepare('DELETE FROM daily_snapshots WHERE date >= ?').run(date).changes
  })()
}

export interface SnapshotState {
  revision: number
  dirtyFrom: string | null
}

export function snapshotState(): SnapshotState {
  const row = db.prepare('SELECT revision, dirty_from FROM snapshot_state WHERE id = 1').get() as {
    revision: number
    dirty_from: string | null
  }
  return { revision: row.revision, dirtyFrom: row.dirty_from }
}

export function snapshotRevision(): number {
  return snapshotState().revision
}

export function markSnapshotRebuildComplete(
  revision: number,
  from: string,
  through: string,
): void {
  db.prepare(
    `UPDATE snapshot_state SET dirty_from = NULL
     WHERE id = 1 AND revision = @revision
       AND dirty_from IS NOT NULL AND @from <= dirty_from AND @through >= dirty_from`,
  ).run({ revision, from, through })
}

export function keepSnapshotDirtyFrom(revision: number, date: string): void {
  db.prepare(
    `UPDATE snapshot_state SET dirty_from = CASE
       WHEN dirty_from IS NULL OR @date < dirty_from THEN @date
       ELSE dirty_from
     END
     WHERE id = 1 AND revision = @revision`,
  ).run({ revision, date })
}
