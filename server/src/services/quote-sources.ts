/**
 * 行情数据源。
 *
 * 为什么不是 Yahoo：Yahoo 的 v8/chart 从本机 Node 请求一律返回 403（同样的 UA 用 curl 却是 200），
 * 差异出在 TLS 指纹层面，靠改请求头绕不过去。所以主源改用 CNBC —— 它一次请求就能批量取
 * 几十个代码，且现价、前收、名称、币种齐全。Nasdaq 作为备源逐个补齐 CNBC 拿不到的代码。
 *
 * 每个源都实现同一个 QuoteSource 接口，将来换源或加源只需在 SOURCES 里增删。
 */

import type { SecurityType } from '../domain/types.js'

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0 Safari/537.36'
const TIMEOUT_MS = 12_000

export interface FetchedQuote {
  symbol: string
  price: number
  prevClose: number | null
  marketTime: string | null
  name: string | null
  exchange: string | null
  currency: string | null
  source: string
  securityType?: SecurityType | null
}

export interface QuoteSource {
  name: string
  /** 单次调用能处理的代码数上限 */
  batchSize: number
  fetch(symbols: readonly string[]): Promise<FetchedQuote[]>
}

const headers = { 'User-Agent': UA, Accept: 'application/json' }

/** "$206.84" / "1,234.56" / "+11.36" → 数字；无法解析返回 null */
export function parseNum(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null
  if (typeof v !== 'string') return null
  const cleaned = v.replace(/[$,%\s+]/g, '').replace(/,/g, '')
  if (cleaned === '' || cleaned === 'N/A' || cleaned === '--') return null
  const n = Number(cleaned)
  return Number.isFinite(n) ? n : null
}

export async function getJson(url: string): Promise<unknown> {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return res.json()
}

const CNBC_BATCH_SIZE = 40

async function fetchCnbcRows(symbols: readonly string[]): Promise<Record<string, unknown>[]> {
  const url =
    'https://quote.cnbc.com/quote-html-webservice/restQuote/symbolType/symbol' +
    `?symbols=${symbols.map(encodeURIComponent).join('|')}` +
    '&requestMethod=itv&noform=1&partnerId=2&fund=1&exthrs=1&output=json&events=1'
  const json = (await getJson(url)) as {
    FormattedQuoteResult?: { FormattedQuote?: Record<string, unknown>[] }
  }
  const rows = json?.FormattedQuoteResult?.FormattedQuote
  return Array.isArray(rows) ? rows.filter((row) => row && typeof row === 'object') : []
}

function cnbcSecurityType(row: Record<string, unknown>): SecurityType | null {
  const subtype = typeof row.subType === 'string' ? row.subType.trim() : ''
  if (row.type === 'ETF' || /^(ETF|Exchange Traded Fund)$/i.test(subtype)) return 'ETF'
  if (row.type === 'STOCK' && /stock|depositary|deposit receipt|\bADR\b/i.test(subtype)) return 'STOCK'
  return null
}

function cnbcSymbol(row: Record<string, unknown>): string | null {
  if (row.code !== 0 && row.code !== '0') return null
  return typeof row.symbol === 'string' ? row.symbol.toUpperCase() : null
}

/** CNBC：主源。一次请求批量返回，字段最全。 */
const cnbcSource: QuoteSource = {
  name: 'cnbc',
  batchSize: CNBC_BATCH_SIZE,
  async fetch(symbols) {
    if (symbols.length === 0) return []
    const rows = await fetchCnbcRows(symbols)

    const out: FetchedQuote[] = []
    for (const row of rows) {
      const symbol = cnbcSymbol(row)
      const price = parseNum(row.last)
      if (!symbol || price === null) continue

      out.push({
        symbol,
        price,
        prevClose: parseNum(row.previous_day_closing),
        marketTime: typeof row.last_time === 'string' ? row.last_time : null,
        name: typeof row.name === 'string' ? row.name : null,
        exchange: typeof row.exchange === 'string' ? row.exchange : null,
        currency: typeof row.currencyCode === 'string' ? row.currencyCode : null,
        source: 'cnbc',
        securityType: cnbcSecurityType(row),
      })
    }
    return out
  },
}

interface NasdaqQuoteResponse {
  data?: {
    symbol?: string
    companyName?: string
    exchange?: string
    primaryData?: Record<string, unknown>
  }
  status?: { bCodeMessage?: { code?: number; errorMessage?: string }[] | null }
}

async function fetchNasdaqInstrument(symbol: string) {
  const url = `https://api.nasdaq.com/api/quote/${encodeURIComponent(symbol)}/info`
  const stock = (await getJson(`${url}?assetclass=stocks`)) as NasdaqQuoteResponse
  const unknownStock = stock.status?.bCodeMessage?.some(
    (issue) => issue.code === 1001 || /symbol not exists/i.test(issue.errorMessage ?? ''),
  )
  // 类型未知时先查股票端点。只有明确未收录时才查 ETF。
  if (unknownStock) {
    const etf = (await getJson(`${url}?assetclass=etf`)) as NasdaqQuoteResponse
    return { data: etf.data, securityType: 'ETF' as const }
  }
  return { data: stock.data, securityType: 'STOCK' as const }
}

/** Nasdaq：备源，一次只能查一个代码。 */
const nasdaqSource: QuoteSource = {
  name: 'nasdaq',
  batchSize: 1,
  async fetch(symbols) {
    const symbol = symbols[0]
    if (!symbol) return []
    const { data, securityType } = await fetchNasdaqInstrument(symbol)
    const price = parseNum(data?.primaryData?.lastSalePrice)
    if (!data || price === null) return []

    // Nasdaq 只给涨跌额，前收要倒推
    const netChange = parseNum(data.primaryData?.netChange)
    return [
      {
        symbol: (data.symbol ?? symbol).toUpperCase(),
        price,
        prevClose: netChange === null ? null : price - netChange,
        marketTime:
          typeof data.primaryData?.lastTradeTimestamp === 'string'
            ? data.primaryData.lastTradeTimestamp
            : null,
        name: data.companyName ?? null,
        exchange: data.exchange ?? null,
        currency: 'USD',
        source: 'nasdaq',
        securityType,
      },
    ]
  },
}

/** 按优先级排列，前面的源拿不到的代码才交给后面的源 */
const SOURCES: QuoteSource[] = [cnbcSource, nasdaqSource]

export function chunk<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = []
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size))
  return out
}

/** 补录旧持仓的证券类型，允许没有现价的标的返回元数据。 */
export async function lookupSecurityTypes(symbols: readonly string[]): Promise<Map<string, SecurityType>> {
  const wanted = new Set(symbols)
  const result = new Map<string, SecurityType>()
  for (const group of chunk(chunk([...wanted], CNBC_BATCH_SIZE), 4)) {
    const settled = await Promise.allSettled(group.map(fetchCnbcRows))
    for (const batch of settled) {
      if (batch.status !== 'fulfilled') continue
      for (const row of batch.value) {
        const symbol = cnbcSymbol(row)
        const type = cnbcSecurityType(row)
        if (symbol && wanted.has(symbol) && type !== null) result.set(symbol, type)
      }
    }
  }
  const missing = [...wanted].filter((symbol) => !result.has(symbol))
  for (const group of chunk(missing, 4)) {
    await Promise.allSettled(group.map(async (symbol) => {
      const { data, securityType } = await fetchNasdaqInstrument(symbol)
      if (typeof data?.symbol === 'string' && data.symbol.toUpperCase() === symbol) {
        result.set(symbol, securityType)
      }
    }))
  }
  return result
}

/**
 * 依次尝试各数据源，返回所有取到的行情。
 * 单个源整体失败只记日志不抛错——总比整页崩掉强，取不到的代码会走缓存或标记缺价。
 */
export async function fetchQuotes(symbols: readonly string[]): Promise<Map<string, FetchedQuote>> {
  const result = new Map<string, FetchedQuote>()
  let pending = [...new Set(symbols.map((s) => s.toUpperCase()))]

  for (const source of SOURCES) {
    if (pending.length === 0) break
    const batches = chunk(pending, source.batchSize)
    // 备源批大小为 1，会产生多个批次，限制并发避免被限流
    for (const group of chunk(batches, 4)) {
      const settled = await Promise.allSettled(group.map((b) => source.fetch(b)))
      for (const s of settled) {
        if (s.status === 'fulfilled') {
          for (const q of s.value) result.set(q.symbol, q)
        } else {
          console.warn(`[quotes] ${source.name} 批次失败:`, s.reason?.message ?? s.reason)
        }
      }
    }
    const missed = pending.filter((s) => !result.has(s))
    if (missed.length > 0 && missed.length < pending.length) {
      console.warn(`[quotes] ${source.name} 未覆盖 ${missed.join(', ')}，尝试下一个数据源`)
    }
    pending = missed
  }

  if (pending.length > 0) {
    console.warn(`[quotes] 所有数据源均未取到: ${pending.join(', ')}`)
  }
  return result
}

export interface SymbolSearchResult {
  symbol: string
  name: string | null
  exchange: string | null
  type: string | null
}

/**
 * 代码搜索。Yahoo 的 search 接口同样 403，改用 Nasdaq 的全量清单（约 7000 条、2MB），
 * 首次拉取后在内存缓存 24 小时，之后搜索完全走本地，不再有网络延迟。
 */
let listingCache: { rows: SymbolSearchResult[]; at: number } | null = null
const LISTING_TTL_MS = 24 * 60 * 60 * 1000

async function loadListing(): Promise<SymbolSearchResult[]> {
  if (listingCache && Date.now() - listingCache.at < LISTING_TTL_MS) return listingCache.rows
  const url = 'https://api.nasdaq.com/api/screener/stocks?tableonly=true&limit=25000&download=true'
  const json = (await getJson(url)) as { data?: { rows?: Record<string, unknown>[] } }
  if (!Array.isArray(json?.data?.rows) || json.data.rows.length === 0) {
    throw new Error('股票清单响应为空或格式不正确')
  }
  const rows = json.data.rows
    .filter((r) => typeof r.symbol === 'string')
    .map((r) => ({
      symbol: (r.symbol as string).trim().toUpperCase(),
      name: typeof r.name === 'string' ? r.name.trim() : null,
      // 该清单接口不返回交易所字段，保持 null；联想框改为展示行业
      exchange: null,
      type: typeof r.sector === 'string' && r.sector ? (r.sector as string) : null,
    }))
  if (rows.length === 0) throw new Error('股票清单没有有效代码')
  listingCache = { rows, at: Date.now() }
  console.log(`[quotes] 已缓存 ${rows.length} 条美股代码清单`)
  return rows
}

/** 精确匹配行业，不使用联想搜索的截断或模糊匹配结果。 */
export async function lookupIndustries(symbols: readonly string[]): Promise<Map<string, string | null>> {
  const wanted = new Set(symbols)
  return new Map((await loadListing()).filter((r) => wanted.has(r.symbol)).map((r) => [
    r.symbol, r.type && !/^(n\/a|na|none)$/i.test(r.type.trim()) ? r.type.trim() : null,
  ]))
}

export async function searchSymbols(query: string): Promise<SymbolSearchResult[]> {
  const q = query.trim().toUpperCase()
  if (!q) return []
  let rows: SymbolSearchResult[]
  try {
    rows = await loadListing()
  } catch (err) {
    console.warn('[quotes] 代码清单加载失败:', err instanceof Error ? err.message : err)
    return []
  }

  // 排序：代码完全匹配 > 代码前缀匹配 > 名称匹配
  const scored: { row: SymbolSearchResult; score: number }[] = []
  for (const row of rows) {
    let score = -1
    if (row.symbol === q) score = 0
    else if (row.symbol.startsWith(q)) score = 1
    else if (row.name?.toUpperCase().startsWith(q)) score = 2
    else if (row.name?.toUpperCase().includes(q)) score = 3
    else if (row.symbol.includes(q)) score = 4
    if (score >= 0) scored.push({ row, score })
    if (scored.length > 400) break
  }
  return scored
    .sort((a, b) => a.score - b.score || a.row.symbol.localeCompare(b.row.symbol))
    .slice(0, 12)
    .map((s) => s.row)
}
