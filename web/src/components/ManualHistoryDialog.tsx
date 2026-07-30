/**
 * 按「合约 + 日期」补录真实历史收盘价。
 *
 * 这是期权历史缺价唯一的出路：期权日线得按合约逐张取，没有历史行情源就永远抓不到，
 * 等再久也不会自己好。所以这个入口必须存在，而且只对这一类问题出现——
 * 能自动重试的问题挂上它，用户会手抄一堆下一分钟就被覆盖掉的数字。
 *
 * 补录会让那天起的快照全部失效（后端有触发器直接删掉），所以保存和删除之后
 * 都要说明这件事，并把重建入口摆在原地，而不是让用户自己想起来去点「重算快照」。
 */
import { useCallback, useEffect, useId, useState } from 'react'
import { api } from '../api/client'
import { ErrorAlert } from './ErrorAlert'
import { IconTrash } from './icons'
import { Modal } from './Modal'
import { errorMessage, useAsyncData } from '../hooks/useAsyncData'
import type { ManualHistoricalPrice, SnapshotValuationIssue } from '../types'
import { formatPrice } from '../utils/format'
import { formatDateRange, issueSymbol } from '../utils/valuation'

interface Props {
  issue: SnapshotValuationIssue
  /** 关掉弹窗。改过数据时带 true，页面据此重取快照 */
  onClose: (changed: boolean) => void
  /** 现有的快照重建流程，改完价直接在原地触发 */
  onRebuild: () => void | Promise<void>
  rebuilding: boolean
}

export function ManualHistoryDialog({ issue, onClose, onRebuild, rebuilding }: Props) {
  const [date, setDate] = useState(issue.from)
  const [price, setPrice] = useState('')
  const [note, setNote] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [pendingDelete, setPendingDelete] = useState<ManualHistoricalPrice | null>(null)
  // 「已经改过东西」要一直留着：它既决定关闭时要不要重取，也决定那句
  // 「快照已失效」还该不该显示——保存完接着删一条，快照同样是脏的。
  const [changed, setChanged] = useState(false)
  const uid = useId()
  const fid = (name: string) => `${uid}-${name}`

  const name = issueSymbol(issue)
  const { data, loading, reload } = useAsyncData(
    () => api.listManualHistoricalPrices(issue.symbol, { from: issue.from, to: issue.to }),
    [issue.symbol, issue.from, issue.to],
  )
  const items = data ?? []

  // 已补录过的那天再打开，直接把原值填回表单：这个界面上「改一条」和「加一条」
  // 走的是同一个接口（PUT 覆盖），表单里空着会让人以为原值已经没了。
  useEffect(() => {
    const existing = items.find((item) => item.date === date)
    setPrice(existing ? String(existing.close) : '')
    setNote(existing?.note ?? '')
  }, [date, data])

  const priceValue = Number(price)
  const priceValid = price.trim() !== '' && Number.isFinite(priceValue) && priceValue > 0

  const save = async () => {
    setError(null)
    if (!priceValid) {
      setError('收盘价必须大于 0')
      return
    }
    setSaving(true)
    try {
      await api.setManualHistoricalPrice(issue.symbol, date, priceValue, note.trim() || null)
      setChanged(true)
      reload()
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setSaving(false)
    }
  }

  const remove = useCallback(
    async (target: string) => {
      setError(null)
      setSaving(true)
      try {
        await api.deleteManualHistoricalPrice(issue.symbol, target)
        setChanged(true)
        setPendingDelete(null)
        reload()
      } catch (e) {
        setError(errorMessage(e))
      } finally {
        setSaving(false)
      }
    },
    [issue.symbol, reload],
  )

  return (
    <Modal
      title={pendingDelete ? '删除手工历史收盘价' : `补录历史收盘价 · ${name}`}
      size={pendingDelete ? 'sm' : 'md'}
      onClose={() => {
        if (saving) return
        if (pendingDelete) setPendingDelete(null)
        else onClose(changed)
      }}
      footer={
        pendingDelete ? (
          <>
            <button className="btn" onClick={() => setPendingDelete(null)} disabled={saving}>
              取消
            </button>
            <button
              className="btn btn--danger-solid"
              onClick={() => remove(pendingDelete.date)}
              disabled={saving}
              autoFocus
            >
              {saving ? '删除中…' : '确认删除'}
            </button>
          </>
        ) : (
          <>
            {/* 「完成」而不是「取消」：这个弹窗里每次保存和删除都立刻写库了，
              * 没有一个「放弃刚才的改动」的语义可给。也不能叫「关闭」——
              * 标题栏的 × 已经叫这个名字，读屏会连着听到两个「关闭按钮」。 */}
            <button className="btn" onClick={() => onClose(changed)} disabled={saving}>
              完成
            </button>
            <button className="btn btn--primary" onClick={save} disabled={saving || !priceValid}>
              {saving ? '保存中…' : '保存这一天'}
            </button>
          </>
        )
      }
    >
      <ErrorAlert message={error} onDismiss={() => setError(null)} />

      {pendingDelete ? (
        <p className="confirm__message">
          确定删除 <strong>{pendingDelete.date}</strong> 的 <strong>{name}</strong> 手工收盘价
          <strong> {formatPrice(pendingDelete.close)}</strong>？
          {pendingDelete.note && <> 来源备注为“{pendingDelete.note}”。</>}
          <br />
          删除后这一天起的净值快照会失效；重新补录前，受影响日期会恢复为缺价。
        </p>
      ) : (
        <>
          <p className="card__note card__note--lead">
            {name} 在 <strong>{formatDateRange(issue.from, issue.to)}</strong> 没有可用的历史收盘价。
            填进来的价格会原样用于那一天的净值，请填该合约当天真实的收盘价——
            随手填一个数不会让曲线变准，只会让它错得看不出来。
          </p>

          <div className="form-grid">
            <div className="field">
              <label className="field__label" htmlFor={fid('date')}>
                日期
              </label>
              <input
                id={fid('date')}
                type="date"
                value={date}
                min={issue.from}
                max={issue.to}
                onChange={(e) => setDate(e.target.value)}
              />
              <span className="field__hint">受影响区间内的一天，一天一条</span>
            </div>

            <div className="field">
              <label className="field__label" htmlFor={fid('price')}>
                收盘价
              </label>
              <input
                id={fid('price')}
                type="number"
                inputMode="decimal"
                step="any"
                min="0"
                value={price}
                autoFocus
                placeholder="每股权利金，不乘 100"
                onChange={(e) => setPrice(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && priceValid) save()
                }}
              />
              {/* 期权报价是每股权利金，市值要乘 100。填成整张合约的价钱是这里最容易
                * 犯的错，而且错的方向一致——净值会整整大 100 倍。 */}
              <span className="field__hint">
                {priceValid
                  ? `每股 ${formatPrice(priceValue)}，一张合约 ${formatPrice(priceValue * 100)}`
                  : '按每股权利金填，与券商对账单上的报价一致'}
              </span>
            </div>

            <div className="field form-grid--full">
              <label className="field__label" htmlFor={fid('note')}>
                来源备注（可选）
              </label>
              <input
                id={fid('note')}
                value={note}
                placeholder="如 券商月结单 / 交易所历史行情"
                onChange={(e) => setNote(e.target.value)}
              />
              <span className="field__hint">
                记下这个价格是从哪儿来的。手工价没有供应商可查，过几个月只有备注能解释它
              </span>
            </div>
          </div>

          {changed && (
            <div className="alert alert--ok" role="status">
              <div className="alert__text">
                已保存。{issue.from} 起的净值快照已经失效，需要重建之后收益曲线才会用上新价格。
              </div>
              <button className="btn btn--sm" onClick={onRebuild} disabled={rebuilding}>
                {rebuilding ? '重算中…' : '立即重建快照'}
              </button>
            </div>
          )}

          <h3 className="modal__section">这段区间已补录的价格</h3>
          {loading && items.length === 0 ? (
            <p className="card__note">正在读取…</p>
          ) : items.length === 0 ? (
            <p className="card__note">还没有补录过。补上之后会列在这里，随时可以改或删掉。</p>
          ) : (
            <ul className="manual-history">
              {items.map((item) => (
                <li key={item.date} className="manual-history__row">
                  <button
                    className="link-btn tnum"
                    onClick={() => setDate(item.date)}
                    aria-label={`编辑 ${item.date} 的收盘价`}
                  >
                    {item.date}
                  </button>
                  <span className="manual-history__price tnum">{formatPrice(item.close)}</span>
                  <span className="manual-history__note">{item.note ?? ''}</span>
                  <button
                    className="btn btn--ghost btn--icon"
                    onClick={() => {
                      setError(null)
                      setPendingDelete(item)
                    }}
                    disabled={saving}
                    title="删除这一天的手工价"
                    aria-label={`删除 ${item.date} 的手工收盘价`}
                  >
                    <IconTrash size={14} />
                  </button>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </Modal>
  )
}
