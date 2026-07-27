import { useId, useState } from 'react'
import { api } from '../api/client'
import { useConfirm } from '../components/ConfirmDialog'
import { EmptyState } from '../components/EmptyState'
import { ErrorAlert } from '../components/ErrorAlert'
import { Modal } from '../components/Modal'
import { IconPencil, IconPlus, IconTrash } from '../components/icons'
import { errorMessage, useAsyncData } from '../hooks/useAsyncData'
import type { Platform, PortfolioResponse } from '../types'
import { dividendClass, formatMoney, pnlClass } from '../utils/format'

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
  const { confirm, dialog } = useConfirm()
  const uid = useId()
  const fid = (name: string) => `${uid}-${name}`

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

  const remove = (p: Platform) => {
    confirm({
      title: '删除平台',
      danger: true,
      confirmLabel: '删除',
      message: (
        <>
          确定删除平台 <strong>{p.name}</strong>？
          <br />
          如果这个平台下还有交易流水，删除会被拒绝。
        </>
      ),
      onConfirm: async () => {
        try {
          await api.deletePlatform(p.id)
          reload()
        } catch (e) {
          setError(errorMessage(e))
        }
      },
    })
  }

  const statsFor = (id: number): PortfolioResponse['platforms'][number] | undefined =>
    data?.portfolio.platforms.find((x) => x.platformId === id)

  return (
    <main className="page" id="main">
      <div className="page__header">
        <h1 className="page__title">平台管理</h1>
        <span className="page__subtitle">你的持仓分散在哪些券商</span>
        <div className="topbar__spacer" />
        <button className="btn btn--primary" onClick={() => setEdit({ ...EMPTY })}>
          <IconPlus size={14} />
          新增平台
        </button>
      </div>

      <ErrorAlert message={error} onDismiss={() => setError(null)} />

      <div className="table-wrap">
        <div className="table-scroll">
          <table>
            <thead>
              <tr>
                <th>平台</th>
                <th>持仓标的数</th>
                <th>持仓市值</th>
                <th>持仓成本</th>
                <th>浮动盈亏</th>
                <th>已实现盈亏</th>
                <th>累计分红</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {data?.platforms.map((p) => {
                const s = statsFor(p.id)
                return (
                  <tr key={p.id}>
                    <td>
                      <div className="symbol-cell__text">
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
                    <td className={`tnum ${dividendClass(s?.dividendIncome)}`}>
                      {formatMoney(s?.dividendIncome ?? 0, { sign: true })}
                    </td>
                    <td>
                      <div className="row-actions">
                        <button
                          className="btn btn--ghost btn--icon"
                          onClick={() => setEdit({ id: p.id, name: p.name, note: p.note ?? '' })}
                          title="编辑"
                          aria-label={`编辑平台 ${p.name}`}
                        >
                          <IconPencil size={14} />
                        </button>
                        <button
                          className="btn btn--danger btn--icon"
                          onClick={() => remove(p)}
                          title="删除"
                          aria-label={`删除平台 ${p.name}`}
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
        {!loading && data?.platforms.length === 0 && (
          <EmptyState>还没有平台。先添加你使用的券商，再去录入交易流水。</EmptyState>
        )}
        {loading && <EmptyState icon={false}>加载中…</EmptyState>}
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
              <label className="field__label" htmlFor={fid('name')}>
                平台名称
              </label>
              <input
                id={fid('name')}
                autoFocus
                value={edit.name}
                placeholder="如 富途、老虎、盈透"
                onChange={(e) => setEdit({ ...edit, name: e.target.value })}
                onKeyDown={(e) => e.key === 'Enter' && edit.name.trim() && save()}
              />
            </div>
            <div className="field form-grid--full">
              <label className="field__label" htmlFor={fid('note')}>
                备注（可选）
              </label>
              <input
                id={fid('note')}
                value={edit.note}
                placeholder="账号说明、用途等"
                onChange={(e) => setEdit({ ...edit, note: e.target.value })}
              />
            </div>
          </div>
        </Modal>
      )}

      {dialog}
    </main>
  )
}
