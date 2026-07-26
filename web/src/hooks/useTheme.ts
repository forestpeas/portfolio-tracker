import { useCallback, useEffect, useRef, useState } from 'react'
import {
  applyTheme,
  applyThemeAnimated,
  readStoredTheme,
  resolveTheme,
  storeTheme,
  watchSystemTheme,
  type Theme,
} from '../theme'

/**
 * 当前主题与切换方法。
 * 没有手动选过时跟随系统，手动切换一次后固定，刷新后保持。
 */
export function useTheme(): { theme: Theme; toggle: () => void } {
  const [theme, setTheme] = useState<Theme>(resolveTheme)
  // 首屏由 index.html 的内联脚本定好，这次不需要过渡；之后的切换才淡入淡出
  const mounted = useRef(false)

  useEffect(() => {
    if (mounted.current) applyThemeAnimated(theme)
    else {
      applyTheme(theme)
      mounted.current = true
    }
  }, [theme])

  // 跟随系统的状态下才响应系统切换；用户手动选过就不再打扰
  useEffect(
    () =>
      watchSystemTheme((next) => {
        if (readStoredTheme() === null) setTheme(next)
      }),
    [],
  )

  const toggle = useCallback(() => {
    setTheme((prev) => {
      const next = prev === 'dark' ? 'light' : 'dark'
      storeTheme(next)
      return next
    })
  }, [])

  return { theme, toggle }
}
