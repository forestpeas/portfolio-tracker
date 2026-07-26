/**
 * 主题：夜间 / 白天，跟随系统或用户显式选择。
 *
 * 用户没手动选过时跟随系统，并持续响应系统切换；一旦手动选过就固定下来，
 * 存在 localStorage 里。首屏的初始值由 index.html 的内联脚本设置，避免闪烁，
 * 那段脚本和这里共用 STORAGE_KEY，改动要同步。
 */

export type Theme = 'dark' | 'light'

export const STORAGE_KEY = 'portfolio-theme'

const DARK_QUERY = '(prefers-color-scheme: dark)'

/** 读用户显式选择；没有或值非法则返回 null，表示跟随系统 */
export function readStoredTheme(): Theme | null {
  try {
    const v = localStorage.getItem(STORAGE_KEY)
    return v === 'dark' || v === 'light' ? v : null
  } catch {
    // 隐私模式下 localStorage 可能抛异常，降级为跟随系统
    return null
  }
}

export function systemTheme(): Theme {
  return window.matchMedia(DARK_QUERY).matches ? 'dark' : 'light'
}

export function resolveTheme(): Theme {
  return readStoredTheme() ?? systemTheme()
}

export function applyTheme(theme: Theme): void {
  document.documentElement.dataset.theme = theme
}

/**
 * 带过渡地切换主题：临时挂上 .theme-transition，让颜色淡入淡出而不是硬跳。
 * 过渡结束后必须摘掉，否则平时所有交互（hover、展开）都会被这层过渡拖慢。
 */
export function applyThemeAnimated(theme: Theme): void {
  const root = document.documentElement
  // 用户偏好减少动效时直接切，不加过渡
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
    applyTheme(theme)
    return
  }
  root.classList.add('theme-transition')
  applyTheme(theme)
  window.setTimeout(() => root.classList.remove('theme-transition'), 220)
}

export function storeTheme(theme: Theme): void {
  try {
    localStorage.setItem(STORAGE_KEY, theme)
  } catch {
    // 存不下就只对本次会话生效，不影响使用
  }
}

/** 订阅系统主题变化，返回取消订阅函数 */
export function watchSystemTheme(onChange: (theme: Theme) => void): () => void {
  const mq = window.matchMedia(DARK_QUERY)
  const handler = (e: MediaQueryListEvent) => onChange(e.matches ? 'dark' : 'light')
  mq.addEventListener('change', handler)
  return () => mq.removeEventListener('change', handler)
}
