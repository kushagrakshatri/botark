import { ipcMain, type BrowserWindow, type WebContents } from 'electron'
import {
  DISPATCH_RUNS_CHANGED_CHANNEL,
  DISPATCH_RUNS_LIST_CHANNEL,
  DISPATCH_RUNS_STOP_CHANNEL,
  type DesktopLiveRunStopResult,
  type DesktopLiveRunView,
  type DesktopLiveRunsSnapshot
} from '@shared/dispatchMcp'
import type { MobileLiveRunStopResult } from '@shared/mobileSync'
import { isValidActiveRunId, sanitizeActiveRunSummary, type ActiveRunView, type ActiveRunsRegistry } from './activeRuns'
import { getActiveRunsRegistry, stopRendererRun } from './dispatchRuntimeBridge'

export interface LiveRunsIpcDeps {
  /** Abort a main-process-owned delegated run (`source === 'main'`); returns false when unknown. */
  stopLocalRun?: (runId: string) => boolean
  /** Override the renderer stop round-trip (defaults to `stopRendererRun`, the exact `stop_run` path). */
  stopRenderer?: typeof stopRendererRun
  now?: () => number
}

let ownerProvider: (() => BrowserWindow | null) | undefined
let deps: LiveRunsIpcDeps = {}
let registered = false
let subscribedRegistry: ActiveRunsRegistry | undefined
let unsubscribeRegistry: (() => void) | undefined
let broadcastScheduled = false

/**
 * Explicit whitelist projection from the registry's public view to the desktop panel row.
 * Re-sanitizes `lastSummary` defensively and never forwards `accountId`, `agentId`,
 * `sessionId`, `ownerWebContentsId`, `source`, or `seq`.
 */
export function toDesktopLiveRun(view: ActiveRunView): DesktopLiveRunView {
  return {
    runId: view.runId,
    kind: view.kind,
    botId: view.botId,
    botName: view.botName,
    platformId: view.platformId,
    ...(view.roomId ? { roomId: view.roomId } : {}),
    phase: view.phase,
    startedAt: view.startedAt,
    lastActivityAt: view.lastActivityAt,
    stuck: view.stuck,
    lastSummary: sanitizeActiveRunSummary(view.lastSummary, view.phase)
  }
}

export function buildDesktopLiveRunsSnapshot(
  registry: ActiveRunsRegistry = getActiveRunsRegistry(),
  now: number = deps.now?.() ?? Date.now()
): DesktopLiveRunsSnapshot {
  const timestamp = Number.isFinite(now) ? now : Date.now()
  return {
    runs: registry.listRecords().map((record) => toDesktopLiveRun(registry.toView(record, timestamp))),
    stuckThresholdMs: registry.thresholdMs,
    now: timestamp
  }
}

function primaryWindow(): BrowserWindow | undefined {
  const win = ownerProvider?.()
  if (!win || win.isDestroyed?.() || win.webContents.isDestroyed?.()) return undefined
  return win
}

/**
 * Require the primary desktop window's own main frame (mirrors `dispatchIpc.ts` / `dispatchRuntimeBridge.ts`):
 * rejects other windows/webviews, subframes, events with a missing `senderFrame`, and destroyed windows.
 */
export function isPrimaryMainFrameSender(event: { sender?: WebContents; senderFrame?: unknown }): boolean {
  const win = primaryWindow()
  if (!win) return false
  const contents = event.sender
  if (!contents || contents !== win.webContents || contents.isDestroyed?.()) return false
  return Boolean(event.senderFrame) && event.senderFrame === contents.mainFrame
}

function broadcastSnapshot(): void {
  const win = primaryWindow()
  if (!win) return
  try {
    win.webContents.send(DISPATCH_RUNS_CHANGED_CHANNEL, buildDesktopLiveRunsSnapshot())
  } catch {
    /* window went away mid-send */
  }
}

/** Coalesce bursts of registry mutations in the same tick into a single renderer push. */
function scheduleBroadcast(): void {
  if (broadcastScheduled) return
  broadcastScheduled = true
  queueMicrotask(() => {
    broadcastScheduled = false
    broadcastSnapshot()
  })
}

function ensureRegistrySubscription(): ActiveRunsRegistry {
  const registry = getActiveRunsRegistry()
  if (subscribedRegistry === registry) return registry
  unsubscribeRegistry?.()
  subscribedRegistry = registry
  unsubscribeRegistry = registry.subscribe(scheduleBroadcast)
  return registry
}

type LiveRunStopOutcome =
  | { kind: 'invalid_run_id' }
  | { kind: 'not_found' }
  | { kind: 'stopped' }
  | { kind: 'idle' }
  | { kind: 'unavailable'; message: string }

/**
 * Shared abort path for the desktop Live Runs panel and paired mobile devices: main-owned
 * delegated runs abort via `stopLocalRun`; renderer-owned runs go through the renderer's
 * liveness-checked `stop_run` (`isRoomRunning` -> `stopRoom`, `isBotRunActive` -> `cancelGeneration`).
 * Never touches the external MCP `stop_run` token scope or `manage` policy.
 */
async function stopLiveRunInternal(rawRunId: unknown): Promise<LiveRunStopOutcome> {
  if (!isValidActiveRunId(rawRunId)) return { kind: 'invalid_run_id' }
  const runId = rawRunId.trim()
  const registry = ensureRegistrySubscription()
  const record = registry.getRecord(runId)
  if (!record) return { kind: 'not_found' }

  if (record.source === 'main') {
    const stopped = deps.stopLocalRun?.(runId) === true
    if (stopped) return { kind: 'stopped' }
    // The delegated run finished between listing and stopping; drop any stale row.
    registry.end(runId)
    return { kind: 'idle' }
  }

  const stopRenderer = deps.stopRenderer ?? stopRendererRun
  const result = await stopRenderer(record)
  if (!result.ok) {
    return { kind: 'unavailable', message: result.message ?? 'Desktop renderer is unavailable' }
  }
  // Already idle/finished: mirror `stop_run`, which never calls `cancelGeneration` on an idle bot.
  registry.end(runId)
  return result.stopped ? { kind: 'stopped' } : { kind: 'idle' }
}

/** Stop a run through the exact same abort path as the MCP `stop_run` tool. */
export async function stopDesktopLiveRun(rawRunId: unknown): Promise<DesktopLiveRunStopResult> {
  const outcome = await stopLiveRunInternal(rawRunId)
  switch (outcome.kind) {
    case 'invalid_run_id':
      return { ok: false, stopped: false, code: 'invalid_run_id', message: 'runId must be a non-empty string.' }
    case 'not_found':
    case 'idle':
      return { ok: true, stopped: false, code: 'not_found' }
    case 'unavailable':
      return { ok: false, stopped: false, code: 'unavailable', message: outcome.message }
    case 'stopped':
      return { ok: true, stopped: true }
  }
}

/**
 * Stop a run for an authenticated paired mobile device (`POST /api/mobile/v1/live-runs/:runId/stop`).
 * Unknown or malformed ids report `run_not_found` (404); a known run that is already idle
 * reports `{ ok: true, stopped: false }`.
 */
export async function stopMobileLiveRun(rawRunId: unknown): Promise<MobileLiveRunStopResult> {
  const outcome = await stopLiveRunInternal(rawRunId)
  switch (outcome.kind) {
    case 'invalid_run_id':
    case 'not_found':
      return { ok: false, status: 404, code: 'run_not_found', message: 'Live run not found' }
    case 'idle':
      return { ok: true, stopped: false }
    case 'stopped':
      return { ok: true, stopped: true }
    case 'unavailable':
      return { ok: false, status: 503, code: 'unavailable', message: outcome.message }
  }
}

/** Register local desktop Live Runs IPC handlers (idempotent; rebinds the primary window on every call). */
export function registerLiveRunsIpc(owner: () => BrowserWindow | null, nextDeps: LiveRunsIpcDeps = {}): void {
  ownerProvider = owner
  deps = nextDeps
  ensureRegistrySubscription()
  if (registered || typeof ipcMain.handle !== 'function') return
  registered = true

  ipcMain.handle(DISPATCH_RUNS_LIST_CHANNEL, (event): DesktopLiveRunsSnapshot => {
    if (!isPrimaryMainFrameSender(event)) throw new Error('Desktop window required')
    return buildDesktopLiveRunsSnapshot(ensureRegistrySubscription())
  })

  ipcMain.handle(DISPATCH_RUNS_STOP_CHANNEL, async (event, runId: unknown): Promise<DesktopLiveRunStopResult> => {
    if (!isPrimaryMainFrameSender(event)) throw new Error('Desktop window required')
    return stopDesktopLiveRun(runId)
  })
}

/** Test hook: drop the registry subscription, owner binding, and injected deps (IPC handlers stay registered). */
export function resetLiveRunsIpcForTests(): void {
  unsubscribeRegistry?.()
  unsubscribeRegistry = undefined
  subscribedRegistry = undefined
  broadcastScheduled = false
  ownerProvider = undefined
  deps = {}
}
