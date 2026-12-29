import type { TeamMemberInfo } from '@shared/teamEngine'

function memberAvailabilityKey(member: Pick<TeamMemberInfo, 'accountId' | 'agentId'>): string {
  return member.agentId ? `${member.accountId}::${member.agentId}` : member.accountId
}

/**
 * Members the renderer reports busy or offline (its live availability push), checked against a
 * member's roster snapshot. The roster's `available` is a point-in-time copy taken when the room
 * synced (it counts a member busy elsewhere as unavailable), so once the renderer has pushed live
 * availability that push supersedes it. Live r80 (Dec 28 16:44): a stale available:false snapshot
 * turned a queued dispatch into ask_user "offline or unavailable" after Grok was free again.
 */
export class LiveMemberAvailability {
  private readonly keys = new Set<string>()
  private live = false

  update(rawKeys: readonly unknown[]): boolean {
    const next = new Set<string>()
    for (const key of rawKeys.slice(0, 256)) {
      if (typeof key === 'string' && key.trim()) next.add(key.trim())
    }
    const changed =
      !this.live ||
      next.size !== this.keys.size ||
      [...next].some((key) => !this.keys.has(key))
    this.keys.clear()
    for (const key of next) this.keys.add(key)
    this.live = true
    return changed
  }

  /** The renderer is gone (reload/crash/dispose): no live view until it pushes again. */
  clear(): void {
    this.keys.clear()
    this.live = false
  }

  get liveKeys(): readonly string[] {
    return [...this.keys]
  }

  isUnavailable(member: TeamMemberInfo): boolean {
    if (!this.live && member.available === false) return true
    return (
      this.keys.has(member.botId) ||
      this.keys.has(member.accountId) ||
      this.keys.has(memberAvailabilityKey(member))
    )
  }
}
