import { useState } from 'react'
import { api } from '../api/client'
import { useConfirm } from '../components/ConfirmDialog'
import { CRYPTO_CASH_META, CryptoCashFlowForm } from '../components/CryptoCashFlowForm'
import { CryptoSnapshotForm } from '../components/CryptoSnapshotForm'
import { EmptyState } from '../components/EmptyState'
import { ErrorAlert } from '../components/ErrorAlert'
import {
  IconAlertTriangle,
  IconCheck,
  IconPencil,
  IconPlus,
  IconRefresh,
  IconRotateCcw,
  IconTrash,
  IconX,
} from '../components/icons'
import { errorMessage, useAsyncData } from '../hooks/useAsyncData'
import type {
  CryptoCashFlow,
  CryptoHolding,
  CryptoReturnUnavailable,
  CryptoSnapshot,
} from '../types'
import { formatCryptoPrice, formatCryptoQty } from '../utils/crypto-format'
import { formatMoney, formatPct, formatTime, pnlClass } from '../utils/format'

/**
 * 收益率算不出来时给出原因，而不是干摆一个「—」。
 * 三种原因缺的东西不一样，用户能做的事也不一样，所以分开说。
 */
const RETURN_MISSING: Record<CryptoReturnUnavailable, { short: string; help: string }> = {
  NO_CONTRIBUTION: {
    short: '待录入金',
    help: '收益率要拿净投入当分母。录一笔入金后这里就有数了。',
  },
  NEGATIVE_CONTRIBUTION: {
    short: '净投入为负',
    // 这不是错误，是一个数学上无解的状态：本金已经全部拿回还多提了，
    // 再算「赚了本金的百分之多少」没有意义。说清楚状态，不要求用户去改什么。
    help: '出金总额已经超过入金总额，投进去的钱全部拿回来了还有富余。这种情况下「赚了本金的百分之多少」没有意义，看下面的总资产更直接。',
  },
  NO_SNAPSHOT: {
    short: '待建快照',
    help: '收益率要知道现在有多少资产。记一份持仓快照后这里就有数了。',
  },
}

export function Crypto() {
  const [showSnapshotForm, setShowSnapshotForm] = useState(false)
  const [editingSnapshot, setEditingSnapshot] = useState<CryptoSnapshot | null>(null)
  const [showCashForm, setShowCashForm] = useState(false)
  const [editingCash, setEditingCash] = useState<CryptoCashFlow | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  const [editingPrice, setEditingPrice] = useState<{ symbol: string; value: string } | null>(null)
  const { confirm, dialog } = useConfirm()

  const { data, loading, error, reload, setError } = useAsyncData(async () => {
    const [overview, snapshots, cashFlows] = await Promise.all([
      api.getCryptoOverview(),
      api.listCryptoSnapshots(),
      api.listCryptoCashFlows(),
    ])
    return { overview, snapshots, cashFlows }
  }, [])

  const overview = data?.overview
  const pending = loading && !data
  const missing = overview?.returnUnavailable ? RETURN_MISSING[overview.returnUnavailable] : null

  const refresh = async () => {
    setRefreshing(true)
    try {
      await api.getCryptoOverview(true)
      reload()
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setRefreshing(false)
    }
  }

  const savePrice = async () => {
    if (!editingPrice) return
    const price = Number(editingPrice.value)
    if (!Number.isFinite(price) || price <= 0) {
      setError('单价必须大于 0')
      return
    }
    try {
      await api.setCryptoManualPrice(editingPrice.symbol, price)
      setEditingPrice(null)
      reload()
    } catch (e) {
      setError(errorMessage(e))
    }
  }

  const clearPrice = async (symbol: string) => {
    try {
      await api.clearCryptoManualPrice(symbol)
      reload()
    } catch (e) {
      setError(errorMessage(e))
    }
  }

  const removeSnapshot = (s: CryptoSnapshot) => {
    confirm({
      title: '删除快照',
      danger: true,
      confirmLabel: '删除',
      message: (
        <>
          确定删除 <strong>{s.date}</strong> 这份快照？
          <br />
          它记着的是当时的价格，本系统不抓历史行情，删掉之后这些价格补不回来。
        </>
      ),
      onConfirm: async () => {
        try {
          await api.deleteCryptoSnapshot(s.id)
          reload()
        } catch (e) {
          setError(errorMessage(e))
        }
      },
    })
  }

  const removeCashFlow = (f: CryptoCashFlow) => {
    const meta = CRYPTO_CASH_META[f.type]
    confirm({
      title: `删除${meta.label}记录`,
      danger: true,
      confirmLabel: '删除',
      message: (
        <>
          确定删除 <strong>{f.date}</strong> 这笔{meta.label}
          <strong>{formatMoney(f.amount)}</strong>？
          <br />
          出入金是收益率的分母，删除后收益率会跟着变。
        </>
      ),
      onConfirm: async () => {
        try {
          await api.deleteCryptoCashFlow(f.id)
          reload()
        } catch (e) {
          setError(errorMessage(e))
        }
      },
    })
  }

  return (
    <main className="page" id="main">
      <div className="page__header">
        <h1 className="page__title">加密货币</h1>
        <span className="page__subtitle">手记持仓快照，看这堆币现在值多少</span>
        <div className="topbar__spacer" />
        <button className="btn" onClick={refresh} disabled={refreshing || pending}>
          <IconRefresh size={14} />
          {refreshing ? '刷新中…' : '刷新行情'}
        </button>
        <button
          className="btn btn--primary"
          onClick={() => {
            setEditingSnapshot(null)
            setShowSnapshotForm(true)
          }}
        >
          <IconPlus size={14} />
          记录快照
        </button>
      </div>

      <ErrorAlert message={error} onDismiss={() => setError(null)} />

      {/* 缺价的币种绝不能被悄悄按 0 算进总资产——数字上完全看不出来，
        * 只有一句话能让用户知道自己看到的总资产偏低。 */}
      {overview && !overview.complete && (
        <div className="alert alert--warn">
          <IconAlertTriangle size={15} className="alert__icon" />
          <div className="alert__text">
            {overview.missingPriceCount} 个币种未取到价格，总资产可能偏低。
            在下面的持仓表里点那一行的价格可以手填一个。
          </div>
        </div>
      )}

      <section className="overview" aria-label="加密货币总览">
        <div className="overview__value">
          <div className="overview__label">
            当前总资产
            {/* 最新快照按实时价重估，历史快照按记录当时的价格。两个口径必须各自标明，
              * 否则并排看到两个不同的数会以为其中一个算错了。 */}
            <span className="overview__qualifier">按实时价</span>
          </div>
          <div className="overview__market tnum">
            {pending ? (
              <span className="skeleton skeleton--hero" />
            ) : overview?.totalAssets === null ? (
              <span className="rate__value--na">待建快照</span>
            ) : (
              formatMoney(overview?.totalAssets)
            )}
          </div>
          <div className="overview__meta">
            {pending ? (
              <span className="skeleton" style={{ width: 200 }} />
            ) : overview?.snapshotDate ? (
              <span>
                持仓数量取自 <strong>{overview.snapshotDate}</strong> 的快照，价格取自最新行情
              </span>
            ) : (
              <span>还没有快照，记一份就能看到总资产</span>
            )}
          </div>
          <div className="overview__cost">
            {pending ? (
              <span className="skeleton" style={{ width: 170 }} />
            ) : (
              <>
                <span title="入金 − 出金。出金必须扣掉，否则提过钱之后收益率会算错。">
                  净投入 <strong className="tnum">{formatMoney(overview?.netContribution)}</strong>
                </span>
                {overview?.netGain !== null && overview?.netGain !== undefined && (
                  <span className={`tnum ${pnlClass(overview.netGain)} dir`} title="当前总资产 − 净投入">
                    净收益 {formatMoney(overview.netGain, { sign: true })}
                  </span>
                )}
              </>
            )}
          </div>
          {!pending && (overview?.deposit ?? 0) > 0 && (
            <div className="overview__split">
              <span>
                入金 <strong className="tnum">{formatMoney(overview?.deposit)}</strong>
              </span>
              <span className="overview__op" aria-hidden="true">
                −
              </span>
              <span>
                出金 <strong className="tnum">{formatMoney(overview?.withdraw)}</strong>
              </span>
            </div>
          )}
        </div>

        <div className="returns">
          <div className="returns__head">
            <span className="overview__label">收益率</span>
            <span className="returns__since">
              {overview?.quotesUpdatedAt
                ? `行情更新于 ${formatTime(overview.quotesUpdatedAt)}`
                : '行情尚未更新'}
            </span>
          </div>
          <div className="rates">
            {/* 只有一个口径。用户明确不需要时间加权，摆两个百分比只会逼人去比较两个
              * 本来就不可比的数。 */}
            <div className="rate rate--lead">
              <div className="rate__title">（当前总资产 − 净投入）÷ 净投入</div>
              <div
                className={`rate__value tnum ${
                  overview?.returnRate !== null && overview?.returnRate !== undefined
                    ? `${pnlClass(overview.returnRate)} dir`
                    : 'rate__value--na'
                }`}
              >
                {pending ? (
                  <span className="skeleton" style={{ width: 92 }} />
                ) : overview?.returnRate !== null && overview?.returnRate !== undefined ? (
                  formatPct(overview.returnRate)
                ) : (
                  (missing?.short ?? '—')
                )}
              </div>
              <p className="rate__desc">
                {missing?.help ??
                  '投进去的钱现在变成了多少。完全不看时间，也不区分已实现和未实现。'}
                {/* 数字本身有意义，只是偏低。不提示的话，用户会拿一个偏低的收益率当真。 */}
                {overview && !overview.complete && overview.returnRate !== null && (
                  <> 当前基于不完整的总资产计算，实际收益率会更高。</>
                )}
              </p>
            </div>
          </div>
        </div>
      </section>

      <div className="dashboard-grid">
        <div className="dashboard-holdings">
          <div>
            <div className="section-head">
              <h2 className="section-head__title">持仓明细</h2>
              {overview?.snapshotDate && (
                <span className="section-head__count">{overview.snapshotDate} 的快照</span>
              )}
            </div>

            <div className="table-wrap">
              <div className="table-scroll">
                <table>
                  <thead>
                    <tr>
                      <th>币种</th>
                      <th>数量</th>
                      <th>价格</th>
                      <th>价值</th>
                      <th>占比</th>
                    </tr>
                  </thead>
                  <tbody>
                    {overview?.holdings.map((h) => (
                      <HoldingRow
                        key={h.symbol}
                        holding={h}
                        editing={editingPrice?.symbol === h.symbol ? editingPrice.value : null}
                        onStart={() =>
                          setEditingPrice({
                            symbol: h.symbol,
                            value: h.price === null ? '' : String(h.price),
                          })
                        }
                        onChange={(value) => setEditingPrice((p) => (p ? { ...p, value } : p))}
                        onSave={savePrice}
                        onCancel={() => setEditingPrice(null)}
                        onClearManual={() => clearPrice(h.symbol)}
                      />
                    ))}
                  </tbody>
                </table>
              </div>
              {loading && <EmptyState icon={false}>加载中…</EmptyState>}
              {!loading && (overview?.holdings.length ?? 0) === 0 && (
                <EmptyState>
                  还没有持仓。
                  <br />
                  记一份快照，填上各个币种和数量，这里就能看到它们现在值多少。
                </EmptyState>
              )}
            </div>
          </div>

          <div>
            <div className="section-head">
              <h2 className="section-head__title">出入金</h2>
              {data && <span className="section-head__count">共 {data.cashFlows.length} 笔</span>}
              <div className="topbar__spacer" />
              <button
                className="btn"
                onClick={() => {
                  setEditingCash(null)
                  setShowCashForm(true)
                }}
              >
                <IconPlus size={14} />
                记录出入金
              </button>
            </div>

            <div className="table-wrap">
              <div className="table-scroll">
                <table>
                  <thead>
                    <tr>
                      <th>日期</th>
                      <th>类型</th>
                      <th>金额</th>
                      <th>备注</th>
                      <th />
                    </tr>
                  </thead>
                  <tbody>
                    {data?.cashFlows.map((f) => {
                      const meta = CRYPTO_CASH_META[f.type]
                      return (
                        <tr key={f.id}>
                          <td className="tnum">{f.date}</td>
                          <td>
                            {/* 不涂红绿：方向已经由金额列的 +/− 说清楚了 */}
                            <span className="tag tag--cash-principal" title={meta.title}>
                              {meta.label}
                            </span>
                          </td>
                          <td className="tnum">{formatMoney(meta.sign * f.amount, { sign: true })}</td>
                          <td className="tx-note" title={f.note ?? ''}>
                            {f.note ?? ''}
                          </td>
                          <td>
                            <div className="row-actions">
                              <button
                                className="btn btn--ghost btn--icon"
                                onClick={() => {
                                  setEditingCash(f)
                                  setShowCashForm(true)
                                }}
                                title="编辑"
                                aria-label={`编辑 ${f.date} 的${meta.label}记录`}
                              >
                                <IconPencil size={14} />
                              </button>
                              <button
                                className="btn btn--danger btn--icon"
                                onClick={() => removeCashFlow(f)}
                                title="删除"
                                aria-label={`删除 ${f.date} 的${meta.label}记录`}
                              >
                                <IconTrash size={14} />
                              </button>
                            </div>
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>
              {!loading && data?.cashFlows.length === 0 && (
                <EmptyState>
                  还没有出入金记录。
                  <br />
                  录一笔入金，收益率就有分母了。提过钱的话出金也要记，否则收益率会偏低。
                </EmptyState>
              )}
            </div>
          </div>
        </div>

        <div className="side-stack">
          <div className="card">
            <h2 className="card__title">快照历史</h2>
            {/* 历史快照的总值用记录当时的价格，与上面的「当前总资产」不是同一个口径。
              * 两者不能相减，所以必须各自标明自己按的是什么价。 */}
            <p className="card__note">总值按记录当时的价格算，不随行情变动。</p>
            <div className="table-scroll">
              <table className="table--compact table--compact--actions">
                <thead>
                  <tr>
                    <th>日期</th>
                    <th>币种数</th>
                    <th>总值</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {data?.snapshots.map((s) => (
                    <tr key={s.id}>
                      <td className="tnum">{s.date}</td>
                      <td className="tnum">{s.holdings.length}</td>
                      <td className="tnum">
                        {formatMoney(s.frozenValue)}
                        {!s.frozenComplete && (
                          <div className="cell-sub cell-unknown" title="有币种当时没取到价，这个总值只是下限">
                            部分缺价
                          </div>
                        )}
                      </td>
                      <td>
                        <div className="row-actions">
                          <button
                            className="btn btn--ghost btn--icon"
                            onClick={() => {
                              setEditingSnapshot(s)
                              setShowSnapshotForm(true)
                            }}
                            title="编辑"
                            aria-label={`编辑 ${s.date} 的快照`}
                          >
                            <IconPencil size={14} />
                          </button>
                          <button
                            className="btn btn--danger btn--icon"
                            onClick={() => removeSnapshot(s)}
                            title="删除"
                            aria-label={`删除 ${s.date} 的快照`}
                          >
                            <IconTrash size={14} />
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {!loading && data?.snapshots.length === 0 && <EmptyState compact>还没有快照</EmptyState>}
          </div>
        </div>
      </div>

      {showSnapshotForm && (
        <CryptoSnapshotForm
          editing={editingSnapshot}
          onClose={() => setShowSnapshotForm(false)}
          onSaved={() => {
            setShowSnapshotForm(false)
            reload()
          }}
        />
      )}

      {showCashForm && (
        <CryptoCashFlowForm
          editing={editingCash}
          onClose={() => setShowCashForm(false)}
          onSaved={() => {
            setShowCashForm(false)
            reload()
          }}
        />
      )}

      {dialog}
    </main>
  )
}

interface HoldingRowProps {
  holding: CryptoHolding
  /** 非 null 表示正在就地编辑手动价 */
  editing: string | null
  onStart: () => void
  onChange: (v: string) => void
  onSave: () => void
  onCancel: () => void
  onClearManual: () => void
}

/**
 * 持仓的一行。
 *
 * 没有成本、盈亏、日涨跌列：本模块不记录买入价，那几列的数据根本不存在。
 * 摆一列空的比不摆更糟——用户会以为是没算出来。
 */
function HoldingRow({
  holding: h,
  editing,
  onStart,
  onChange,
  onSave,
  onCancel,
  onClearManual,
}: HoldingRowProps) {
  return (
    <tr>
      <td>
        <div className="symbol-cell">
          <span className="symbol-cell__text">
            <span className="symbol-cell__ticker">
              {h.symbol}
              {h.isManualPrice && (
                <span className="tag tag--manual" title="这个价格是手填的，不会被自动行情覆盖">
                  手动价
                </span>
              )}
              {/* 只在有自动行情的币上说「过期」。清单外的币种压根没有自动行情，
                * 它的价永远是「不新鲜」的，再挂一个「行情过期」就和旁边的
                * 「需手填价」自相矛盾——看起来像在等一个根本不会来的更新。 */}
              {h.quoteStale && h.hasAutoQuote && (
                <span className="tag tag--stale" title="最近一次取价失败，用的是上一次缓存下来的价格">
                  行情过期
                </span>
              )}
              {/* 清单外的币种没有自动行情，价格只能靠手填。不说一句，
                * 用户会一直等着它自己更新。 */}
              {!h.hasAutoQuote && !h.isManualPrice && (
                <span className="tag tag--manual" title="不在内置币种清单里，没有自动行情">
                  需手填价
                </span>
              )}
            </span>
            {h.name && <span className="symbol-cell__name">{h.name}</span>}
            {/* 手动价的时间就是这个数字的全部可信度来源：不写「什么时候填的」，
              * $77,592 看起来和实时报价没有区别。 */}
            {h.isManualPrice && h.manualSetAt && (
              <span className="symbol-cell__name">手动价 · {formatTime(h.manualSetAt)}</span>
            )}
          </span>
        </div>
      </td>
      <td className="tnum">{formatCryptoQty(h.quantity)}</td>
      <td>
        {editing !== null ? (
          <span className="price-edit">
            <input
              autoFocus
              type="number"
              inputMode="decimal"
              step="any"
              aria-label={`${h.symbol} 手动价格`}
              value={editing}
              onChange={(e) => onChange(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') onSave()
                if (e.key === 'Escape') onCancel()
              }}
            />
            <button
              className="btn btn--ghost btn--icon"
              onClick={onSave}
              title="保存"
              aria-label="保存价格"
            >
              <IconCheck size={14} />
            </button>
            <button
              className="btn btn--ghost btn--icon"
              onClick={onCancel}
              title="取消"
              aria-label="取消编辑"
            >
              <IconX size={14} />
            </button>
          </span>
        ) : (
          <span className="price-edit">
            <button className="link-btn tnum" onClick={onStart} title="点击手动设定价格">
              {h.price === null ? (
                <span className="cell-unknown" title="自动行情没取到，点一下手填一个">
                  未取到价
                </span>
              ) : (
                formatCryptoPrice(h.price)
              )}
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
      <td className="tnum">
        {/* 取不到价的币价值是「不知道」，不是 0。印成 $0.00 会和真的空仓长得一模一样 */}
        {h.value === null ? (
          <span className="cell-unknown" title="没有价格就算不出价值，这里不按 0 计">
            未知
          </span>
        ) : (
          formatMoney(h.value)
        )}
      </td>
      <td className="tnum">
        {h.weight === null ? (
          /* 价值未知的行没有占比。摆 0% 会让它在一列占比里显得「几乎没有」，
           * 而实情是不知道有多少。 */
          <span className="cell-unknown" title="价值未知，算不出占比">
            未知
          </span>
        ) : (
          <span className="weight-cell">
            <span className="weight-cell__track">
              <span
                className="weight-cell__fill"
                style={{ width: `${Math.min(100, Math.max(0, h.weight * 100))}%` }}
              />
            </span>
            <span className="weight-cell__pct">{formatPct(h.weight)}</span>
          </span>
        )}
      </td>
    </tr>
  )
}
