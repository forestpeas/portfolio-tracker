/**
 * 券商导入的公共类型。
 *
 * 适配器只负责「把某家券商的导出文件翻译成本系统的流水」，是纯函数：
 * 输入文本 + 已有流水，输出待写入的记录与一份「没能翻译的行」清单。
 * 落库、去重、事务在 commit.ts，与解析分开——解析要能在测试里单独跑。
 */
import type { CashFlowType, TransactionType } from '../../domain/types.js'
import type { LotInput } from '../../domain/positions.js'

/** 解析出的一笔交易流水。srcLine 指回源文件行号，用于报错定位。 */
export interface ParsedTx {
  symbol: string
  type: TransactionType
  tradeDate: string
  quantity: number
  price: number
  fee: number
  note: string | null
  srcLine: number
}

/** 解析出的一笔资金流水 */
export interface ParsedCash {
  type: CashFlowType
  amount: number
  date: string
  note: string | null
  srcLine: number
}

/**
 * 没能翻译的行。**不是错误**——券商导出里本就有一堆本系统不建模的事件
 * （转账、期权行权，以及尚未适配的券商事件……）。全部原样列给用户看，比静默丢弃诚实：
 * 丢一行分红就是丢一笔收入，而用户不会知道。
 */
export interface SkippedRow {
  srcLine: number
  /** 原始行内容，截断到可读长度 */
  raw: string
  reason: string
}

/** 能导入、但存在源文件无法消除的不确定性；必须在预览中明确展示。 */
export interface ImportWarning {
  srcLine: number
  reason: string
}

export interface ParseResult {
  transactions: ParsedTx[]
  cashFlows: ParsedCash[]
  skipped: SkippedRow[]
  warnings: ImportWarning[]
  /**
   * 对账用：券商 Amount 列的总和，即这份文件净影响的现金。
   * 与本系统按 quantity × price 重算出来的余额比对，能看出映射是否漏项。
   */
  brokerCashTotal: number
}

export interface ParseOptions {
  /**
   * 同平台已在库中的流水。分红需要回放出除权日持股数，而这份 CSV 可能
   * 只是最近一段时间的导出——单看文件会把持股数算少甚至算成 0。
   */
  existing?: readonly LotInput[]
}

export interface ImportAdapter {
  /** 券商标识，用于日志与去重来源标注 */
  id: string
  /** 展示名 */
  label: string
  /** 能否处理这份文件。按表头特征判断，不看文件名。 */
  detect(content: string): boolean
  parse(content: string, opts?: ParseOptions): ParseResult
}
