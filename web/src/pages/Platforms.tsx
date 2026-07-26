import { useState } from 'react'
import { api } from '../api/client'
import { ErrorAlert } from '../components/ErrorAlert'
import { Modal } from '../components/Modal'
import { errorMessage, useAsyncData } from '../hooks/useAsyncData'
import type { Platform, PortfolioResponse } from '../types'
import { formatMoney, pnlClass } from '../utils/format'

interface EditState {
  id: number | null
  name: string
  note: string
}

const EMPTY: EditState = { id: null, name: '', note: '' }

export function Platforms() {
  const { data, loading, error, reload, setError } = useAsyncData(async () => {
    const [platforms, portfolio] = await Promise.all([api.listPlatforms(), api.getPortfolio()])
    return { platforms, portfolio }
  })
  const [edit, setEdit] = useState<EditState | null>(null)
  const [saving, setSaving] = useState(false)

  const save = async () => {
    if (!edit) return
    setSaving(true)
    try {
      if (edit.id === null) {
        await api.createPlatform({ name: edit.name, note: edit.note || null })
      } else {
        await api.updatePlatform(edit.id, { name: edit.name, note: edit.note || null })
      }
      setEdit(null)
      reload()
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setSaving(false)
    }
  }

  const remove = async (p: Platform) => {
    if (!confirm(`确定删除平台「${p.name}」？`)) return
    try {
      await api.deletePlatform(p.id)
      reload()
    } catch (e) {
      setError(errorMessage(e))
    }
  }

  const statsFor = (id: number): PortfolioResponse['platforms'][number] | undefined =>
    data?.portfolio.platforms.find((x) => x.platformId === id)

  return (
    <main className="page">
      <div className="page__header">
        <h1 className="page__title">平台管理</h1>
        <span className="page__subtitle">你的持仓分散在哪些券商</span>
        <div className="topbar__spacer" />
        <button className="btn btn--primary" onClick={() => setEdit({ ...EMPTY })}>
          新增平台
        </button>
      </div>

      <ErrorAlert message={error} onDismiss={() => setError(null)} />

      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>平台</th>
              <th>持仓标的数</th>
              <th>持仓市值</th>
              <th>持仓成本</th>
              <th>浮动盈亏</th>
              <th>已实现盈亏</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {data?.platforms.map((p) => {
              const s = statsFor(p.id)
              return (
                <tr key={p.id}>
                  <td>
                    <div className="symbol-cell">
                      <span className="symbol-cell__ticker">{p.name}</span>
                      {p.note && <span className="symbol-cell__name">{p.note}</span>}
                    </div>
                  </td>
                  <td className="tnum">{s?.holdingCount ?? 0}</td>
                  <td className="tnum">{formatMoney(s?.marketValue ?? 0)}</td>
                  <td className="tnum">{formatMoney(s?.costBasis ?? 0)}</td>
                  <td className={`tnum ${pnlClass(s?.unrealizedPnl)}`}>
                    {formatMoney(s?.unrealizedPnl ?? 0, { sign: true })}
                  </td>
                  <td className={`tnum ${pnlClass(s?.realizedPnl)}`}>
                    {formatMoney(s?.realizedPnl ?? 0, { sign: true })}
                  </td>
                  <td>
                    <div className="row-actions">
                      <button
                        className="btn btn--ghost btn--sm"
                        onClick={() => setEdit({ id: p.id, name: p.name, note: p.note ?? '' })}
                      >
                        编辑
                      </button>
                      <button className="btn btn--danger btn--sm" onClick={() => remove(p)}>
                        删除
                      </button>
                    </div>
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
        {!loading && data?.platforms.length === 0 && (
          <div className="empty">还没有平台。先添加你使用的券商，再去录入交易流水。</div>
        )}
        {loading && <div className="empty">加载中…</div>}
      </div>

      {edit && (
        <Modal
          title={edit.id === null ? '新增平台' : '编辑平台'}
          onClose={() => setEdit(null)}
          footer={
            <>
              <button className="btn" onClick={() => setEdit(null)}>
                取消
              </button>
              <button
                className="btn btn--primary"
                onClick={save}
                disabled={saving || !edit.name.trim()}
              >
                {saving ? '保存中…' : '保存'}
              </button>
            </>
          }
        >
          <div className="form-grid">
            <div className="field form-grid--full">
              <label className="field__label">平台名称</label>
              <input
                autoFocus
                value={edit.name}
                placeholder="如 富途、老虎、盈透"
                onChange={(e) => setEdit({ ...edit, name: e.target.value })}
                onKeyDown={(e) => e.key === 'Enter' && edit.name.trim() && save()}
              />
            </div>
            <div className="field form-grid--full">
              <label className="field__label">备注（可选）</label>
              <input
                value={edit.note}
                placeholder="账号说明、用途等"
                onChange={(e) => setEdit({ ...edit, note: e.target.value })}
              />
            </div>
          </div>
        </Modal>
      )}
    </main>
  )
}
