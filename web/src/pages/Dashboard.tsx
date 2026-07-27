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
  dividendClass,
  formatMoney,
  formatPct,
  formatPrice,
  formatQty,
  formatTime,
  pnlClass,
} from '../utils/format'

/** 涨跌胶囊的配色后缀 */
function toneName(v: number | null | undefined): 'up' | 'down' | 'flat' {
  if (v === null || v === undefined || !Number.isFinite(v) || v === 0) return 'flat'
  return v > 0 ? 'up' : 'down'
}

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
  // 没录过现金流水时余额只是买卖净额，不能当真实现金展示
  const cashTracked = summary?.cashTracked ?? false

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

      {/* 总览：左边是「现在值多少」，右边是「怎么来的」。
        * 七张等权卡片说的是「这里有七个数」，而这个产品真正的主张是
        * 总回报 = 浮动 + 已实现 + 分红——所以把它排成一条等式，而不是一排卡片。 */}
      <section className="overview" aria-label="资产总览">
        <div className="overview__value">
          {/* 录了现金流水之后，最大的那个数改成总资产：持仓市值只是资产的一部分，
            * 拿它当「我有多少钱」会漏掉账上闲置的现金。没录过的用户看到的还是总市值，
            * 因为那时的现金余额只是买卖净额，不是真实余额（见 aggregate 的说明）。 */}
          <div className="overview__label">{cashTracked ? '总资产' : '总市值'}</div>
          <div className="overview__market tnum">
            {pending ? (
              <span className="skeleton skeleton--hero" />
            ) : (
              formatMoney(cashTracked ? summary?.totalAssets : summary?.marketValue)
            )}
          </div>
          {cashTracked && (
            <div className="overview__meta">
              <span>
                持仓 <strong className="tnum">{formatMoney(summary?.marketValue)}</strong>
              </span>
              <span className="overview__op" aria-hidden="true">
                +
              </span>
              <span>
                现金 <strong className="tnum">{formatMoney(summary?.cashBalance)}</strong>
              </span>
            </div>
          )}
          <div className="overview__meta">
            {pending ? (
              <span className="skeleton" style={{ width: 132 }} />
            ) : (
              <>
                <span className={`delta delta--${toneName(summary?.dayChange)}`}>
                  {formatPct(summary?.dayChangePct, { sign: true })}
                </span>
                <span>
                  今日 {formatMoney(summary?.dayChange, { sign: true })}
                </span>
              </>
            )}
          </div>
          <div className="overview__cost">
            {pending ? (
              <span className="skeleton" style={{ width: 150 }} />
            ) : (
              <>
                <span>
                  成本 <strong className="tnum">{formatMoney(summary?.costBasis)}</strong>
                </span>
                <span>持有 {summary?.holdingCount ?? 0} 只标的</span>
              </>
            )}
          </div>
        </div>

        <div className="returns">
          <div className="returns__head">
            <span className="overview__label">总回报</span>
            {/* 不加正号，理由同 ReturnPart：这块区域的方向由 ▲/▼ 表达。
              * 表格里的盈亏列没有 ▲/▼，正负号在那边必须保留。 */}
            <span className={`returns__total tnum ${pnlClass(summary?.totalPnl)} dir`}>
              {pending ? (
                <span className="skeleton skeleton--value" />
              ) : (
                formatMoney(summary?.totalPnl)
              )}
            </span>
          </div>

          <div className="returns__eq">
            <ReturnPart
              kind="unrealized"
              label="浮动盈亏"
              value={summary?.unrealizedPnl}
              sub={pending ? undefined : formatPct(summary?.unrealizedPnlPct, { sign: true })}
              pending={pending}
            />
            <span className="returns__op" aria-hidden="true">
              +
            </span>
            <ReturnPart
              kind="realized"
              label="已实现盈亏"
              value={summary?.realizedPnl}
              sub="卖出结算"
              pending={pending}
            />
            <span className="returns__op" aria-hidden="true">
              +
            </span>
            <ReturnPart
              kind="dividend"
              label="累计分红"
              value={summary?.dividendIncome}
              sub="税后到手"
              pending={pending}
            />
          </div>
        </div>
      </section>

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
                    {/* scaleX 而不是 width：动 width 每帧重排，动 transform 只走合成层 */}
                    <div
                      className="bar-row__fill"
                      style={{ transform: `scaleX(${Math.min(1, Math.max(0.004, p.weight ?? 0))})` }}
                    />
                  </div>
                  <div className="bar-row__sub">
                    <span>{p.holdingCount} 只标的</span>
                    <span className={`tnum ${pnlClass(p.unrealizedPnl)}`}>
                      浮动 {formatMoney(p.unrealizedPnl, { sign: true })}
                    </span>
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

interface ReturnPartProps {
  kind: 'unrealized' | 'realized' | 'dividend'
  label: string
  value: number | null | undefined
  sub?: string
  pending?: boolean
}

/**
 * 等式里的一项。分红不走红绿——它没有方向，见 dividendClass 的说明。
 *
 * 数值不加 + 前缀（不传 sign）：这一行里的 + 是运算符，专属于加号；
 * 正号跟运算符同字体同字号同颜色并排出现会互相冒充，
 * 而方向已经由 ▲/▼（.dir）和颜色各表达过一次了，正号是第三份冗余。
 * 负数的 − 由 formatMoney 本身带出，不受影响。
 * 副标签的 +59.18% 保留符号——它在另一行，且自己没有方向记号。
 */
function ReturnPart({ kind, label, value, sub, pending }: ReturnPartProps) {
  const tone = kind === 'dividend' ? dividendClass(value) : pnlClass(value)
  const dir = kind === 'dividend' ? '' : ' dir'

  return (
    <div className="returns__part">
      <div className="returns__part-label">{label}</div>
      <div className={`returns__part-value tnum ${tone}${dir}`}>
        {pending ? <span className="skeleton" style={{ width: 88 }} /> : formatMoney(value)}
      </div>
      <div className="returns__part-sub">
        {pending ? <span className="skeleton" style={{ width: 60 }} /> : sub}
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
        <td className={`tnum ${dividendClass(h.dividendIncome)}`}>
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
                {/* 不设下限：Math.max(2,…) 会把 0.3% 和 5% 画成同样长，
                  * 那就不是「看得见」，而是读错。极小值由 CSS 的 min-width 兜底成一根发丝。 */}
                <span
                  className="weight-cell__fill"
                  style={{ width: `${Math.min(100, Math.max(0, (h.weight ?? 0) * 100))}%` }}
                />
              </span>
              <span className="weight-cell__pct">{formatPct(h.weight)}</span>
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
            <td className={`tnum ${dividendClass(p.dividendIncome)}`}>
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
