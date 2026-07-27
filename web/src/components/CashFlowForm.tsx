import { useId, useState } from 'react'
import { api, type CashFlowInput } from '../api/client'
import { Modal } from '../components/Modal'
import { ErrorAlert } from '../components/ErrorAlert'
import { errorMessage } from '../hooks/useAsyncData'
import type { CashFlow, CashFlowType, Platform } from '../types'
import { todayLocal } from '../utils/format'

interface Props {
  platforms: Platform[]
  /** 传入则为编辑模式 */
  editing: CashFlow | null
  onClose: () => void
  onSaved: () => void
}

interface FormState {
  platformId: string
  type: CashFlowType
  amount: string
  date: string
  note: string
}

/**
 * 四种资金类型的文案。金额字段只有一个，方向由类型决定——
 * 不让用户填负数，负号在录入时太容易漏，事后对账根本看不出是漏了还是本来就是正的。
 */
const LABELS = {
  DEPOSIT: {
    label: '入金',
    amount: '入金金额',
    placeholder: '从银行转进券商的金额',
    hint: '会计入 XIRR：这是你真正投进去的本金',
  },
  WITHDRAW: {
    label: '出金',
    amount: '出金金额',
    placeholder: '从券商转回银行的金额',
    hint: '会计入 XIRR：这是你拿回来的钱',
  },
  INTEREST: {
    label: '利息收入',
    amount: '利息金额',
    placeholder: '闲置资金利息、货币基金收益',
    hint: '只增加现金余额，不算新投入的本金',
  },
  FEE: {
    label: '账户费用',
    amount: '费用金额',
    placeholder: '平台月费、汇款手续费等',
    hint: '与单笔交易无关的支出；交易佣金请记在交易流水里',
  },
} as const satisfies Record<CashFlowType, unknown>

/**
 * 流水表格里的展示口径。
 *
 * 标签配色不表示进出方向——方向已经由金额列的 +/− 说清楚了，再涂一遍是冗余；
 * 而且进出没有涨跌语义，借用 --up/--down 会在「绿涨红跌」开关上线时跟着翻转，
 * 传达一个根本不存在的方向（同 dividendClass 的理由）。
 *
 * 这一格的颜色改去表达本页真正的分界：哪些流水进 XIRR。
 * 入金/出金是本金进出，是收益率的分母；利息/费用只挪动余额，不改变本金。
 * 这个区别光看「入金/利息」四个字看不出来，所以值得占用一个视觉通道。
 * 两档都是中性色，不消耗颜色预算——靠实心/描边区分，同 tag--closed / tag--manual。
 */
export const CASH_TYPE_META: Record<
  CashFlowType,
  { label: string; className: string; sign: 1 | -1; title: string }
> = {
  DEPOSIT: { label: '入金', className: 'tag--cash-principal', sign: 1, title: '本金投入，计入年化收益率' },
  WITHDRAW: { label: '出金', className: 'tag--cash-principal', sign: -1, title: '本金取出，计入年化收益率' },
  INTEREST: { label: '利息', className: 'tag--cash-minor', sign: 1, title: '账户内收益，只增加现金余额' },
  FEE: { label: '费用', className: 'tag--cash-minor', sign: -1, title: '账户内支出，只减少现金余额' },
}

function initialState(editing: CashFlow | null, platforms: Platform[]): FormState {
  if (editing) {
    return {
      platformId: String(editing.platformId),
      type: editing.type,
      amount: String(editing.amount),
      date: editing.date,
      note: editing.note ?? '',
    }
  }
  return {
    platformId: platforms[0] ? String(platforms[0].id) : '',
    type: 'DEPOSIT',
    amount: '',
    date: todayLocal(),
    note: '',
  }
}

export function CashFlowForm({ platforms, editing, onClose, onSaved }: Props) {
  const [form, setForm] = useState<FormState>(() => initialState(editing, platforms))
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const uid = useId()
  const fid = (name: string) => `${uid}-${name}`

  const set = <K extends keyof FormState>(key: K, value: FormState[K]) =>
    setForm((f) => ({ ...f, [key]: value }))

  const label = LABELS[form.type]
  const amount = Number(form.amount)

  const submit = async () => {
    setError(null)
    if (!form.platformId) return setError('请选择平台')
    if (!Number.isFinite(amount) || amount <= 0) return setError(`${label.amount}必须大于 0`)

    const payload: CashFlowInput = {
      platformId: Number(form.platformId),
      type: form.type,
      amount,
      date: form.date,
      note: form.note.trim() || null,
    }

    setSaving(true)
    try {
      if (editing) await api.updateCashFlow(editing.id, payload)
      else await api.createCashFlow(payload)
      onSaved()
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setSaving(false)
    }
  }

  return (
    <Modal
      title={editing ? '编辑资金记录' : '新增资金记录'}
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
            value={form.date}
            onChange={(e) => set('date', e.target.value)}
          />
          <span className="field__hint">按资金到账日记，XIRR 靠它算时间</span>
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
          <label className="field__label" htmlFor={fid('type')}>
            类型
          </label>
          <select
            id={fid('type')}
            value={form.type}
            onChange={(e) => set('type', e.target.value as CashFlowType)}
          >
            <option value="DEPOSIT">入金</option>
            <option value="WITHDRAW">出金</option>
            <option value="INTEREST">利息收入</option>
            <option value="FEE">账户费用</option>
          </select>
          <span className="field__hint">{label.hint}</span>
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
            value={form.amount}
            placeholder={label.placeholder}
            onChange={(e) => set('amount', e.target.value)}
          />
          <span className="field__hint">填正数即可，方向由类型决定</span>
        </div>

        <div className="field form-grid--full">
          <label className="field__label" htmlFor={fid('note')}>
            备注（可选）
          </label>
          <input
            id={fid('note')}
            value={form.note}
            placeholder="资金来源、用途等"
            onChange={(e) => set('note', e.target.value)}
          />
          <span className="field__hint" />
        </div>
      </div>
    </Modal>
  )
}
