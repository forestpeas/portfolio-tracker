import type { AssetClass, SnapshotValuationIssue, SnapshotValuationIssueReason } from '../types'
import { displaySymbol } from './occ'

/**
 * 估值问题的展示元数据。
 *
 * 后端已经给了 detail 和 action——那两句是「这一次具体发生了什么」和「这一次该做什么」。
 * 这里补的是「这类问题是什么意思」：同样是「这天算不出市值」，缺行情、缺拆股验证、
 * 拆股流水冲突要做的事完全不同。以前界面把六种原因统一说成「缺现金来源或缺行情，
 * 请补入金或手动价格」，结果是现金账本明明齐全的用户被指去补入金，
 * 而真正卡住的期权历史价一个字都没提到。
 *
 * 所以每一类都要自己的一句话，而且必须说清「这不是你能靠补价格解决的」——
 * 拆股类问题补一个手工价只会让净值错得更隐蔽。
 */
export interface ValuationReasonMeta {
  /** 短标签，列表里当状态用 */
  label: string
  /** 这类问题本身是什么意思，不含具体标的 */
  explain: string
}

export const VALUATION_REASON: Record<SnapshotValuationIssueReason, ValuationReasonMeta> = {
  PRICE_NOT_FOUND: {
    label: '缺历史收盘价',
    explain:
      '本地缓存里没有这段区间的历史收盘价，这几天的持仓市值算不出来。系统不会拿邻近日期的价格顶替，那样得到的是一条看着连续、实则编造的曲线。',
  },
  OPTION_HISTORY_UNAVAILABLE: {
    label: '缺期权历史行情',
    explain:
      '期权日线要按合约逐张取，当前没有可用的历史期权行情源，也没有补录过这几天的真实收盘价。系统不会用成交价、现价或内在价值凑一个数，所以这几天的净值里缺这张合约。',
  },
  SPLIT_COVERAGE_UNVERIFIED: {
    label: '拆股覆盖未验证',
    explain:
      '取不到这只标的的公司行动历史，无法确认这段区间里没有漏记的拆股。价格本身可能是有的，但没验证过就不能用——漏一次拆股，整段净值会错上几倍。这一类补手工价格没有用，缺的是覆盖验证本身。',
  },
  SPLIT_CONFLICT: {
    label: '拆股流水冲突',
    explain:
      '市场记录的拆股与本地流水对不上：可能是比例不同，也可能是有持仓平台漏记了这一笔。供应商给的是复权后的价格，对不上就还原不回当天的真实价格。这一类要补的是拆股流水，不是价格。',
  },
  STALE_PRICE_EXCEEDED: {
    label: '旧价格已超期',
    explain:
      '这只标的有更早的收盘价，但离这几天太远，已经超过允许结转的期限。再往后结转就是拿一个过时的价格冒充当天价，所以这几天按缺价处理。',
  },
  PENDING_RETRY: {
    label: '等待自动重试',
    explain:
      '上一次抓取失败——多半是数据源限流或暂时不可用，已经排进重试队列。这一类不需要动手，重试成功后快照会自己补上。',
  },
}

export const ASSET_CLASS_LABEL: Record<AssetClass, string> = {
  STOCK: '股票',
  OPTION: '期权',
}

/**
 * 受影响的日期范围。
 *
 * 只影响一天时就显示那一天：`2026-01-01 至 2026-01-01` 会让人以为跨了两天，
 * 而这两个日期长得一模一样，读第二遍才发现是同一天。
 */
export function formatDateRange(from: string, to: string): string {
  return from === to ? from : `${from} 至 ${to}`
}

/**
 * 系统会不会自己把这条问题解决掉。
 *
 * `retryable` 和 `PENDING_RETRY` 分开判断：后端给的是两个独立信号——
 * 原因说的是「这次为什么失败」，retryable 说的是「还会不会再试」。
 * 任一成立都不该再催用户动手，否则用户会一遍遍地手工补一个下一分钟
 * 就要被自动重试覆盖掉的数字。
 */
export function isAutoRetrying(issue: SnapshotValuationIssue): boolean {
  return issue.retryable || issue.reason === 'PENDING_RETRY'
}

/**
 * 能不能靠「按合约 + 日期补录真实收盘价」解决。
 *
 * 只对期权开口：期权没有别的价格来源，补录是唯一出路，所以要给一个明确入口。
 * 股票缺价另有出路（刷新历史行情、检查代码是否写错），把手工补价摆在那里
 * 会让用户去手抄一堆本来能自动抓到的收盘价。
 *
 * 拆股两类天然不在这里——它们只发生在股票上，而且缺的根本不是价格。
 */
export function acceptsManualHistory(issue: SnapshotValuationIssue): boolean {
  return issue.assetClass === 'OPTION' && !isAutoRetrying(issue)
}

/**
 * 一段快照为什么不完整：缺现金来源，还是缺行情，还是两样都缺。
 *
 * 以前不管实际缺什么，一律说成「缺现金来源或缺行情，请补入金或手动填价」。
 * 现金账本齐全的用户照着去补入金，补不出任何东西，还会以为自己漏记过流水；
 * 反过来现金真的缺时又被引去填价格。两个原因在快照里是分开记的，照实说就行。
 */
export function gapCause(items: readonly { cashTracked: boolean; hasMissingPrice: boolean }[]): {
  cash: boolean
  price: boolean
  text: string
} {
  const cash = items.some((item) => !item.cashTracked)
  const price = items.some((item) => item.hasMissingPrice)
  const text = cash && price
    ? '缺现金来源，也缺行情'
    : cash
      ? '有现金支出找不到对应的入金或期初余额'
      : '缺当天的行情'
  return { cash, price, text }
}

/** 缺现金来源时该做什么。缺行情不走这句——那一类的具体做法由估值问题逐条给 */
export const CASH_GAP_ACTION = '去资金页补上缺的入金或期初余额记录'

/** 展示用的标的名：期权翻成可读合约名，股票原样 */
export function issueSymbol(issue: SnapshotValuationIssue): string {
  return displaySymbol(issue.symbol)
}
