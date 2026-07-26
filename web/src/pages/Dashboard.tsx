import { useState } from 'react'
import { api } from '../api/client'
import { ErrorAlert } from '../components/ErrorAlert'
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

  return (
    <main className="page">
      <div className="page__header">
        <h1 className="page__title">总览</h1>
        <span className="page__subtitle">
          行情更新于 {formatTime(data?.quotesUpdatedAt)}
        </span>
        <div className="topbar__spacer" />
        <button className="btn" onClick={refresh} disabled={refreshing}>
          {refreshing ? '刷新中…' : '刷新行情'}
        </button>
      </div>

      <ErrorAlert message={error} onDismiss={() => setError(null)} />

      {summary?.hasMissingPrice && (
        <div className="alert alert--warn">
          部分标的暂时取不到行情，下方总额未包含它们。可以点击该行的现价手动填入。
        </div>
      )}

      <div className="stat-grid">
        <div className="stat">
          <div className="stat__label">总市值</div>
          <div className="stat__value tnum">{formatMoney(summary?.marketValue)}</div>
          <div className="stat__sub">
            持有 {summary?.holdingCount ?? 0} 只标的
          </div>
        </div>
        <div className="stat">
          <div className="stat__label">总成本</div>
          <div className="stat__value tnum">{formatMoney(summary?.costBasis)}</div>
          <div className="stat__sub">当前持仓的买入成本</div>
        </div>
        <div className="stat">
          <div className="stat__label">浮动盈亏</div>
          <div className={`stat__value tnum ${pnlClass(summary?.unrealizedPnl)}`}>
            {formatMoney(summary?.unrealizedPnl, { sign: true })}
          </div>
          <div className={`stat__sub ${pnlClass(summary?.unrealizedPnl)}`}>
            {formatPct(summary?.unrealizedPnlPct, { sign: true })}
          </div>
        </div>
        <div className="stat">
          <div className="stat__label">今日盈亏</div>
          <div className={`stat__value tnum ${pnlClass(summary?.dayChange)}`}>
            {formatMoney(summary?.dayChange, { sign: true })}
          </div>
          <div className={`stat__sub ${pnlClass(summary?.dayChange)}`}>
            {formatPct(summary?.dayChangePct, { sign: true })}
          </div>
        </div>
        <div className="stat">
          <div className="stat__label">已实现盈亏</div>
          <div className={`stat__value tnum ${pnlClass(summary?.realizedPnl)}`}>
            {formatMoney(summary?.realizedPnl, { sign: true })}
          </div>
          <div className="stat__sub">卖出结算，含已清仓标的</div>
        </div>
        <div className="stat">
          <div className="stat__label">总盈亏</div>
          <div className={`stat__value tnum ${pnlClass(summary?.totalPnl)}`}>
            {formatMoney(summary?.totalPnl, { sign: true })}
          </div>
          <div className="stat__sub">浮动 + 已实现</div>
        </div>
      </div>

      <div className="dashboard-grid">
        <div>
          <div className="page__header" style={{ marginBottom: 10 }}>
            <h2 className="card__title" style={{ margin: 0 }}>持仓明细</h2>
            <div className="topbar__spacer" />
            {(data?.closedHoldings.length ?? 0) > 0 && (
              <button className="btn btn--ghost btn--sm" onClick={() => setShowClosed((v) => !v)}>
                {showClosed ? '隐藏已清仓' : `显示已清仓（${data?.closedHoldings.length}）`}
              </button>
            )}
          </div>

          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>标的</th>
                  <th>数量</th>
                  <th>成本价</th>
                  <th>现价</th>
                  <th>市值</th>
                  <th>浮动盈亏</th>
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
            {loading && <div className="empty">加载中…</div>}
            {!loading && holdings.length === 0 && (
              <div className="empty">
                还没有持仓。先在「平台管理」创建平台，再到「交易流水」录入买入记录。
              </div>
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
                    <span>{p.platformName}</span>
                    <span className="tnum" style={{ color: 'var(--text-dim)' }}>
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
              <div className="empty" style={{ padding: '20px 0' }}>
                暂无持仓市值
              </div>
            )}
          </div>
        </div>
      </div>
    </main>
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
      <tr className="clickable" onClick={onToggle}>
        <td>
          <div className="symbol-cell">
            <span className="symbol-cell__ticker">
              {expanded ? '▾ ' : '▸ '}
              {h.symbol}
              {isClosed && <span className="tag tag--stale">已清仓</span>}
              {h.isManualPrice && <span className="tag tag--manual">手动价</span>}
              {h.quoteStale && <span className="tag tag--stale">行情过期</span>}
            </span>
            {h.name && <span className="symbol-cell__name">{h.name}</span>}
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
                step="any"
                value={editingPrice}
                onChange={(e) => onChangePrice(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') onSavePrice()
                  if (e.key === 'Escape') onCancelPrice()
                }}
              />
              <button className="btn btn--ghost btn--sm" onClick={onSavePrice}>
                ✓
              </button>
              <button className="btn btn--ghost btn--sm" onClick={onCancelPrice}>
                ✕
              </button>
            </span>
          ) : (
            <span className="price-edit">
              <button className="link-btn tnum" onClick={onStartEditPrice} title="点击手动设定价格">
                {formatPrice(h.price)}
              </button>
              {h.isManualPrice && (
                <button className="btn btn--ghost btn--sm" onClick={onClearManual} title="恢复自动抓取">
                  ↺
                </button>
              )}
            </span>
          )}
        </td>
        <td className="tnum">{isClosed ? '—' : formatMoney(h.marketValue)}</td>
        <td className={`tnum ${pnlClass(h.unrealizedPnl)}`}>
          {isClosed ? (
            <span className={pnlClass(h.realizedPnl)}>
              {formatMoney(h.realizedPnl, { sign: true })}（已实现）
            </span>
          ) : (
            <>
              {formatMoney(h.unrealizedPnl, { sign: true })}
              <div style={{ fontSize: 11 }}>{formatPct(h.unrealizedPnlPct, { sign: true })}</div>
            </>
          )}
        </td>
        <td className={`tnum ${pnlClass(h.dayChange)}`}>
          {isClosed ? '—' : formatMoney(h.dayChange, { sign: true })}
          {!isClosed && h.dayChangePct !== null && (
            <div style={{ fontSize: 11 }}>{formatPct(h.dayChangePct, { sign: true })}</div>
          )}
        </td>
        <td className="tnum">{isClosed ? '—' : formatPct(h.weight)}</td>
      </tr>

      {expanded &&
        h.platforms.map((p) => (
          <tr key={p.platformId} className="subrow">
            <td>{p.platformName}</td>
            <td className="tnum">{p.quantity > 0 ? formatQty(p.quantity) : '—'}</td>
            <td className="tnum">{p.quantity > 0 ? formatPrice(p.avgCost) : '—'}</td>
            <td />
            <td className="tnum">{p.quantity > 0 ? formatMoney(p.marketValue) : '—'}</td>
            <td className={`tnum ${pnlClass(p.unrealizedPnl)}`}>
              {p.quantity > 0 ? formatMoney(p.unrealizedPnl, { sign: true }) : '—'}
            </td>
            <td className={`tnum ${pnlClass(p.realizedPnl)}`} colSpan={2}>
              {p.realizedPnl !== 0 ? `已实现 ${formatMoney(p.realizedPnl, { sign: true })}` : ''}
            </td>
          </tr>
        ))}
    </>
  )
}
