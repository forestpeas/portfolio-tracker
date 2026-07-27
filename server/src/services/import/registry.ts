/**
 * 适配器注册表。加一家券商 = 写一个适配器文件 + 在这里加一个数组元素。
 */
import type { ImportAdapter } from './types.js'
import { schwabAdapter } from './schwab.js'

export const ADAPTERS: readonly ImportAdapter[] = [schwabAdapter]

/** 按 detect() 认出这份文件属于哪家券商，认不出返回 null */
export function detectAdapter(content: string): ImportAdapter | null {
  return ADAPTERS.find((a) => a.detect(content)) ?? null
}

export function getAdapter(id: string): ImportAdapter | null {
  return ADAPTERS.find((a) => a.id === id) ?? null
}
