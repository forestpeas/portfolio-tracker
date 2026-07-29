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
 * **价格全部写死为手动价**。跑行情源会让每次截图的数字都不一样，评审时无法
 * 判断「这个数变了」是改动引起的还是行情涨跌引起的。手动价还能离线跑。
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

// 每次重建都从空库开始：残留的旧数据会让「演示数据」逐渐变成一锅说不清的账
for (const suffix of ['', '-wal', '-shm']) {
  fs.rmSync(`${dbFile}${suffix}`, { force: true })
}

const { db, migrate } = await import('../server/src/db/index.ts')
const { createPlatform } = await import('../server/src/repo/platforms.ts')
const { insertTransaction } = await import('../server/src/repo/transactions.ts')
const { insertCashFlow } = await import('../server/src/repo/cash-flows.ts')
const { upsertInstrument } = await import('../server/src/repo/instruments.ts')
const { setManualPrice } = await import('../server/src/services/quotes.ts')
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

/** 演示用标的：名称与手动价写死，不联网 */
const instruments = [
  { symbol: 'AAPL', name: 'Apple Inc', exchange: 'NASDAQ', price: 333.02 },
  { symbol: 'MSFT', name: 'Microsoft Corp', exchange: 'NASDAQ', price: 381.7 },
  { symbol: 'NVDA', name: 'NVIDIA Corp', exchange: 'NASDAQ', price: 206.84 },
  { symbol: 'GOOGL', name: 'Alphabet Class A', exchange: 'NASDAQ', price: 319.74 },
  { symbol: 'TSLA', name: 'Tesla Inc', exchange: 'NASDAQ', price: 313.03 },
  { symbol: 'KO', name: 'Coca-Cola Co', exchange: 'NYSE', price: 82.25 },
]

for (const i of instruments) {
  upsertInstrument({ symbol: i.symbol, name: i.name, exchange: i.exchange, currency: 'USD' })
  setManualPrice(i.symbol, i.price)
}

/**
 * 交易流水。这组数据是刻意设计的，每一笔都在覆盖一种展示状态：
 *   AAPL   跨两个平台持有        → 合并持仓与展开明细
 *   MSFT   部分卖出后仍有持仓    → 浮动盈亏与已实现盈亏同时非零
 *   NVDA   两个平台成本差异悬殊  → 展开后能看出加权均价的意义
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
  { p: platforms.futu, s: 'NVDA', t: 'BUY', d: monthsAgo(25, 3), q: 200, price: 110.2, fee: 2 },
  { p: platforms.tiger, s: 'AAPL', t: 'BUY', d: monthsAgo(18, 15), q: 40, price: 236.1, fee: 0.99 },
  { p: platforms.tiger, s: 'GOOGL', t: 'BUY', d: monthsAgo(23, 19), q: 90, price: 163.4, fee: 1.1 },
  { p: platforms.tiger, s: 'TSLA', t: 'BUY', d: monthsAgo(20, 7), q: 55, price: 289.9, fee: 1.3 },
  { p: platforms.tiger, s: 'TSLA', t: 'SELL', d: monthsAgo(5, 24), q: 55, price: 331.5, fee: 1.6 },
  { p: platforms.ibkr, s: 'NVDA', t: 'BUY', d: monthsAgo(15, 22), q: 80, price: 98.6, fee: 1 },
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
 * 期权演示合约，全部记在盈透（那个账户的备注就是「美股期权与打新」）。
 * 每张合约各覆盖一种展示状态：
 *
 * 买入的（多头）
 *   AAPL   远期未到期            → 普通期权持仓，权利金浮盈；另有一笔卖出平仓
 *   NVDA   7 天内到期            → 临期标签与「还剩 N 天」倒计时
 *   TSLA   已过到期日但还挂着    → 「到期不会自动平仓」的整块提醒
 *   MSFT   已录到期作废          → 已清仓列表，权利金全额计入已实现亏损
 *
 * 卖出的（空头，张数为负，市值是「买回来要付多少」）
 *   KO 85 Call    备兑，浮盈      → COVERED 标签，占用 300 股正股；另有一笔买入平仓
 *   KO 75 Put     现金担保        → CASH_SECURED 标签，占用 $7,500 现金
 *   GOOGL Call    裸卖 + 临期 + 浮亏 → NAKED_OR_MARGIN 标签与「亏损没有上限」提醒
 *   KO 82.5 Call  过期未了结      → 空头版待办：该去录到期作废或被指派
 *   KO 80 Put     已被指派        → ASSIGN 流水，权利金全额转已实现收益
 *
 * **裸卖那张故意用 GOOGL**：老虎账户里有 90 股 GOOGL，但覆盖只认同平台的正股，
 * 盈透一股没有，所以它是裸卖。这条规则光看文字容易以为「我持有正股就算备兑」。
 *
 * **卖 Put 的现金担保只有 KO 摆得下**：担保金额是行权价 × 100，KO 的 $75 对应
 * $7,500，换成三百多块的 AAPL 就要三万多，演示账户里放这么多闲置现金反而失真。
 *
 * **到期日按天算而不是按月**：临期高亮的阈值是 7 天，用 monthsAgo 那种按月取整的
 * 日期根本落不进这个窗口，演示库里就永远看不到这个状态。
 *
 * 价格同样写死手动价，但理由和股票那批不一样：股票是为了截图数字稳定，期权是
 * 产品本身就不抓期权行情——手动价是它唯一的估值来源。
 */
const contracts = {
  aapl: { underlyingSymbol: 'AAPL', expiry: daysFromToday(120), strike: 340, optionRight: 'CALL' },
  nvda: { underlyingSymbol: 'NVDA', expiry: daysFromToday(5), strike: 210, optionRight: 'CALL' },
  tsla: { underlyingSymbol: 'TSLA', expiry: daysFromToday(-4), strike: 300, optionRight: 'PUT' },
  msft: { underlyingSymbol: 'MSFT', expiry: daysFromToday(-40), strike: 400, optionRight: 'CALL' },
  koCall: { underlyingSymbol: 'KO', expiry: daysFromToday(45), strike: 85, optionRight: 'CALL' },
  koPut: { underlyingSymbol: 'KO', expiry: daysFromToday(25), strike: 75, optionRight: 'PUT' },
  googl: { underlyingSymbol: 'GOOGL', expiry: daysFromToday(4), strike: 340, optionRight: 'CALL' },
  koStale: { underlyingSymbol: 'KO', expiry: daysFromToday(-3), strike: 82.5, optionRight: 'CALL' },
  koAssigned: { underlyingSymbol: 'KO', expiry: daysFromToday(-20), strike: 80, optionRight: 'PUT' },
} as const

const occ = Object.fromEntries(
  Object.entries(contracts).map(([key, c]) => [key, buildOccSymbol(c)]),
) as Record<keyof typeof contracts, string>

// 张数、价格都按「每股权利金」记：1 张 = 100 股，成本是这里填的数的 100 倍
//
// AAPL 与 KO $85 Call 各多开一张再平掉一张，是为了让四个方向在流水页上都出现一次：
// 只有开仓的话，「卖出平仓」和「买入平仓」两个标签在演示库里永远看不到，而它们
// 恰好是最容易和开仓混淆的一对。平掉后各自剩下的张数与只开仓时一致。
const optionTrades = [
  { s: occ.aapl, t: 'BUY_TO_OPEN', d: monthsAgo(3, 8), q: 3, price: 12.5, fee: 3.9 },
  { s: occ.nvda, t: 'BUY_TO_OPEN', d: monthsAgo(2, 12), q: 3, price: 9.2, fee: 3.9 },
  { s: occ.tsla, t: 'BUY_TO_OPEN', d: monthsAgo(2, 20), q: 1, price: 7.8, fee: 1.3 },
  { s: occ.msft, t: 'BUY_TO_OPEN', d: monthsAgo(5, 6), q: 2, price: 6, fee: 2.6 },
  // 到期作废：张数归零，剩余权利金全部转成已实现亏损，且不产生现金
  { s: occ.msft, t: 'EXPIRE', d: contracts.msft.expiry, q: 2, price: 0, fee: 0 },
  // 卖出平仓：多头减一张，差价结算成已实现盈亏，剩下的均价不变
  { s: occ.aapl, t: 'SELL_TO_CLOSE', d: monthsAgo(1, 6), q: 1, price: 16.3, fee: 1.3 },
  // 卖出开仓：权利金当场进现金，持仓变负
  { s: occ.koAssigned, t: 'SELL_TO_OPEN', d: daysFromToday(-50), q: 1, price: 1.4, fee: 0.65 },
  { s: occ.koStale, t: 'SELL_TO_OPEN', d: daysFromToday(-38), q: 1, price: 0.95, fee: 0.65 },
  { s: occ.koCall, t: 'SELL_TO_OPEN', d: daysFromToday(-25), q: 4, price: 1.15, fee: 2.6 },
  // 被指派：期权空头归零，收到的净权利金全部成为已实现收益。买进的 100 股 KO 是
  // 上面 trades 里那笔独立的正股流水——指派不会替用户生成它，权利金也不滚进正股成本
  { s: occ.koAssigned, t: 'ASSIGN', d: contracts.koAssigned.expiry, q: 1, price: 0, fee: 0 },
  { s: occ.googl, t: 'SELL_TO_OPEN', d: daysFromToday(-18), q: 1, price: 3.9, fee: 0.65 },
  { s: occ.koPut, t: 'SELL_TO_OPEN', d: daysFromToday(-15), q: 1, price: 1.05, fee: 0.65 },
  // 买入平仓：花钱把一张卖出的合约买回来，权利金差额成为已实现收益
  { s: occ.koCall, t: 'BUY_TO_CLOSE', d: daysFromToday(-9), q: 1, price: 0.78, fee: 0.65 },
] as const

for (const t of optionTrades) {
  insertTransaction({
    platformId: platforms.ibkr.id,
    symbol: t.s,
    type: t.t,
    tradeDate: t.d,
    quantity: t.q,
    price: t.price,
    fee: t.fee,
    note: null,
  })
}

// 已了结的那两张不设价：它们不再有回补负债，一个现价只会让人以为还能交易
setManualPrice(occ.aapl, 18.4)
setManualPrice(occ.nvda, 2.15)
setManualPrice(occ.tsla, 0.35)
// 空头现价即「买回来的价钱」：低于卖出价就是浮盈，GOOGL 那张涨上去了所以是浮亏
setManualPrice(occ.koCall, 0.72)
setManualPrice(occ.koPut, 0.6)
setManualPrice(occ.googl, 6.1)
setManualPrice(occ.koStale, 0.02)

/**
 * 资金流水：覆盖四种类型，且入金分散在不同时点，让 XIRR 有意义。
 *
 * **每个平台的余额在整条时间线上都不能变负**：一旦有一刻是负的，后端会判定
 * 「已录流水不足以重建现金」，整个现金账本降级成不存在——首页最大的那个数字
 * 从总资产退回总市值，资金页的收益率全部失效。加期权那批流水时，盈透一度支出
 * 超过入金，所以有了下面这笔 monthsAgo(6) 的入金。
 *
 * 盈透最后那笔入金还有第二个作用：卖出的 Put 只有在同平台留着行权价 × 100 的
 * 闲置现金时才算现金担保，钱不够就会掉到「裸卖 / 保证金」。被指派买进 100 股 KO
 * 已经花掉 $8,000，不补这笔的话余额还会变负。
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
  { p: platforms.ibkr, t: 'DEPOSIT', a: 12000, d: daysFromToday(-30), n: '卖权担保金' },
] as const

for (const c of cash) {
  insertCashFlow({ platformId: c.p.id, type: c.t, amount: c.a, date: c.d, note: c.n })
}

const txCount = (db.prepare('SELECT COUNT(*) AS c FROM transactions').get() as { c: number }).c
const cashCount = (db.prepare('SELECT COUNT(*) AS c FROM cash_flows').get() as { c: number }).c

console.log(`演示数据已重建：${path.relative(root, dbFile)}`)
console.log(`  ${Object.keys(platforms).length} 个平台、${txCount} 笔交易、${cashCount} 笔资金记录`)
console.log(`  行情为写死的手动价，不联网，数字每次重建完全一致`)
console.log()
console.log(`启动：npm run dev:demo`)
