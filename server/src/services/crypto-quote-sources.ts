/**
 * 加密行情数据源。
 *
 * 单独成文件而不是塞进股票的 quote-sources.ts：两边的取价链路完全不同。股票是
 * CNBC 主源 + Nasdaq 备源；加密以 CNBC 为主，Binance 补充 BNSOL、WBETH 这类
 * CNBC 不收录但有公开交易对的资产。Nasdaq 对币种一律返回「Symbol not exists」，
 * 把它挂上去只会白白多等一轮超时。项目已有 key 的 Massive
 * 也不能用：当前套餐对加密只放行昨收，当日日线与快照全部 403，而昨收不能冒充现价。
 * 若将来升级到含加密快照的套餐，Massive 应当成为首选主源（代码映射 BTC → X:BTCUSD），
 * 已有的客户端与限流退避可以直接复用。
 *
 * CNBC 的币种走 Coin Metrics 通道，代码形如 BTC.CM=。这个供应商代码只出现在
 * 组装请求和解析响应的那一刻，本系统的领域模型和持久化层里只有裸符号 BTC。
 *
 * CNBC 给的是综合参考价，不是任一交易所的可成交价；对组合估值够用，界面不要把它
 * 描述成某个交易所的盘口价。Binance 补充源明确使用其现货成交价，并用已结束的 UTC
 * 日线计算前收，不拿滚动 24 小时开盘价冒充自然日前收。其余候选源实测后都排掉了：
 * CoinGecko 要 key 且用 slug；Coinbase / Kraken 免 key 但只是单一交易所价，且它们的
 * 今日开盘同样不等于前收；CryptoCompare 返回 401。
 * 别为了「零配置」拿交易所的 24 小时开盘价冒充前收，那是个看不出来的错误数字。
 */

import { chunk, getJson, parseNum, type FetchedQuote, type QuoteSource } from './quote-sources.js'

export interface CryptoAsset {
  /** 领域层用的裸符号，如 BTC */
  symbol: string
  name: string
  /** CNBC Coin Metrics 的代码，如 BTC.CM=。只在请求与解析时使用 */
  cnbcSymbol?: string
  /** Binance 现货交易对。当前只用于补充 CNBC 没有的资产 */
  binancePair?: string
}

/**
 * 内置币种清单，一份数据同时干三件事：新建快照时的候选、供应商代码映射、
 * 「这个币有没有自动行情」的判据。
 *
 * 只收至少一个数据源能同时给出现价和可信前收的币种。CNBC 被排掉的几个及原因：
 * SUI、AVAX 有价格但没有前收，涨跌幅无从算起；SHIB 单价太小，前收字段被 CNBC
 * 格式化成 0.00，拿来算涨跌幅会得到 Infinity。
 *
 * 不在清单里的币照样可以持有，只是取不到自动行情，需要手填单价。
 */
export const CRYPTO_ASSETS: readonly CryptoAsset[] = [
  { symbol: 'BTC', name: 'Bitcoin', cnbcSymbol: 'BTC.CM=' },
  { symbol: 'ETH', name: 'Ethereum', cnbcSymbol: 'ETH.CM=' },
  { symbol: 'BNB', name: 'BNB', cnbcSymbol: 'BNB.CM=' },
  { symbol: 'XRP', name: 'XRP', cnbcSymbol: 'XRP.CM=' },
  { symbol: 'SOL', name: 'Solana', cnbcSymbol: 'SOL.CM=' },
  { symbol: 'TRX', name: 'TRON', cnbcSymbol: 'TRX.CM=' },
  { symbol: 'DOGE', name: 'Dogecoin', cnbcSymbol: 'DOGE.CM=' },
  { symbol: 'ADA', name: 'Cardano', cnbcSymbol: 'ADA.CM=' },
  { symbol: 'BCH', name: 'Bitcoin Cash', cnbcSymbol: 'BCH.CM=' },
  { symbol: 'LINK', name: 'Chainlink', cnbcSymbol: 'LINK.CM=' },
  { symbol: 'XLM', name: 'Stellar', cnbcSymbol: 'XLM.CM=' },
  { symbol: 'LTC', name: 'Litecoin', cnbcSymbol: 'LTC.CM=' },
  { symbol: 'DOT', name: 'Polkadot', cnbcSymbol: 'DOT.CM=' },
  { symbol: 'UNI', name: 'Uniswap', cnbcSymbol: 'UNI.CM=' },
  { symbol: 'DAI', name: 'Dai', cnbcSymbol: 'DAI.CM=' },
  { symbol: 'CRO', name: 'Cronos', cnbcSymbol: 'CRO.CM=' },
  { symbol: 'ETC', name: 'Ethereum Classic', cnbcSymbol: 'ETC.CM=' },
  { symbol: 'USDT', name: 'Tether', cnbcSymbol: 'USDT.CM=' },
  { symbol: 'USDC', name: 'USD Coin', cnbcSymbol: 'USDC.CM=' },
  { symbol: 'HYPE', name: 'Hyperliquid', cnbcSymbol: 'HYPE.CM=' },
  { symbol: 'BNSOL', name: 'Binance Staked SOL', binancePair: 'BNSOLUSDT' },
  { symbol: 'WBETH', name: 'Wrapped Beacon ETH', binancePair: 'WBETHUSDT' },
]

const bySymbol = new Map(CRYPTO_ASSETS.map((a) => [a.symbol, a]))
const byCnbcSymbol = new Map(
  CRYPTO_ASSETS.flatMap((a) => (a.cnbcSymbol ? [[a.cnbcSymbol, a] as const] : [])),
)

/** 该币种是否有自动行情。清单外的币种只能手填单价 */
export function hasAutoQuote(symbol: string): boolean {
  return bySymbol.has(symbol.toUpperCase())
}

export function findCryptoAsset(symbol: string): CryptoAsset | undefined {
  return bySymbol.get(symbol.toUpperCase())
}

/**
 * CNBC 返回的名称带供应商后缀，如「Bitcoin / USD Coin Metrics」。
 * 后缀是通道信息不是币种信息，存进库里只会让每一处显示都拖着一条尾巴。
 */
function cleanCryptoName(name: string | null, fallback: string): string {
  return name?.replace(/\s*\/\s*USD(?:\s+Coin Metrics)?\s*$/i, '').trim() || fallback
}

/** CNBC Coin Metrics。领域层始终只看到裸符号，供应商代码不落库 */
export const cryptoCnbcSource: QuoteSource = {
  name: 'cnbc-crypto',
  batchSize: 40,
  async fetch(symbols) {
    const assets = symbols.flatMap((s) => {
      const asset = bySymbol.get(s.toUpperCase())
      return asset?.cnbcSymbol ? [asset] : []
    })
    if (assets.length === 0) return []
    const url =
      'https://quote.cnbc.com/quote-html-webservice/restQuote/symbolType/symbol' +
      `?symbols=${assets.map((a) => encodeURIComponent(a.cnbcSymbol!)).join('|')}` +
      '&requestMethod=itv&noform=1&partnerId=2&fund=1&exthrs=1&output=json&events=1'
    const json = (await getJson(url)) as {
      FormattedQuoteResult?: { FormattedQuote?: Record<string, unknown>[] }
    }
    const rows = json.FormattedQuoteResult?.FormattedQuote ?? []
    const out: FetchedQuote[] = []
    for (const row of rows) {
      // code 非 0 是 CNBC 对未知代码的应答，字段全空，收下只会写入一行空行情
      if (row.code !== 0 && row.code !== '0') continue
      const providerSymbol = typeof row.symbol === 'string' ? row.symbol.toUpperCase() : null
      const asset = providerSymbol ? byCnbcSymbol.get(providerSymbol) : undefined
      const price = parseNum(row.last)
      const prevClose = parseNum(row.previous_day_closing)
      // 前收缺失的币种整行丢弃：留下来会让涨跌幅无从计算
      if (!asset || price === null || prevClose === null) continue
      out.push({
        symbol: asset.symbol,
        price,
        prevClose,
        marketTime: typeof row.last_time === 'string' ? row.last_time : null,
        name: cleanCryptoName(typeof row.name === 'string' ? row.name : null, asset.name),
        exchange: 'CNBC Coin Metrics',
        currency: 'USD',
        source: 'cnbc',
      })
    }
    return out
  },
}

type BinanceKline = readonly unknown[]

/** 最后一行是当前 UTC 日，倒数第二行才是已经结束、不会再变的昨日收盘。 */
export function parseBinanceKlines(value: unknown): { current: number; previous: number } | null {
  if (!Array.isArray(value) || value.length < 2) return null
  const previousRow = value.at(-2)
  const currentRow = value.at(-1)
  if (!Array.isArray(previousRow) || !Array.isArray(currentRow)) return null
  const previous = parseNum((previousRow as BinanceKline)[4])
  const current = parseNum((currentRow as BinanceKline)[4])
  return previous === null || current === null ? null : { current, previous }
}

/**
 * Binance 公开现货行情。
 *
 * BNSOL、WBETH 只有兑 USDT 的活跃交易对。这里再取 CNBC 的 USDT/USD，把现价和
 * 前收都换成美元；否则稳定币轻微脱锚时，总资产会被系统性高估或低估。
 */
export const cryptoBinanceSource: QuoteSource = {
  name: 'binance-crypto',
  batchSize: 20,
  async fetch(symbols) {
    const assets = symbols.flatMap((s) => {
      const asset = bySymbol.get(s.toUpperCase())
      return asset?.binancePair ? [asset] : []
    })
    if (assets.length === 0) return []

    const [usdt] = await cryptoCnbcSource.fetch(['USDT'])
    if (!usdt || usdt.prevClose === null) return []

    const settled = await Promise.allSettled(
      assets.map(async (asset) => {
        const url =
          'https://data-api.binance.vision/api/v3/klines' +
          `?symbol=${encodeURIComponent(asset.binancePair!)}` +
          '&interval=1d&limit=2'
        const prices = parseBinanceKlines(await getJson(url))
        if (!prices) return null
        return {
          symbol: asset.symbol,
          price: prices.current * usdt.price,
          prevClose: prices.previous * usdt.prevClose!,
          marketTime: null,
          name: asset.name,
          exchange: 'Binance',
          currency: 'USD',
          source: 'binance',
        } satisfies FetchedQuote
      }),
    )

    return settled.flatMap((result) =>
      result.status === 'fulfilled' && result.value ? [result.value] : [],
    )
  },
}

/**
 * 按优先级抓取加密行情。CNBC 先覆盖主流币，剩余资产交给 Binance 补充源。
 * 整体失败只记日志不抛错——上层会退回旧缓存或标记缺价，总比整页崩掉强。
 */
export async function fetchCryptoQuotes(
  symbols: readonly string[],
): Promise<Map<string, FetchedQuote>> {
  const result = new Map<string, FetchedQuote>()
  const wanted = [...new Set(symbols.map((s) => s.toUpperCase()))].filter((s) => bySymbol.has(s))
  if (wanted.length === 0) return result

  let pending = wanted
  for (const source of [cryptoCnbcSource, cryptoBinanceSource]) {
    if (pending.length === 0) break
    const batches = chunk(pending, source.batchSize)
    const settled = await Promise.allSettled(batches.map((b) => source.fetch(b)))
    for (const s of settled) {
      if (s.status === 'fulfilled') {
        for (const q of s.value) result.set(q.symbol, q)
      } else {
        console.warn(`[crypto-quotes] ${source.name} 批次失败:`, s.reason?.message ?? s.reason)
      }
    }
    pending = pending.filter((s) => !result.has(s))
  }

  if (pending.length > 0) console.warn(`[crypto-quotes] 未取到: ${pending.join(', ')}`)
  return result
}

export interface CryptoSearchResult {
  symbol: string
  name: string
}

/**
 * 币种候选。只在内置清单里匹配，不联网——清单本来就是「有自动行情的币种」的
 * 全集，联网搜出清单外的币种反而是在提示一个取不到价的选择。
 */
export function searchCryptoSymbols(query: string): CryptoSearchResult[] {
  const q = query.trim().toUpperCase()
  if (q === '') return CRYPTO_ASSETS.map((a) => ({ symbol: a.symbol, name: a.name }))
  return CRYPTO_ASSETS.filter(
    (a) => a.symbol.includes(q) || a.name.toUpperCase().includes(q),
  )
    // 代码前缀命中排最前，其次是代码包含，最后才是靠名字匹配上的
    .sort((a, b) => score(b, q) - score(a, q))
    .map((a) => ({ symbol: a.symbol, name: a.name }))
}

function score(asset: CryptoAsset, q: string): number {
  if (asset.symbol === q) return 3
  if (asset.symbol.startsWith(q)) return 2
  if (asset.symbol.includes(q)) return 1
  return 0
}
