/**
 * 分析页：这段时间赚了多少，跟大盘比如何。
 *
 * 与总览页的分工：总览回答「我现在有多少钱」，是一个时点；这里回答
 * 「这些钱是怎么变过来的」，是一段过程。两页共用同一份每日快照。
 */
import { useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { EmptyState } from '../components/EmptyState'
import { ErrorAlert } from '../components/ErrorAlert'
import { IconAlertTriangle, IconRefresh } from '../components/icons'
import { ReturnsCurve, curveNotes } from '../components/ReturnsCurve'
import { ValuationIssues } from '../components/ValuationIssues'
import { useSnapshots } from '../hooks/useSnapshots'
import type { RangeKey, SnapshotSeries } from '../types'
import { formatPct, pnlClass, shiftDays, todayLocal } from '../utils/format'
import { TWR_MISSING } from '../utils/returns'

const RANGE_META: { key: RangeKey; label: string; help: string }[] = [
  { key: 'today', label: '今日', help: '与昨日收盘净值相比' },
  { key: 'week', label: '本周', help: '自本周一起算' },
  { key: 'month', label: '本月', help: '自本月一日起算' },
  { key: 'year', label: '今年', help: '自今年一月一日起算' },
  { key: 'all', label: '全部', help: '自第一份快照起算' },
]

/** 快捷区间：起点由今天倒推，`undefined` 表示不限，交给后端从头给 */
const SPANS: { key: string; label: string; days: number | null }[] = [
  { key: '1m', label: '近一月', days: 30 },
  { key: '3m', label: '近三月', days: 90 },
  { key: '1y', label: '近一年', days: 365 },
  { key: 'all', label: '全部', days: null },
]

function RangeCell({ label, help, value }: { label: string; help: string; value: number | null }) {
  const has = value !== null && Number.isFinite(value)
  return (
    <div className="range-cell" title={help}>
      <span className="range-cell__label">{label}</span>
      <span
        className={`range-cell__value tnum ${has ? `${pnlClass(value)} dir` : 'range-cell__value--na'}`}
      >
        {has ? formatPct(value) : '—'}
      </span>
    </div>
  )
}

/** 区间收益全是空时，用 TWR 的原因替 5 个「—」说一次话——它们缺的是同一样东西 */
function rangeIssue(data: SnapshotSeries): string | null {
  const values = Object.values(data.rangeReturns)
  if (values.some((value) => value !== null)) return null
  return data.twr.unavailable ? TWR_MISSING[data.twr.unavailable].help : null
}

export function Analysis() {
  const [span, setSpan] = useState('all')
  const from = useMemo(() => {
    const days = SPANS.find((item) => item.key === span)?.days
    return days === null || days === undefined ? undefined : shiftDays(todayLocal(), -days)
  }, [span])

  const { data, loading, error, setError, building, rebuilding, rebuild, reload } = useSnapshots({
    from,
  })
  const pending = loading && !data
  const notes = data ? curveNotes(data) : []
  const twrMissing = data?.twr.unavailable ? TWR_MISSING[data.twr.unavailable] : null
  const noHistory = data !== null && data.coverage.recordedFrom === null

  return (
    <main className="page" id="main">
      <div className="page__header">
        <h1 className="page__title">分析</h1>
        <span className="page__subtitle">跑赢大盘，还是只是跟着大盘涨</span>
        <div className="topbar__spacer" />
        <button className="btn" onClick={rebuild} disabled={rebuilding || noHistory}>
          <IconRefresh size={14} className={rebuilding ? 'spin' : undefined} />
          {rebuilding ? '重算中…' : '重算快照'}
        </button>
      </div>

      <span className="sr-only" role="status">
        {building ? '正在后台补算每日净值快照' : ''}
      </span>

      <ErrorAlert message={error} onDismiss={() => setError(null)} />

      {building && (
        <div className="alert alert--warn">
          <IconAlertTriangle size={15} className="alert__icon" />
          <div className="alert__text">
            正在后台补算每日净值快照。已经算好的部分先显示，算完会自动刷新，不用手动重来。
          </div>
        </div>
      )}

      {noHistory ? (
        <div className="card">
          <EmptyState>
            还没有任何交易或资金流水，无从谈起收益曲线。
            <br />
            先去<Link to="/transactions">交易流水</Link>录一笔买入，或在
            <Link to="/funds">资金</Link>里录一笔入金。
          </EmptyState>
        </div>
      ) : (
        <div className="analysis-grid">
          <div className="side-stack">
            <section className="card" aria-label="收益曲线">
              <div className="chart-head">
                <h2 className="card__title chart-head__title">收益曲线</h2>
                <div className="topbar__spacer" />
                <div className="range-tabs">
                  {SPANS.map((item) => (
                    <button
                      key={item.key}
                      className={`btn btn--sm${span === item.key ? ' btn--primary' : ''}`}
                      onClick={() => setSpan(item.key)}
                      aria-pressed={span === item.key}
                    >
                      {item.label}
                    </button>
                  ))}
                </div>
              </div>
              <ReturnsCurve data={data} loading={pending} height={300} />
            </section>

            {/* 紧挨着曲线放，不放右边那一列：这些条目解释的正是上面那张图为什么缺一段，
              * 隔开之后读者得自己把两处对应起来。而且每条都带解释文字和操作按钮，
              * 288px 的侧栏里会挤成一列断行。 */}
            {data && (
              <ValuationIssues
                data={data}
                onRebuild={rebuild}
                rebuilding={rebuilding}
                onChanged={reload}
              />
            )}

            <section className="card" aria-label="区间收益">
              <h2 className="card__title">区间收益</h2>
              <div className="range-returns">
                {RANGE_META.map((item) => (
                  <RangeCell
                    key={item.key}
                    label={item.label}
                    help={item.help}
                    value={data?.rangeReturns[item.key] ?? null}
                  />
                ))}
              </div>
              {/* 区间收益不受上方区间选择影响：它们各自有固定的起点定义。
                * 换个说法，选「近一月」只是换了图的取景，不会把「今年」变成「近一月」。 */}
              <p className="card__note">
                {data && rangeIssue(data)
                  ? rangeIssue(data)
                  : '均为时间加权收益率，已剔除入金、出金与股权激励的时点影响，不随上方区间切换而变。'}
              </p>
            </section>
          </div>

          <div className="side-stack">
            <section className="card" aria-label="成立以来">
              <h2 className="card__title">成立以来</h2>
              <div className="rate rate--lead">
                <div className="rate__title">TWR · 时间加权</div>
                <div
                  className={`rate__value tnum ${
                    data?.twr.value !== null && data?.twr.value !== undefined
                      ? `${pnlClass(data.twr.value)} dir`
                      : 'rate__value--na'
                  }`}
                >
                  {pending ? (
                    <span className="skeleton" style={{ width: 92 }} />
                  ) : data?.twr.value !== null && data?.twr.value !== undefined ? (
                    formatPct(data.twr.value)
                  ) : (
                    (twrMissing?.short ?? '—')
                  )}
                </div>
                <p className="rate__desc">
                  {twrMissing?.help ??
                    '衡量「我的选股能力」：把每一天的收益链起来，入金再多也不会被算成上涨，所以它和 XIRR 回答的是两个不同的问题。'}
                </p>
              </div>
              <p className="card__note">
                想看「我的钱赚了多少」，去<Link to="/funds">资金</Link>页看 XIRR。
              </p>
            </section>

            {notes.length > 0 && (
              <section className="card" aria-label="口径说明">
                <h2 className="card__title">口径与数据状态</h2>
                {notes.map((note) => (
                  <p key={note} className="card__note card__note--stacked">
                    {note}
                  </p>
                ))}
              </section>
            )}
          </div>
        </div>
      )}
    </main>
  )
}
