/**
 * 加密行情数据源。
 *
 * 单独成文件而不是塞进股票的 quote-sources.ts：两边的取价链路完全不同。股票是
 * CNBC 主源 + Nasdaq 备源，加密只有 CNBC 一个源——Nasdaq 对币种一律返回
 * 「Symbol not exists」，把它挂上去只会白白多等一轮超时。项目已有 key 的 Massive
 * 也不能用：当前套餐对加密只放行昨收，当日日线与快照全部 403，而昨收不能冒充现价。
 * 若将来升级到含加密快照的套餐，Massive 应当成为首选主源（代码映射 BTC → X:BTCUSD），
 * 已有的客户端与限流退避可以直接复用。
 *
 * CNBC 的币种走 Coin Metrics 通道，代码形如 BTC.CM=。这个供应商代码只出现在
 * 组装请求和解析响应的那一刻，本系统的领域模型和持久化层里只有裸符号 BTC。
 *
 * CNBC 给的是综合参考价，不是任一交易所的可成交价；对组合估值够用，界面不要把它
 * 描述成某个交易所的盘口价。其余候选源实测后都排掉了：CoinGecko 要 key 且用 slug、
 * 24h 涨跌是滚动窗口不等于自然日前收；Coinbase / Kraken 免 key 但只是单一交易所价，
 * 且它们的今日开盘同样不等于前收；Binance 地域可用性不稳；CryptoCompare 返回 401。
 * 别为了「零配置」拿交易所的 24 小时开盘价冒充前收，那是个看不出来的错误数字。
 */

import { chunk, getJson, parseNum, type FetchedQuote, type QuoteSource } from './quote-sources.js'

export interface CryptoAsset {
  /** 领域层用的裸符号，如 BTC */
  symbol: string
  name: string
  /** CNBC Coin Metrics 的代码，如 BTC.CM=。只在请求与解析时使用 */
  providerSymbol: string
}

/**
 * 内置币种清单，一份数据同时干三件事：新建快照时的候选、供应商代码映射、
 * 「这个币有没有自动行情」的判据。
 *
 * 只收 CNBC 同时给出现价和可信前收的币种。被排掉的几个及原因：
 * SUI、AVAX 有价格但没有前收，涨跌幅无从算起；SHIB 单价太小，前收字段被 CNBC
 * 格式化成 0.00，拿来算涨跌幅会得到 Infinity。
 *
 * 不在清单里的币照样可以持有，只是取不到自动行情，需要手填单价。
 */
export const CRYPTO_ASSETS: readonly CryptoAsset[] = (
  [
    ['BTC', 'Bitcoin', 'BTC.CM='],
    ['ETH', 'Ethereum', 'ETH.CM='],
    ['BNB', 'BNB', 'BNB.CM='],
    ['XRP', 'XRP', 'XRP.CM='],
    ['SOL', 'Solana', 'SOL.CM='],
    ['TRX', 'TRON', 'TRX.CM='],
    ['DOGE', 'Dogecoin', 'DOGE.CM='],
    ['ADA', 'Cardano', 'ADA.CM='],
    ['BCH', 'Bitcoin Cash', 'BCH.CM='],
    ['LINK', 'Chainlink', 'LINK.CM='],
    ['XLM', 'Stellar', 'XLM.CM='],
    ['LTC', 'Litecoin', 'LTC.CM='],
    ['DOT', 'Polkadot', 'DOT.CM='],
    ['UNI', 'Uniswap', 'UNI.CM='],
    ['DAI', 'Dai', 'DAI.CM='],
    ['CRO', 'Cronos', 'CRO.CM='],
    ['ETC', 'Ethereum Classic', 'ETC.CM='],
    ['USDT', 'Tether', 'USDT.CM='],
    ['USDC', 'USD Coin', 'USDC.CM='],
    ['HYPE', 'Hyperliquid', 'HYPE.CM='],
  ] as const
).map(([symbol, name, providerSymbol]) => ({ symbol, name, providerSymbol }))

const bySymbol = new Map(CRYPTO_ASSETS.map((a) => [a.symbol, a]))
const byProviderSymbol = new Map(CRYPTO_ASSETS.map((a) => [a.providerSymbol, a]))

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
      return asset ? [asset] : []
    })
    if (assets.length === 0) return []
    const url =
      'https://quote.cnbc.com/quote-html-webservice/restQuote/symbolType/symbol' +
      `?symbols=${assets.map((a) => encodeURIComponent(a.providerSymbol)).join('|')}` +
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
      const asset = providerSymbol ? byProviderSymbol.get(providerSymbol) : undefined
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

/**
 * 抓取加密行情。只有一个源，拿不到就是拿不到，没有备源可退。
 * 整体失败只记日志不抛错——上层会退回旧缓存或标记缺价，总比整页崩掉强。
 */
export async function fetchCryptoQuotes(
  symbols: readonly string[],
): Promise<Map<string, FetchedQuote>> {
  const result = new Map<string, FetchedQuote>()
  const wanted = [...new Set(symbols.map((s) => s.toUpperCase()))].filter((s) => bySymbol.has(s))
  if (wanted.length === 0) return result

  const batches = chunk(wanted, cryptoCnbcSource.batchSize)
  const settled = await Promise.allSettled(batches.map((b) => cryptoCnbcSource.fetch(b)))
  for (const s of settled) {
    if (s.status === 'fulfilled') {
      for (const q of s.value) result.set(q.symbol, q)
    } else {
      console.warn('[crypto-quotes] 批次失败:', s.reason?.message ?? s.reason)
    }
  }

  const missed = wanted.filter((s) => !result.has(s))
  if (missed.length > 0) console.warn(`[crypto-quotes] 未取到: ${missed.join(', ')}`)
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
