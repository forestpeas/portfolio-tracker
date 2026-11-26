/**
 * 嘉信理财（Charles Schwab）交易记录 CSV 适配器。
 *
 * 导出文件长这样：
 *   "Date","Action","Symbol","Description","Quantity","Price","Fees & Comm","Amount"
 *   "06/25/2026","Buy","SGOV","ISHARES...","50","$100.6299","","-$5031.50"
 *
 * Action 到本系统的映射：
 *   Buy / Reinvest Shares          → BUY
 *   Sell                           → SELL
 *   Sell to Open                   → SELL_TO_OPEN（期权合约转成 OCC 代码）
 *   Cash Dividend / Qualified …    → DIVIDEND（配对 NRA Tax Adj 得到预扣税）
 *   NRA Tax Adj                    → 不单独成行，并进同日同标的的分红
 *   Wire Received / Journal        → DEPOSIT（金额为负则 WITHDRAW）
 *   Credit Interest                → INTEREST
 *   Service Fee / Wire Sent Fee / Margin Interest → FEE
 *
 * 两处值得说明的地方见 buildDividends() 和 parse() 末尾的对账注释。
 */
import { buildOccSymbol, isOccSymbol } from '../../domain/options.js'
import type { LotInput } from '../../domain/positions.js'
import type {
  ImportAdapter,
  ImportWarning,
  ParseOptions,
  ParseResult,
  ParsedCash,
  ParsedTx,
  SkippedRow,
} from './types.js'
import { parseAmount, parseAmountOr0, parseCsvLine, parseUsDate, splitLines, truncate } from './csv.js'

const HEADER = ['Date', 'Action', 'Symbol', 'Description', 'Quantity', 'Price', 'Fees & Comm', 'Amount']

/** 一行原始 CSV 解析后的中间形态 */
interface Row {
  srcLine: number
  raw: string
  date: string
  action: string
  symbol: string
  description: string
  quantity: number | null
  price: number | null
  fee: number
  amount: number | null
}

const BUY_ACTIONS = new Set(['buy', 'reinvest shares'])
const SELL_ACTIONS = new Set(['sell'])
const SELL_TO_OPEN = 'sell to open'
const DIVIDEND_ACTIONS = new Set([
  'cash dividend',
  'qualified dividend',
  'special dividend',
  'pr yr cash div',
])
const TAX_ACTIONS = new Set(['nra tax adj', 'nra withholding', 'foreign tax paid'])
const DEPOSIT_ACTIONS = new Set(['wire received', 'journal', 'moneylink transfer', 'misc cash entry'])
const WITHDRAW_ACTIONS = new Set(['wire sent'])
const INTEREST_ACTIONS = new Set(['credit interest', 'bank interest'])
const MARGIN_INTEREST = 'margin interest'
const FEE_ACTIONS = new Set(['service fee', 'wire sent fee', 'foreign transaction fee', 'adr mgmt fee', MARGIN_INTEREST])
const SCHWAB_OPTION = /^([A-Z0-9]{1,6})\s+(\d{1,2}\/\d{1,2}\/20\d{2})\s+(\d+(?:\.\d+)?)\s+([CP])$/

const norm = (s: string): string => s.trim().toLowerCase()

function detect(content: string): boolean {
  const first = splitLines(content)[0]
  if (!first) return false
  const cols = parseCsvLine(first.text)
  // 认表头而不认文件名：文件名是用户可以随便改的，表头是导出程序写的
  return HEADER.every((h, i) => norm(cols[i] ?? '') === norm(h))
}

function toRows(content: string): { rows: Row[]; skipped: SkippedRow[] } {
  const lines = splitLines(content)
  const rows: Row[] = []
  const skipped: SkippedRow[] = []

  for (const { text, lineNo } of lines.slice(1)) {
    const c = parseCsvLine(text)

    // Schwab 有时在文件末尾追加一行免责声明或空的合计行，列数对不上直接跳过
    if (c.length < HEADER.length) {
      skipped.push({ srcLine: lineNo, raw: truncate(text), reason: '列数不足，不是数据行' })
      continue
    }

    const date = parseUsDate(c[0])
    if (!date) {
      skipped.push({ srcLine: lineNo, raw: truncate(text), reason: `日期无法识别：${c[0] || '（空）'}` })
      continue
    }

    rows.push({
      srcLine: lineNo,
      raw: truncate(text),
      date,
      action: c[1],
      symbol: c[2].trim().toUpperCase(),
      description: c[3],
      quantity: parseAmount(c[4]),
      price: parseAmount(c[5]),
      fee: parseAmountOr0(c[6]),
      amount: parseAmount(c[7]),
    })
  }
  return { rows, skipped }
}

/** 按 (date, 文件内顺序) 升序。Schwab 导出是倒序的，重放必须正着来。 */
function chronological(rows: readonly Row[]): Row[] {
  return [...rows].sort((a, b) => (a.date !== b.date ? (a.date < b.date ? -1 : 1) : a.srcLine - b.srcLine))
}

function schwabOptionSymbol(symbol: string): string | null {
  if (isOccSymbol(symbol)) return symbol
  const match = SCHWAB_OPTION.exec(symbol)
  if (!match) return null

  const [, underlyingSymbol, usExpiry, strike, right] = match
  const expiry = parseUsDate(usExpiry)
  if (!expiry) return null

  try {
    return buildOccSymbol({ underlyingSymbol, expiry, strike: Number(strike), optionRight: right === 'C' ? 'CALL' : 'PUT' })
  } catch (error) {
    if (error instanceof TypeError) return null
    throw error
  }
}

function buildTrades(rows: readonly Row[], skipped: SkippedRow[]): ParsedTx[] {
  const out: ParsedTx[] = []
  for (const r of rows) {
    const a = norm(r.action)
    const isBuy = BUY_ACTIONS.has(a)
    const isSellToOpen = a === SELL_TO_OPEN
    if (!isBuy && !SELL_ACTIONS.has(a) && !isSellToOpen) continue

    const symbol = isSellToOpen ? schwabOptionSymbol(r.symbol) : r.symbol
    if (!symbol) {
      const reason = isSellToOpen ? '无法识别卖出开仓的期权合约代码' : '买卖记录缺少股票代码'
      skipped.push({ srcLine: r.srcLine, raw: r.raw, reason })
      continue
    }
    if (!isSellToOpen && (isOccSymbol(symbol) || SCHWAB_OPTION.test(symbol))) {
      skipped.push({
        srcLine: r.srcLine,
        raw: r.raw,
        reason: '期权成交缺少明确的开平仓方向，请手工录入',
      })
      continue
    }
    if (r.quantity === null || r.quantity <= 0) {
      const reason = isSellToOpen ? '期权张数为空或非正数' : '股数为空或非正数'
      skipped.push({ srcLine: r.srcLine, raw: r.raw, reason })
      continue
    }
    if (r.price === null || r.price < 0) {
      skipped.push({ srcLine: r.srcLine, raw: r.raw, reason: '成交价为空或为负' })
      continue
    }

    out.push({
      symbol,
      type: isSellToOpen ? 'SELL_TO_OPEN' : isBuy ? 'BUY' : 'SELL',
      tradeDate: r.date,
      quantity: r.quantity,
      price: r.price,
      // Schwab 把佣金和交收费合在 "Fees & Comm" 一列，正好是本系统的 fee 口径
      fee: Math.abs(r.fee),
      note: null,
      srcLine: r.srcLine,
    })
  }
  return out
}

/**
 * 分红行 → DIVIDEND 流水。这里是整个适配器最需要小心的地方，两个原因：
 *
 * **1. 预扣税是独立的一行。** Schwab 把税记成 `NRA Tax Adj`，与分红同日同标的、
 * 金额为负。本系统的分红把预扣税放在 fee 列，所以要先把这两行配对合并。
 * 不合并的话，税会变成一笔无法归类的现金流出，分红显示的是税前金额——
 * 「税后实际到手」这个口径就废了。同日可能有多笔税行，全部累加。
 *
 * **2. CSV 只有入账日，没有除权日和派息股数。** 本系统的分红用 quantity × price 表达，
 * 只能用入账日前的流水推导持股数。麻烦的是同一天既付息又清仓的情况：
 * 按「含当日」重放得到 0 股，每股股息除出来是 Infinity，整笔分红归零。
 * 取入账日当天交易之前的持仓才能得到正确股数，除出来的每股股息也与前后各月吻合。
 * 这种可由金额反证的情形是幸运的，一般情况下除权日至入账日之间的买卖会让
 * 推导失真，所以每笔都生成 warning，批量 --yes 还需要显式接受这个不确定性。
 *
 * 每股股息用「税前总额 ÷ 持股数」倒推，因为 CSV 只给总额不给单股派息。
 * 除不尽的部分由 quantity × price 还原时吸收，误差在分以下。
 */
function buildDividends(
  rows: readonly Row[],
  trades: readonly ParsedTx[],
  existing: readonly LotInput[],
  skipped: SkippedRow[],
  warnings: ImportWarning[],
): ParsedTx[] {
  const taxRows = rows.filter((r) => TAX_ACTIONS.has(norm(r.action)))
  const usedTax = new Set<number>()
  const out: ParsedTx[] = []
  const groups = new Map<string, Row[]>()

  for (const r of rows) {
    if (!DIVIDEND_ACTIONS.has(norm(r.action))) continue

    if (!r.symbol) {
      skipped.push({ srcLine: r.srcLine, raw: r.raw, reason: '分红记录缺少股票代码' })
      continue
    }
    const gross = r.amount
    if (gross === null || gross <= 0) {
      skipped.push({ srcLine: r.srcLine, raw: r.raw, reason: '分红金额为空或非正数' })
      continue
    }

    const key = `${r.date}|${r.symbol}`
    const group = groups.get(key)
    if (group) group.push(r)
    else groups.set(key, [r])
  }

  // 同日同标的可能拆成普通分红、特别分红等多行。系统只建模总分红，先聚合后
  // 再挂整组税，避免“第一笔吃掉全部税、后续分红税为 0”。
  for (const group of groups.values()) {
    const first = group.reduce((a, b) => (a.srcLine < b.srcLine ? a : b))
    const gross = group.reduce((sum, r) => sum + (r.amount ?? 0), 0)

    const held = sharesHeldBefore(trades, existing, first.symbol, first.date)
    if (held <= 0) {
      skipped.push({
        srcLine: first.srcLine,
        raw: first.raw,
        reason: `入账日 ${first.date} 之前没有 ${first.symbol} 的持仓记录，无法还原每股股息（这份导出可能缺少更早的买入）`,
      })
      continue
    }

    let tax = 0
    for (const t of taxRows) {
      if (t.date !== first.date || t.symbol !== first.symbol || usedTax.has(t.srcLine)) continue
      usedTax.add(t.srcLine)
      tax += Math.abs(t.amount ?? 0)
    }

    if (tax > gross) {
      skipped.push({
        srcLine: first.srcLine,
        raw: first.raw,
        reason: `同日同标的预扣税 ${tax.toFixed(2)} 超过分红总额 ${gross.toFixed(2)}，未导入`,
      })
      continue
    }

    warnings.push({
      srcLine: first.srcLine,
      reason: `${first.symbol} ${first.date}：嘉信 CSV 只给分红入账日、不提供除权日；${held} 股是按入账日前流水推导的，如除权日至入账日之间有买卖请人工核对`,
    })

    out.push({
      symbol: first.symbol,
      type: 'DIVIDEND',
      tradeDate: first.date,
      quantity: held,
      price: gross / held,
      fee: tax,
      note: `${[...new Set(group.map((r) => r.action))].join(' + ')}（嘉信入账日，持股数由流水推导）${tax > 0 ? `，预扣税 ${tax.toFixed(2)}` : ''}`,
      srcLine: first.srcLine,
    })
  }

  // 没配上分红的税行要报出来：可能是分红在上一份导出里，两份文件拼不起来
  for (const t of taxRows) {
    if (usedTax.has(t.srcLine)) continue
    skipped.push({
      srcLine: t.srcLine,
      raw: t.raw,
      reason: `预扣税找不到同日同标的的分红记录（${t.symbol || '无代码'} ${t.date}），未计入`,
    })
  }
  return out
}

/**
 * 分红入账日**之前**的推导持股数，文件内流水与库内已有流水一起算。
 *
 * 库里那份要**排掉本文件已经包含的买卖**，否则第二次导入同一份文件时，
 * 上一次写进去的记录会和文件里的原始行一起被数两遍，持股数直接翻倍
 * （SGOV 492 → 984，每股股息对半砍）。按 (代码, 日期, 类型, 股数) 比对，
 * 与 commit.ts 的去重口径一致：认得出「这是同一笔」，就不该再算一次。
 */
function sharesHeldBefore(
  trades: readonly ParsedTx[],
  existing: readonly LotInput[],
  symbol: string,
  date: string,
): number {
  const keyOf = (t: Pick<LotInput, 'symbol' | 'tradeDate' | 'type' | 'quantity' | 'price'>): string =>
    [t.symbol, t.tradeDate, t.type, t.quantity.toFixed(6), t.price.toFixed(4)].join('|')

  // planImport 对文件内相同指纹只会落一笔；持股回放必须使用同样的规范化集合，
  // 否则预览出来的分红股数与最终写入后的流水无法自洽。
  const uniqueTrades = new Map<string, ParsedTx>()
  for (const t of trades) {
    if (t.type === 'DIVIDEND') continue
    const key = keyOf(t)
    if (!uniqueTrades.has(key)) uniqueTrades.set(key, t)
  }

  // planImport 会跳过文件中已存在于库里的指纹。先保留全部库内事实，再只补入真正
  // 新增的文件流水，得到的集合才和提交后的数据库一致。拆股使先加后乘与先乘后加
  // 不等价，因此必须把两边合并后按日期重放，不能分别算完再相加。
  type ReplayEvent = Pick<LotInput, 'type' | 'tradeDate' | 'quantity'> & {
    source: 0 | 1
    order: number
  }
  const existingKeys = new Set(existing.map(keyOf))
  const events: ReplayEvent[] = existing
    .filter((t) => t.symbol === symbol && t.tradeDate < date && t.type !== 'DIVIDEND')
    .map((t) => ({ type: t.type, tradeDate: t.tradeDate, quantity: t.quantity, source: 0, order: t.id }))
  for (const [key, t] of uniqueTrades) {
    if (existingKeys.has(key) || t.symbol !== symbol || t.tradeDate >= date) continue
    events.push({ type: t.type, tradeDate: t.tradeDate, quantity: t.quantity, source: 1, order: t.srcLine })
  }
  events.sort((a, b) => {
    if (a.tradeDate !== b.tradeDate) return a.tradeDate < b.tradeDate ? -1 : 1
    if ((a.type === 'SPLIT') !== (b.type === 'SPLIT')) return a.type === 'SPLIT' ? -1 : 1
    // 文件流水提交后 ID 一定排在当前库内流水之后；同日按这个真实顺序重放。
    if (a.source !== b.source) return a.source - b.source
    return a.order - b.order
  })

  let qty = 0
  for (const event of events) {
    if (event.type === 'SPLIT') qty *= event.quantity
    else qty += event.type === 'BUY' || event.type === 'EQUITY_AWARD' ? event.quantity : -event.quantity
  }
  return qty
}

function buildCashFlows(rows: readonly Row[], skipped: SkippedRow[]): ParsedCash[] {
  const out: ParsedCash[] = []
  for (const r of rows) {
    const a = norm(r.action)
    const isDeposit = DEPOSIT_ACTIONS.has(a)
    const isWithdraw = WITHDRAW_ACTIONS.has(a)
    const isInterest = INTEREST_ACTIONS.has(a)
    const isFee = FEE_ACTIONS.has(a)
    if (!isDeposit && !isWithdraw && !isInterest && !isFee) continue

    const amount = r.amount
    if (amount === null || amount === 0) {
      skipped.push({ srcLine: r.srcLine, raw: r.raw, reason: '资金记录金额为空或为 0' })
      continue
    }
    if (a === MARGIN_INTEREST && amount > 0) {
      skipped.push({ srcLine: r.srcLine, raw: r.raw, reason: '融资利息为正，无法按费用扣款导入' })
      continue
    }

    // 本系统的 amount 恒为正，方向由 type 表达。所以负号在这里就要消化掉：
    // Journal 这类动作既可能是转入也可能是转出，只能看金额正负判断方向。
    let type: ParsedCash['type']
    if (isInterest) type = 'INTEREST'
    else if (isFee) type = 'FEE'
    else if (isWithdraw) type = 'WITHDRAW'
    else type = amount >= 0 ? 'DEPOSIT' : 'WITHDRAW'

    out.push({
      type,
      amount: Math.abs(amount),
      date: r.date,
      note: r.description.trim() || r.action,
      srcLine: r.srcLine,
    })
  }
  return out
}

function parse(content: string, opts: ParseOptions = {}): ParseResult {
  const { rows: unsorted, skipped } = toRows(content)
  const rows = chronological(unsorted)
  const existing = opts.existing ?? []
  const warnings: ImportWarning[] = []
  const trades = buildTrades(rows, skipped)

  const transactions = [
    ...trades,
    ...buildDividends(rows, trades, existing, skipped, warnings),
  ].sort((a, b) => (a.tradeDate !== b.tradeDate ? (a.tradeDate < b.tradeDate ? -1 : 1) : a.srcLine - b.srcLine))

  const cashFlows = buildCashFlows(rows, skipped)

  // 剩下的都是此适配器尚未映射的动作（拆股、期权、转仓……），原样列出来让用户过目
  const handled = new Set([
    ...BUY_ACTIONS, ...SELL_ACTIONS, SELL_TO_OPEN, ...DIVIDEND_ACTIONS, ...TAX_ACTIONS,
    ...DEPOSIT_ACTIONS, ...WITHDRAW_ACTIONS, ...INTEREST_ACTIONS, ...FEE_ACTIONS,
  ])
  const reported = new Set(skipped.map((s) => s.srcLine))
  for (const r of rows) {
    if (handled.has(norm(r.action)) || reported.has(r.srcLine)) continue
    skipped.push({ srcLine: r.srcLine, raw: r.raw, reason: `暂不支持的动作类型：${r.action}` })
  }

  // 对账基准。Amount 列是券商记的实际现金变动，与本系统按 quantity × price
  // 重算的结果应当一致；差额即映射漏项（或券商自己的四舍五入，见 report.ts）。
  const brokerCashTotal = rows.reduce((sum, r) => sum + (r.amount ?? 0), 0)

  return {
    transactions,
    cashFlows,
    skipped: skipped.sort((a, b) => a.srcLine - b.srcLine),
    warnings: warnings.sort((a, b) => a.srcLine - b.srcLine),
    brokerCashTotal,
  }
}

export const schwabAdapter: ImportAdapter = {
  id: 'schwab',
  label: '嘉信理财 Charles Schwab',
  detect,
  parse,
}
