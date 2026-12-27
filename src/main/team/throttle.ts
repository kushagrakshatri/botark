/**
 * Per-key leading + trailing throttle for room state updates.
 * Guarantees at most one emission per `intervalMs` per key while always flushing
 * the most recent payload on the trailing edge.
 */
export class KeyedThrottler<T> {
  private readonly intervalMs: number
  private readonly emit: (key: string, value: T) => void
  private readonly lastEmittedAt = new Map<string, number>()
  private readonly pending = new Map<string, T>()
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>()

  constructor(intervalMs: number, emit: (key: string, value: T) => void) {
    this.intervalMs = Math.max(0, intervalMs)
    this.emit = emit
  }

  push(key: string, value: T, opts?: { immediate?: boolean }): void {
    if (this.intervalMs === 0 || opts?.immediate) {
      this.clearKey(key)
      this.lastEmittedAt.set(key, Date.now())
      this.emit(key, value)
      return
    }
    const now = Date.now()
    const last = this.lastEmittedAt.get(key) ?? 0
    const elapsed = now - last
    if (elapsed >= this.intervalMs && !this.timers.has(key)) {
      this.lastEmittedAt.set(key, now)
      this.emit(key, value)
      return
    }
    this.pending.set(key, value)
    if (!this.timers.has(key)) {
      const waitMs = Math.max(1, this.intervalMs - elapsed)
      const timer = setTimeout(() => {
        this.timers.delete(key)
        const next = this.pending.get(key)
        this.pending.delete(key)
        if (next !== undefined) {
          this.lastEmittedAt.set(key, Date.now())
          this.emit(key, next)
        }
      }, waitMs)
      timer.unref?.()
      this.timers.set(key, timer)
    }
  }

  clearKey(key: string): void {
    const timer = this.timers.get(key)
    if (timer) {
      clearTimeout(timer)
      this.timers.delete(key)
    }
    this.pending.delete(key)
  }

  dispose(): void {
    for (const timer of this.timers.values()) clearTimeout(timer)
    this.timers.clear()
    this.pending.clear()
    this.lastEmittedAt.clear()
  }
}
