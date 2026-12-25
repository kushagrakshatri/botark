import type { PeerBotApprovalView, PeerSyncStateView } from '@shared/peerSync'
import { getBridge } from '@/lib/bridge'
import { t, type TFn } from '@/lib/i18n'
import { usePeerSyncState } from '@/services/peerSyncBridge'
import {
  isDecisionExpired,
  type DecisionDecideErrorCode,
  type DecisionDecideOutcome,
  type DecisionItem,
  type DecisionSource
} from './decisionsModel'

export const PEER_SYNC_DECISION_ID_PREFIX = 'peer-sync:'
export const PEER_SYNC_DECISION_SOURCE_NAME = 'Peer Sync'

export function peerSyncDecisionId(approvalId: string): string {
  return `${PEER_SYNC_DECISION_ID_PREFIX}${approvalId}`
}

export function isPeerSyncDecision(item: Pick<DecisionItem, 'id' | 'source'>): boolean {
  return item.source === 'internal' && item.id.startsWith(PEER_SYNC_DECISION_ID_PREFIX)
}

function approvalIdFromDecisionId(id: string): string | undefined {
  if (!id.startsWith(PEER_SYNC_DECISION_ID_PREFIX)) return undefined
  const approvalId = id.slice(PEER_SYNC_DECISION_ID_PREFIX.length)
  return approvalId || undefined
}

/** Resolves the remote peer's display label for an outbound bot reply approval. */
export function resolvePeerApprovalCaller(
  state: Pick<PeerSyncStateView, 'peerId' | 'peers' | 'rooms'>,
  approval: Pick<PeerBotApprovalView, 'roomId'>
): string | undefined {
  const room = state.rooms.find((candidate) => candidate.roomId === approval.roomId)
  const remoteMember = room?.members.find((member) => member.peerId !== state.peerId)
  if (!remoteMember) return undefined
  const peer = state.peers.find((candidate) => candidate.peerId === remoteMember.peerId)
  return remoteMember.label || peer?.label || undefined
}

export function mapPeerBotApprovalToDecision(
  approval: PeerBotApprovalView,
  state: Pick<PeerSyncStateView, 'peerId' | 'peers' | 'rooms'>,
  now = Date.now(),
  firstSeenAt?: number,
  tr: TFn = t
): DecisionItem {
  const room = state.rooms.find((candidate) => candidate.roomId === approval.roomId)
  const roomTitle = room?.title || approval.roomId
  const callerLabel = resolvePeerApprovalCaller(state, approval)
  const title = tr('Send {bot} reply to {room}?', { bot: approval.displayName, room: roomTitle })
  const status = isDecisionExpired({ status: 'pending', expiresAt: approval.expiresAt }, now) ? 'expired' : 'pending'

  return {
    id: peerSyncDecisionId(approval.approvalId),
    source: 'internal',
    sourceName: PEER_SYNC_DECISION_SOURCE_NAME,
    roomId: approval.roomId,
    accountId: '',
    platformId: 'grok',
    approvalId: approval.approvalId,
    ...(callerLabel ? { callerLabel } : {}),
    title,
    detail: approval.body,
    createdAt: firstSeenAt ?? now,
    expiresAt: approval.expiresAt,
    status,
    options: [
      { id: 'approve', label: 'Approve', style: 'primary' },
      { id: 'deny', label: 'Deny', style: 'danger' }
    ],
    optionRoutes: {
      approve: { decision: 'approve' },
      deny: { decision: 'deny' }
    }
  }
}

export function peerSyncDecisionSourceName(item: DecisionItem, tr: TFn = t): string | undefined {
  if (!isPeerSyncDecision(item)) return undefined
  return item.callerLabel ? tr('Peer Sync · {peer}', { peer: item.callerLabel }) : tr('Peer Sync')
}

function classifyPeerSyncError(error: unknown): { code: DecisionDecideErrorCode; message: string } {
  const message = error instanceof Error ? error.message : String(error)
  const code: DecisionDecideErrorCode = /not found|unknown|no longer|missing/i.test(message)
    ? 'unknown_decision'
    : /expired/i.test(message)
      ? 'decision_expired'
      : /already|used|denied|spent/i.test(message)
        ? 'already_resolved'
        : /not running|disabled|unavailable|keychain/i.test(message)
          ? 'unavailable'
          : 'failed'
  return { code, message }
}

export function createPeerSyncDecisionSource(): DecisionSource {
  // `PeerBotApprovalView` has no creation timestamp; remember first-seen time so
  // ordering and elapsed labels stay stable across polls, and keep the exact
  // signed fields (nonce/rosterEpoch/certId/body) needed to approve.
  const firstSeenById = new Map<string, number>()
  const approvalsById = new Map<string, PeerBotApprovalView>()

  const readState = async (): Promise<PeerSyncStateView | null> => {
    const bridge = getBridge()?.peerSync
    if (bridge?.getState) {
      try {
        return await bridge.getState()
      } catch {
        /* fall back to the cached renderer store below */
      }
    }
    return usePeerSyncState.getState().state
  }

  return {
    id: 'peer-sync',
    kind: 'internal',
    matches: isPeerSyncDecision,
    async list() {
      const state = await readState()
      if (!state) {
        firstSeenById.clear()
        approvalsById.clear()
        return []
      }
      const now = Date.now()
      const activeIds = new Set<string>()
      const items: DecisionItem[] = []
      for (const approval of state.botApprovals ?? []) {
        if (!approval?.approvalId) continue
        const id = peerSyncDecisionId(approval.approvalId)
        activeIds.add(id)
        let firstSeen = firstSeenById.get(id)
        if (firstSeen === undefined) {
          firstSeen = now
          firstSeenById.set(id, firstSeen)
        }
        approvalsById.set(id, approval)
        items.push(mapPeerBotApprovalToDecision(approval, state, now, firstSeen))
      }
      for (const id of firstSeenById.keys()) {
        if (!activeIds.has(id)) firstSeenById.delete(id)
      }
      for (const id of approvalsById.keys()) {
        if (!activeIds.has(id)) approvalsById.delete(id)
      }
      return items
    },
    async decide(item, optionId): Promise<DecisionDecideOutcome> {
      if (optionId !== 'approve' && optionId !== 'deny') {
        return { ok: false, code: 'invalid_option', message: 'Option is not valid for this Peer Sync approval' }
      }
      const bridge = getBridge()?.peerSync
      if (!bridge) {
        return { ok: false, code: 'unavailable', message: 'Peer Sync is unavailable' }
      }
      const approvalId = item.approvalId ?? approvalIdFromDecisionId(item.id)
      if (!approvalId) {
        return { ok: false, code: 'unknown_decision', message: 'Peer Sync approval ID is missing' }
      }
      try {
        if (optionId === 'deny') {
          await bridge.denyBot(approvalId)
          approvalsById.delete(item.id)
          firstSeenById.delete(item.id)
          return { ok: true, status: 'resolved', optionId }
        }
        let approval = approvalsById.get(item.id)
        if (!approval || approval.approvalId !== approvalId) {
          const state = await readState()
          approval = state?.botApprovals.find((candidate) => candidate.approvalId === approvalId)
        }
        if (!approval) {
          return { ok: false, code: 'unknown_decision', message: 'Peer Sync approval is no longer pending' }
        }
        await bridge.approveBot(
          approval.approvalId,
          approval.nonce,
          approval.roomId,
          approval.rosterEpoch,
          approval.certId,
          approval.body
        )
        approvalsById.delete(item.id)
        firstSeenById.delete(item.id)
        return { ok: true, status: 'resolved', optionId }
      } catch (error) {
        return { ok: false, ...classifyPeerSyncError(error) }
      }
    }
  }
}

export const peerSyncDecisionSource: DecisionSource = createPeerSyncDecisionSource()
