import { useEffect, useId, useRef, useState } from 'react'
import { api, type CryptoHoldingInput, type CryptoSnapshotInput } from '../api/client'
import { ErrorAlert } from './ErrorAlert'
import { Modal } from './Modal'
import { IconAlertTriangle, IconPlus, IconTrash } from './icons'
import { errorMessage } from '../hooks/useAsyncData'
import type { CryptoAssetOption, CryptoSnapshot, CryptoSnapshotPreview } from '../types'
import { formatCryptoPrice, formatCryptoQty } from '../utils/crypto-format'
import { formatMoney, todayLocal } from '../utils/format'

interface Props {
  /** 传入则为编辑模式 */
  editing: CryptoSnapshot | null
  onClose: () => void
  onSaved: () => void
}

interface Row {
  /** React key。币种可以被改写，不能拿它当 key */
  key: number
  symbol: string
  quantity: string
  /** 留空表示交给系统自动取价 */
  price: string
}

let nextKey = 1
function emptyRow(): Row {
  return { key: nextKey++, symbol: '', quantity: '', price: '' }
}

function initialRows(editing: CryptoSnapshot | null): Row[] {
  if (!editing) return [emptyRow()]
  return editing.holdings.map((h) => ({
    key: nextKey++,
    symbol: h.symbol,
    quantity: String(h.quantity),
    // 把原有单价填回表单：不动这一行原样提交，价格就保持不变
    price: h.frozenPrice === null ? '' : String(h.frozenPrice),
  }))
}

/** 预览请求防抖。用户还在敲数量时不必每个字符都打一次接口 */
const PREVIEW_DEBOUNCE_MS = 400

export function CryptoSnapshotForm({ editing, onClose, onSaved }: Props) {
  const [date, setDate] = useState(editing?.date ?? todayLocal())
  const [note, setNote] = useState(editing?.note ?? '')
  const [rows, setRows] = useState<Row[]>(() => initialRows(editing))
  const [preview, setPreview] = useState<CryptoSnapshotPreview | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const uid = useId()
  const fid = (name: string) => `${uid}-${name}`
  const seqRef = useRef(0)

  const setRow = (key: number, patch: Partial<Row>) =>
    setRows((rs) => rs.map((r) => (r.key === key ? { ...r, ...patch } : r)))

  const payloadHoldings = (): CryptoHoldingInput[] =>
    rows
      .filter((r) => r.symbol.trim() !== '')
      .map((r) => ({
        symbol: r.symbol.trim().toUpperCase(),
        quantity: Number(r.quantity || 0),
        manualPrice: r.price.trim() === '' ? null : Number(r.price),
      }))

  /**
   * 提交前实时预览总值。
   *
   * 不是可有可无的装饰：快照一旦存下去，当时的价格就再也补不回来了——本模块不抓
   * 历史行情。哪个币取不到价，必须在这里当场说出来，用户才有机会手填。
   */
  useEffect(() => {
    const holdings = payloadHoldings().filter((h) => Number.isFinite(h.quantity))
    if (holdings.length === 0) {
      setPreview(null)
      return
    }
    const seq = ++seqRef.current
    const timer = setTimeout(() => {
      api
        .previewCryptoSnapshot(holdings)
        .then((p) => {
          if (seq === seqRef.current) setPreview(p)
        })
        .catch(() => {
          // 预览失败不打断录入，保存时后端还会再算一次
          if (seq === seqRef.current) setPreview(null)
        })
    }, PREVIEW_DEBOUNCE_MS)
    return () => clearTimeout(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [JSON.stringify(rows.map((r) => [r.symbol, r.quantity, r.price]))])

  const submit = async () => {
    setError(null)
    const holdings = payloadHoldings()
    if (holdings.length === 0) return setError('至少要填一个币种')
    for (const h of holdings) {
      if (!Number.isFinite(h.quantity) || h.quantity < 0) {
        return setError(`${h.symbol} 的数量必须是不小于 0 的数字`)
      }
      const price = h.manualPrice
      // 留空（null）是合法的，表示交给系统取价；填了就必须是个正数
      if (price !== null && price !== undefined && (!Number.isFinite(price) || price <= 0)) {
        return setError(`${h.symbol} 的单价必须大于 0`)
      }
    }
    const seen = new Set<string>()
    for (const h of holdings) {
      if (seen.has(h.symbol)) return setError(`${h.symbol} 重复出现，请合并成一行`)
      seen.add(h.symbol)
    }

    const payload: CryptoSnapshotInput = { date, note: note.trim() || null, holdings }
    setSaving(true)
    try {
      if (editing) await api.updateCryptoSnapshot(editing.id, payload)
      else await api.createCryptoSnapshot(payload)
      onSaved()
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setSaving(false)
    }
  }

  return (
    <Modal
      title={editing ? '编辑快照' : '记录持仓快照'}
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
          <span className="field__hint">
            一天只能有一份快照。若这天已有记录，请取消后在「快照历史」中编辑。
          </span>
        </div>

        <div className="field">
          <label className="field__label" htmlFor={fid('note')}>
            备注（可选）
          </label>
          <input
            id={fid('note')}
            value={note}
            placeholder="这次调仓做了什么"
            onChange={(e) => setNote(e.target.value)}
          />
          <span className="field__hint" />
        </div>
      </div>

      <div className="crypto-rows">
        <div className="crypto-rows__head">
          <span>币种</span>
          <span>数量</span>
          <span>单价（可选）</span>
          <span />
        </div>
        {rows.map((row) => (
          <div className="crypto-rows__row" key={row.key}>
            <CryptoSymbolInput
              value={row.symbol}
              onChange={(symbol) => setRow(row.key, { symbol })}
            />
            <input
              type="number"
              inputMode="decimal"
              step="any"
              min="0"
              aria-label={`${row.symbol || '未选币种'} 数量`}
              value={row.quantity}
              placeholder="0.00000000"
              onChange={(e) => setRow(row.key, { quantity: e.target.value })}
            />
            <input
              type="number"
              inputMode="decimal"
              step="any"
              min="0"
              aria-label={`${row.symbol || '未选币种'} 单价`}
              value={row.price}
              placeholder="留空自动取价"
              onChange={(e) => setRow(row.key, { price: e.target.value })}
            />
            <button
              className="btn btn--ghost btn--icon"
              onClick={() => setRows((rs) => (rs.length === 1 ? [emptyRow()] : rs.filter((r) => r.key !== row.key)))}
              title="删除这一行"
              aria-label={`删除 ${row.symbol || '这一行'}`}
            >
              <IconTrash size={14} />
            </button>
          </div>
        ))}
        <button className="btn btn--ghost crypto-rows__add" onClick={() => setRows((rs) => [...rs, emptyRow()])}>
          <IconPlus size={14} />
          添加币种
        </button>
      </div>

      {preview && (
        <div className="crypto-preview">
          <div className="crypto-preview__total">
            <span>这份快照的总值</span>
            <strong className="tnum">{formatMoney(preview.total)}</strong>
          </div>
          <div className="crypto-preview__rows">
            {preview.rows.map((r) => (
              <div className="crypto-preview__row" key={r.symbol}>
                <span>{r.symbol}</span>
                <span className="tnum">{formatCryptoQty(r.quantity)}</span>
                <span className="tnum">
                  {r.price === null ? (
                    <span className="cell-unknown">未取到价</span>
                  ) : (
                    formatCryptoPrice(r.price)
                  )}
                </span>
                <span className="tnum">
                  {r.value === null ? <span className="cell-unknown">—</span> : formatMoney(r.value)}
                </span>
              </div>
            ))}
          </div>
          {!preview.complete && (
            <div className="alert alert--warn">
              <IconAlertTriangle size={15} className="alert__icon" />
              <div className="alert__text">
                {preview.missingSymbols.join('、')} 没取到价，这份快照的总值会偏低。
                本系统不抓历史行情，存下去之后就补不回当时的价格了——现在在上面那一行手填一个单价是唯一的机会。
              </div>
            </div>
          )}
        </div>
      )}
    </Modal>
  )
}

/**
 * 币种输入框，候选来自内置清单。
 *
 * 不复用股票的 SymbolInput：那个搜的是美股清单，SOL 会搜出 Emeren Group，
 * LINK 会搜出 Interlink Electronics，正好是两个最容易选错的币。
 */
function CryptoSymbolInput({ value, onChange }: { value: string; onChange: (s: string) => void }) {
  const [results, setResults] = useState<CryptoAssetOption[]>([])
  const [open, setOpen] = useState(false)
  const [activeIndex, setActiveIndex] = useState(0)
  const wrapRef = useRef<HTMLDivElement>(null)
  const seqRef = useRef(0)

  useEffect(() => {
    const seq = ++seqRef.current
    const timer = setTimeout(() => {
      api
        .searchCryptoAssets(value.trim())
        .then((items) => {
          if (seq === seqRef.current) setResults(items.slice(0, 8))
        })
        .catch(() => {
          if (seq === seqRef.current) setResults([])
        })
    }, 150)
    return () => clearTimeout(timer)
  }, [value])

  useEffect(() => {
    const onDocDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', onDocDown)
    return () => document.removeEventListener('mousedown', onDocDown)
  }, [])

  const pick = (r: CryptoAssetOption) => {
    onChange(r.symbol)
    setOpen(false)
  }

  return (
    <div className="symbol-input" ref={wrapRef}>
      <input
        value={value}
        placeholder="如 BTC"
        aria-label="币种"
        autoComplete="off"
        onChange={(e) => {
          onChange(e.target.value.toUpperCase())
          setOpen(true)
          setActiveIndex(0)
        }}
        onFocus={() => setOpen(true)}
        onKeyDown={(e) => {
          if (!open || results.length === 0) return
          if (e.key === 'ArrowDown') {
            e.preventDefault()
            setActiveIndex((i) => (i + 1) % results.length)
          } else if (e.key === 'ArrowUp') {
            e.preventDefault()
            setActiveIndex((i) => (i - 1 + results.length) % results.length)
          } else if (e.key === 'Enter' && results[activeIndex]) {
            e.preventDefault()
            pick(results[activeIndex])
          } else if (e.key === 'Escape') {
            setOpen(false)
          }
        }}
      />
      {open && results.length > 0 && (
        <div className="symbol-input__list">
          {results.map((r, i) => (
            <div
              key={r.symbol}
              className={`symbol-input__item${i === activeIndex ? ' symbol-input__item--active' : ''}`}
              onMouseEnter={() => setActiveIndex(i)}
              onMouseDown={(e) => {
                e.preventDefault()
                pick(r)
              }}
            >
              <span className="symbol-input__ticker">{r.symbol}</span>
              <span className="symbol-input__meta">{r.name}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
