/**
 * 收益曲线面板：把 SnapshotSeries 翻译成一张图，外加「为什么画不出来」的解释。
 *
 * 曲线有一整类合法的空状态——快照还在后台补算、早期快照缺现金或缺行情、
 * 中途的缺口里发生过入出金。这些都不是「加载中」，光摆一个转圈会让人一直等。
 * 所以每种空状态都在这里说清楚原因和用户能做什么。
 */
import { ReturnsChart, type ChartSeries } from './ReturnsChart'
import type { BenchmarkSymbol, SnapshotSeries } from '../types'
import { formatPct } from '../utils/format'
import { CASH_GAP_ACTION, gapCause } from '../utils/valuation'

/** 基准之间只靠线型区分，不靠色相 */
const BENCHMARK_DASH: Record<BenchmarkSymbol, string> = {
  SPY: '5 4',
  QQQ: '2 3',
}

const BENCHMARK_LABEL: Record<BenchmarkSymbol, string> = {
  SPY: 'SPY · 标普 500',
  QQQ: 'QQQ · 纳斯达克 100',
}

const BENCHMARK_ORDER: BenchmarkSymbol[] = ['SPY', 'QQQ']

function totalReturn(points: readonly { value: number }[]): number | null {
  const last = points.at(-1)
  return last === undefined ? null : last.value / 100 - 1
}

export function curveSeries(data: SnapshotSeries): ChartSeries[] {
  return [
    { key: 'portfolio', label: '我的组合', points: data.portfolio, tone: 'primary' as const },
    ...BENCHMARK_ORDER.map((symbol) => ({
      key: symbol,
      label: BENCHMARK_LABEL[symbol],
      points: data.benchmarks[symbol],
      tone: 'benchmark' as const,
      dash: BENCHMARK_DASH[symbol],
    })),
  ].filter((item) => item.points.length > 0)
}

/** 图形本身读屏读不出来，用一句话把区间和三条线的终值说完 */
function chartSummary(data: SnapshotSeries): string {
  const from = data.coverage.firstCommonDate ?? data.portfolio[0]?.date
  const to = data.portfolio.at(-1)?.date
  const span = from && to ? `${from} 至 ${to}` : '当前区间'
  const parts = curveSeries(data).map(
    (item) => `${item.label} ${formatPct(totalReturn(item.points), { sign: true })}`,
  )
  return `以 ${span} 的起点为 100 归一的收益曲线。${parts.join('，')}。`
}

/**
 * 曲线画不出来时的原因。区分「还没有」「不可信」「口径上算不了」三类，
 * 因为用户能做的事完全不同：等、补数据、或者什么都不用做。
 */
function curveIssue(data: SnapshotSeries): string | null {
  if (data.portfolio.length > 0) return null
  const { coverage } = data
  if (coverage.building) return '正在后台补算每日快照，算完这里会自动出现曲线。'
  if (coverage.recordedFrom === null) {
    return '还没有任何交易或资金流水。录入第一笔之后，系统会从那天开始逐日固化净值。'
  }
  if (data.items.length === 0) {
    return '这段区间还没有净值快照。快照从第一笔业务记录当天开始积累，换一个更晚的区间试试。'
  }
  if (coverage.reliableFrom === null) {
    // 说清缺的到底是哪一样。以前这里一律写「缺现金来源或缺行情，请补入金或手动填价」，
    // 现金账本齐全的用户照着去补入金，补不出任何东西——而真正卡住的行情一个字没提。
    const cause = gapCause(data.items)
    const fix = cause.cash && cause.price
      ? `${CASH_GAP_ACTION}；缺行情的部分见下方「估值问题」，那里逐个标的说了各自该怎么办。`
      : cause.cash
        ? `${CASH_GAP_ACTION}，补齐后重算快照即可。`
        : '下方「估值问题」逐个标的列出了缺哪段行情、能不能自动恢复、要不要手工补录。'
    return `区间内每一天的快照都${cause.text}，净值本身不可信，因此不画曲线。${fix}`
  }
  return '快照序列中间有跨多天的缺口，而缺口里发生过入金或出金——仅凭两端的净值无法判断资金进场前后的表现，强行连线会把入金画成收益。点「重算快照」补齐中间的日子。'
}

interface Props {
  data: SnapshotSeries | null
  loading: boolean
  height?: number
}

export function ReturnsCurve({ data, loading, height }: Props) {
  if (!data) {
    return (
      <div className="chart-placeholder">
        {loading ? '正在读取每日净值快照…' : '暂时读不到每日净值快照。'}
      </div>
    )
  }
  const issue = curveIssue(data)
  if (issue) return <div className="chart-placeholder">{issue}</div>
  return <ReturnsChart series={curveSeries(data)} height={height} summary={chartSummary(data)} />
}

/**
 * 图下方的口径与数据状态说明。
 *
 * 基准只算价格涨跌、不含分红再投，而组合的净值是把分红算进来的——两条线放在
 * 同一张图上比，基准天然吃亏一点。这个偏差必须写在图旁边，否则「跑赢 SPY」
 * 会被当成比实际更强的结论。
 */
export function curveNotes(data: SnapshotSeries): string[] {
  const notes: string[] = []
  if (data.portfolio.length > 0) {
    notes.push(
      '曲线以共同起点为 100 归一，组合部分用逐日时间加权收益链接，所以入金不会被画成上涨。',
    )
    notes.push('基准取指数本身的价格涨跌，不含分红再投；组合的净值包含分红，比较时留意这点差异。')
  }
  for (const symbol of BENCHMARK_ORDER) {
    const coverage = data.coverage.benchmarks[symbol]
    if (coverage.unavailable === 'PENDING_RETRY') {
      notes.push(`${symbol} 的历史日线上次抓取失败，已排队重试，成功后曲线会自动补上。`)
    } else if (coverage.unavailable === 'NO_DATA') {
      notes.push(`${symbol} 在这段区间没有可用的历史日线，暂时无法对比。`)
    }
  }
  if (data.coverage.gaps.length > 0) {
    const shown = data.coverage.gaps.slice(0, 3).join('、')
    const more = data.coverage.gaps.length > 3 ? ` 等 ${data.coverage.gaps.length} 天` : ''
    // 缺现金和缺行情要分开说：这两样的处理方式毫无关系，合并成一句
    // 「缺现金来源或缺行情」等于让用户自己去猜是哪一种。
    const cause = gapCause(data.items)
    notes.push(`${shown}${more}的快照${cause.text}，这些天不参与曲线与收益计算。`)
    if (cause.cash) notes.push(`缺现金来源的那几天：${CASH_GAP_ACTION}。`)
    if (cause.price && data.valuationIssues.length > 0) {
      notes.push('缺行情的那几天：下方「估值问题」逐个标的说明了原因与该做的事。')
    }
  }
  if (data.coverage.dirtyFrom !== null) {
    notes.push(
      `历史流水有改动，${data.coverage.dirtyFrom} 起的快照需要重算，重算前的数字仍是旧的。`,
    )
  }
  return notes
}
