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

/**
 * 三个数值字段在分红和股权激励语境下各换一套含义：
 * 分红——数量 → 除权日持股数、成交价 → 每股股息、费用 → 预扣税；
 * 股权激励——数量 → 到账股数、成交价 → 归属日公允价值、费用恒为 0（不出现）。
 * 只换文案不换字段，后端存的是同一组列。
 *
 * SPLIT 不在这张表单里：它没有平台、没有价格也没有费用，七个字段只剩三个还成立，
 * 换文案救不回来。它走 SplitForm。
 *
 * 期权同理不在这里：它的标的是一张合约（正股 + 到期日 + 行权价 + 认购/认沽），
 * 一个代码输入框装不下；数量的单位是张不是股；到期、行权和被指派连价格和费用
 * 都没有。开平仓四个方向加三种终结事件统一走 OptionForm。
 *
 * 这些类型仍各留一条占位保持类型完整——万一将来有人把它们加进下拉，
 * 编译器不会拦，但界面会立刻露馅。
 */
const LABELS = {
  BUY: { date: '交易日期', qty: '数量（股）', price: '成交价（每股）', fee: '费用（佣金等，可选）' },
  SELL: { date: '交易日期', qty: '数量（股）', price: '成交价（每股）', fee: '费用（佣金等，可选）' },
  DIVIDEND: {
    date: '除权日',
    qty: '除权日持股数',
    price: '每股股息（含税）',
    fee: '预扣税（可选）',
  },
  EQUITY_AWARD: {
    date: '归属 / 到账日',
    qty: '到账股数',
    price: '归属日每股公允价值',
    // 费用字段不渲染，后端也拒收非 0 值；留着占位是为了类型完整
    fee: '费用（股权激励恒为 0）',
  },
  SPLIT: {
    date: '生效日',
    qty: '换股比例',
    price: '价格（拆股/合股恒为 0）',
    fee: '费用（拆股/合股恒为 0）',
  },
  EXPIRE: {
    date: '事件日期',
    qty: '终结张数',
    price: '价格（到期恒为 0）',
    fee: '费用（到期恒为 0）',
  },
  EXERCISE: {
    date: '事件日期',
    qty: '终结张数',
    price: '价格（行权恒为 0）',
    fee: '费用（行权恒为 0）',
  },
  ASSIGN: {
    date: '事件日期',
    qty: '被指派张数',
    price: '价格（被指派恒为 0）',
    fee: '费用（被指派恒为 0）',
  },
  BUY_TO_OPEN: {
    date: '交易日期',
    qty: '张数',
    price: '权利金（每股）',
    fee: '费用（佣金等，可选）',
  },
  SELL_TO_CLOSE: {
    date: '交易日期',
    qty: '张数',
    price: '权利金（每股）',
    fee: '费用（佣金等，可选）',
  },
  SELL_TO_OPEN: {
    date: '交易日期',
    qty: '张数',
    price: '权利金（每股）',
    fee: '费用（佣金等，可选）',
  },
  BUY_TO_CLOSE: {
    date: '交易日期',
    qty: '张数',
    price: '回补权利金（每股）',
    fee: '费用（佣金等，可选）',
  },
} as const satisfies Record<TransactionType, unknown>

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

  /**
   * 切换类型时顺带把「上一个类型才成立的输入」清掉。
   *
   * 目前只有费用一项：它在买卖下是佣金、分红下是预扣税，到了股权激励下不存在——
   * 字段本身会从表单里消失，留在 state 里的旧值就再也没有机会被看到或改掉，
   * 却仍然会被提交。切回买入时费用是空的，用户重新填一遍，比替他记住一个
   * 换了语境的数字要安全。
   */
  const setType = (type: TransactionType) =>
    setForm((f) => ({ ...f, type, fee: type === 'EQUITY_AWARD' ? '' : f.fee }))

  const isDividend = form.type === 'DIVIDEND'
  const isAward = form.type === 'EQUITY_AWARD'
  const label = LABELS[form.type]

  const qty = Number(form.quantity)
  const price = Number(form.price)
  // 股权激励入账不产生买入费用，后端拒收非 0 值。切换过来时把原类型填过的费用丢掉，
  // 而不是留在 state 里等着提交——切回买入时用户会重新看到它并自己决定。
  const fee = isAward ? 0 : Number(form.fee || 0)
  const amountValid = Number.isFinite(qty) && Number.isFinite(price) && qty > 0
  // 买入实际支出 = 股数×价格 + 费用；卖出实际到手 = 股数×价格 − 费用
  // 分红同卖出：股息总额 − 预扣税 = 税后到手
  // 股权激励没有现金进出，gross 是归属价值本身，既是成本也是投入
  const gross = amountValid ? qty * price : 0
  const net = form.type === 'BUY' ? gross + fee : gross - fee

  // 卖出查当日可卖股数；分红查除权日持股数（用来核对填的股数对不对）。
  // 买入和股权激励都是往账户里加股票，查不出有意义的参照数。
  useEffect(() => {
    if (form.type === 'BUY' || form.type === 'EQUITY_AWARD' || !form.symbol.trim() || !form.platformId) {
      setAvailable(null)
      return
    }
    let alive = true
    const timer = setTimeout(() => {
      api
        .availableQuantity(form.symbol.trim(), Number(form.platformId), form.tradeDate)
        .then((r) => {
          if (!alive) return
          // 编辑模式下这笔记录自身还在库里，可卖量要把它加回来。
          // 分红不动股数，所以只有卖出需要这个修正。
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
  // 分红股数和除权日实际持股不一致时提醒一句，但不拦——历史流水可能本来就不全
  const qtyMismatch =
    isDividend && available !== null && form.quantity !== '' && qty !== available
  const taxTooBig = isDividend && amountValid && fee > gross

  const submit = async () => {
    setError(null)
    if (!form.platformId) return setError('请选择平台')
    if (!form.symbol.trim()) return setError('请填写股票代码')
    if (!(qty > 0)) {
      return setError(
        isDividend ? '除权日持股数必须大于 0' : isAward ? '到账股数必须大于 0' : '数量必须大于 0',
      )
    }
    // 公允价值为 0 意味着这笔归属没有成本基准，收益率会把整段涨幅算成投资收益。
    // 后端同样按 exclusiveMin 拒收，这里先说清楚。
    if (isAward && !(price > 0)) return setError('归属日每股公允价值必须大于 0')
    if (!Number.isFinite(price) || price < 0) {
      return setError(isDividend ? '每股股息不能为负' : '价格不能为负')
    }
    if (taxTooBig) return setError('预扣税不能超过股息总额')

    const payload: TransactionInput = {
      platformId: Number(form.platformId),
      symbol: form.symbol.trim().toUpperCase(),
      type: form.type,
      tradeDate: form.tradeDate,
      quantity: qty,
      price,
      // isAward 时 fee 已经在上面归 0，这里显式发送，不依赖后端补默认值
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
            {label.date}
          </label>
          <input
            id={fid('date')}
            type="date"
            value={form.tradeDate}
            onChange={(e) => set('tradeDate', e.target.value)}
          />
          <span className="field__hint">
            {isDividend ? '按除权日记，不是到账日' : isAward ? '股票到账的那天' : ''}
          </span>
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
            类型
          </label>
          <select
            id={fid('type')}
            value={form.type}
            onChange={(e) => setType(e.target.value as TransactionType)}
          >
            <option value="BUY">买入</option>
            <option value="SELL">卖出</option>
            <option value="DIVIDEND">分红</option>
            <option value="EQUITY_AWARD">股权激励</option>
          </select>
          <span className="field__hint">
            {isDividend
              ? '不改变持股数和成本价'
              : isAward
                ? '增加持股和成本，不扣减账户现金'
                : ''}
          </span>
        </div>

        <div className="field">
          <label className="field__label" htmlFor={fid('qty')}>
            {label.qty}
          </label>
          <div className="input-with-action">
            <input
              id={fid('qty')}
              type="number"
              inputMode="decimal"
              step="any"
              min="0"
              value={form.quantity}
              placeholder={
                isDividend
                  ? '除权日当天持有多少股'
                  : isAward
                    ? '扣税后实际到账的股数'
                    : '支持碎股，如 1.5'
              }
              onChange={(e) => set('quantity', e.target.value)}
            />
            {/* 除权日持股数几乎总是等于系统算出来的持仓，给个一键填入省得手抄 */}
            {isDividend && available !== null && available > 0 && qty !== available && (
              <button
                type="button"
                className="btn btn--ghost btn--sm"
                onClick={() => set('quantity', String(available))}
              >
                填入 {formatQty(available)}
              </button>
            )}
          </div>
          <span
            className={`field__hint${oversell || qtyMismatch ? ' field__hint--warn' : ''}`}
            role={oversell ? 'alert' : undefined}
          >
            {available === null
              ? ''
              : isDividend
                ? `除权日持有 ${formatQty(available)} 股`
                : `当前可卖 ${formatQty(available)} 股`}
          </span>
        </div>

        <div className="field">
          <label className="field__label" htmlFor={fid('price')}>
            {label.price}
          </label>
          <input
            id={fid('price')}
            type="number"
            inputMode="decimal"
            step="any"
            min="0"
            value={form.price}
            placeholder={isDividend ? '如 0.25' : isAward ? '归属当天的市价' : '如 200.50'}
            onChange={(e) => set('price', e.target.value)}
          />
          {/* 股权激励这一格是整个表单里最容易填错的：它既是成本基准，又是收益率的分母，
            * 但账户里一分钱都没少——不说清楚就会被当成「凭空多出来的收益」。 */}
          <span className={`field__hint${isAward ? ' field__hint--amount' : ''}`}>
            {isDividend && amountValid ? (
              `股息总额 ${formatMoney(gross)}`
            ) : isAward ? (
              <>
                {amountValid ? (
                  <>
                    归属价值 <strong>{formatMoney(gross)}</strong>
                    {' · '}
                  </>
                ) : (
                  ''
                )}
                用于计算持仓成本和归属后的投资收益，不会扣减账户现金。
              </>
            ) : (
              ''
            )}
          </span>
        </div>

        {/* 股权激励整格不渲染费用：入账不产生佣金，后端也拒收非 0 值。
          * 摆一个禁用的空输入框只会让人以为「这里本该能填点什么」。
          * 归属价值那个数已经挪到价格字段的说明里，这一格没有别的内容要承担。 */}
        {!isAward && (
          <div className="field">
            <label className="field__label" htmlFor={fid('fee')}>
              {label.fee}
            </label>
            <input
              id={fid('fee')}
              type="number"
              inputMode="decimal"
              step="any"
              min="0"
              value={form.fee}
              placeholder={isDividend ? '美股非美国居民通常预扣 30%' : '0'}
              onChange={(e) => set('fee', e.target.value)}
            />
            <span
              className={`field__hint field__hint--amount${taxTooBig ? ' field__hint--warn' : ''}`}
            >
              {taxTooBig ? (
                '预扣税不能超过股息总额'
              ) : amountValid ? (
                <>
                  {form.type === 'BUY' ? '本次支出 ' : isDividend ? '税后到手 ' : '本次到手 '}
                  <strong>{formatMoney(net)}</strong>
                </>
              ) : (
                ''
              )}
            </span>
          </div>
        )}

        {/* 少了费用格时备注独占一行，免得它孤零零地占着左半格 */}
        <div className={`field${isAward ? ' form-grid--full' : ''}`}>
          <label className="field__label" htmlFor={fid('note')}>
            备注（可选）
          </label>
          <input
            id={fid('note')}
            value={form.note}
            placeholder={isAward ? 'RSU 批次、归属期等，例如 2026 Q1 归属' : ''}
            onChange={(e) => set('note', e.target.value)}
          />
          <span className="field__hint" />
        </div>
      </div>
    </Modal>
  )
}
