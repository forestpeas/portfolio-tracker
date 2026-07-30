/**
 * 归一化收益曲线。手写 SVG，不引图表库。
 *
 * 全站只有这一张图，一个图表库换不回它的体积；更麻烦的是它们自带一套配色，
 * 会绕开这里的 token 体系，换主题时那几条线不会跟着变。
 *
 * 颜色预算很紧：红绿被涨跌方向占死（将来还会整体翻转），蓝只表示分红和焦点，
 * 橙表示「这条数据要你处理」。所以曲线一律走中性色——组合用对比最高的
 * --solid 拿主角位，两条基准共用 --bar，彼此靠线型区分。线型区分对色盲也成立，
 * 而多给一条线一个色相就会在别处制造歧义。
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent, PointerEvent } from 'react'
import type { CurvePoint } from '../types'
import { formatPct } from '../utils/format'

export interface ChartSeries {
  key: string
  label: string
  points: readonly CurvePoint[]
  /** primary = 组合，实线、最高对比；benchmark = 基准，中性色 */
  tone: 'primary' | 'benchmark'
  /** stroke-dasharray，基准之间的唯一区分手段 */
  dash?: string
}

interface Props {
  series: readonly ChartSeries[]
  /** 绘图区高度，px */
  height?: number
  /** 读屏时对整张图的一句话概括，替代看不见的形状 */
  summary: string
}

/** 左边留给 Y 轴百分比，下边留给日期 */
const PAD = { top: 12, right: 16, bottom: 24, left: 50 }

function timeOf(date: string): number {
  return Date.parse(`${date}T00:00:00Z`)
}

/** 归一化值 → 相对起点的涨跌幅，坐标轴上「+12%」比「112」有意义得多 */
function axisPct(value: number): string {
  const pct = value - 100
  if (Math.abs(pct) < 0.05) return '0%'
  const digits = Math.abs(pct) < 10 ? 1 : 0
  return `${pct > 0 ? '+' : ''}${pct.toFixed(digits)}%`
}

function seriesPct(value: number): string {
  return formatPct(value / 100 - 1, { sign: true })
}

/** 刻度步长走 1 / 2 / 2.5 / 5 阶梯，避免出现 0.37% 这种读不出来的刻度 */
function niceStep(range: number, count: number): number {
  const raw = range / Math.max(count, 1)
  if (!Number.isFinite(raw) || raw <= 0) return 1
  const magnitude = 10 ** Math.floor(Math.log10(raw))
  for (const factor of [1, 2, 2.5, 5]) {
    if (raw <= magnitude * factor) return magnitude * factor
  }
  return magnitude * 10
}

function extent(values: readonly number[]): { min: number; max: number } {
  let min = Infinity
  let max = -Infinity
  for (const value of values) {
    if (value < min) min = value
    if (value > max) max = value
  }
  return { min, max }
}

/**
 * 用 ResizeObserver 量真实宽度，而不是给 SVG 一个 viewBox 让它整体缩放。
 * 整体缩放会把 1px 描边和 11px 文字一起放大，窄屏上线粗字大、宽屏上反过来。
 */
function useElementWidth<T extends HTMLElement>() {
  const ref = useRef<T>(null)
  const [width, setWidth] = useState(0)
  useEffect(() => {
    const element = ref.current
    if (!element) return
    setWidth(element.clientWidth)
    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) setWidth(entry.contentRect.width)
    })
    observer.observe(element)
    return () => observer.disconnect()
  }, [])
  return [ref, width] as const
}

export function ReturnsChart({ series, height = 260, summary }: Props) {
  const [wrapRef, width] = useElementWidth<HTMLDivElement>()
  const [cursor, setCursor] = useState<number | null>(null)

  const drawn = useMemo(() => series.filter((item) => item.points.length > 0), [series])

  // 组合按自然日、基准只有交易日，两者的日期集合对不上。取并集当游标轴，
  // 横坐标一律按真实时间摆——按序号摆的话周末会被压掉，两条线就错开了。
  const dates = useMemo(() => {
    const set = new Set<string>()
    for (const item of drawn) for (const point of item.points) set.add(point.date)
    return [...set].sort()
  }, [drawn])

  const domain = useMemo(() => {
    const values = drawn.flatMap((item) => item.points.map((point) => point.value))
    // 100 恒在值域内：那条基准线是「跟起点比是赚是亏」的分界，不能被裁掉
    const { min, max } = extent([...values, 100])
    if (!Number.isFinite(min) || !Number.isFinite(max)) return { min: 95, max: 105 }
    if (max - min < 1e-6) return { min: min - 1, max: max + 1 }
    const padding = (max - min) * 0.08
    return { min: min - padding, max: max + padding }
  }, [drawn])

  const plotWidth = Math.max(width - PAD.left - PAD.right, 0)
  const plotHeight = Math.max(height - PAD.top - PAD.bottom, 0)
  const first = dates[0]
  const last = dates.at(-1)
  const tMin = first === undefined ? 0 : timeOf(first)
  const tMax = last === undefined ? 0 : timeOf(last)

  const xOf = (date: string) =>
    tMax === tMin
      ? PAD.left + plotWidth / 2
      : PAD.left + ((timeOf(date) - tMin) / (tMax - tMin)) * plotWidth
  const yOf = (value: number) =>
    PAD.top + (1 - (value - domain.min) / (domain.max - domain.min)) * plotHeight

  const yTicks = useMemo(() => {
    const step = niceStep((domain.max - domain.min) * 100, 4) / 100
    const ticks: number[] = []
    for (let v = Math.ceil(domain.min / step) * step; v <= domain.max + 1e-9; v += step) {
      ticks.push(Math.round(v * 1e6) / 1e6)
    }
    return ticks
  }, [domain])

  // 最多 5 个日期刻度，再多就会在窄屏上叠成一片
  const xTicks = useMemo(() => {
    if (dates.length === 0) return []
    const count = Math.min(5, dates.length)
    if (count === 1) return [0]
    return Array.from({ length: count }, (_, i) =>
      Math.round((i * (dates.length - 1)) / (count - 1)),
    )
  }, [dates])

  const spanDays = (tMax - tMin) / 86_400_000
  const tickLabel = (date: string) => (spanDays > 400 ? date.slice(2, 7) : date.slice(5))

  const cursorDate = cursor === null ? null : dates[cursor] ?? null
  // 各条线在游标日的取值：取「不晚于游标日的最后一点」，
  // 这样周末停在基准上时读到的是上一个交易日收盘，而不是空。
  const readout = useMemo(() => {
    if (cursorDate === null) return []
    return drawn.map((item) => {
      const point = item.points.reduce<CurvePoint | null>(
        (found, candidate) => (candidate.date <= cursorDate ? candidate : found),
        null,
      )
      return { key: item.key, label: item.label, tone: item.tone, point }
    })
  }, [drawn, cursorDate])

  const moveCursor = (next: number) => {
    if (dates.length === 0) return
    setCursor(Math.min(Math.max(next, 0), dates.length - 1))
  }

  const onPointerMove = (event: PointerEvent<SVGSVGElement>) => {
    if (dates.length === 0 || plotWidth <= 0) return
    const bounds = event.currentTarget.getBoundingClientRect()
    const x = event.clientX - bounds.left
    const ratio = Math.min(Math.max((x - PAD.left) / plotWidth, 0), 1)
    const target = tMin + ratio * (tMax - tMin)
    let nearest = 0
    let best = Infinity
    for (let i = 0; i < dates.length; i += 1) {
      const distance = Math.abs(timeOf(dates[i]) - target)
      if (distance < best) {
        best = distance
        nearest = i
      }
    }
    setCursor(nearest)
  }

  const onKeyDown = (event: KeyboardEvent<SVGSVGElement>) => {
    if (dates.length === 0) return
    const current = cursor ?? dates.length - 1
    if (event.key === 'ArrowLeft') moveCursor(current - 1)
    else if (event.key === 'ArrowRight') moveCursor(current + 1)
    else if (event.key === 'Home') moveCursor(0)
    else if (event.key === 'End') moveCursor(dates.length - 1)
    else if (event.key === 'Escape') setCursor(null)
    else return
    event.preventDefault()
  }

  const announcement =
    cursorDate === null
      ? ''
      : `${cursorDate}：${readout
          .map((row) => `${row.label} ${row.point ? seriesPct(row.point.value) : '无数据'}`)
          .join('，')}`

  const cursorX = cursorDate === null ? 0 : xOf(cursorDate)
  // 游标贴右边时提示框往左翻，否则会被卡片裁掉
  const flip = cursorX > PAD.left + plotWidth * 0.62

  return (
    <div className="chart" ref={wrapRef}>
      <ul className="chart__legend">
        {series.map((item) => (
          <li key={item.key} className="chart__legend-item">
            <svg
              className="chart__swatch"
              width="18"
              height="8"
              viewBox="0 0 18 8"
              aria-hidden="true"
              focusable="false"
            >
              <line
                x1="0"
                y1="4"
                x2="18"
                y2="4"
                className={`chart__line chart__line--${item.tone}`}
                strokeDasharray={item.dash}
              />
            </svg>
            {item.label}
          </li>
        ))}
      </ul>

      {width > 0 && (
        <svg
          className="chart__canvas"
          width={width}
          height={height}
          role="img"
          tabIndex={0}
          aria-label={summary}
          onPointerMove={onPointerMove}
          onPointerLeave={() => setCursor(null)}
          onBlur={() => setCursor(null)}
          onKeyDown={onKeyDown}
        >
          {yTicks.map((value) => (
            <g key={value}>
              <line
                className={
                  Math.abs(value - 100) < 1e-6 ? 'chart__baseline' : 'chart__grid'
                }
                x1={PAD.left}
                y1={yOf(value)}
                x2={PAD.left + plotWidth}
                y2={yOf(value)}
              />
              <text className="chart__axis" x={PAD.left - 8} y={yOf(value) + 3.5} textAnchor="end">
                {axisPct(value)}
              </text>
            </g>
          ))}

          {xTicks.map((index, position) => (
            <text
              key={dates[index]}
              className="chart__axis"
              x={xOf(dates[index])}
              y={PAD.top + plotHeight + 16}
              textAnchor={
                position === 0 ? 'start' : position === xTicks.length - 1 ? 'end' : 'middle'
              }
            >
              {tickLabel(dates[index])}
            </text>
          ))}

          {drawn.map((item) =>
            item.points.length === 1 ? (
              <circle
                key={item.key}
                className={`chart__dot chart__dot--${item.tone}`}
                cx={xOf(item.points[0].date)}
                cy={yOf(item.points[0].value)}
                r="3"
              />
            ) : (
              <polyline
                key={item.key}
                className={`chart__line chart__line--${item.tone}`}
                strokeDasharray={item.dash}
                points={item.points
                  .map((point) => `${xOf(point.date)},${yOf(point.value)}`)
                  .join(' ')}
              />
            ),
          )}

          {cursorDate !== null && (
            <g>
              <line
                className="chart__cursor"
                x1={cursorX}
                y1={PAD.top}
                x2={cursorX}
                y2={PAD.top + plotHeight}
              />
              {readout.map((row) =>
                row.point ? (
                  <circle
                    key={row.key}
                    className={`chart__dot chart__dot--${row.tone}`}
                    cx={cursorX}
                    cy={yOf(row.point.value)}
                    r="3"
                  />
                ) : null,
              )}
            </g>
          )}
        </svg>
      )}

      {cursorDate !== null && (
        <div
          className={`chart__tip${flip ? ' chart__tip--flip' : ''}`}
          style={{ left: cursorX }}
          aria-hidden="true"
        >
          <div className="chart__tip-date tnum">{cursorDate}</div>
          {readout.map((row) => (
            <div key={row.key} className="chart__tip-row">
              <span className="chart__tip-name">{row.label}</span>
              <span className="chart__tip-value tnum">
                {row.point ? seriesPct(row.point.value) : '—'}
              </span>
            </div>
          ))}
        </div>
      )}

      <span className="sr-only" role="status">
        {announcement}
      </span>
    </div>
  )
}
