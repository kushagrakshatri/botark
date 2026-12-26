import { getBridge } from '@/lib/bridge'
import type { RoomBoard } from './model'
import { roomArtifactStore } from './roomArtifactRuntime'

const OPEN_WORK_TIMEOUT_MS = 1_500

/**
 * Reads open work from BotArk's dispatch connector for the final gate: approval cards waiting on the
 * user, locks held, and approved actions not yet carried out. Returns nothing when the connector is
 * unavailable or slow (the board-only gate still applies).
 */
export async function fetchOpenDispatchWork(): Promise<{ waitingOnUser: string[]; inFlight: string[] }> {
  const empty = { waitingOnUser: [], inFlight: [] }
  const bridge = getBridge()?.dispatchMcp
  if (!bridge) return empty
  try {
    const view = await Promise.race([
      bridge.request({ op: 'listOpenWork' }),
      new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), OPEN_WORK_TIMEOUT_MS))
    ])
    if (!view) return empty
    const now = Date.now()
    const waitingOnUser = (view.decisions ?? [])
      .filter((d) => d.status === 'pending' && d.expiresAtMs > now)
      .map((d) => d.summary || `${d.tokenLabel}: ${d.tool}`)
    const inFlight = [
      ...(view.openWork?.approvedActions ?? []).filter((a) => a.expiresAtMs > now).map((a) => `Approved, not yet done: ${a.action}`),
      ...(view.openWork?.leases ?? []).filter((l) => l.expiresAtMs > now).map((l) => `${l.holder} holds the lock on ${l.key}${l.reason ? ` (${l.reason})` : ''}`)
    ]
    return { waitingOnUser, inFlight }
  } catch {
    return empty
  }
}

/** True when this task already has a PR/commit artifact or a board link from an earlier turn. */
export function hasRecordedTaskEvidence(roomId: string, board: RoomBoard): boolean {
  if (board.items.some((i) => i.taskId === board.taskId && i.artifactUrl)) return true
  try {
    return roomArtifactStore()
      .listByTask(roomId, board.taskId)
      .some((a) => (a.kind === 'pr' || a.kind === 'git_ref' || a.kind === 'test_result') && Boolean(a.uri || a.proof))
  } catch {
    return false
  }
}
