/**
 * 重建演示数据库。截图、演示、UI 评审都用它，与真实持仓完全隔离。
 *
 *   npm run seed:demo          重建 data/demo.db
 *   npm run dev:demo           带着演示库启动
 *
 * 为什么是脚本而不是一个 .db 文件：data/ 在 .gitignore 里（真实持仓不进版本库），
 * 所以二进制的演示库同样不会被跟踪，删一次就永远回不来了。写成脚本则可重建、
 * 可 diff、可在 review 里看出「演示数据改了什么」。
 *
 * **日期是相对今天算出来的**（如「14 个月前」），不写死年月日。写死的话，
 * 半年后再截图，持仓会显示成「持有 2 年」，XIRR 也跟着漂——演示数据会随时间腐坏。
 *
 * **行情全部来自正式数据源**。演示库使用与真实库相同的股票行情、历史日线和
 * 期权合约级日线；种子过程需要联网，也需要配置 MASSIVE_API_KEY。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const defaultDemoDb = path.join(root, 'data', 'demo.db')
const realDb = path.join(root, 'data', 'portfolio.db')
const dbFile = path.resolve(process.env.DEMO_DB ?? defaultDemoDb)
const dataDir = path.dirname(defaultDemoDb)

function samePath(a: string, b: string): boolean {
  const normalize = (p: string) => path.resolve(p).replaceAll('\\', '/').toLowerCase()
  return normalize(a) === normalize(b)
}

// 这是会删除目标文件的重建脚本。环境变量一旦误指向真实库，后果不可恢复；
// 除了明确保护 portfolio.db，自定义目标还必须留在本项目 data/ 下、文件名带 demo，
// 避免一个遗留的环境变量删除工作区外的任意同名文件。
const relativeToData = path.relative(dataDir, dbFile)
const insideData = relativeToData !== '' && !relativeToData.startsWith('..') && !path.isAbsolute(relativeToData)
if (samePath(dbFile, realDb) || !insideData || !path.basename(dbFile).toLowerCase().includes('demo')) {
  throw new Error(`拒绝重建非演示数据库：${dbFile}\n目标必须位于项目 data/ 目录、文件名包含 demo，且不能是 data/portfolio.db。`)
}

// db/index.ts 在模块加载时就打开库，所以路径要先于 import 设好
process.env.PORTFOLIO_DB = dbFile
await import('../server/src/config/env.ts')

// 每次重建都从空库开始：残留的旧数据会让「演示数据」逐渐变成一锅说不清的账
for (const suffix of ['', '-wal', '-shm']) {
  fs.rmSync(`${dbFile}${suffix}`, { force: true })
}

const { db, migrate } = await import('../server/src/db/index.ts')
const { createPlatform } = await import('../server/src/repo/platforms.ts')
const { insertTransaction } = await import('../server/src/repo/transactions.ts')
const { insertCashFlow } = await import('../server/src/repo/cash-flows.ts')
const { upsertInstrument } = await import('../server/src/repo/instruments.ts')
const { getQuotes } = await import('../server/src/services/quotes.ts')
const { fetchHistoricalPrices } = await import('../server/src/services/historical-quotes.ts')
const { rebuildSnapshots, currentTwr } = await import('../server/src/services/snapshots.ts')
const { buildOccSymbol } = await import('../server/src/domain/options.ts')

migrate()

/** N 个月前的今天，YYYY-MM-DD。演示数据的时间轴全部相对今天。 */
function monthsAgo(n: number, dayOfMonth?: number): string {
  const d = new Date()
  d.setDate(1) // 先归到 1 号，避免 3 月 31 日减一个月落到 3 月 3 日
  d.setMonth(d.getMonth() - n)
  d.setDate(dayOfMonth ?? 15)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

/** N 天后的今天，负数表示 N 天前。期权到期日要精确到天，按月取整不够用。 */
function daysFromToday(n: number): string {
  const d = new Date()
  d.setDate(d.getDate() + n)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

const platforms = {
  futu: createPlatform({ name: '富途', note: '主力账户' }),
  tiger: createPlatform({ name: '老虎', note: null }),
  ibkr: createPlatform({ name: '盈透', note: '美股期权与打新' }),
}

/** 演示用标的：只固定代码，名称与行情由正式数据源补齐。 */
const instruments = [
  { symbol: 'AAPL', name: 'Apple Inc', exchange: 'NASDAQ' },
  { symbol: 'MSFT', name: 'Microsoft Corp', exchange: 'NASDAQ' },
  { symbol: 'GOOGL', name: 'Alphabet Class A', exchange: 'NASDAQ' },
  { symbol: 'TSLA', name: 'Tesla Inc', exchange: 'NASDAQ' },
  { symbol: 'KO', name: 'Coca-Cola Co', exchange: 'NYSE' },
]

for (const i of instruments) {
  upsertInstrument({ symbol: i.symbol, name: i.name, exchange: i.exchange, currency: 'USD' })
}

const stockQuotes = await getQuotes(instruments.map((instrument) => instrument.symbol), { refresh: true })
const missingStockQuotes = instruments
  .map((instrument) => instrument.symbol)
  .filter((symbol) => stockQuotes.get(symbol)?.price === null || stockQuotes.get(symbol)?.price === undefined)
if (missingStockQuotes.length > 0) {
  throw new Error(`演示股票行情抓取失败：${missingStockQuotes.join(', ')}`)
}

/**
 * 交易流水。这组数据是刻意设计的，每一笔都在覆盖一种展示状态：
 *   AAPL   跨两个平台持有        → 合并持仓与展开明细
 *   MSFT   部分卖出后仍有持仓    → 浮动盈亏与已实现盈亏同时非零
 *   TSLA   完整清仓              → 「已清仓」列表与「卖光了也算总回报」
 *   KO     长期持有 + 两笔分红   → 股息率与「分红不动成本价」
 *
 * 盈透最后那笔 KO 买入是**卖出的 Put 被指派后买进的正股**，日期与下面 ASSIGN 那笔
 * 相同、价格就是行权价。被指派不自动生成正股流水，正股买卖始终是用户另录的一笔。
 */
const trades = [
  { p: platforms.futu, s: 'AAPL', t: 'BUY', d: monthsAgo(28, 12), q: 120, price: 172.4, fee: 1.2 },
  { p: platforms.futu, s: 'AAPL', t: 'BUY', d: monthsAgo(22, 4), q: 60, price: 220.85, fee: 1 },
  { p: platforms.futu, s: 'AAPL', t: 'DIVIDEND', d: monthsAgo(17, 10), q: 180, price: 0.25, fee: 6.75 },
  { p: platforms.futu, s: 'MSFT', t: 'BUY', d: monthsAgo(26, 21), q: 45, price: 425.6, fee: 1.5 },
  { p: platforms.futu, s: 'MSFT', t: 'SELL', d: monthsAgo(8, 18), q: 15, price: 498.2, fee: 1.4 },
  { p: platforms.tiger, s: 'AAPL', t: 'BUY', d: monthsAgo(18, 15), q: 40, price: 236.1, fee: 0.99 },
  { p: platforms.tiger, s: 'GOOGL', t: 'BUY', d: monthsAgo(23, 19), q: 90, price: 163.4, fee: 1.1 },
  { p: platforms.tiger, s: 'TSLA', t: 'BUY', d: monthsAgo(20, 7), q: 55, price: 289.9, fee: 1.3 },
  { p: platforms.tiger, s: 'TSLA', t: 'SELL', d: monthsAgo(5, 24), q: 55, price: 331.5, fee: 1.6 },
  { p: platforms.ibkr, s: 'KO', t: 'BUY', d: monthsAgo(29, 14), q: 300, price: 59.8, fee: 1 },
  { p: platforms.ibkr, s: 'KO', t: 'DIVIDEND', d: monthsAgo(13, 13), q: 300, price: 0.485, fee: 21.83 },
  { p: platforms.ibkr, s: 'KO', t: 'DIVIDEND', d: monthsAgo(7, 1), q: 300, price: 0.485, fee: 21.83 },
  { p: platforms.ibkr, s: 'MSFT', t: 'BUY', d: monthsAgo(12, 9), q: 20, price: 462.3, fee: 1 },
  { p: platforms.ibkr, s: 'KO', t: 'BUY', d: daysFromToday(-20), q: 100, price: 80, fee: 0 },
] as const

for (const t of trades) {
  insertTransaction({
    platformId: t.p.id,
    symbol: t.s,
    type: t.t,
    tradeDate: t.d,
    quantity: t.q,
    price: t.price,
    fee: t.fee,
    note: null,
  })
}

/**
 * 期权只保留一张 AAPL 多头。种子过程从 Massive 合约目录选择真实挂牌、
 * 行权价接近现价且确实有日线的 Call，避免构造不存在的合约污染净值快照。
 */
interface MassiveContract {
  ticker?: unknown
  expiration_date?: unknown
  strike_price?: unknown
  contract_type?: unknown
}

async function findDemoOption() {
  const apiKey = process.env.MASSIVE_API_KEY ?? process.env.POLYGON_API_KEY
  if (!apiKey) throw new Error('生成演示期权需要配置 MASSIVE_API_KEY')
  const spot = stockQuotes.get('AAPL')!.price!
  const url = new URL('https://api.massive.com/v3/reference/options/contracts')
  url.searchParams.set('underlying_ticker', 'AAPL')
  url.searchParams.set('contract_type', 'call')
  url.searchParams.set('expiration_date.gte', daysFromToday(45))
  url.searchParams.set('expiration_date.lte', daysFromToday(180))
  url.searchParams.set('strike_price.gte', String(Math.floor(spot * 0.9)))
  url.searchParams.set('strike_price.lte', String(Math.ceil(spot * 1.1)))
  url.searchParams.set('expired', 'false')
  url.searchParams.set('limit', '250')
  url.searchParams.set('apiKey', apiKey)

  const response = await fetch(url, { signal: AbortSignal.timeout(12_000) })
  const payload = await response.json() as { results?: MassiveContract[]; error?: unknown; message?: unknown }
  if (!response.ok || !Array.isArray(payload.results)) {
    throw new Error(`演示期权合约目录请求失败：${String(payload.error ?? payload.message ?? response.status)}`)
  }
  const candidates = payload.results
    .filter((contract) =>
      contract.contract_type === 'call' &&
      typeof contract.expiration_date === 'string' &&
      typeof contract.strike_price === 'number',
    )
    .sort((a, b) =>
      Math.abs((a.strike_price as number) - spot) - Math.abs((b.strike_price as number) - spot),
    )

  for (const contract of candidates.slice(0, 12)) {
    const option = {
      underlyingSymbol: 'AAPL',
      expiry: contract.expiration_date as string,
      strike: contract.strike_price as number,
      optionRight: 'CALL' as const,
    }
    const symbol = buildOccSymbol(option)
    const history = await fetchHistoricalPrices(symbol, 'OPTION', daysFromToday(-45), daysFromToday(0))
    const usable = history.filter((price) => price.close > 0)
    if (usable.length >= 3) return { symbol, option, history: usable }
  }
  throw new Error('Massive 未返回适合演示且具有近期日线的 AAPL Call')
}

const demoOption = await findDemoOption()
insertTransaction({
  platformId: platforms.ibkr.id,
  symbol: demoOption.symbol,
  type: 'BUY_TO_OPEN',
  tradeDate: demoOption.history[0].date,
  quantity: 1,
  price: demoOption.history[0].close,
  fee: 1.3,
  note: null,
})

/**
 * 资金流水：覆盖四种类型，且入金分散在不同时点，让 XIRR 有意义。
 *
 * **每个平台的余额在整条时间线上都不能变负**：一旦有一刻是负的，后端会判定
 * 「已录流水不足以重建现金」，整个现金账本降级成不存在——首页最大的那个数字
 * 从总资产退回总市值，资金页的收益率全部失效。加期权那批流水时，盈透一度支出
 * 超过入金，所以有了下面这笔 monthsAgo(6) 的入金。
 *
 * 额外保留一笔近期入金，让资金曲线能演示不同时间点追加本金后的收益口径。
 */
const cash = [
  { p: platforms.ibkr, t: 'DEPOSIT', a: 20000, d: monthsAgo(30, 1), n: '开户首笔' },
  { p: platforms.futu, t: 'DEPOSIT', a: 45000, d: monthsAgo(29, 1), n: '年终奖' },
  { p: platforms.futu, t: 'DEPOSIT', a: 35000, d: monthsAgo(26, 15), n: null },
  { p: platforms.tiger, t: 'DEPOSIT', a: 32000, d: monthsAgo(23, 10), n: '开户' },
  { p: platforms.tiger, t: 'DEPOSIT', a: 10000, d: monthsAgo(20, 1), n: null },
  { p: platforms.ibkr, t: 'DEPOSIT', a: 18000, d: monthsAgo(15, 10), n: '加仓资金' },
  { p: platforms.futu, t: 'INTEREST', a: 128.4, d: monthsAgo(12, 30), n: '闲置资金利息' },
  { p: platforms.ibkr, t: 'FEE', a: 25, d: monthsAgo(12, 1), n: '汇款手续费' },
  { p: platforms.ibkr, t: 'DEPOSIT', a: 10000, d: monthsAgo(6, 3), n: '期权账户资金' },
  { p: platforms.tiger, t: 'WITHDRAW', a: 15000, d: monthsAgo(4, 2), n: '取出付首付' },
  { p: platforms.futu, t: 'INTEREST', a: 96.2, d: monthsAgo(1, 30), n: null },
  { p: platforms.ibkr, t: 'DEPOSIT', a: 12000, d: daysFromToday(-30), n: '追加投资' },
] as const

for (const c of cash) {
  insertCashFlow({ platformId: c.p.id, type: c.t, amount: c.a, date: c.d, note: c.n })
}

const txCount = (db.prepare('SELECT COUNT(*) AS c FROM transactions').get() as { c: number }).c
const cashCount = (db.prepare('SELECT COUNT(*) AS c FROM cash_flows').get() as { c: number }).c

const refreshedQuotes = await getQuotes(
  [...instruments.map((instrument) => instrument.symbol), demoOption.symbol],
  { refresh: true },
)
const missingQuotes = [...refreshedQuotes]
  .filter(([, quote]) => quote.price === null || quote.stale)
  .map(([symbol]) => symbol)
if (missingQuotes.length > 0) throw new Error(`演示行情不完整：${missingQuotes.join(', ')}`)

const rebuild = await rebuildSnapshots()
const issueCount = (db.prepare('SELECT COUNT(*) AS c FROM snapshot_valuation_issues').get() as { c: number }).c
if (!rebuild.completed || issueCount > 0) {
  throw new Error(`演示净值快照不完整：${issueCount} 条估值问题`)
}
const twr = currentTwr()
if (twr.value === null) throw new Error(`演示 TWR 不可用：${String(twr.unavailable)}`)

console.log(`演示数据已重建：${path.relative(root, dbFile)}`)
console.log(`  ${Object.keys(platforms).length} 个平台、${txCount} 笔交易、${cashCount} 笔资金记录`)
console.log(`  股票与期权行情均来自正式数据源，期权合约：${demoOption.symbol}`)
console.log(`  已生成 ${rebuild.generated} 个完整净值快照，TWR 可用`)
console.log()
console.log(`启动：npm run dev:demo`)
