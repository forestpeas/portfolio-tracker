import type { ReactNode } from 'react'
import { IconInbox } from './icons'

interface Props {
  children: ReactNode
  /** 紧凑模式用于侧边卡片这类小容器 */
  compact?: boolean
  icon?: boolean
}

/** 表格/卡片的空状态。带一个淡图标，避免大片留白只有一行小字。 */
export function EmptyState({ children, compact, icon = true }: Props) {
  return (
    <div className={`empty${compact ? ' empty--compact' : ''}`}>
      {icon && !compact && <IconInbox size={30} className="empty__icon" strokeWidth={1.4} />}
      <div>{children}</div>
    </div>
  )
}
