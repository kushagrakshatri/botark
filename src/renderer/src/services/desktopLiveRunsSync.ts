import { create } from 'zustand'
import {
  DISPATCH_ACTIVE_RUN_PHASES,
  type DesktopLiveRunStopResult,
  type DesktopLiveRunView,
  type DesktopLiveRunsSnapshot,
  type DispatchRunsBridge
} from '@shared/dispatchMcp'
import { getBridge } from '@/lib/bridge'
import { DEFAULT_DESKTOP_STUCK_THRESHOLD_MS } from '@/workspace/desktopLiveRunsModel'

export interface DesktopLiveRunsState {
  runs: readonly DesktopLiveRunView[]
  stuckThresholdMs: number
  /** True once the first list/push has resolved (or no bridge is available). */
  loaded: boolean
  applySnapshot: (snapshot: DesktopLiveRunsSnapshot) => void
  reset: () => void
}

const VALID_PHASES: ReadonlySet<string> = new Set(DISPATCH_ACTIVE_RUN_PHASES)

/** Defensive projection of a main-process snapshot so a malformed payload can never break the panel. */
export function sanitizeDesktopSnapshot(raw: unknown): DesktopLiveRunsSnapshot {
  const record = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const rawRuns = Array.isArray(record['runs']) ? record['runs'] : []
  const runs: DesktopLiveRunView[] = []
  for (const item of rawRuns) {
    if (!item || typeof item !== 'object') continue
    const run = item as Record<string, unknown>
    const runId = typeof run['runId'] === 'string' ? run['runId'] : ''
    const kind = run['kind'] === 'room' ? 'room' : run['kind'] === 'bot' ? 'bot' : undefined
    const phase = typeof run['phase'] === 'string' && VALID_PHASES.has(run['phase'])
      ? (run['phase'] as DesktopLiveRunView['phase'])
      : undefined
    if (!runId || !kind || !phase) continue
    const startedAt = typeof run['startedAt'] === 'number' && Number.isFinite(run['startedAt']) ? run['startedAt'] : 0
    const lastActivityAt =
      typeof run['lastActivityAt'] === 'number' && Number.isFinite(run['lastActivityAt'])
        ? run['lastActivityAt']
        : startedAt
    const roomId = typeof run['roomId'] === 'string' && run['roomId'] ? run['roomId'] : undefined
    runs.push({
      runId,
      kind,
      botId: typeof run['botId'] === 'string' ? run['botId'] : '',
      botName: typeof run['botName'] === 'string' && run['botName'] ? run['botName'] : runId,
      platformId: typeof run['platformId'] === 'string' && run['platformId'] ? run['platformId'] : 'unknown',
      ...(roomId ? { roomId } : {}),
      phase,
      startedAt,
      lastActivityAt,
      stuck: run['stuck'] === true,
      lastSummary: typeof run['lastSummary'] === 'string' ? run['lastSummary'] : ''
    })
  }
  const threshold = record['stuckThresholdMs']
  const now = record['now']
  return {
    runs,
    stuckThresholdMs:
      typeof threshold === 'number' && Number.isFinite(threshold) && threshold > 0
        ? threshold
        : DEFAULT_DESKTOP_STUCK_THRESHOLD_MS,
    now: typeof now === 'number' && Number.isFinite(now) ? now : 0
  }
}

export const useDesktopLiveRunsStore = create<DesktopLiveRunsState>()((set) => ({
  runs: [],
  stuckThresholdMs: DEFAULT_DESKTOP_STUCK_THRESHOLD_MS,
  loaded: false,
  applySnapshot: (snapshot) => {
    const clean = sanitizeDesktopSnapshot(snapshot)
    set({ runs: clean.runs, stuckThresholdMs: clean.stuckThresholdMs, loaded: true })
  },
  reset: () => set({ runs: [], stuckThresholdMs: DEFAULT_DESKTOP_STUCK_THRESHOLD_MS, loaded: false })
}))

function runsBridge(): DispatchRunsBridge | undefined {
  return getBridge()?.dispatchRuns
}

let subscriberCount = 0
let unsubscribePush: (() => void) | undefined
/** Incremented on every pushed snapshot so an older in-flight `list()` never overwrites newer state. */
let pushSeq = 0

/** Fetch the current Active Runs Registry snapshot over local IPC. */
export async function refreshDesktopLiveRuns(): Promise<void> {
  const bridge = runsBridge()
  if (!bridge) {
    useDesktopLiveRunsStore.setState({ loaded: true })
    return
  }
  const seqAtStart = pushSeq
  try {
    const snapshot = await bridge.list()
    if (pushSeq === seqAtStart) useDesktopLiveRunsStore.getState().applySnapshot(snapshot)
  } catch {
    useDesktopLiveRunsStore.setState({ loaded: true })
  }
}

/** Stop a run via the main-process IPC (same abort path as `stop_run`) and refresh the list. */
export async function stopDesktopLiveRun(runId: string): Promise<DesktopLiveRunStopResult> {
  const bridge = runsBridge()
  if (!bridge) return { ok: false, stopped: false, code: 'unavailable' }
  let result: DesktopLiveRunStopResult
  try {
    result = await bridge.stop(runId)
  } catch (error) {
    return { ok: false, stopped: false, code: 'unavailable', message: error instanceof Error ? error.message : String(error) }
  }
  await refreshDesktopLiveRuns()
  return result
}

/**
 * Reference-counted subscription to main-process Active Runs Registry pushes.
 * `App` holds one subscription for the sidebar badge; the panel holds its own so
 * mounting/unmounting cleanly attaches and tears down the IPC listener.
 */
export function acquireDesktopLiveRunsSync(): () => void {
  subscriberCount += 1
  if (subscriberCount === 1) {
    const bridge = runsBridge()
    if (bridge) {
      unsubscribePush = bridge.onChanged((snapshot) => {
        pushSeq += 1
        useDesktopLiveRunsStore.getState().applySnapshot(snapshot)
      })
      void refreshDesktopLiveRuns()
    } else {
      useDesktopLiveRunsStore.setState({ loaded: true })
    }
  }
  let released = false
  return () => {
    if (released) return
    released = true
    subscriberCount = Math.max(0, subscriberCount - 1)
    if (subscriberCount === 0) {
      unsubscribePush?.()
      unsubscribePush = undefined
    }
  }
}

/** Test hook: drop the shared subscription and reset the store. */
export function resetDesktopLiveRunsSyncForTests(): void {
  unsubscribePush?.()
  unsubscribePush = undefined
  subscriberCount = 0
  pushSeq = 0
  useDesktopLiveRunsStore.getState().reset()
}
