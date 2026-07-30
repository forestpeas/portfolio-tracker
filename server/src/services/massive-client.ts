const DEFAULT_RETRY_AFTER_MS = 60_000
const MAX_CONCURRENCY = 4
const RECOVERY_SUCCESSES = 8

interface Waiter {
  resolve: () => void
}

export class MassiveRateLimitError extends Error {}

function parseRetryAfter(value: string | null, now: number): number | null {
  if (value === null) return null
  const seconds = Number(value)
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000
  const date = Date.parse(value)
  return Number.isFinite(date) ? Math.max(0, date - now) : null
}

export function massiveRetryAfterMs(headers: Headers, now = Date.now()): number {
  return parseRetryAfter(headers.get('retry-after'), now) ?? DEFAULT_RETRY_AFTER_MS
}

class AdaptiveMassiveGate {
  private active = 0
  private concurrency = MAX_CONCURRENCY
  private cooldownUntil = 0
  private nextStartAt = 0
  private spacingMs = 0
  private successesSinceLimit = 0
  private timer: ReturnType<typeof setTimeout> | null = null
  private readonly waiters: Waiter[] = []

  async run(request: () => Promise<Response>): Promise<Response> {
    await this.acquire()
    try {
      const response = await request()
      this.observe(response)
      return response
    } finally {
      this.active -= 1
      this.pump()
    }
  }

  private acquire(): Promise<void> {
    return new Promise((resolve) => {
      this.waiters.push({ resolve })
      this.pump()
    })
  }

  private pump(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer)
      this.timer = null
    }
    const now = Date.now()
    const readyAt = Math.max(this.cooldownUntil, this.nextStartAt)
    if (this.waiters.length > 0 && now < readyAt) {
      this.timer = setTimeout(() => {
        this.timer = null
        this.pump()
      }, readyAt - now)
      return
    }
    while (this.waiters.length > 0 && this.active < this.concurrency) {
      const current = Date.now()
      const currentReadyAt = Math.max(this.cooldownUntil, this.nextStartAt)
      if (current < currentReadyAt) {
        this.timer = setTimeout(() => {
          this.timer = null
          this.pump()
        }, currentReadyAt - current)
        return
      }
      const waiter = this.waiters.shift()!
      this.active += 1
      this.nextStartAt = current + this.spacingMs
      waiter.resolve()
      if (this.spacingMs > 0) break
    }
  }

  private observe(response: Response): void {
    const now = Date.now()
    if (response.status === 429) {
      const retryAfterMs = massiveRetryAfterMs(response.headers, now)
      const alreadyCoolingDown = now < this.cooldownUntil
      this.cooldownUntil = Math.max(this.cooldownUntil, now + retryAfterMs)
      if (!alreadyCoolingDown) {
        const concurrencyBeforeBackoff = this.concurrency
        this.concurrency = Math.max(1, Math.floor(this.concurrency / 2))
        this.spacingMs = Math.max(
          this.spacingMs * 2,
          Math.ceil(retryAfterMs / concurrencyBeforeBackoff),
        )
        this.successesSinceLimit = 0
      }
      return
    }

    if (this.spacingMs === 0 && this.concurrency === MAX_CONCURRENCY) return
    this.successesSinceLimit += 1
    if (this.successesSinceLimit < RECOVERY_SUCCESSES) return

    this.successesSinceLimit = 0
    this.spacingMs = this.spacingMs <= 1000 ? 0 : Math.floor(this.spacingMs * 0.75)
    this.concurrency = Math.min(MAX_CONCURRENCY, this.concurrency + 1)
  }
}

let massiveGate = new AdaptiveMassiveGate()

/** 仅供测试隔离进程内的自适应状态。 */
export function resetMassiveClientForTests(): void {
  massiveGate = new AdaptiveMassiveGate()
}

/**
 * Massive 正常时不主动限速；收到 429 后，所有 Massive 端点共享服务端给出的
 * 冷却时间并暂时降低吞吐，连续成功后再逐步恢复。
 */
export async function massiveFetch(
  request: () => Promise<Response>,
): Promise<Response> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const response = await massiveGate.run(request)
    if (response.status !== 429) return response
    await response.body?.cancel().catch(() => {})
  }
  throw new MassiveRateLimitError('Massive 请求持续受限，已按服务端要求退避')
}
