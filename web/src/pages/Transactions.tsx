import { useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { api } from '../api/client'
import { ErrorAlert } from '../components/ErrorAlert'
import { TransactionForm } from '../components/TransactionForm'
import { errorMessage, useAsyncData } from '../hooks/useAsyncData'
import type { Transaction, TransactionType } from '../types'
import { formatMoney, formatPrice, formatQty } from '../utils/format'

interface Filter {
  symbol: string
  platformId: string
  type: string
  from: string
  to: string
}

const EMPTY_FILTER: Filter = { symbol: '', platformId: '', type: '', from: '', to: '' }

export function Transactions() {
  const [filter, setFilter] = useState<Filter>(EMPTY_FILTER)
  const [showForm, setShowForm] = useState(false)
  const [editing, setEditing] = useState<Transaction | null>(null)

  const { data, loading, error, reload, setError } = useAsyncData(async () => {
    const [platforms, txs] = await Promise.all([
      api.listPlatforms(),
      api.listTransactions({
        symbol: filter.symbol.trim().toUpperCase() || undefined,
        platformId: filter.platformId ? Number(filter.platformId) : undefined,
        type: (filter.type as TransactionType) || undefined,
        from: filter.from || undefined,
        to: filter.to || undefined,
      }),
    ])
    return { platforms, txs }
  }, [filter])

  const platformName = useMemo(() => {
    const m = new Map<number, string>()
    for (const p of data?.platforms ?? []) m.set(p.id, p.name)
    return m
  }, [data?.platforms])

  const remove = async (t: Transaction) => {
    if (!confirm(`确定删除 ${t.tradeDate} 的这笔 ${t.symbol} ${t.type === 'BUY' ? '买入' : '卖出'}？`))
      return
    try {
      await api.deleteTransaction(t.id)
      reload()
    } catch (e) {
      setError(errorMessage(e))
    }
  }

  const openNew = () => {
    setEditing(null)
    setShowForm(true)
  }

  const openEdit = (t: Transaction) => {
    setEditing(t)
    setShowForm(true)
  }

  const hasFilter = Object.values(filter).some((v) => v !== '')
  // 交易必须归属到平台，没有平台时不能录入
  const noPlatform = data !== null && data.platforms.length === 0

  return (
    <main className="page">
      <div className="page__header">
        <h1 className="page__title">交易流水</h1>
        <span className="page__subtitle">
          {data ? `共 ${data.txs.total} 笔` : ''}
        </span>
        <div className="topbar__spacer" />
        <button
          className="btn btn--primary"
          onClick={openNew}
          disabled={noPlatform}
          title={noPlatform ? '请先在「平台管理」创建平台' : ''}
        >
          新增交易
        </button>
      </div>

      <ErrorAlert message={error} onDismiss={() => setError(null)} />

      {noPlatform && (
        <div className="alert alert--warn">
          每笔交易都要归属到一个券商平台，所以得先去
          <Link to="/platforms" className="alert__link">
            平台管理
          </Link>
          添加你用的券商，回来才能录入交易。
        </div>
      )}

      <div className="toolbar">
        <div className="field">
          <label className="field__label">代码</label>
          <input
            value={filter.symbol}
            placeholder="全部"
            onChange={(e) => setFilter({ ...filter, symbol: e.target.value.toUpperCase() })}
          />
        </div>
        <div className="field">
          <label className="field__label">平台</label>
          <select
            value={filter.platformId}
            onChange={(e) => setFilter({ ...filter, platformId: e.target.value })}
          >
            <option value="">全部</option>
            {data?.platforms.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label className="field__label">方向</label>
          <select value={filter.type} onChange={(e) => setFilter({ ...filter, type: e.target.value })}>
            <option value="">全部</option>
            <option value="BUY">买入</option>
            <option value="SELL">卖出</option>
          </select>
        </div>
        <div className="field">
          <label className="field__label">起始日期</label>
          <input
            type="date"
            value={filter.from}
            onChange={(e) => setFilter({ ...filter, from: e.target.value })}
          />
        </div>
        <div className="field">
          <label className="field__label">截止日期</label>
          <input
            type="date"
            value={filter.to}
            onChange={(e) => setFilter({ ...filter, to: e.target.value })}
          />
        </div>
        {hasFilter && (
          <button className="btn" onClick={() => setFilter(EMPTY_FILTER)}>
            清除筛选
          </button>
        )}
      </div>

      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>日期</th>
              <th>代码</th>
              <th>平台</th>
              <th>方向</th>
              <th>数量</th>
              <th>成交价</th>
              <th>费用</th>
              <th>金额</th>
              <th>备注</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {data?.txs.items.map((t) => {
              const gross = t.quantity * t.price
              const net = t.type === 'BUY' ? gross + t.fee : gross - t.fee
              return (
                <tr key={t.id}>
                  <td className="tnum">{t.tradeDate}</td>
                  <td>
                    <span className="symbol-cell__ticker">{t.symbol}</span>
                  </td>
                  <td>{platformName.get(t.platformId) ?? `#${t.platformId}`}</td>
                  <td>
                    <span className={`tag ${t.type === 'BUY' ? 'tag--buy' : 'tag--sell'}`}>
                      {t.type === 'BUY' ? '买入' : '卖出'}
                    </span>
                  </td>
                  <td className="tnum">{formatQty(t.quantity)}</td>
                  <td className="tnum">{formatPrice(t.price)}</td>
                  <td className="tnum">{t.fee ? formatMoney(t.fee) : '—'}</td>
                  <td className="tnum">{formatMoney(net)}</td>
                  <td
                    style={{
                      textAlign: 'left',
                      color: 'var(--text-faint)',
                      maxWidth: 160,
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                    }}
                  >
                    {t.note ?? ''}
                  </td>
                  <td>
                    <div className="row-actions">
                      <button className="btn btn--ghost btn--sm" onClick={() => openEdit(t)}>
                        编辑
                      </button>
                      <button className="btn btn--danger btn--sm" onClick={() => remove(t)}>
                        删除
                      </button>
                    </div>
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
        {loading && <div className="empty">加载中…</div>}
        {!loading && data?.txs.items.length === 0 && (
          <div className="empty">
            {hasFilter
              ? '没有符合条件的交易记录'
              : noPlatform
                ? '还没有交易记录'
                : '还没有交易记录，点右上角「新增交易」开始录入'}
          </div>
        )}
      </div>

      {showForm && data && (
        <TransactionForm
          platforms={data.platforms}
          editing={editing}
          onClose={() => setShowForm(false)}
          onSaved={() => {
            setShowForm(false)
            reload()
          }}
        />
      )}
    </main>
  )
}
