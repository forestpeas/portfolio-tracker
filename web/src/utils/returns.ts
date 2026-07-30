import type { TwrUnavailable } from '../types'

/**
 * TWR 算不出来时的原因。
 *
 * 五种原因缺的东西完全不同：有的等一会儿就有，有的要补数据，有的是这段历史
 * 本身就不支持这个口径。摆一个「—」等于让用户自己猜是哪一种。
 *
 * 资金页和分析页都要用同一套说法：同一个原因在两页说成两个样子，
 * 用户会以为那是两回事。
 */
export const TWR_MISSING: Record<TwrUnavailable, { short: string; help: string }> = {
  NOT_ENOUGH_SNAPSHOTS: {
    short: '待积累',
    help: '时间加权要把每天的收益一段段链起来，至少得有两天净值。系统每天固化一份快照，明天再来看就有了。',
  },
  INCOMPLETE_SNAPSHOTS: {
    short: '快照不完整',
    help: '有些天缺现金来源或缺行情，那几天的净值本身就不可信，链进去只会得到一个看似精确的错数。补齐入金记录或手动填入缺失行情后即可。',
  },
  MISSING_FLOW_BOUNDARY: {
    short: '缺口跨入金',
    help: '快照序列中间有跨多天的缺口，而缺口里发生过入金或出金——仅凭两端净值无法判断资金进场前后的表现。在分析页重算快照补齐中间的日子即可。',
  },
  NON_POSITIVE_BASE: {
    short: '期初为零',
    help: '某一段的期初净值是零或负数，除不出收益率。账户清空后又重新入金时会出现这种情况。',
  },
  PENDING_REBUILD: {
    short: '重算中',
    help: '每日快照正在后台重算，算完这里就会有数字。与数据本身残缺是两回事，不用做什么。',
  },
}
