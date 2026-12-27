import { getBridge } from '@/lib/bridge'
import type { RoomBoard } from './model'
import { roomArtifactStore } from './roomArtifactRuntime'
import { roomWorkScope } from './roomWorkScope'

export { roomWorkScope }

const OPEN_WORK_TIMEOUT_MS = 1_500


export interface OpenDispatchWork {
  /** False when the connector exists but could not be read (error or timeout). */
  available: boolean
  waitingOnUser: string[]
  inFlight: string[]
}

/**
 * Open work in BotArk's dispatch connector that belongs to this goal: approval cards waiting on the
 * user, locks held, and approved actions not yet carried out. An item belongs only when it carries this
 * room/task scope; unscoped items (legacy locks, non-room approval cards) and items scoped to another
 * room or task never count here, so an agent's work in one room can't open or close another room's goal.
 * Fails closed: a missing bridge, an error, a timeout, or a reply without open-work data all report
 * `available: false`, which holds a final as a checkpoint.
 */
export async function fetchOpenDispatchWork(scope: { roomId: string; taskId: string; memberNames: readonly string[] }): Promise<OpenDispatchWork> {
  const bridge = getBridge()?.dispatchMcp
  if (!bridge) return { available: false, waitingOnUser: [], inFlight: [] }
  const ours = roomWorkScope(scope.roomId, scope.taskId)
  const belongs = (item: { scope?: string }) => Boolean(item.scope) && item.scope!.trim().toLowerCase() === ours
  try {
    let timer: ReturnType<typeof setTimeout> | undefined
    const view = await Promise.race([
      bridge.request({ op: 'listOpenWork' }),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), OPEN_WORK_TIMEOUT_MS)
      })
    ]).finally(() => clearTimeout(timer))
    if (!view?.openWork) return { available: false, waitingOnUser: [], inFlight: [] }
    const now = Date.now()
    const live = <T extends { expiresAtMs: number }>(xs: readonly T[]) => xs.filter((x) => x.expiresAtMs > now)
    const waitingOnUser = live(view.openWork.pendingApprovals).filter(belongs).map((d) => d.summary)
    const inFlight = [
      ...live(view.openWork.approvedActions).filter(belongs).map((a) => `Approved, not yet done: ${a.action}`),
      ...live(view.openWork.leases).filter(belongs).map((l) => `${l.holder} holds the lock on ${l.key}${l.reason ? ` (${l.reason})` : ''}`)
    ]
    return { available: true, waitingOnUser, inFlight }
  } catch {
    return { available: false, waitingOnUser: [], inFlight: [] }
  }
}

/** Match exact IDs and URIs previously saved to this room and task. Prose and links in
 * the final itself are never evidence; this matches references, not external truth. */
export function hasRecordedTaskEvidence(roomId: string, board: RoomBoard, refs: readonly string[]): boolean {
  if (!refs.length) return false
  const available = new Set(board.items.filter(i => i.taskId === board.taskId && i.status === 'done' && i.artifactUrl).map(i => i.artifactUrl!))
  try {
    for (const a of roomArtifactStore().listByTask(roomId, board.taskId)) {
      if (a.kind === 'summary') continue
      available.add(a.id)
      if (a.uri) available.add(a.uri)
    }
  } catch { /* board references only */ }
  return refs.every(ref => available.has(ref))
}
