/**
 * 确认弹窗，替代浏览器原生 confirm()。
 *
 * 原生对话框的样式完全由浏览器决定，跟应用主题对不上，而且会显示页面网址，
 * 在自己的界面里弹出来很出戏。这里统一走 Modal，顺带支持异步确认（保存中禁用按钮）。
 *
 * 用法：
 *   const { confirm, dialog } = useConfirm()
 *   confirm({ title: '删除交易', message: '…', danger: true, onConfirm: () => api.delete(id) })
 *   return <>{dialog}</>
 */
import { useCallback, useState, type ReactNode } from 'react'
import { Modal } from './Modal'

export interface ConfirmOptions {
  title: string
  message: ReactNode
  /** 确认按钮文案，默认「确定」 */
  confirmLabel?: string
  /** 红色确认按钮，用于删除这类不可逆操作 */
  danger?: boolean
  onConfirm: () => void | Promise<void>
}

export function useConfirm(): { confirm: (opts: ConfirmOptions) => void; dialog: ReactNode } {
  const [opts, setOpts] = useState<ConfirmOptions | null>(null)
  const [busy, setBusy] = useState(false)

  const confirm = useCallback((next: ConfirmOptions) => setOpts(next), [])

  const close = useCallback(() => {
    // 执行中不允许关闭，避免请求还没回来就把状态清掉
    if (!busy) setOpts(null)
  }, [busy])

  const run = useCallback(async () => {
    if (!opts) return
    setBusy(true)
    try {
      await opts.onConfirm()
      setOpts(null)
    } finally {
      // 失败时留在弹窗上，由调用方把错误显示到页面的 ErrorAlert
      setBusy(false)
    }
  }, [opts])

  const dialog = opts ? (
    <Modal
      title={opts.title}
      size="sm"
      onClose={close}
      footer={
        <>
          <button className="btn" onClick={close} disabled={busy}>
            取消
          </button>
          <button
            className={`btn ${opts.danger ? 'btn--danger-solid' : 'btn--primary'}`}
            onClick={run}
            disabled={busy}
            autoFocus
          >
            {busy ? '处理中…' : (opts.confirmLabel ?? '确定')}
          </button>
        </>
      }
    >
      <p className="confirm__message">{opts.message}</p>
    </Modal>
  ) : null

  return { confirm, dialog }
}
