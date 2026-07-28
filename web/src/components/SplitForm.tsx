import { useId, useMemo, useState } from 'react'
import { api, type SplitInput, type TransactionInput } from '../api/client'
import { Modal } from '../components/Modal'
import { SymbolInput } from '../components/SymbolInput'
import { ErrorAlert } from '../components/ErrorAlert'
import { IconAlertTriangle } from '../components/icons'
import { errorMessage } from '../hooks/useAsyncData'
import type { Platform, Transaction } from '../types'
import { formatSplitEffect, formatSplitEvent, todayLocal } from '../utils/format'

interface Props {
  platforms: Platform[]
  /** 传入则为编辑模式：只改这一个平台的这一笔，不会同步其他平台 */
  editing: Transaction | null
  onClose: () => void
  /** 批量创建时回传实际写入的平台数，供页面提示；编辑时为 null */
  onSaved: (createdCount: number | null) => void
}

interface FormState {
  symbol: string
  tradeDate: string
  ratio: string
  note: string
}

/**
 * 拆股 / 合股录入。
 *
 * 与 TransactionForm 分开而不是在它里面加一个类型：这个事件没有平台、没有价格、
 * 也没有费用，七个字段里只剩三个还成立。塞进去的话「类型」下拉会从一个字段
 * 变成一个模式开关——选中它，半张表单当场消失。两个入口反而更好读。
 *
 * 更要紧的是平台：拆股是市场事件，不是某个账户上的一次决策。让用户选平台，
 * 等于把「哪些账户受影响」这个只有数据知道的问题推给人，漏一个就对不上券商。
 * 所以创建走批量接口，平台由后端按生效日前的持仓算出来。
 */
export function SplitForm({ platforms, editing, onClose, onSaved }: Props) {
  const [form, setForm] = useState<FormState>(() =>
    editing
      ? {
          symbol: editing.symbol,
          tradeDate: editing.tradeDate,
          ratio: String(editing.quantity),
          note: editing.note ?? '',
        }
      : { symbol: '', tradeDate: todayLocal(), ratio: '', note: '' },
  )
  const [symbolName, setSymbolName] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const uid = useId()
  const fid = (name: string) => `${uid}-${name}`

  const set = <K extends keyof FormState>(key: K, value: FormState[K]) =>
    setForm((f) => ({ ...f, [key]: value }))

  const editingPlatform = useMemo(
    () => (editing ? platforms.find((p) => p.id === editing.platformId) : undefined),
    [editing, platforms],
  )

  const ratio = Number(form.ratio)
  const ratioValid = form.ratio.trim() !== '' && Number.isFinite(ratio) && ratio > 0
  const effect = ratioValid ? formatSplitEffect(ratio) : ''

  const submit = async () => {
    setError(null)
    if (!form.symbol.trim()) return setError('请填写股票代码')
    if (!ratioValid) return setError('换股比例必须大于 0')
    // 后端允许 1（大于 0 即合法），但那是一笔什么都不做的记录：股数不变、均价不变。
    // 放进去只会在流水里多一行需要重新理解的噪音，所以在这里拦住。
    if (ratio === 1) return setError('换股比例为 1 时股数和均价都不变，不需要记录')

    setSaving(true)
    try {
      if (editing) {
        const payload: TransactionInput = {
          platformId: editing.platformId,
          symbol: form.symbol.trim().toUpperCase(),
          type: 'SPLIT',
          tradeDate: form.tradeDate,
          quantity: ratio,
          // 拆合股不产生成交价格与费用，后端也拒收非 0 值
          price: 0,
          fee: 0,
          note: form.note.trim() || null,
        }
        await api.updateTransaction(editing.id, payload)
        onSaved(null)
      } else {
        const payload: SplitInput = {
          symbol: form.symbol.trim().toUpperCase(),
          tradeDate: form.tradeDate,
          ratio,
          note: form.note.trim() || null,
        }
        const result = await api.createSplit(payload)
        onSaved(result.total)
      }
    } catch (e) {
      // 失败时留在弹窗上，输入原样保留——后端的 422 多半是「那天没有持仓」，
      // 用户要改的是日期或代码，清掉输入等于让他从头再填一遍
      setError(errorMessage(e))
    } finally {
      setSaving(false)
    }
  }

  return (
    <Modal
      title={editing ? '编辑拆股 / 合股' : '拆股 / 合股'}
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose}>
            取消
          </button>
          <button className="btn btn--primary" onClick={submit} disabled={saving}>
            {saving ? '保存中…' : editing ? '保存' : '记录'}
          </button>
        </>
      }
    >
      <ErrorAlert message={error} onDismiss={() => setError(null)} />

      {/* 编辑模式最容易被误解成「改一处，处处生效」——批量创建出来的那几笔看起来
        * 就是一件事。实际上它们是各自独立的流水，改一笔不会碰其他平台。
        * 这句话必须在动手之前就摆出来，不能等保存完再解释。 */}
      {editing && (
        <div className="alert alert--warn">
          <IconAlertTriangle size={15} className="alert__icon" />
          <div className="alert__text">
            这笔只属于
            <strong>「{editingPlatform?.name ?? `#${editing.platformId}`}」</strong>
            。同一次拆股在其他平台上是各自独立的记录，改这里不会同步过去——比例填错了的话，
            请把这次拆股的每一笔都删掉，重新录一次。
          </div>
        </div>
      )}

      <div className="form-grid">
        <div className="field">
          <label className="field__label" htmlFor={fid('date')}>
            生效日
          </label>
          <input
            id={fid('date')}
            type="date"
            value={form.tradeDate}
            onChange={(e) => set('tradeDate', e.target.value)}
          />
          <span className="field__hint">按拆股生效那天记，当天开盘前就已经换股</span>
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

        <div className="field form-grid--full">
          <label className="field__label" htmlFor={fid('ratio')}>
            换股比例
          </label>
          <input
            id={fid('ratio')}
            type="number"
            inputMode="decimal"
            step="any"
            min="0"
            value={form.ratio}
            placeholder="4:1 拆股填 4，1:10 合股填 0.1"
            onChange={(e) => set('ratio', e.target.value)}
          />
          {/* 这一格是整个表单唯一能填反的地方，而且填反了不会报错——后端两个方向
            * 都合法，只是持仓会悄悄错上十几倍。所以把后果当场翻译出来，
            * 让人用眼睛验一遍方向，而不是靠读懂「比例」两个字。 */}
          <span className={`field__hint${ratioValid ? ' field__hint--amount' : ''}`}>
            {ratioValid ? (
              <>
                <strong>{formatSplitEvent(ratio)}</strong>
                {' · '}
                {effect}
              </>
            ) : (
              '一股变几股就填几：4:1 拆股填 4；十股并一股（1:10 合股）填 0.1'
            )}
          </span>
        </div>

        <div className="field form-grid--full">
          <label className="field__label" htmlFor={fid('note')}>
            备注（可选）
          </label>
          <input
            id={fid('note')}
            value={form.note}
            placeholder="如 4:1 拆股"
            onChange={(e) => set('note', e.target.value)}
          />
          <span className="field__hint" />
        </div>
      </div>

      {/* 「为什么不让我选平台」是打开这个表单第一秒就会冒出来的问题。
        * 不答的话，用户会以为自己得回去逐个平台录一遍。 */}
      {!editing && (
        <p className="card__note">
          拆股是市场事件，不是一次交易：不需要选平台，也不涉及价格和费用。
          保存时会自动找出生效日前持有该标的的所有平台，各记一笔——流水里因此会出现多行，
          每个平台一行。生效日前没有任何平台持有它时，这次操作会被拒绝。
        </p>
      )}
    </Modal>
  )
}
