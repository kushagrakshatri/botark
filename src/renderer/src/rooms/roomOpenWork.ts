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
 * user, locks held, and approved actions not yet carried out. An item belongs when it carries this
 * room/task scope, or carries no scope but was made by a member of this room. Items scoped to another
 * room or task are ignored. A connector that errors or times out reports `available: false`; a build
 * with no connector at all has nothing open.
 */
export async function fetchOpenDispatchWork(scope: { roomId: string; taskId: string; memberNames: readonly string[] }): Promise<OpenDispatchWork> {
  const bridge = getBridge()?.dispatchMcp
  if (!bridge) return { available: true, waitingOnUser: [], inFlight: [] }
  const ours = roomWorkScope(scope.roomId, scope.taskId)
  const members = new Set(scope.memberNames.map((n) => n.trim().toLowerCase()))
  const belongs = (item: { scope?: string; holder?: string }) =>
    item.scope ? item.scope === ours : Boolean(item.holder && members.has(item.holder.trim().toLowerCase()))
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

const PR_REF_RE = /(?:\bPR\s*#?|\/pull\/|(?<![\w/])#)(\d{1,7})\b/gi
const SHA_RE = /\b(?=[0-9a-f]*[a-f])(?=[0-9a-f]*\d)[0-9a-f]{7,40}\b/gi

/**
 * True when this task has evidence recorded before the final (a PR/commit/test artifact in the store
 * or a board item link) that covers the final's claim: every PR number and commit SHA the final names
 * must match a recorded link; a claim naming none needs at least one recorded link for this task.
 * Text inside the final itself is never counted as evidence.
 */
export function hasRecordedTaskEvidence(roomId: string, board: RoomBoard, finalText = ''): boolean {
  const uris: string[] = board.items.filter((i) => i.taskId === board.taskId && i.artifactUrl).map((i) => i.artifactUrl!)
  try {
    for (const a of roomArtifactStore().listByTask(roomId, board.taskId)) {
      if ((a.kind === 'pr' || a.kind === 'git_ref' || a.kind === 'test_result') && a.uri) uris.push(a.uri)
    }
  } catch {
    /* store unavailable: board links only */
  }
  if (!uris.length) return false
  const prs = [...finalText.matchAll(PR_REF_RE)].map((m) => m[1]!)
  const shas = [...finalText.matchAll(SHA_RE)].map((m) => m[0]!.toLowerCase())
  const prOk = prs.every((n) => uris.some((u) => new RegExp(`/pull/${n}(?:\\b|/|$)`).test(u)))
  const shaOk = shas.every((sha) => uris.some((u) => {
    const m = /\/(?:commit|tree)\/([0-9a-f]{7,40})/i.exec(u)
    return Boolean(m && (m[1]!.toLowerCase().startsWith(sha) || sha.startsWith(m[1]!.toLowerCase())))
  }))
  return prOk && shaOk
}
