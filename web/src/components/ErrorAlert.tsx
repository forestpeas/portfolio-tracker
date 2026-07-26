import { IconAlertCircle, IconX } from './icons'

interface Props {
  message: string | null
  onDismiss?: () => void
}

export function ErrorAlert({ message, onDismiss }: Props) {
  if (!message) return null
  return (
    <div className="alert alert--error" role="alert">
      <IconAlertCircle size={15} className="alert__icon" />
      <div className="alert__text">{message}</div>
      {onDismiss && (
        <button
          className="btn btn--ghost btn--sm alert__close"
          onClick={onDismiss}
          aria-label="关闭提示"
        >
          <IconX size={14} />
        </button>
      )}
    </div>
  )
}
