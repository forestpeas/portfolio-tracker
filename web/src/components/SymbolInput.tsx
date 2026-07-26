import { useEffect, useRef, useState } from 'react'
import { api } from '../api/client'
import type { SymbolSearchResult } from '../types'

interface Props {
  value: string
  onChange: (symbol: string) => void
  /** 选中联想项时回传名称，便于表单展示 */
  onPick?: (result: SymbolSearchResult) => void
  placeholder?: string
  autoFocus?: boolean
  /** 供外层 label 的 htmlFor 关联 */
  id?: string
}

/** 带联想的股票代码输入框。搜索走后端缓存的美股清单，输入即出结果。 */
export function SymbolInput({ value, onChange, onPick, placeholder, autoFocus, id }: Props) {
  const [results, setResults] = useState<SymbolSearchResult[]>([])
  const [open, setOpen] = useState(false)
  const [activeIndex, setActiveIndex] = useState(0)
  const wrapRef = useRef<HTMLDivElement>(null)
  // 只接受最后一次请求的结果，避免快速输入时旧响应覆盖新响应
  const seqRef = useRef(0)

  useEffect(() => {
    const q = value.trim()
    if (q.length < 1) {
      setResults([])
      return
    }
    const seq = ++seqRef.current
    const timer = setTimeout(() => {
      api
        .searchSymbols(q)
        .then((items) => {
          if (seq === seqRef.current) setResults(items)
        })
        .catch(() => {
          if (seq === seqRef.current) setResults([])
        })
    }, 200)
    return () => clearTimeout(timer)
  }, [value])

  // 点击外部关闭下拉
  useEffect(() => {
    const onDocDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', onDocDown)
    return () => document.removeEventListener('mousedown', onDocDown)
  }, [])

  const pick = (r: SymbolSearchResult) => {
    onChange(r.symbol)
    onPick?.(r)
    setOpen(false)
  }

  const onKeyDown = (e: React.KeyboardEvent) => {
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
  }

  return (
    <div className="symbol-input" ref={wrapRef}>
      <input
        id={id}
        value={value}
        autoFocus={autoFocus}
        placeholder={placeholder ?? '如 AAPL'}
        onChange={(e) => {
          onChange(e.target.value.toUpperCase())
          setOpen(true)
          setActiveIndex(0)
        }}
        onFocus={() => setOpen(true)}
        onKeyDown={onKeyDown}
        autoComplete="off"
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
