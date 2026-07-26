import { useEffect, useId, useState } from 'react'
import { api, type TransactionInput } from '../api/client'
import { Modal } from '../components/Modal'
import { SymbolInput } from '../components/SymbolInput'
import { ErrorAlert } from '../components/ErrorAlert'
import { errorMessage } from '../hooks/useAsyncData'
import type { Platform, Transaction, TransactionType } from '../types'
import { formatMoney, formatQty, todayLocal } from '../utils/format'

interface Props {
  platforms: Platform[]
  /** 传入则为编辑模式 */
  editing: Transaction | null
  onClose: () => void
  onSaved: () => void
}

interface FormState {
  platformId: string
  symbol: string
  type: TransactionType
  tradeDate: string
  quantity: string
  price: string
  fee: string
  note: string
}

function initialState(editing: Transaction | null, platforms: Platform[]): FormState {
  if (editing) {
    return {
      platformId: String(editing.platformId),
      symbol: editing.symbol,
      type: editing.type,
      tradeDate: editing.tradeDate,
      quantity: String(editing.quantity),
      price: String(editing.price),
      fee: String(editing.fee),
      note: editing.note ?? '',
    }
  }
  return {
    platformId: platforms[0] ? String(platforms[0].id) : '',
    symbol: '',
    type: 'BUY',
    tradeDate: todayLocal(),
    quantity: '',
    price: '',
    fee: '',
    note: '',
  }
}

export function TransactionForm({ platforms, editing, onClose, onSaved }: Props) {
  const [form, setForm] = useState<FormState>(() => initialState(editing, platforms))
  const [symbolName, setSymbolName] = useState<string | null>(null)
  const [available, setAvailable] = useState<number | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  // 表单可能同时存在多个实例（新增/编辑），id 必须唯一，否则 label 会关联错输入框
  const uid = useId()
  const fid = (name: string) => `${uid}-${name}`

  const set = <K extends keyof FormState>(key: K, value: FormState[K]) =>
    setForm((f) => ({ ...f, [key]: value }))

  const qty = Number(form.quantity)
  const price = Number(form.price)
  const fee = Number(form.fee || 0)
  const amountValid = Number.isFinite(qty) && Number.isFinite(price) && qty > 0
  // 买入实际支出 = 股数×价格 + 费用；卖出实际到手 = 股数×价格 − 费用
  const gross = amountValid ? qty * price : 0
  const net = form.type === 'BUY' ? gross + fee : gross - fee

  // 卖出时查该平台该标的当日可卖股数，实时提示
  useEffect(() => {
    if (form.type !== 'SELL' || !form.symbol.trim() || !form.platformId) {
      setAvailable(null)
      return
    }
    let alive = true
    const timer = setTimeout(() => {
      api
        .availableQuantity(form.symbol.trim(), Number(form.platformId), form.tradeDate)
        .then((r) => {
          if (!alive) return
          // 编辑模式下这笔记录自身还在库里，可卖量要把它加回来
          const own =
            editing && editing.type === 'SELL' && editing.symbol === form.symbol.trim().toUpperCase()
              ? editing.quantity
              : 0
          setAvailable(r.available + own)
        })
        .catch(() => alive && setAvailable(null))
    }, 250)
    return () => {
      alive = false
      clearTimeout(timer)
    }
  }, [form.type, form.symbol, form.platformId, form.tradeDate, editing])

  const oversell = form.type === 'SELL' && available !== null && qty > available

  const submit = async () => {
    setError(null)
    if (!form.platformId) return setError('请选择平台')
    if (!form.symbol.trim()) return setError('请填写股票代码')
    if (!(qty > 0)) return setError('数量必须大于 0')
    if (!Number.isFinite(price) || price < 0) return setError('价格不能为负')

    const payload: TransactionInput = {
      platformId: Number(form.platformId),
      symbol: form.symbol.trim().toUpperCase(),
      type: form.type,
      tradeDate: form.tradeDate,
      quantity: qty,
      price,
      fee,
      note: form.note.trim() || null,
    }

    setSaving(true)
    try {
      if (editing) await api.updateTransaction(editing.id, payload)
      else await api.createTransaction(payload)
      onSaved()
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setSaving(false)
    }
  }

  return (
    <Modal
      title={editing ? '编辑交易' : '新增交易'}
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
            交易日期
          </label>
          <input
            id={fid('date')}
            type="date"
            value={form.tradeDate}
            onChange={(e) => set('tradeDate', e.target.value)}
          />
          <span className="field__hint" />
        </div>

        <div className="field">
          <label className="field__label" htmlFor={fid('platform')}>
            平台
          </label>
          <select
            id={fid('platform')}
            value={form.platformId}
            onChange={(e) => set('platformId', e.target.value)}
          >
            {platforms.length === 0 && <option value="">请先创建平台</option>}
            {platforms.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
          <span className="field__hint" />
        </div>

        <div className="field">
          <label className="field__label" htmlFor={fid('symbol')}>
            股票代码
          </label>
          <SymbolInput
            id={fid('symbol')}
            value={form.symbol}
            autoFocus={!editing}
            onChange={(v) => {
              set('symbol', v)
              setSymbolName(null)
            }}
            onPick={(r) => setSymbolName(r.name)}
          />
          <span className="field__hint">{symbolName ?? ''}</span>
        </div>

        <div className="field">
          <label className="field__label" htmlFor={fid('type')}>
            方向
          </label>
          <select
            id={fid('type')}
            value={form.type}
            onChange={(e) => set('type', e.target.value as TransactionType)}
          >
            <option value="BUY">买入</option>
            <option value="SELL">卖出</option>
          </select>
          <span className="field__hint" />
        </div>

        <div className="field">
          <label className="field__label" htmlFor={fid('qty')}>
            数量（股）
          </label>
          <input
            id={fid('qty')}
            type="number"
            inputMode="decimal"
            step="any"
            min="0"
            value={form.quantity}
            placeholder="支持碎股，如 1.5"
            onChange={(e) => set('quantity', e.target.value)}
          />
          <span
            className={`field__hint${oversell ? ' field__hint--warn' : ''}`}
            role={oversell ? 'alert' : undefined}
          >
            {available !== null ? `当前可卖 ${formatQty(available)} 股` : ''}
          </span>
        </div>

        <div className="field">
          <label className="field__label" htmlFor={fid('price')}>
            成交价（每股）
          </label>
          <input
            id={fid('price')}
            type="number"
            inputMode="decimal"
            step="any"
            min="0"
            value={form.price}
            placeholder="如 200.50"
            onChange={(e) => set('price', e.target.value)}
          />
          <span className="field__hint" />
        </div>

        <div className="field">
          <label className="field__label" htmlFor={fid('fee')}>
            费用（佣金等，可选）
          </label>
          <input
            id={fid('fee')}
            type="number"
            inputMode="decimal"
            step="any"
            min="0"
            value={form.fee}
            placeholder="0"
            onChange={(e) => set('fee', e.target.value)}
          />
          <span className="field__hint field__hint--amount">
            {amountValid ? (
              <>
                {form.type === 'BUY' ? '本次支出 ' : '本次到手 '}
                <strong>{formatMoney(net)}</strong>
              </>
            ) : (
              ''
            )}
          </span>
        </div>

        <div className="field">
          <label className="field__label" htmlFor={fid('note')}>
            备注（可选）
          </label>
          <input
            id={fid('note')}
            value={form.note}
            onChange={(e) => set('note', e.target.value)}
          />
          <span className="field__hint" />
        </div>
      </div>
    </Modal>
  )
}
