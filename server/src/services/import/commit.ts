/**
 * 解析结果 → 数据库。负责去重、校验、对账、整批事务写入。
 *
 * 与解析分离的理由：解析是纯函数（可在测试里跑任意文件），这里才碰 IO。
 */
import { db } from '../../db/index.js'
import { isOccSymbol } from '../../domain/options.js'
import { findOversell, type LotInput } from '../../domain/positions.js'
import { validateTransactionInput } from '../../domain/transaction-validation.js'
import { allLotInputs, insertTransaction } from '../../repo/transactions.js'
import { insertCashFlow } from '../../repo/cash-flows.js'
import { roundMoney } from '../../util/num.js'
import type { ParseResult, ParsedCash, ParsedTx } from './types.js'

/**
 * 去重指纹。
 *
 * 价格取 4 位小数参与比对：反复导入同一份文件时，分红的每股股息是
 * 「总额 ÷ 持股数」除出来的无穷小数，原样比对会因浮点尾差判成新记录。
 *
 * **分红是个例外，按 (平台, 代码, 日期, 税前总额) 比对，不看股数和单价。**
 * 因为分红的股数是重放推出来的，而重放的输入里含有上一次导入写进去的买入——
 * 同一笔分红第二次导入时会算出双倍股数、对半的单价，指纹跟着变，于是绕过去重
 * 又插一遍（每股股息 0.2957 → 0.1478，两条记录的税前总额一模一样）。
 * 税前总额 quantity × price 恰好是这笔分红不随重放上下文变化的那个量，用它当锚点。
 *
 * 代价是**同一天同价同量的两笔真实交易会被认成重复**（分批成交很常见）。
 * 宁可漏记也不重复记：重复记的数字会悄悄翻倍，而漏记的那笔在对账时
 * 会让余额对不上，能被发现。所以跳过的笔数一定要报给用户看。
 */
function txFingerprint(platformId: number, t: Pick<ParsedTx, 'symbol' | 'type' | 'tradeDate' | 'quantity' | 'price'>): string {
  if (t.type === 'DIVIDEND') {
    return [platformId, t.symbol, 'DIVIDEND', t.tradeDate, (t.quantity * t.price).toFixed(2)].join('|')
  }
  return [platformId, t.symbol, t.type, t.tradeDate, t.quantity.toFixed(6), t.price.toFixed(4)].join('|')
}

function cashFingerprint(platformId: number, c: Pick<ParsedCash, 'type' | 'amount' | 'date'>): string {
  return [platformId, c.type, c.date, c.amount.toFixed(2)].join('|')
}

export interface DuplicateInfo {
  srcLine: number
  desc: string
}

export interface CommitPlan {
  platformId: number
  newTransactions: ParsedTx[]
  newCashFlows: ParsedCash[]
  duplicates: DuplicateInfo[]
  /** 卖出超量等致命问题，非空时不允许提交 */
  blockers: string[]
  reconciliation: Reconciliation
}

export interface Reconciliation {
  /** 券商 Amount 列合计 */
  broker: number
  /** 本系统按 quantity × price 重算的现金净额 */
  computed: number
  /** computed − broker */
  drift: number
}

/**
 * 本文件解析出的流水对现金的净影响，口径与 domain/returns.ts 的余额公式一致：
 *   入金 − 出金 + 利息 − 费用 − 买入支出 + 卖出到手 + 分红到手
 */
function computedCash(txs: readonly ParsedTx[], cash: readonly ParsedCash[]): number {
  let sum = 0
  for (const t of txs) {
    const multiplier = isOccSymbol(t.symbol) ? 100 : 1
    if (t.type === 'BUY' || t.type === 'BUY_TO_OPEN' || t.type === 'BUY_TO_CLOSE') {
      sum -= t.quantity * t.price * multiplier + t.fee
    } else if (t.type === 'SELL' || t.type === 'SELL_TO_CLOSE' || t.type === 'SELL_TO_OPEN') {
      sum += t.quantity * t.price * multiplier - t.fee
    }
    else if (t.type === 'DIVIDEND') sum += t.quantity * t.price - t.fee
    // EQUITY_AWARD 是实物形式的收入，SPLIT 只换股；两者现金影响均为 0。
  }
  for (const c of cash) {
    sum += c.type === 'DEPOSIT' || c.type === 'INTEREST' ? c.amount : -c.amount
  }
  return sum
}

const describeTx = (t: ParsedTx): string =>
  `${t.tradeDate} ${t.symbol} ${t.type} ${t.quantity} @ ${t.price.toFixed(4)}`

const describeCash = (c: ParsedCash): string => `${c.date} ${c.type} ${c.amount.toFixed(2)}`

/**
 * 生成写入计划但**不写库**。预览和提交走同一份计划，
 * 保证「用户看到的」与「实际写入的」不可能不一致。
 */
export function planImport(platformId: number, parsed: ParseResult): CommitPlan {
  const existingTx = allLotInputs()
  const existingTxKeys = new Set(
    existingTx.map((t) => txFingerprint(t.platformId, t)),
  )
  const existingCashKeys = new Set(
    (db.prepare('SELECT platform_id, type, amount, date FROM cash_flows').all() as {
      platform_id: number
      type: ParsedCash['type']
      amount: number
      date: string
    }[]).map((c) => cashFingerprint(c.platform_id, c)),
  )

  const duplicates: DuplicateInfo[] = []
  const newTransactions: ParsedTx[] = []
  const newCashFlows: ParsedCash[] = []

  // 文件内部也可能有重复（用户把两份有重叠的导出拼在一起），所以边加边记
  const seen = new Set<string>()

  for (const t of parsed.transactions) {
    const key = txFingerprint(platformId, t)
    if (existingTxKeys.has(key) || seen.has(key)) {
      duplicates.push({ srcLine: t.srcLine, desc: describeTx(t) })
      continue
    }
    seen.add(key)
    newTransactions.push(t)
  }

  for (const c of parsed.cashFlows) {
    const key = cashFingerprint(platformId, c)
    if (existingCashKeys.has(key) || seen.has(key)) {
      duplicates.push({ srcLine: c.srcLine, desc: describeCash(c) })
      continue
    }
    seen.add(key)
    newCashFlows.push(c)
  }

  // 卖出超量：把待导入的流水与库里已有的合在一起整体重放。
  // 只看文件本身不够——文件里的卖出可能依赖库里已有的买入，反之亦然。
  const blockers: string[] = []
  for (const t of newTransactions) {
    const values = [t.quantity, t.price, t.fee]
    const isOption = isOccSymbol(t.symbol)
    if (isOption && t.type !== 'SELL_TO_OPEN') {
      blockers.push(
        `源文件第 ${t.srcLine} 行是期权合约，当前仅支持自动导入卖出开仓。`,
      )
    } else if (!values.every(Number.isFinite) || t.quantity <= 0 || t.price < 0 || t.fee < 0) {
      blockers.push(`源文件第 ${t.srcLine} 行包含无效的数量、价格或费用。`)
    } else if (t.type === 'SELL_TO_OPEN') {
      if (!isOption || !Number.isInteger(t.quantity)) {
        blockers.push(`源文件第 ${t.srcLine} 行的卖出开仓必须使用标准 OCC 期权代码并按整张录入。`)
        continue
      }
      try {
        validateTransactionInput({ ...t, multiplier: 100 })
      } catch (error) {
        if (!(error instanceof Error)) throw error
        blockers.push(`源文件第 ${t.srcLine} 行：${error.message}。`)
      }
    } else if (t.type === 'DIVIDEND' && t.fee > t.quantity * t.price) {
      blockers.push(
        `源文件第 ${t.srcLine} 行的预扣税 ${t.fee.toFixed(2)} 超过分红总额 ${(t.quantity * t.price).toFixed(2)}。`,
      )
    } else if (t.type === 'EQUITY_AWARD' && (t.price <= 0 || t.fee !== 0)) {
      blockers.push(`源文件第 ${t.srcLine} 行的股权激励必须填写正数公允价值，且费用必须为 0。`)
    } else if (t.type === 'SPLIT' && (t.price !== 0 || t.fee !== 0)) {
      blockers.push(`源文件第 ${t.srcLine} 行的拆股/合股价格与费用必须为 0。`)
    }
  }
  for (const c of newCashFlows) {
    if (!Number.isFinite(c.amount) || c.amount <= 0) {
      blockers.push(`源文件第 ${c.srcLine} 行包含无效的资金金额。`)
    }
  }
  const merged: LotInput[] = [
    ...existingTx,
    ...newTransactions.map((t, i) => ({
      id: 1_000_000_000 + i, // 临时 id，排在已有记录之后，保证同日顺序稳定
      platformId,
      symbol: t.symbol,
      type: t.type,
      tradeDate: t.tradeDate,
      quantity: t.quantity,
      price: t.price,
      fee: t.fee,
    })),
  ]
  const oversell = findOversell(merged)
  if (oversell?.reason === 'OPEN_AGAINST_POSITION') {
    blockers.push(`${oversell.tradeDate} ${oversell.symbol} 已有反向期权持仓，无法按该方向开仓。`)
  } else if (oversell && isOccSymbol(oversell.symbol)) {
    const position = oversell.reason === 'INSUFFICIENT_SHORT' ? '空头' : '多头'
    blockers.push(`${oversell.tradeDate} ${oversell.symbol} 需要 ${oversell.requested} 张，但当时只有 ${oversell.available} 张${position}持仓。`)
  } else if (oversell) {
    blockers.push(
      `${oversell.tradeDate} ${oversell.symbol} 卖出 ${oversell.requested} 股，但当时只有 ${oversell.available} 股。` +
        `这份导出可能缺少更早的买入记录。`,
    )
  }

  const computed = computedCash(parsed.transactions, parsed.cashFlows)
  return {
    platformId,
    newTransactions,
    newCashFlows,
    duplicates,
    blockers,
    reconciliation: {
      broker: roundMoney(parsed.brokerCashTotal),
      computed: roundMoney(computed),
      drift: roundMoney(computed - parsed.brokerCashTotal),
    },
  }
}

export interface CommitResult {
  insertedTransactions: number
  insertedCashFlows: number
}

/**
 * 执行计划。整批一个事务：任一笔失败则全部回滚，
 * 不留下「导了一半」的库——那种状态既不能重跑也不好手工修。
 */
export function commitImport(plan: CommitPlan, note: string | null): CommitResult {
  if (plan.blockers.length > 0) {
    throw new Error(`存在无法导入的问题，已取消：\n${plan.blockers.join('\n')}`)
  }

  const run = db.transaction(() => {
    for (const t of plan.newTransactions) {
      insertTransaction({
        platformId: plan.platformId,
        symbol: t.symbol,
        type: t.type,
        tradeDate: t.tradeDate,
        quantity: t.quantity,
        price: t.price,
        fee: t.fee,
        note: [t.note, note].filter(Boolean).join(' · ') || null,
      })
    }
    for (const c of plan.newCashFlows) {
      insertCashFlow({
        platformId: plan.platformId,
        type: c.type,
        amount: c.amount,
        date: c.date,
        note: [c.note, note].filter(Boolean).join(' · ') || null,
      })
    }
  })
  run()

  return {
    insertedTransactions: plan.newTransactions.length,
    insertedCashFlows: plan.newCashFlows.length,
  }
}
