import type { DispatchApprovalResolution } from '../mcp/dispatchApprovals'
import { parseLeaseRoomScope, type ResourceLease } from '../mcp/resourceLeases'
import type { TeamEngine } from './engine'

export interface TeamEngineMcpLeaseHooks {
  onLeaseAcquired(lease: ResourceLease): void
  onLeaseReleased(lease: ResourceLease): void
  onActionApprovalRequested(info: {
    lease: ResourceLease
    action: string
    callerLabel: string
    callerId: string
    approvalId: string
  }): void
  onActionApprovalSettled(info: {
    lease: ResourceLease
    approvalId: string
    resolution: DispatchApprovalResolution
  }): void
}

function findTeamRoomForLease(
  engine: TeamEngine,
  lease: ResourceLease
): { roomId: string; ownerBotId: string; ownerName: string } | null {
  const parsed = parseLeaseRoomScope(lease.scope)
  if (!parsed) return null
  const state =
    engine.getState(parsed.roomId) ??
    engine.listStates().find((s) => s.roomId.toLowerCase() === parsed.roomId)
  if (!state) return null
  const labelLower = lease.holder.label.trim().toLowerCase()
  const matchedMember = state.members.find(
    (m) =>
      m.botId === lease.holder.id ||
      m.botId.toLowerCase() === labelLower ||
      m.name.toLowerCase() === labelLower
  )
  return {
    roomId: state.roomId,
    ownerBotId: matchedMember?.botId ?? lease.holder.id,
    ownerName: matchedMember?.name ?? lease.holder.label
  }
}

/**
 * Bridges MCP `claim_resource`, `release_resource`, and `request_action_approval`
 * into the main-process TeamEngine so bots can acquire structural leases and request
 * user approvals through the team room board.
 */
export function createTeamEngineMcpLeaseHooks(deps: {
  getEngine: () => TeamEngine | null
  onTeamApprovalDecided?: (approvalId: string, approved: boolean) => void
}): TeamEngineMcpLeaseHooks {
  let boundEngine: TeamEngine | null = null
  let unsubApproval: (() => void) | undefined

  const ensureApprovalSubscription = (engine: TeamEngine) => {
    if (boundEngine === engine && unsubApproval) return
    unsubApproval?.()
    boundEngine = engine
    unsubApproval = engine.onApprovalResolved(({ approvalId, approved }) => {
      deps.onTeamApprovalDecided?.(approvalId, approved)
    })
  }

  return {
    onLeaseAcquired(lease) {
      const engine = deps.getEngine()
      if (!engine) return
      const target = findTeamRoomForLease(engine, lease)
      if (!target) return
      void engine
        .acquireLease(target.roomId, {
          key: lease.key,
          label: `${lease.kind}: ${lease.target}`,
          ownerBotId: target.ownerBotId,
          ownerName: target.ownerName,
          ttlMs: Math.max(1_000, lease.expiresAt - lease.acquiredAt)
        })
        .catch(() => undefined)
    },
    onLeaseReleased(lease) {
      const engine = deps.getEngine()
      if (!engine) return
      const target = findTeamRoomForLease(engine, lease)
      if (!target) return
      void engine
        .releaseLease(target.roomId, {
          key: lease.key,
          ownerBotId: target.ownerBotId,
          reason: 'Released via MCP release_resource'
        })
        .catch(() => undefined)
    },
    onActionApprovalRequested({ lease, action, approvalId }) {
      const engine = deps.getEngine()
      if (!engine) return
      const target = findTeamRoomForLease(engine, lease)
      if (!target) return
      ensureApprovalSubscription(engine)
      void engine
        .requestApproval(target.roomId, {
          approvalId,
          ownerBotId: target.ownerBotId,
          ownerName: target.ownerName,
          summary: `${action} (${lease.key})`,
          actionLabel: 'Approve'
        })
        .catch(() => undefined)
    },
    onActionApprovalSettled({ lease, approvalId, resolution }) {
      const engine = deps.getEngine()
      if (!engine) return
      const target = findTeamRoomForLease(engine, lease)
      if (!target) return
      const state = engine.getState(target.roomId)
      if (!state?.pendingApproval || state.pendingApproval.id !== approvalId) return
      if (resolution === 'approved') {
        void engine
          .handleIntent({
            type: 'approve',
            roomId: target.roomId,
            approvalId,
            note: 'Approved via Decision Inbox'
          })
          .catch(() => undefined)
      } else {
        void engine
          .handleIntent({
            type: 'deny',
            roomId: target.roomId,
            approvalId,
            note: resolution === 'timeout' ? 'Approval timed out' : 'Denied via Decision Inbox'
          })
          .catch(() => undefined)
      }
    }
  }
}
