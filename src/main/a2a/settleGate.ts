import { systemClock, type A2aClock } from './clock'

/**
 * Structural quiet-window gate. `arm()` starts (or restarts) the window; any `touch()` while armed
 * restarts it, because structural progress means the turn is not over. When the window elapses
 * with no touch, `onSettle` fires exactly once per arming. It never inspects message text.
 */
export class StructuredSettleGate {
  private handle: unknown
  private armedAt: number | undefined
  private generation = 0

  constructor(
    private readonly windowMs: number,
    private readonly onSettle: (quietForMs: number) => void,
    private readonly clock: A2aClock = systemClock
  ) {
    this.currentWindowMs = windowMs
  }

  get isArmed(): boolean {
    return this.armedAt !== undefined
  }

  /** Window of the current arming, or undefined when not armed. */
  get armedWindowMs(): number | undefined {
    return this.armedAt === undefined ? undefined : this.currentWindowMs
  }

  private currentWindowMs: number

  /** Start (or restart) the window. `windowMs` overrides the default for this arming. */
  arm(windowMs?: number): void {
    this.cancel()
    const gen = ++this.generation
    this.currentWindowMs = windowMs ?? this.windowMs
    this.armedAt = this.clock.now()
    this.handle = this.clock.setTimeout(() => {
      if (gen !== this.generation || this.armedAt === undefined) return
      const quiet = this.clock.now() - this.armedAt
      this.armedAt = undefined
      this.handle = undefined
      this.onSettle(quiet)
    }, this.currentWindowMs)
  }

  /** Structural progress: restart the window only if it is currently armed. */
  touch(): void {
    if (this.armedAt !== undefined) this.arm(this.currentWindowMs)
  }

  cancel(): void {
    this.generation++
    if (this.handle !== undefined) this.clock.clearTimeout(this.handle)
    this.handle = undefined
    this.armedAt = undefined
  }
}
