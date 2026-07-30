import { useCallback, useEffect, useRef, useState } from 'react'
import { api } from '../api/client'
import { errorMessage, useAsyncData } from './useAsyncData'
import type { SnapshotSeries } from '../types'

/** 后台补算时的轮询间隔。补算是秒级的，两秒既不至于让人干等，也不会刷爆接口 */
const POLL_MS = 2000

/**
 * 读取每日净值快照，并在后台补算期间自动等它算完。
 *
 * 接口是「立即返回已有部分 + 后台补算缺口」的形态，所以第一次进页面常常拿到
 * 空序列。这里不把请求挂住，而是拿到 `building` 就转去轮询状态，算完再整体
 * 重取一次——请求本身挂住的话，用户会盯着一个没有任何反馈的空白等好几秒。
 */
export function useSnapshots(range: { from?: string; to?: string } = {}) {
  const { from, to } = range
  const { data, loading, error, reload, setError } = useAsyncData(
    () => api.getSnapshots({ from, to }),
    [from, to],
  )
  const [rebuilding, setRebuilding] = useState(false)
  const reloadRef = useRef(reload)
  reloadRef.current = reload

  const building = data?.coverage.building ?? false

  useEffect(() => {
    if (!building) {
      setRebuilding(false)
      return
    }
    let alive = true
    const timer = setInterval(async () => {
      try {
        const status = await api.getSnapshotStatus()
        // 轮询失败不弹错误条：补算本身还在跑，下一次轮询就会再问一遍，
        // 为一次网络抖动打断整页反而更糟。
        if (alive && !status.building) reloadRef.current()
      } catch {
        /* 忽略，等下一次轮询 */
      }
    }, POLL_MS)
    return () => {
      alive = false
      clearInterval(timer)
    }
  }, [building])

  const rebuild = useCallback(async () => {
    setRebuilding(true)
    try {
      await api.rebuildSnapshots({ from, to })
      reloadRef.current()
    } catch (e) {
      setRebuilding(false)
      setError(errorMessage(e))
    }
  }, [from, to, setError])

  return {
    data: data as SnapshotSeries | null,
    loading,
    error,
    setError,
    reload,
    building,
    /** 用户点了重算、但后端还没报告 building 的这段空窗，按钮要保持禁用 */
    rebuilding: rebuilding || building,
    rebuild,
  }
}
