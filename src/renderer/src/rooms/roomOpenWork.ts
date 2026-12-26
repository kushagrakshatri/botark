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

const PR_REF_RE = /(?:\bPR\s*#?|\/pull\/|(?<![\w/])#)(\d{1,7})\b/gi
const TEST_CLAIM_RE = /\b(?:tests? (?:pass|passed|passing|green)|\d[\d,]*\s+tests?\b|suite (?:pass|passed|passing|green))/i
const MERGE_CLAIM_RE = /\bmerged\b/i
const COMMIT_CLAIM_RE = /\b(?:pushed|committed)\b/i
const SHA_RE = /\b(?=[0-9a-f]*[a-f])(?=[0-9a-f]*\d)[0-9a-f]{7,40}\b/gi

/**
 * True when this task has evidence recorded before the final (a PR/commit/test artifact in the store
 * or a board item link) that covers the final's claim: every PR number and commit SHA the final names
 * must match a recorded link; a claim naming none needs at least one recorded link for this task.
 * Text inside the final itself is never counted as evidence.
 */
export function hasRecordedTaskEvidence(roomId: string, board: RoomBoard, finalText = ''): boolean {
  type Ev = { uri: string; kind: 'pr' | 'git_ref' | 'test_result' | 'link' }
  const linkKind = (u: string): Ev['kind'] =>
    /\/(?:actions\/runs|runs)\/\d+|\/commit\/[0-9a-f]{7,40}\/checks/i.test(u) ? 'test_result' : /\/pull\/\d+/.test(u) ? 'pr' : /\/(?:commit|tree)\/[0-9a-f]{7,40}/i.test(u) ? 'git_ref' : 'link'
  const evidence: Ev[] = board.items
    .filter((i) => i.taskId === board.taskId && i.artifactUrl)
    .map((i) => ({ uri: i.artifactUrl!, kind: linkKind(i.artifactUrl!) }))
  try {
    for (const a of roomArtifactStore().listByTask(roomId, board.taskId)) {
      if ((a.kind === 'pr' || a.kind === 'git_ref' || a.kind === 'test_result') && a.uri) evidence.push({ uri: a.uri, kind: a.kind })
    }
  } catch {
    /* store unavailable: board links only */
  }
  if (!evidence.length) return false
  const has = (k: Ev['kind']) => evidence.some((e) => e.kind === k)
  // The claim decides what kind of evidence it needs; any link no longer stands in for every claim.
  if (TEST_CLAIM_RE.test(finalText) && !has('test_result')) return false
  if (MERGE_CLAIM_RE.test(finalText) && !has('pr')) return false
  if (COMMIT_CLAIM_RE.test(finalText) && !has('git_ref') && !has('pr')) return false
  const prs = [...finalText.matchAll(PR_REF_RE)].map((m) => m[1]!)
  const shas = [...finalText.matchAll(SHA_RE)].map((m) => m[0]!.toLowerCase())
  const prOk = prs.every((n) => evidence.some((e) => e.kind === 'pr' && new RegExp(`/pull/${n}(?:\\b|/|$)`).test(e.uri)))
  // A named SHA must be the recorded commit or a prefix of it (never a longer, different hash).
  const shaOk = shas.every((sha) => evidence.some((e) => {
    const m = /\/(?:commit|tree)\/([0-9a-f]{7,40})/i.exec(e.uri)
    return Boolean(m && m[1]!.toLowerCase().startsWith(sha))
  }))
  return prOk && shaOk
}
