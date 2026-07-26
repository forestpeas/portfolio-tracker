interface Props {
  message: string | null
  onDismiss?: () => void
}

export function ErrorAlert({ message, onDismiss }: Props) {
  if (!message) return null
  return (
    <div className="alert alert--error">
      {message}
      {onDismiss && (
        <button className="btn btn--ghost btn--sm" style={{ float: 'right' }} onClick={onDismiss}>
          ✕
        </button>
      )}
    </div>
  )
}
