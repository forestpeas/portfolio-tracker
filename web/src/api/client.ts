import type { AllocationResponse, ClassificationPatch, ClassificationResponse, AssetTheme } from '../allocation-types'
import type {
  AccountType,
  CashFlow,
  CashFlowType,
  CryptoAssetOption,
  CryptoCashFlow,
  CryptoCashFlowType,
  CryptoOverview,
  CryptoQuote,
  CryptoSnapshot,
  CryptoSnapshotPreview,
  FundsOverview,
  HoldingSecurityTypes,
  ManualHistoricalPrice,
  Platform,
  PortfolioResponse,
  SnapshotRebuildResult,
  SnapshotSeries,
  SnapshotStatus,
  SymbolSearchResult,
  Transaction,
  TransactionType,
} from '../types'

/** 后端返回的业务错误，message 直接可展示给用户 */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly details?: unknown,
  ) {
    super(message)
    this.name = 'ApiError'
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`/api${path}`, {
    ...init,
    headers: {
      ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      ...init?.headers,
    },
  })

  if (res.status === 204) return undefined as T

  const text = await res.text()
  const data = text ? JSON.parse(text) : null

  if (!res.ok) {
    const message = (data && typeof data.error === 'string' && data.error) || `请求失败（${res.status}）`
    throw new ApiError(res.status, message, data?.details)
  }
  return data as T
}

const body = (payload: unknown) => JSON.stringify(payload)

export const api = {
  getAllocation: (options: { refresh?: boolean; cachedOnly?: boolean } = {}) =>
    request<AllocationResponse>(`/allocation${options.refresh ? '?refresh=1' : options.cachedOnly ? '?cached=1' : ''}`),
  getAssetClassifications: () => request<ClassificationResponse>('/asset-classifications'),
  patchAssetClassifications: (input: ClassificationPatch) => request<ClassificationResponse>('/asset-classifications', { method: 'PATCH', body: body(input) }),
  createAssetTheme: (name: string) => request<AssetTheme>('/asset-themes', { method: 'POST', body: body({ name }) }),
  renameAssetTheme: (id: number, name: string) => request<AssetTheme>(`/asset-themes/${id}`, { method: 'PATCH', body: body({ name }) }),
  deleteAssetTheme: (id: number) => request<void>(`/asset-themes/${id}`, { method: 'DELETE' }),
  // 平台
  listPlatforms: () => request<{ items: Platform[] }>('/platforms').then((r) => r.items),
  /** 不传 accountType 时后端按现金账户建 */
  createPlatform: (input: { name: string; note?: string | null; accountType?: AccountType }) =>
    request<Platform>('/platforms', { method: 'POST', body: body(input) }),
  /**
   * 改 accountType 会让后端重算这个平台名下的历史快照——负现金在两种口径下
   * 一个不计入总资产、一个算负债，每天的净值都不一样。
   */
  updatePlatform: (
    id: number,
    input: { name?: string; note?: string | null; accountType?: AccountType },
  ) => request<Platform>(`/platforms/${id}`, { method: 'PATCH', body: body(input) }),
  deletePlatform: (id: number) => request<void>(`/platforms/${id}`, { method: 'DELETE' }),

  // 流水
  listTransactions: (filter: {
    symbol?: string
    platformId?: number
    from?: string
    to?: string
    type?: TransactionType
    limit?: number
    offset?: number
  } = {}) => {
    const qs = new URLSearchParams()
    for (const [k, v] of Object.entries(filter)) {
      if (v !== undefined && v !== null && v !== '') qs.set(k, String(v))
    }
    const suffix = qs.toString() ? `?${qs}` : ''
    return request<{ items: Transaction[]; total: number }>(`/transactions${suffix}`)
  },
  createTransaction: (input: TransactionInput) =>
    request<Transaction>('/transactions', { method: 'POST', body: body(input) }),
  /**
   * 按生效日前的持仓，为每个持有该标的的平台各写一笔 SPLIT，后端在一个事务内提交。
   *
   * 不需要传 platformId：拆股是市场事件，不是某个账户上的一次决策，
   * 让用户逐平台录一遍只会漏。没有任何平台持仓时后端返回 422。
   */
  createSplit: (input: SplitInput) =>
    request<{ items: Transaction[]; total: number }>('/transactions/split', {
      method: 'POST',
      body: body(input),
    }),
  updateTransaction: (id: number, input: TransactionInput) =>
    request<Transaction>(`/transactions/${id}`, { method: 'PATCH', body: body(input) }),
  deleteTransaction: (id: number) => request<void>(`/transactions/${id}`, { method: 'DELETE' }),
  /**
   * 某平台某标的在指定日期时还能减多少。
   *
   * `type` 决定问的是哪一边：不传或传卖出类方向时返回多头可减数量，
   * 传 BUY_TO_CLOSE / ASSIGN 时返回空头的绝对张数，传 EXPIRE 时返回
   * 当前持仓的绝对值（到期两个方向都能终结）。不传的话空头会一律得到 0，
   * 表单会显示「当前可用 0 张」并把合法的回补当成超量。
   */
  availableQuantity: (
    symbol: string,
    platformId: number,
    tradeDate?: string,
    excludeId?: number,
    type?: TransactionType,
  ) => {
    const qs = new URLSearchParams({ symbol, platformId: String(platformId) })
    if (tradeDate) qs.set('tradeDate', tradeDate)
    if (excludeId !== undefined) qs.set('excludeId', String(excludeId))
    if (type) qs.set('type', type)
    return request<{ symbol: string; platformId: number; available: number }>(
      `/transactions/available?${qs}`,
    )
  },

  // 资金
  listCashFlows: (filter: {
    platformId?: number
    from?: string
    to?: string
    type?: CashFlowType
    limit?: number
    offset?: number
  } = {}) => {
    const qs = new URLSearchParams()
    for (const [k, v] of Object.entries(filter)) {
      if (v !== undefined && v !== null && v !== '') qs.set(k, String(v))
    }
    const suffix = qs.toString() ? `?${qs}` : ''
    return request<{ items: CashFlow[]; total: number }>(`/cash-flows${suffix}`)
  },
  createCashFlow: (input: CashFlowInput) =>
    request<CashFlow>('/cash-flows', { method: 'POST', body: body(input) }),
  updateCashFlow: (id: number, input: CashFlowInput) =>
    request<CashFlow>(`/cash-flows/${id}`, { method: 'PATCH', body: body(input) }),
  deleteCashFlow: (id: number) => request<void>(`/cash-flows/${id}`, { method: 'DELETE' }),
  getFundsOverview: () => request<FundsOverview>('/cash-flows/overview'),

  // 组合
  getPortfolio: ({ refresh = false, includeSecurityTypes = false } = {}) => {
    const query = new URLSearchParams()
    if (refresh) query.set('refresh', '1')
    if (includeSecurityTypes) query.set('securityTypes', '1')
    return request<PortfolioResponse>(`/portfolio${query.size ? `?${query}` : ''}`)
  },
  getHoldingSecurityTypes: (includeClosed: boolean) =>
    request<HoldingSecurityTypes>(`/portfolio/security-types${includeClosed ? '?includeClosed=1' : ''}`),

  // 每日净值快照
  /**
   * 立即返回已有快照，缺的部分在后台补算，所以第一次请求常常拿到空序列加
   * `coverage.building = true`。界面要靠 getSnapshotStatus 轮询等它算完，
   * 而不是让这个请求一直挂着。
   */
  getSnapshots: (range: { from?: string; to?: string } = {}) => {
    const qs = new URLSearchParams()
    for (const [k, v] of Object.entries(range)) {
      if (v !== undefined && v !== null && v !== '') qs.set(k, String(v))
    }
    const suffix = qs.toString() ? `?${qs}` : ''
    return request<SnapshotSeries>(`/snapshots${suffix}`)
  },
  getSnapshotStatus: () => request<SnapshotStatus>('/snapshots/status'),
  rebuildSnapshots: (range: { from?: string; to?: string } = {}) =>
    request<SnapshotRebuildResult>('/snapshots/rebuild', {
      method: 'POST',
      body: body(range),
    }),

  // 行情
  refreshQuotes: () =>
    request<{ refreshed: number; failed: string[] }>('/quotes/refresh', { method: 'POST' }),
  setManualPrice: (symbol: string, price: number) =>
    request<unknown>(`/quotes/${encodeURIComponent(symbol)}/manual`, {
      method: 'PUT',
      body: body({ price }),
    }),
  clearManualPrice: (symbol: string) =>
    request<void>(`/quotes/${encodeURIComponent(symbol)}/manual`, { method: 'DELETE' }),

  // 历史价：按「标的 + 日期」补录，与上面的手动现价是两回事。
  // 手动现价只影响当前市值，历史价影响那一天的净值快照，改动后快照要重建。
  listManualHistoricalPrices: (symbol: string, range: { from?: string; to?: string } = {}) => {
    const qs = new URLSearchParams()
    for (const [k, v] of Object.entries(range)) {
      if (v !== undefined && v !== null && v !== '') qs.set(k, String(v))
    }
    const suffix = qs.toString() ? `?${qs}` : ''
    return request<{ items: ManualHistoricalPrice[] }>(
      `/quotes/${encodeURIComponent(symbol)}/history/manual${suffix}`,
    ).then((r) => r.items)
  },
  setManualHistoricalPrice: (symbol: string, date: string, price: number, note?: string | null) =>
    request<ManualHistoricalPrice>(
      `/quotes/${encodeURIComponent(symbol)}/history/${date}/manual`,
      { method: 'PUT', body: body(note ? { price, note } : { price }) },
    ),
  deleteManualHistoricalPrice: (symbol: string, date: string) =>
    request<void>(`/quotes/${encodeURIComponent(symbol)}/history/${date}/manual`, {
      method: 'DELETE',
    }),

  searchSymbols: (q: string) =>
    request<{ items: SymbolSearchResult[] }>(`/symbols/search?q=${encodeURIComponent(q)}`).then(
      (r) => r.items,
    ),

  // 加密货币。与股票走完全独立的一套接口，不共用行情、持仓、出入金
  getCryptoOverview: (refresh = false) =>
    request<CryptoOverview>(`/crypto/overview${refresh ? '?refresh=1' : ''}`),
  listCryptoCashFlows: () =>
    request<{ items: CryptoCashFlow[] }>('/crypto/cash-flows').then((r) => r.items),
  createCryptoCashFlow: (input: CryptoCashFlowInput) =>
    request<CryptoCashFlow>('/crypto/cash-flows', { method: 'POST', body: body(input) }),
  updateCryptoCashFlow: (id: number, input: CryptoCashFlowInput) =>
    request<CryptoCashFlow>(`/crypto/cash-flows/${id}`, { method: 'PATCH', body: body(input) }),
  deleteCryptoCashFlow: (id: number) =>
    request<void>(`/crypto/cash-flows/${id}`, { method: 'DELETE' }),

  listCryptoSnapshots: () =>
    request<{ items: CryptoSnapshot[] }>('/crypto/snapshots').then((r) => r.items),
  /**
   * 提交前先算一遍总值。缺价的币种必须在这一步暴露出来——快照存下去之后
   * 当时的价格就再也补不回来了，本模块不抓历史行情。
   */
  previewCryptoSnapshot: (holdings: CryptoHoldingInput[]) =>
    request<CryptoSnapshotPreview>('/crypto/snapshots/preview', {
      method: 'POST',
      body: body({ holdings }),
    }),
  createCryptoSnapshot: (input: CryptoSnapshotInput) =>
    request<CryptoSnapshot>('/crypto/snapshots', { method: 'POST', body: body(input) }),
  /** 整份替换持仓，不做增量合并——快照记的是整体状态，删掉的行就该消失 */
  updateCryptoSnapshot: (id: number, input: CryptoSnapshotInput) =>
    request<CryptoSnapshot>(`/crypto/snapshots/${id}`, { method: 'PUT', body: body(input) }),
  deleteCryptoSnapshot: (id: number) => request<void>(`/crypto/snapshots/${id}`, { method: 'DELETE' }),

  searchCryptoAssets: (q: string) =>
    request<{ items: CryptoAssetOption[] }>(`/crypto/search?q=${encodeURIComponent(q)}`).then(
      (r) => r.items,
    ),
  setCryptoManualPrice: (symbol: string, price: number) =>
    request<CryptoQuote>(`/crypto/quotes/${encodeURIComponent(symbol)}/manual-price`, {
      method: 'PUT',
      body: body({ price }),
    }),
  clearCryptoManualPrice: (symbol: string) =>
    request<void>(`/crypto/quotes/${encodeURIComponent(symbol)}/manual-price`, { method: 'DELETE' }),
}

export interface TransactionInput {
  platformId: number
  symbol: string
  type: TransactionType
  tradeDate: string
  quantity: number
  price: number
  fee: number
  note: string | null
}

/** 批量拆股：平台由后端按生效日前持仓决定，价格与费用恒为 0，都不出现在这里 */
export interface SplitInput {
  symbol: string
  /** 生效日 */
  tradeDate: string
  /** 换股比例：4:1 拆股为 4，1:10 合股为 0.1 */
  ratio: number
  note: string | null
}

export interface CashFlowInput {
  platformId: number
  type: CashFlowType
  amount: number
  date: string
  note: string | null
}

/** 加密出入金。没有 platformId——本模块不分交易所、不分钱包 */
export interface CryptoCashFlowInput {
  type: CryptoCashFlowType
  amount: number
  date: string
  note: string | null
}

export interface CryptoHoldingInput {
  symbol: string
  quantity: number
  /** 手填单价。填了就用它，不再去问行情；不填则后端按取价优先级自动取 */
  manualPrice?: number | null
}

export interface CryptoSnapshotInput {
  date: string
  note: string | null
  holdings: CryptoHoldingInput[]
}
