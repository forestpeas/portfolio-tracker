import { useState } from 'react'
import { api } from '../api/client'
import { EmptyState } from '../components/EmptyState'
import { ErrorAlert } from '../components/ErrorAlert'
import {
  IconAlertTriangle,
  IconCheck,
  IconChevronRight,
  IconRefresh,
  IconRotateCcw,
  IconX,
} from '../components/icons'
import { errorMessage, useAsyncData } from '../hooks/useAsyncData'
import type { Holding } from '../types'
import {
  formatMoney,
  formatPct,
  formatPrice,
  formatQty,
  formatTime,
  pnlClass,
} from '../utils/format'

export function Dashboard() {
  const { data, loading, error, reload, setError } = useAsyncData(() => api.getPortfolio())
  const [expanded, setExpanded] = useState<Set<string>>(new Set())
  const [refreshing, setRefreshing] = useState(false)
  const [showClosed, setShowClosed] = useState(false)
  const [editingPrice, setEditingPrice] = useState<{ symbol: string; value: string } | null>(null)

  const toggle = (symbol: string) => {
    setExpanded((prev) => {
      const next = new Set(prev)
      if (next.has(symbol)) next.delete(symbol)
      else next.add(symbol)
      return next
    })
  }

  const refresh = async () => {
    setRefreshing(true)
    try {
      await api.refreshQuotes()
      reload()
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setRefreshing(false)
    }
  }

  const saveManualPrice = async () => {
    if (!editingPrice) return
    const price = Number(editingPrice.value)
    if (!Number.isFinite(price) || price < 0) {
      setError('请输入有效价格')
      return
    }
    try {
      await api.setManualPrice(editingPrice.symbol, price)
      setEditingPrice(null)
      reload()
    } catch (e) {
      setError(errorMessage(e))
    }
  }

  const clearManualPrice = async (symbol: string) => {
    try {
      await api.clearManualPrice(symbol)
      reload()
    } catch (e) {
      setError(errorMessage(e))
    }
  }

  const summary = data?.summary
  const holdings = showClosed ? [...(data?.holdings ?? []), ...(data?.closedHoldings ?? [])] : data?.holdings ?? []
  // 首屏还没有数据时，指标区显示骨架而不是「—」，少一次数字跳动
  const pending = loading && !data

  return (
    <main className="page" id="main">
      <div className="page__header">
        <h1 className="page__title">总览</h1>
        <span className="page__subtitle">行情更新于 {formatTime(data?.quotesUpdatedAt)}</span>
        <div className="topbar__spacer" />
        <button className="btn" onClick={refresh} disabled={refreshing}>
          <IconRefresh size={14} className={refreshing ? 'spin' : undefined} />
          {refreshing ? '刷新中…' : '刷新行情'}
        </button>
      </div>

      {/* 刷新是异步的，视觉上靠数字变化提示，读屏用户需要一条明确播报 */}
      <span className="sr-only" role="status">
        {refreshing ? '正在刷新行情' : data ? `行情已更新，共 ${summary?.holdingCount ?? 0} 只标的` : ''}
      </span>

      <ErrorAlert message={error} onDismiss={() => setError(null)} />

      {summary?.hasMissingPrice && (
        <div className="alert alert--warn">
          <IconAlertTriangle size={15} className="alert__icon" />
          <div className="alert__text">
            部分标的暂时取不到行情，下方总额未包含它们。可以点击该行的现价手动填入。
          </div>
        </div>
      )}

      <div className="stat-grid">
        <Stat
          label="总市值"
          value={formatMoney(summary?.marketValue)}
          sub={`持有 ${summary?.holdingCount ?? 0} 只标的`}
          accent="accent"
          pending={pending}
        />
        <Stat
          label="总成本"
          value={formatMoney(summary?.costBasis)}
          sub="当前持仓的买入成本"
          pending={pending}
        />
        <Stat
          label="浮动盈亏"
          value={formatMoney(summary?.unrealizedPnl, { sign: true })}
          tone={summary?.unrealizedPnl}
          delta={formatPct(summary?.unrealizedPnlPct, { sign: true })}
          pending={pending}
        />
        <Stat
          label="今日盈亏"
          value={formatMoney(summary?.dayChange, { sign: true })}
          tone={summary?.dayChange}
          delta={formatPct(summary?.dayChangePct, { sign: true })}
          pending={pending}
        />
        <Stat
          label="已实现盈亏"
          value={formatMoney(summary?.realizedPnl, { sign: true })}
          tone={summary?.realizedPnl}
          sub="卖出结算，含已清仓标的"
          pending={pending}
        />
        <Stat
          label="累计分红"
          value={formatMoney(summary?.dividendIncome, { sign: true })}
          tone={summary?.dividendIncome}
          sub="税后到手，含已清仓标的"
          pending={pending}
        />
        <Stat
          label="总回报"
          value={formatMoney(summary?.totalPnl, { sign: true })}
          tone={summary?.totalPnl}
          sub="浮动 + 已实现 + 分红"
          pending={pending}
        />
      </div>

      <div className="dashboard-grid">
        <div>
          <div className="section-head">
            <h2 className="section-head__title">持仓明细</h2>
            <div className="topbar__spacer" />
            {(data?.closedHoldings.length ?? 0) > 0 && (
              <button className="btn btn--ghost btn--sm" onClick={() => setShowClosed((v) => !v)}>
                {showClosed ? '隐藏已清仓' : `显示已清仓（${data?.closedHoldings.length}）`}
              </button>
            )}
          </div>

          <div className="table-wrap">
            <div className="table-scroll">
              <table>
                <thead>
                  <tr>
                    <th>标的</th>
                    <th>数量</th>
                    <th>成本价</th>
                    <th>现价</th>
                    <th>市值</th>
                    <th>浮动盈亏</th>
                    <th>累计分红</th>
                    <th>今日</th>
                    <th>占比</th>
                  </tr>
                </thead>
                <tbody>
                  {holdings.map((h) => (
                    <HoldingRows
                      key={h.symbol}
                      holding={h}
                      expanded={expanded.has(h.symbol)}
                      onToggle={() => toggle(h.symbol)}
                      editingPrice={editingPrice?.symbol === h.symbol ? editingPrice.value : null}
                      onStartEditPrice={() =>
                        setEditingPrice({ symbol: h.symbol, value: h.price?.toString() ?? '' })
                      }
                      onChangePrice={(v) => setEditingPrice({ symbol: h.symbol, value: v })}
                      onSavePrice={saveManualPrice}
                      onCancelPrice={() => setEditingPrice(null)}
                      onClearManual={() => clearManualPrice(h.symbol)}
                    />
                  ))}
                </tbody>
              </table>
            </div>
            {loading && <EmptyState icon={false}>加载中…</EmptyState>}
            {!loading && holdings.length === 0 && (
              <EmptyState>
                还没有持仓。
                <br />
                先在「平台管理」创建平台，再到「交易流水」录入买入记录。
              </EmptyState>
            )}
          </div>
        </div>

        <div className="card">
          <h2 className="card__title">平台分布</h2>
          <div className="bar-list">
            {(data?.platforms ?? [])
              .filter((p) => p.marketValue > 0)
              .map((p) => (
                <div key={p.platformId}>
                  <div className="bar-row__head">
                    <span className="bar-row__name">{p.platformName}</span>
                    <span className="bar-row__value tnum">
                      {formatMoney(p.marketValue)} · {formatPct(p.weight)}
                    </span>
                  </div>
                  <div className="bar-row__track">
                    <div
                      className="bar-row__fill"
                      style={{ width: `${Math.max(1, (p.weight ?? 0) * 100)}%` }}
                    />
                  </div>
                </div>
              ))}
            {(data?.platforms ?? []).every((p) => p.marketValue === 0) && (
              <EmptyState compact>暂无持仓市值</EmptyState>
            )}
          </div>
        </div>
      </div>
    </main>
  )
}

interface StatProps {
  label: string
  value: string
  /** 正负决定配色；不传则用默认前景色 */
  tone?: number | null
  /** 涨跌幅胶囊，跟随 tone 配色 */
  delta?: string
  sub?: string
  accent?: 'accent'
  pending?: boolean
}

function Stat({ label, value, tone, delta, sub, accent, pending }: StatProps) {
  // 左侧色带：涨跌指标跟随盈亏方向，其余用强调色或中性色
  const stripe =
    accent === 'accent'
      ? ' stat--accent'
      : tone === undefined || tone === null || tone === 0
        ? ''
        : tone > 0
          ? ' stat--up'
          : ' stat--down'
  const toneClass = tone === undefined ? '' : ` ${pnlClass(tone)}`
  const deltaTone =
    tone === undefined || tone === null || tone === 0 ? 'flat' : tone > 0 ? 'up' : 'down'

  return (
    <div className={`stat${stripe}`}>
      <div className="stat__label">{label}</div>
      <div className={`stat__value tnum${toneClass}`}>
        {pending ? <span className="skeleton skeleton--value" /> : value}
      </div>
      <div className="stat__sub">
        {pending ? (
          <span className="skeleton" style={{ width: 76 }} />
        ) : (
          <>
            {delta && <span className={`delta delta--${deltaTone}`}>{delta}</span>}
            {sub}
          </>
        )}
      </div>
    </div>
  )
}

interface RowProps {
  holding: Holding
  expanded: boolean
  onToggle: () => void
  editingPrice: string | null
  onStartEditPrice: () => void
  onChangePrice: (v: string) => void
  onSavePrice: () => void
  onCancelPrice: () => void
  onClearManual: () => void
}

function HoldingRows({
  holding: h,
  expanded,
  onToggle,
  editingPrice,
  onStartEditPrice,
  onChangePrice,
  onSavePrice,
  onCancelPrice,
  onClearManual,
}: RowProps) {
  const isClosed = h.quantity === 0
  return (
    <>
      <tr className={`clickable${expanded ? ' expanded' : ''}`} onClick={onToggle}>
        <td>
          <div className="symbol-cell">
            <IconChevronRight
              size={14}
              className={`row-chevron${expanded ? ' row-chevron--open' : ''}`}
            />
            <span className="symbol-cell__text">
              <span className="symbol-cell__ticker">
                {h.symbol}
                {isClosed && <span className="tag tag--closed">已清仓</span>}
                {h.isManualPrice && <span className="tag tag--manual">手动价</span>}
                {h.quoteStale && <span className="tag tag--stale">行情过期</span>}
              </span>
              {h.name && <span className="symbol-cell__name">{h.name}</span>}
            </span>
          </div>
        </td>
        <td className="tnum">{isClosed ? '—' : formatQty(h.quantity)}</td>
        <td className="tnum">{isClosed ? '—' : formatPrice(h.avgCost)}</td>
        <td className="tnum" onClick={(e) => e.stopPropagation()}>
          {editingPrice !== null ? (
            <span className="price-edit">
              <input
                autoFocus
                type="number"
                inputMode="decimal"
                step="any"
                aria-label={`${h.symbol} 手动价格`}
                value={editingPrice}
                onChange={(e) => onChangePrice(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') onSavePrice()
                  if (e.key === 'Escape') onCancelPrice()
                }}
              />
              <button
                className="btn btn--ghost btn--icon"
                onClick={onSavePrice}
                title="保存"
                aria-label="保存价格"
              >
                <IconCheck size={14} />
              </button>
              <button
                className="btn btn--ghost btn--icon"
                onClick={onCancelPrice}
                title="取消"
                aria-label="取消编辑"
              >
                <IconX size={14} />
              </button>
            </span>
          ) : (
            <span className="price-edit">
              <button className="link-btn tnum" onClick={onStartEditPrice} title="点击手动设定价格">
                {formatPrice(h.price)}
              </button>
              {h.isManualPrice && (
                <button
                  className="btn btn--ghost btn--icon"
                  onClick={onClearManual}
                  title="恢复自动抓取"
                  aria-label="恢复自动抓取"
                >
                  <IconRotateCcw size={13} />
                </button>
              )}
            </span>
          )}
        </td>
        <td className="tnum">{isClosed ? '—' : formatMoney(h.marketValue)}</td>
        <td className={`tnum ${pnlClass(h.unrealizedPnl)}`}>
          {isClosed ? (
            <span className={pnlClass(h.realizedPnl)}>
              {formatMoney(h.realizedPnl, { sign: true })}
              <div className="cell-sub">已实现</div>
            </span>
          ) : (
            <>
              {formatMoney(h.unrealizedPnl, { sign: true })}
              <div className="cell-sub">{formatPct(h.unrealizedPnlPct, { sign: true })}</div>
            </>
          )}
        </td>
        {/* 分红为 0 的标的显示「—」而不是 $0.00，避免一整列零把有分红的行淹没 */}
        <td className={`tnum ${h.dividendIncome !== 0 ? pnlClass(h.dividendIncome) : ''}`}>
          {h.dividendIncome === 0 ? (
            '—'
          ) : (
            <>
              {formatMoney(h.dividendIncome, { sign: true })}
              {h.dividendYield !== null && (
                <div className="cell-sub" title="近 12 个月分红 / 当前市值">
                  股息率 {formatPct(h.dividendYield)}
                </div>
              )}
            </>
          )}
        </td>
        <td className={`tnum ${pnlClass(h.dayChange)}`}>
          {isClosed ? '—' : formatMoney(h.dayChange, { sign: true })}
          {!isClosed && h.dayChangePct !== null && (
            <div className="cell-sub">{formatPct(h.dayChangePct, { sign: true })}</div>
          )}
        </td>
        <td className="tnum">
          {isClosed ? (
            '—'
          ) : (
            <span className="weight-cell">
              <span className="weight-cell__track">
                <span
                  className="weight-cell__fill"
                  style={{ width: `${Math.min(100, Math.max(2, (h.weight ?? 0) * 100))}%` }}
                />
              </span>
              {formatPct(h.weight)}
            </span>
          )}
        </td>
      </tr>

      {expanded &&
        h.platforms.map((p, i) => (
          <tr
            key={p.platformId}
            className={`subrow${i === h.platforms.length - 1 ? ' subrow--last' : ''}`}
          >
            <td>{p.platformName}</td>
            <td className="tnum">{p.quantity > 0 ? formatQty(p.quantity) : '—'}</td>
            <td className="tnum">{p.quantity > 0 ? formatPrice(p.avgCost) : '—'}</td>
            <td />
            <td className="tnum">{p.quantity > 0 ? formatMoney(p.marketValue) : '—'}</td>
            <td className={`tnum ${pnlClass(p.unrealizedPnl)}`}>
              {p.quantity > 0 ? formatMoney(p.unrealizedPnl, { sign: true }) : '—'}
            </td>
            <td className={`tnum ${p.dividendIncome !== 0 ? pnlClass(p.dividendIncome) : ''}`}>
              {p.dividendIncome !== 0 ? formatMoney(p.dividendIncome, { sign: true }) : '—'}
            </td>
            <td className={`tnum ${pnlClass(p.realizedPnl)}`} colSpan={2}>
              {p.realizedPnl !== 0 ? `已实现 ${formatMoney(p.realizedPnl, { sign: true })}` : ''}
            </td>
          </tr>
        ))}
    </>
  )
}
