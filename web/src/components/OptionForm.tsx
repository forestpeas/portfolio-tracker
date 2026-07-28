import { useEffect, useId, useMemo, useState } from 'react'
import { api, type TransactionInput } from '../api/client'
import { Modal } from '../components/Modal'
import { SymbolInput } from '../components/SymbolInput'
import { ErrorAlert } from '../components/ErrorAlert'
import { errorMessage } from '../hooks/useAsyncData'
import type { OptionRight, Platform, Transaction } from '../types'
import { formatMoney, formatQty, todayLocal } from '../utils/format'
import {
  OPTION_MULTIPLIER,
  buildOccSymbol,
  contractOf,
  formatContract,
  formatExpiryCountdown,
} from '../utils/occ'

/** 本表单支持的四种事件。卖出开仓（持仓变负）不在本期范围内 */
type OptionEvent = 'BUY' | 'SELL' | 'EXPIRE' | 'EXERCISE'

interface Props {
  platforms: Platform[]
  /** 传入则为编辑模式 */
  editing: Transaction | null
  onClose: () => void
  onSaved: () => void
}

interface FormState {
  platformId: string
  event: OptionEvent
  underlying: string
  expiry: string
  strike: string
  right: OptionRight
  tradeDate: string
  quantity: string
  price: string
  fee: string
  note: string
}

const EVENTS: { value: OptionEvent; label: string; hint: string }[] = [
  { value: 'BUY', label: '买入开仓', hint: '支出权利金，建立多头持仓' },
  { value: 'SELL', label: '卖出平仓', hint: '收回权利金，减少持仓' },
  {
    value: 'EXPIRE',
    label: '到期作废',
    hint: '合约归零，剩余权利金全部计入已实现亏损，不产生现金',
  },
  {
    value: 'EXERCISE',
    label: '行权',
    hint: '合约归零，权利金计入已实现亏损；换到的正股请另录一笔普通买入 / 卖出',
  },
]

function isTerminal(event: OptionEvent): boolean {
  return event === 'EXPIRE' || event === 'EXERCISE'
}

function initialState(editing: Transaction | null, platforms: Platform[]): FormState {
  const contract = editing ? contractOf(editing) : null
  if (editing && contract) {
    return {
      platformId: String(editing.platformId),
      event: editing.type as OptionEvent,
      underlying: contract.underlyingSymbol,
      expiry: contract.expiry,
      strike: String(contract.strike),
      right: contract.optionRight,
      tradeDate: editing.tradeDate,
      quantity: String(editing.quantity),
      price: String(editing.price),
      fee: String(editing.fee),
      note: editing.note ?? '',
    }
  }
  return {
    platformId: platforms[0] ? String(platforms[0].id) : '',
    event: 'BUY',
    underlying: '',
    expiry: '',
    strike: '',
    right: 'CALL',
    tradeDate: todayLocal(),
    quantity: '',
    price: '',
    fee: '',
    note: '',
  }
}

/**
 * 期权录入。
 *
 * 独立于 TransactionForm，理由和 SplitForm 一样：字段对不上。这里的「标的」不是
 * 一个代码，而是正股 + 到期日 + 行权价 + 认购/认沽四个维度；数量的单位是张不是股；
 * 到期和行权两种事件连价格和费用都没有。塞进那张表单只会让「类型」下拉变成一个
 * 会重排半张表的模式开关。
 *
 * 用户永远不需要看见 OCC 机器码（`AAPL  260116C00150000`）：它由这四个字段拼出来，
 * 拼不出来就说明字段本身有问题，当场提示，不用等后端回 422。
 */
export function OptionForm({ platforms, editing, onClose, onSaved }: Props) {
  const [form, setForm] = useState<FormState>(() => initialState(editing, platforms))
  const [available, setAvailable] = useState<number | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const uid = useId()
  const fid = (name: string) => `${uid}-${name}`

  const set = <K extends keyof FormState>(key: K, value: FormState[K]) =>
    setForm((f) => ({ ...f, [key]: value }))

  /**
   * 切到到期 / 行权时清掉价格和费用。
   *
   * 这两种事件不产生现金，后端拒收非 0 值。字段会从表单里消失，留在 state 里的
   * 旧值再没有机会被看到或改掉，却仍然会被提交——那就是一个必然的 422。
   */
  const setEvent = (event: OptionEvent) =>
    setForm((f) => (isTerminal(event) ? { ...f, event, price: '', fee: '' } : { ...f, event }))

  const terminal = isTerminal(form.event)
  const reducing = form.event !== 'BUY'
  const eventMeta = EVENTS.find((e) => e.value === form.event)!

  const strike = Number(form.strike)
  const built = useMemo(
    () =>
      buildOccSymbol({
        underlyingSymbol: form.underlying.trim(),
        expiry: form.expiry,
        strike,
        optionRight: form.right,
      }),
    [form.underlying, form.expiry, strike, form.right],
  )
  // 四个字段一个都没填时不报错：那是「还没开始填」，不是「填错了」
  const contractTouched =
    form.underlying.trim() !== '' || form.expiry !== '' || form.strike.trim() !== ''
  const contractName = built.symbol
    ? formatContract({
        underlyingSymbol: form.underlying.trim().toUpperCase(),
        expiry: form.expiry,
        strike,
        optionRight: form.right,
      })
    : ''

  const qty = Number(form.quantity)
  const price = terminal ? 0 : Number(form.price)
  const fee = terminal ? 0 : Number(form.fee || 0)
  const amountValid = Number.isFinite(qty) && Number.isFinite(price) && qty > 0
  // 一张标准美股期权对应 100 股正股：漏掉这个乘数，$5 的权利金会被记成 $5 的成本，
  // 实际是 $500。整张表单里这是最容易错 100 倍的地方，所以金额小结常驻显示。
  const gross = amountValid ? qty * price * OPTION_MULTIPLIER : 0
  const net = form.event === 'BUY' ? gross + fee : gross - fee

  // 减仓类事件要知道当日可用张数；买入开仓没有可参照的数
  useEffect(() => {
    if (!reducing || !built.symbol || !form.platformId) {
      setAvailable(null)
      return
    }
    const symbol = built.symbol
    let alive = true
    const timer = setTimeout(() => {
      api
        .availableQuantity(symbol, Number(form.platformId), form.tradeDate, editing?.id)
        .then((r) => {
          if (!alive) return
          setAvailable(r.available)
        })
        .catch(() => alive && setAvailable(null))
    }, 250)
    return () => {
      alive = false
      clearTimeout(timer)
    }
  }, [reducing, built.symbol, form.platformId, form.tradeDate, editing])

  const overQty = reducing && available !== null && qty > available

  const submit = async () => {
    setError(null)
    if (!form.platformId) return setError('请选择平台')
    if (built.symbol === null) return setError(built.error)
    if (!(qty > 0)) return setError(terminal ? '终结张数必须大于 0' : '张数必须大于 0')
    if (!Number.isInteger(qty)) return setError('标准美股期权必须按整张录入')
    if (!terminal && (!Number.isFinite(price) || price < 0)) return setError('权利金不能为负')

    const payload: TransactionInput = {
      platformId: Number(form.platformId),
      symbol: built.symbol,
      type: form.event,
      tradeDate: form.tradeDate,
      quantity: qty,
      // 到期 / 行权不产生现金，price 与 fee 在上面已归 0，这里显式发送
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
      title={editing ? '编辑期权流水' : '期权交易'}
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
          <label className="field__label" htmlFor={fid('event')}>
            事件
          </label>
          <select
            id={fid('event')}
            value={form.event}
            onChange={(e) => setEvent(e.target.value as OptionEvent)}
          >
            {EVENTS.map((e) => (
              <option key={e.value} value={e.value}>
                {e.label}
              </option>
            ))}
          </select>
          <span className="field__hint">{eventMeta.hint}</span>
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
      </div>

      {/* 合约四要素单独成组：它们合起来才是一个「标的」，散在其他字段之间会被
        * 当成四个互不相干的输入。下面那行预览是这一组的出口，四个字段任何一处改动
        * 都在同一个地方看到结果。 */}
      <fieldset className="fieldset">
        <legend className="fieldset__legend">合约</legend>
        <div className="form-grid">
          <div className="field">
            <label className="field__label" htmlFor={fid('underlying')}>
              正股代码
            </label>
            <SymbolInput
              id={fid('underlying')}
              value={form.underlying}
              autoFocus={!editing}
              onChange={(v) => set('underlying', v)}
            />
            <span className="field__hint">期权对应的正股，如 AAPL</span>
          </div>

          <div className="field">
            <label className="field__label" htmlFor={fid('right')}>
              方向
            </label>
            <select
              id={fid('right')}
              value={form.right}
              onChange={(e) => set('right', e.target.value as OptionRight)}
            >
              <option value="CALL">认购 Call</option>
              <option value="PUT">认沽 Put</option>
            </select>
            <span className="field__hint" />
          </div>

          <div className="field">
            <label className="field__label" htmlFor={fid('expiry')}>
              到期日
            </label>
            <input
              id={fid('expiry')}
              type="date"
              value={form.expiry}
              onChange={(e) => set('expiry', e.target.value)}
            />
            <span className="field__hint">
              {form.expiry ? formatExpiryCountdown(form.expiry) : '月度合约通常是第三个周五'}
            </span>
          </div>

          <div className="field">
            <label className="field__label" htmlFor={fid('strike')}>
              行权价
            </label>
            <input
              id={fid('strike')}
              type="number"
              inputMode="decimal"
              step="any"
              min="0"
              value={form.strike}
              placeholder="如 150"
              onChange={(e) => set('strike', e.target.value)}
            />
            <span className="field__hint" />
          </div>

          {/* 合约名是这一组的唯一出口：四个字段拼得出合约就把人话摆出来，
            * 拼不出就说明哪一项不成立。用户不需要、也不该看见那串机器码。 */}
          <div className="field form-grid--full">
            <span
              className={`field__hint${
                built.symbol ? ' field__hint--amount' : contractTouched ? ' field__hint--warn' : ''
              }`}
              role={contractTouched && !built.symbol ? 'alert' : undefined}
            >
              {built.symbol ? (
                <>
                  合约 <strong>{contractName}</strong>
                </>
              ) : contractTouched ? (
                built.error
              ) : (
                '填好上面四项即可，不需要输入券商的合约代码'
              )}
            </span>
          </div>
        </div>
      </fieldset>

      <div className="form-grid">
        <div className="field">
          <label className="field__label" htmlFor={fid('date')}>
            {terminal ? '事件日期' : '交易日期'}
          </label>
          <input
            id={fid('date')}
            type="date"
            value={form.tradeDate}
            onChange={(e) => set('tradeDate', e.target.value)}
          />
          <span className="field__hint">
            {form.event === 'EXPIRE'
              ? '一般就是到期日当天'
              : form.event === 'EXERCISE'
                ? '实际行权的那天'
                : ''}
          </span>
        </div>

        <div className="field">
          <label className="field__label" htmlFor={fid('qty')}>
            {terminal ? '终结张数' : '张数'}
          </label>
          <div className="input-with-action">
            <input
              id={fid('qty')}
              type="number"
              inputMode="decimal"
              step="1"
              min="0"
              value={form.quantity}
              placeholder="1 张 = 100 股正股"
              onChange={(e) => set('quantity', e.target.value)}
            />
            {/* 到期和行权绝大多数时候是整仓处理，一键填满省得手抄 */}
            {terminal && available !== null && available > 0 && qty !== available && (
              <button
                type="button"
                className="btn btn--ghost btn--sm"
                onClick={() => set('quantity', String(available))}
              >
                全部 {formatQty(available)} 张
              </button>
            )}
          </div>
          <span
            className={`field__hint${overQty ? ' field__hint--warn' : ''}`}
            role={overQty ? 'alert' : undefined}
          >
            {available === null ? '' : `当前可用 ${formatQty(available)} 张`}
          </span>
        </div>

        {/* 到期和行权整格不渲染价格与费用：这两种事件不产生现金流，后端也拒收非 0 值。
          * 摆一对禁用的空输入框只会让人以为「这里本该能填点什么」。 */}
        {!terminal && (
          <>
            <div className="field">
              <label className="field__label" htmlFor={fid('price')}>
                权利金（每股）
              </label>
              <input
                id={fid('price')}
                type="number"
                inputMode="decimal"
                step="any"
                min="0"
                value={form.price}
                placeholder="如 5.00"
                onChange={(e) => set('price', e.target.value)}
              />
              {/* 券商报价按每股算，成交额是它的 100 倍。这一格填 5 而账户扣了 500，
                * 不当场把两个数并排摆出来，对不上账时根本不知道错在哪。 */}
              <span className={`field__hint${amountValid ? ' field__hint--amount' : ''}`}>
                {amountValid ? (
                  <>
                    权利金合计 <strong>{formatMoney(gross)}</strong>
                    {` = ${formatQty(qty)} 张 × ${formatMoney(price)} × ${OPTION_MULTIPLIER} 股`}
                  </>
                ) : (
                  '按每股报价填，一张合约对应 100 股'
                )}
              </span>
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
                    {form.event === 'BUY' ? '本次支出 ' : '本次到手 '}
                    <strong>{formatMoney(net)}</strong>
                  </>
                ) : (
                  ''
                )}
              </span>
            </div>
          </>
        )}

        <div className="field form-grid--full">
          <label className="field__label" htmlFor={fid('note')}>
            备注（可选）
          </label>
          <input
            id={fid('note')}
            value={form.note}
            placeholder={form.event === 'EXERCISE' ? '如 行权买入 100 股 AAPL' : ''}
            onChange={(e) => set('note', e.target.value)}
          />
          <span className="field__hint" />
        </div>
      </div>

      {/* 这两条都是「保存之后会发现，但那时已经晚了」的事，必须说在前面 */}
      {form.event === 'BUY' && (
        <p className="card__note">
          期权没有自动行情源，买入后市值会一直是空的，需要到总览页点这一行的现价手动填写，
          并在价格变动后自己更新。
        </p>
      )}
      {form.event === 'EXERCISE' && (
        <p className="card__note">
          行权只终结期权本身：已付的权利金整笔计入已实现亏损，账户现金不变。
          按行权价买进或卖出的正股是另一件事，请在「新增交易」里另录一笔普通买入 / 卖出。
        </p>
      )}
    </Modal>
  )
}
