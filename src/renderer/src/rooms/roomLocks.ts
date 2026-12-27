import type { RoomMember } from './model'

/**
 * Shared in-process lock set for active room turns (both regular rooms and Team v3 turns)
 * so the same `(accountId, agentId)` cannot be double-dispatched concurrently.
 */
export const activeRoomAccounts = new Set<string>()

export function roomTurnLockKey(member: Pick<RoomMember, 'accountId' | 'agentId'>): string {
  return member.agentId ? `${member.accountId}::${member.agentId}` : member.accountId
}
