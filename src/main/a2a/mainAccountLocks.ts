/**
 * One active turn per (platform, account) across Team executors and 1:1 sends, owned by the main
 * process so a renderer reload cannot lose it. A second acquire on a held account is refused.
 */
export type AccountLockHolder =
  | { kind: 'team_task'; taskId: string; roomId: string; botId: string }
  | { kind: 'direct_send'; conversationId: string }

export interface AccountLockToken {
  readonly key: string
  readonly holder: AccountLockHolder
  readonly acquiredAt: number
}

export class MainAccountLockRegistry {
  private readonly held = new Map<string, AccountLockToken>()

  constructor(private readonly now: () => number = Date.now) {}

  static key(platform: string, accountId: string): string {
    return `${platform}\u0000${accountId}`
  }

  tryAcquire(platform: string, accountId: string, holder: AccountLockHolder): AccountLockToken | undefined {
    const key = MainAccountLockRegistry.key(platform, accountId)
    if (this.held.has(key)) return undefined
    const token: AccountLockToken = { key, holder, acquiredAt: this.now() }
    this.held.set(key, token)
    return token
  }

  /** Releases only if this token still owns the lock (stale tokens are ignored). */
  release(token: AccountLockToken): boolean {
    if (this.held.get(token.key) !== token) return false
    this.held.delete(token.key)
    return true
  }

  isLocked(platform: string, accountId: string): boolean {
    return this.held.has(MainAccountLockRegistry.key(platform, accountId))
  }

  holderOf(platform: string, accountId: string): AccountLockHolder | undefined {
    return this.held.get(MainAccountLockRegistry.key(platform, accountId))?.holder
  }

  /** Releases every lock held by a team task (used when the engine fences it). */
  releaseTask(taskId: string): number {
    let n = 0
    for (const [key, token] of this.held) {
      if (token.holder.kind === 'team_task' && token.holder.taskId === taskId) {
        this.held.delete(key)
        n++
      }
    }
    return n
  }
}
