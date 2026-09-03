import { useId, useState } from 'react'
import { api, type CryptoCashFlowInput } from '../api/client'
import { ErrorAlert } from './ErrorAlert'
import { Modal } from './Modal'
import { errorMessage } from '../hooks/useAsyncData'
import type { CryptoCashFlow, CryptoCashFlowType } from '../types'
import { todayLocal } from '../utils/format'

interface Props {
  /** 传入则为编辑模式 */
  editing: CryptoCashFlow | null
  onClose: () => void
  onSaved: () => void
}

const LABELS = {
  DEPOSIT: {
    label: '入金',
    amount: '入金金额',
    placeholder: '从银行或支付方式转进交易所的法币金额',
  },
  WITHDRAW: {
    label: '出金',
    amount: '出金金额',
    placeholder: '从交易所提回银行的法币金额',
  },
} as const satisfies Record<CryptoCashFlowType, unknown>

/**
 * 出入金标签。不涂红绿：进出方向已经由金额列的 +/− 说清楚了，
 * 而且入金不是「涨」、出金也不是「跌」，借用涨跌色会在切换配色时跟着翻转，
 * 传达一个根本不存在的方向。
 */
export const CRYPTO_CASH_META: Record<
  CryptoCashFlowType,
  { label: string; sign: 1 | -1; title: string }
> = {
  DEPOSIT: { label: '入金', sign: 1, title: '投进去的钱，计入净投入' },
  WITHDRAW: { label: '出金', sign: -1, title: '拿回来的钱，从净投入里扣掉' },
}

export function CryptoCashFlowForm({ editing, onClose, onSaved }: Props) {
  const [type, setType] = useState<CryptoCashFlowType>(editing?.type ?? 'DEPOSIT')
  const [amount, setAmount] = useState(editing ? String(editing.amount) : '')
  const [date, setDate] = useState(editing?.date ?? todayLocal())
  const [note, setNote] = useState(editing?.note ?? '')
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const uid = useId()
  const fid = (name: string) => `${uid}-${name}`

  const label = LABELS[type]

  const submit = async () => {
    setError(null)
    const value = Number(amount)
    if (!Number.isFinite(value) || value <= 0) return setError(`${label.amount}必须大于 0`)

    const payload: CryptoCashFlowInput = { type, amount: value, date, note: note.trim() || null }
    setSaving(true)
    try {
      if (editing) await api.updateCryptoCashFlow(editing.id, payload)
      else await api.createCryptoCashFlow(payload)
      onSaved()
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setSaving(false)
    }
  }

  return (
    <Modal
      title={editing ? '编辑出入金' : '记录出入金'}
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose}>
            取消
          </button>
          <button className="btn btn--primary" onClick={submit} disabled={saving}>
            {saving ? '保存中…' : '保存'}
          </button>
        </>
      }
    >
      <ErrorAlert message={error} onDismiss={() => setError(null)} />

      <div className="form-grid">
        <div className="field">
          <label className="field__label" htmlFor={fid('date')}>
            日期
          </label>
          <input
            id={fid('date')}
            type="date"
            value={date}
            onChange={(e) => setDate(e.target.value)}
          />
          <span className="field__hint" />
        </div>

        <div className="field">
          <label className="field__label" htmlFor={fid('type')}>
            类型
          </label>
          <select
            id={fid('type')}
            value={type}
            onChange={(e) => setType(e.target.value as CryptoCashFlowType)}
          >
            <option value="DEPOSIT">入金</option>
            <option value="WITHDRAW">出金</option>
          </select>
          <span className="field__hint">{CRYPTO_CASH_META[type].title}</span>
        </div>

        <div className="field">
          <label className="field__label" htmlFor={fid('amount')}>
            {label.amount}
          </label>
          <input
            id={fid('amount')}
            type="number"
            inputMode="decimal"
            step="any"
            min="0"
            autoFocus
            value={amount}
            placeholder={label.placeholder}
            onChange={(e) => setAmount(e.target.value)}
          />
          <span className="field__hint">填正数即可，方向由类型决定</span>
        </div>

        <div className="field">
          <label className="field__label" htmlFor={fid('note')}>
            备注（可选）
          </label>
          <input
            id={fid('note')}
            value={note}
            placeholder="从哪里转的、走的什么渠道"
            onChange={(e) => setNote(e.target.value)}
          />
          <span className="field__hint" />
        </div>
      </div>

      {/* 币换币不是出入金：USDT 换 BTC 不改变总资产，只改变持仓构成，那是快照该反映的事 */}
      <p className="card__note">只记法币的进出。用 USDT 换 BTC 这类币换币不要记在这里。</p>
    </Modal>
  )
}
