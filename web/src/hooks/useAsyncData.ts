import { useCallback, useEffect, useRef, useState } from 'react'
import { ApiError } from '../api/client'

/** 把接口错误统一转成可展示的中文文案 */
export function errorMessage(err: unknown): string {
  if (err instanceof ApiError) return err.message
  if (err instanceof Error) return err.message
  return '发生未知错误'
}

/**
 * 拉取数据的通用 hook：管理 loading / error / data，并提供 reload。
 * 组件卸载后不再 setState，避免开发模式下的重复渲染警告。
 */
export function useAsyncData<T>(
  loader: () => Promise<T>,
  deps: readonly unknown[] = [],
): {
  data: T | null
  loading: boolean
  error: string | null
  reload: () => void
  setError: (msg: string | null) => void
} {
  const [data, setData] = useState<T | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const aliveRef = useRef(true)
  const loaderRef = useRef(loader)
  loaderRef.current = loader

  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
    }
  }, [])

  const run = useCallback(() => {
    setLoading(true)
    loaderRef
      .current()
      .then((d) => {
        if (aliveRef.current) {
          setData(d)
          setError(null)
        }
      })
      .catch((e) => {
        if (aliveRef.current) setError(errorMessage(e))
      })
      .finally(() => {
        if (aliveRef.current) setLoading(false)
      })
  }, [])

  useEffect(() => {
    run()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps)

  return { data, loading, error, reload: run, setError }
}
