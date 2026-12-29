import { app, ipcMain, type BrowserWindow, type IpcMainEvent, type IpcMainInvokeEvent } from 'electron'
import { join } from 'node:path'
import {
  TEAM_ENGINE_CHANNELS,
  type ConductorSettings,
  type TeamCancelTurnCommand,
  type TeamExecuteTurnCommand,
  type TeamMemberInfo,
  type TeamRoomState
} from '@shared/teamEngine'
import { credentials as geminiCredentials, listAccounts as listGeminiAccounts } from '../gemini/geminiStore'
import { isProductionMemberBusy } from './adapterBusy'
import * as harkClient from '../hark/harkClient'
import { HarkRoomAsyncObserver } from '../hark/harkRoomObserver'
import { harkTraceEnabled, traceHark } from '../hark/harkWatchTrace'
import { MainHarkTeamExecutor } from '../a2a/executors/harkExecutor'
import { realHarkTurnDriver } from '../a2a/executors/harkDriver'
import { MainDotTeamExecutor } from '../a2a/executors/dotExecutor'
import { realDotTurnDriver } from '../a2a/executors/dotDriver'
import { MainGrokTeamExecutor } from '../a2a/executors/grokExecutor'
import { realGrokTurnDriver } from '../a2a/executors/grokDriver'
import { MainMuseTeamExecutor } from '../a2a/executors/museExecutor'
import { createRealMuseTurnDriver } from '../a2a/executors/museDriver'
import { isDotAccountBusy } from '../dot/dotClient'
import { onDotTurnEventInMain } from '../dot/dotIpc'
import { onGrokUnsolicitedUpdateInMain } from '../grok/grokWatchManager'
import { onMuseUnsolicitedUpdateInMain } from '../muse/museIpc'
import {
  createConductorProvider,
  loadConductorSettings,
  saveConductorSettings
} from './conductorSettings'
import { TeamEngine, type TeamAdapterTransport } from './engine'
import { JsonlEventLog } from './eventLog'
import {
  validateConductorSettingsPatch,
  validateTeamAdapterEvent,
  validateTeamMembers,
  validateTeamUserIntent
} from './ipcValidation'
import { KeyedThrottler } from './throttle'
import { LiveMemberAvailability } from './memberAvailability'

const TEAM_EVENTS_DIR = 'team-events'
const CONDUCTOR_SETTINGS_FILE = 'team-conductor-settings.json'
const STATE_EMIT_THROTTLE_MS = 250
const EXECUTE_TURN_ACK_TIMEOUT_MS = 3_000

let registered = false
let windowProvider: (() => BrowserWindow | null) | null = null
let engine: TeamEngine | null = null
let mobileObserver: ((state: TeamRoomState) => void) | null = null
let mobileDeletedObserver: ((roomId: string) => void) | null = null
let rendererBridgeMounted = false
const liveAvailability = new LiveMemberAvailability()
let lastAvailabilityDiag = ''
const pendingExecuteTurnAcks = new Map<
  string,
  {
    resolve: (res: { accepted: boolean; error?: string }) => void
    timer: ReturnType<typeof setTimeout>
  }
>()
let stateThrottler: KeyedThrottler<TeamRoomState> | null = null
let harkRoomObserver: HarkRoomAsyncObserver | null = null
const asyncPeerUnsubscribers: Array<() => void> = []

function sendToMainWindow(channel: string, payload: unknown): boolean {
  const win = windowProvider?.()
  if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return false
  win.webContents.send(channel, payload)
  return true
}

function assertDesktopSender(event: IpcMainInvokeEvent | IpcMainEvent): void {
  const win = windowProvider?.()
  const contents = win?.webContents
  if (
    !win ||
    win.isDestroyed() ||
    !contents ||
    contents.isDestroyed() ||
    event.sender !== contents ||
    !event.senderFrame ||
    event.senderFrame !== contents.mainFrame
  ) {
    throw new Error('Desktop window required')
  }
}

async function resolveDefaultGeminiApiKey(): Promise<string | undefined> {
  const envKey = process.env.GEMINI_API_KEY?.trim()
  if (envKey) return envKey
  try {
    for (const accountId of listGeminiAccounts()) {
      const creds = await geminiCredentials(accountId)
      if (creds?.apiKey) return creds.apiKey
    }
  } catch {
    /* vault locked or empty */
  }
  return undefined
}

function conductorSettingsPath(): string {
  return join(app.getPath('userData'), CONDUCTOR_SETTINGS_FILE)
}

function rejectAllPendingExecuteAcks(reason: string): void {
  for (const [attemptId, entry] of pendingExecuteTurnAcks.entries()) {
    clearTimeout(entry.timer)
    pendingExecuteTurnAcks.delete(attemptId)
    entry.resolve({ accepted: false, error: reason })
  }
}

type ConditionalMainExecutor = Pick<MainDotTeamExecutor, 'canRun' | 'dispatch' | 'isBusy' | 'cancel'>
// Renderer account watchers can also see a main-owned reply. They must never
// promote those bubbles to a team completion, including the terminal race.
const mainOwnedAttempts = new Map<string, Set<string>>()

function rememberMainOwner(roomId: string, attemptId: string): void {
  let ids = mainOwnedAttempts.get(roomId)
  if (!ids) mainOwnedAttempts.set(roomId, ids = new Set())
  ids.add(attemptId)
}

export function isMainOwnedAttempt(roomId: string, attemptId: string): boolean {
  return mainOwnedAttempts.get(roomId)?.has(attemptId) ?? false
}

export function createDesktopTransport(opts?: {
  ackTimeoutMs?: number
  isMounted?: () => boolean
  send?: (channel: string, payload: unknown) => boolean
  isMemberUnavailable?: (member: TeamMemberInfo) => boolean
  isMemberBusy?: (member: TeamMemberInfo) => boolean
  /** Main-process executors by platform; production default runs Hark in main. Tests pass their own or none. */
  mainExecutors?: { hark?: MainHarkTeamExecutor; dot?: ConditionalMainExecutor; grok?: ConditionalMainExecutor; muse?: ConditionalMainExecutor }
}): TeamAdapterTransport {
  const mainExecutors = opts ? (opts.mainExecutors ?? {}) : { hark: productionHarkExecutor(), dot: productionDotExecutor(), grok: productionGrokExecutor(), muse: productionMuseExecutor() }
  const ackTimeoutMs = opts?.ackTimeoutMs ?? EXECUTE_TURN_ACK_TIMEOUT_MS
  const isMounted = opts?.isMounted ?? (() => rendererBridgeMounted)
  const send = opts?.send ?? sendToMainWindow
  const isUnavailable =
    opts?.isMemberUnavailable ??
    ((member: TeamMemberInfo) => liveAvailability.isUnavailable(member))
  const isBusy = opts?.isMemberBusy ?? isProductionMemberBusy

  return {
    isMemberAvailable(member: TeamMemberInfo): boolean {
      return !isUnavailable(member)
    },
    isMemberBusy(member: TeamMemberInfo): boolean {
      if (member.platform === 'hark' && mainExecutors.hark?.isBusy(member)) return true
      if (member.platform === 'dot' && mainExecutors.dot?.isBusy(member)) return true
      if (member.platform === 'grok' && mainExecutors.grok?.isBusy(member)) return true
      if (member.platform === 'meta-muse' && mainExecutors.muse?.isBusy(member)) return true
      return isBusy(member)
    },
    async dispatchTurn(cmd: TeamExecuteTurnCommand) {
      if (cmd.member.platform === 'hark' && mainExecutors.hark) {
        rememberMainOwner(cmd.roomId, cmd.attemptId)
        return mainExecutors.hark.dispatch(cmd)
      }
      // Dot turns run in main too (a renderer reload used to drop them mid-turn), except rooms
      // whose workspace advertises [TOOL] tools: those hops need the renderer's approval UI.
      if (cmd.member.platform === 'dot' && mainExecutors.dot && (await mainExecutors.dot.canRun(cmd))) {
        rememberMainOwner(cmd.roomId, cmd.attemptId)
        return mainExecutors.dot.dispatch(cmd)
      }
      const provider = cmd.member.platform === 'grok' ? mainExecutors.grok
        : cmd.member.platform === 'meta-muse' ? mainExecutors.muse : undefined
      if (provider && await provider.canRun(cmd)) {
        rememberMainOwner(cmd.roomId, cmd.attemptId)
        return provider.dispatch(cmd)
      }
      if (!isMounted()) {
        return { accepted: false, error: 'Desktop renderer team bridge is not mounted' }
      }
      const sent = send(TEAM_ENGINE_CHANNELS.executeTurn, cmd)
      if (!sent) {
        return { accepted: false, error: 'Desktop renderer is not available to execute turn' }
      }
      return new Promise<{ accepted: boolean; error?: string }>((resolve) => {
        const timer = setTimeout(() => {
          pendingExecuteTurnAcks.delete(cmd.attemptId)
          resolve({
            accepted: false,
            error: 'Desktop renderer did not acknowledge turn execution'
          })
        }, ackTimeoutMs)
        timer.unref?.()
        pendingExecuteTurnAcks.set(cmd.attemptId, { resolve, timer })
      })
    },
    async cancelTurn(cmd: TeamCancelTurnCommand) {
      if (cmd.member.platform === 'hark' && mainExecutors.hark?.cancel(cmd)) return true
      if (cmd.member.platform === 'dot' && mainExecutors.dot?.cancel(cmd)) return true
      if (cmd.member.platform === 'grok' && mainExecutors.grok?.cancel(cmd)) return true
      if (cmd.member.platform === 'meta-muse' && mainExecutors.muse?.cancel(cmd)) return true
      if (isMainOwnedAttempt(cmd.roomId, cmd.attemptId)) return false
      return send(TEAM_ENGINE_CHANNELS.cancelTurn, cmd)
    }
  }
}

let harkExecutor: MainHarkTeamExecutor | null = null

/** Hark team turns run in the main process (A2A wave 2): they survive renderer reloads. */
function productionHarkExecutor(): MainHarkTeamExecutor {
  if (!harkExecutor) {
    harkExecutor = new MainHarkTeamExecutor(realHarkTurnDriver, {
      adapterEvent: (ev) => {
        void ensureTeamEngine()
          .handleAdapterEvent(ev)
          .catch((err) => console.error('[team-ipc] hark executor event error', err))
      },
      taskStatus: (report) => {
        void ensureTeamEngine()
          .handleTaskStatus(report)
          .catch((err) => console.error('[team-ipc] hark executor status error', err))
      }
    })
  }
  return harkExecutor
}

let dotExecutor: MainDotTeamExecutor | null = null

/** Dot team turns run in the main process (rooms without workspace tools): they survive renderer reloads. */
function productionDotExecutor(): MainDotTeamExecutor {
  if (!dotExecutor) {
    dotExecutor = new MainDotTeamExecutor(realDotTurnDriver, {
      adapterEvent: (ev) => {
        void ensureTeamEngine()
          .handleAdapterEvent(ev)
          .catch((err) => console.error('[team-ipc] dot executor event error', err))
      },
      requestApproval: (params) => {
        void ensureTeamEngine()
          .requestApproval(params.roomId, {
            ownerBotId: params.ownerBotId,
            ownerName: params.ownerName,
            summary: params.summary,
            actionLabel: params.actionLabel,
            approvalId: params.approvalId
          })
          .catch((err) => console.error('[team-ipc] dot executor approval error', err))
      }
    })
  }
  return dotExecutor
}

let grokExecutor: MainGrokTeamExecutor | null = null
let museExecutor: MainMuseTeamExecutor | null = null

function productionGrokExecutor(): MainGrokTeamExecutor {
  return grokExecutor ??= new MainGrokTeamExecutor(realGrokTurnDriver, {
    adapterEvent: (ev) => {
      void ensureTeamEngine().handleAdapterEvent(ev)
        .catch((err) => console.error('[team-ipc] grok executor event error', err))
    }
  })
}

function productionMuseExecutor(): MainMuseTeamExecutor {
  return museExecutor ??= new MainMuseTeamExecutor(createRealMuseTurnDriver(() => windowProvider?.() ?? null), {
    adapterEvent: (ev) => {
      void ensureTeamEngine().handleAdapterEvent(ev)
        .catch((err) => console.error('[team-ipc] muse executor event error', err))
    }
  })
}

export function acknowledgeDesktopExecuteTurn(
  attemptId: string,
  result: { accepted: boolean; error?: string }
): boolean {
  const pending = pendingExecuteTurnAcks.get(attemptId)
  if (!pending) return false
  clearTimeout(pending.timer)
  pendingExecuteTurnAcks.delete(attemptId)
  pending.resolve(result)
  return true
}

export function setDesktopRendererBridgeMounted(mounted: boolean): void {
  rendererBridgeMounted = mounted
  if (!mounted) {
    rejectAllPendingExecuteAcks('Desktop renderer disconnected before acknowledging turn')
  }
}

export function getTeamEngine(): TeamEngine | null {
  return engine
}

export function getTeamConductorSettings(): ConductorSettings {
  return loadConductorSettings(conductorSettingsPath())
}

export function updateTeamConductorSettings(patch: Partial<ConductorSettings>): ConductorSettings {
  const next = saveConductorSettings(conductorSettingsPath(), patch)
  if (engine) {
    engine.setConductor(
      createConductorProvider(next, { resolveGeminiApiKey: resolveDefaultGeminiApiKey })
    )
  }
  return next
}

export function ensureTeamEngine(): TeamEngine {
  if (!engine) {
    const dir = join(app.getPath('userData'), TEAM_EVENTS_DIR)
    const eventLog = new JsonlEventLog(dir)
    const settings = loadConductorSettings(conductorSettingsPath())
    const conductor = createConductorProvider(settings, {
      resolveGeminiApiKey: resolveDefaultGeminiApiKey
    })
    engine = new TeamEngine({
      eventLog,
      conductor,
      transport: createDesktopTransport()
    })
    stateThrottler = new KeyedThrottler<TeamRoomState>(STATE_EMIT_THROTTLE_MS, (_roomId, state) => {
      sendToMainWindow(TEAM_ENGINE_CHANNELS.stateChanged, state)
      try {
        mobileObserver?.(state)
      } catch (err) {
        console.error('[team-ipc] mobile observer error', err)
      }
    })
    const currentEngine = engine
    const isBusyInExecutor = (
      exec: Pick<ConditionalMainExecutor, 'isBusy'> | null,
      accountId: string
    ): boolean => Boolean(exec?.isBusy({ accountId } as TeamMemberInfo))

    if (
      typeof harkClient.HarkConversationSyncState === 'function' &&
      typeof harkClient.readHarkStream === 'function' &&
      typeof harkClient.pollHarkConversation === 'function' &&
      typeof harkClient.preparedSessionForAccount === 'function'
    ) {
      harkRoomObserver = new HarkRoomAsyncObserver({
        isBusy: (accountId, conversationId) =>
          isBusyInExecutor(harkExecutor, accountId) ||
          (typeof harkClient.isHarkMemberBusy === 'function' &&
            harkClient.isHarkMemberBusy(accountId, conversationId)),
        onUnsolicitedMessage: (update) => {
          void currentEngine
            .handleAsyncPeerMessage({
              platform: 'hark',
              accountId: update.accountId,
              sessionId: update.conversationId,
              messageId: update.messageId,
              text: update.text,
              unsolicited: true,
              ...(update.media?.length ? { media: update.media } : {}),
              ...(update.richWidgets?.length ? { richWidgets: update.richWidgets } : {})
            })
            .catch((err) => console.error('[team-ipc] hark async update error', err))
        },
        onError: (err, ctx) => {
          if (!process.env.VITEST) {
            console.error(
              `[team-ipc] hark room observer error (${ctx.accountId}/${ctx.conversationId})`,
              err
            )
          }
        }
      })
    }

    engine.subscribe((state) => {
      stateThrottler?.push(state.roomId, state)
      harkRoomObserver?.syncDesiredRooms(currentEngine.listStates())
    })
    engine.onRoomDeleted((roomId) => {
      stateThrottler?.clearKey(roomId)
      mainOwnedAttempts.delete(roomId)
      harkRoomObserver?.syncDesiredRooms(currentEngine.listStates())
      try {
        mobileDeletedObserver?.(roomId)
      } catch (err) {
        console.error('[team-ipc] mobile deleted observer error', err)
      }
    })
    harkRoomObserver?.syncDesiredRooms(currentEngine.listStates())

    if (typeof onGrokUnsolicitedUpdateInMain === 'function') {
      asyncPeerUnsubscribers.push(
        onGrokUnsolicitedUpdateInMain((update) => {
          if (isBusyInExecutor(grokExecutor, update.accountId)) return
          void currentEngine
            .handleAsyncPeerMessage({
              platform: 'grok',
              accountId: update.accountId,
              agentId: update.agentId,
              ...(update.sessionId ? { sessionId: update.sessionId } : {}),
              messageId: update.messageId,
              text: update.text,
              unsolicited: true,
              ...(update.media?.length ? { media: update.media } : {}),
              ...(update.widgets?.length ? { widgets: update.widgets } : {}),
              ...(update.richWidgets?.length ? { richWidgets: update.richWidgets } : {}),
              ...(update.tools?.length ? { tools: update.tools } : {})
            })
            .catch((err) => console.error('[team-ipc] grok async update error', err))
        })
      )
    }

    if (typeof onDotTurnEventInMain === 'function') {
      asyncPeerUnsubscribers.push(
        onDotTurnEventInMain((ev) => {
          if (ev.type !== 'stream' || ev.turnId || !ev.done || ev.stillBusy) return
          const sessionId = ev.roomId?.trim()
          if (!sessionId) return
          if (isBusyInExecutor(dotExecutor, ev.accountId)) return
          if (typeof isDotAccountBusy === 'function' && isDotAccountBusy(ev.accountId)) return
          void currentEngine
            .handleAsyncPeerMessage({
              platform: 'dot',
              accountId: ev.accountId,
              sessionId,
              messageId: ev.messageId,
              text: ev.text,
              unsolicited: true,
              ...(ev.media?.length ? { media: ev.media } : {}),
              ...(ev.tools?.length ? { tools: ev.tools } : {})
            })
            .catch((err) => console.error('[team-ipc] dot async update error', err))
        })
      )
    }

    if (typeof onMuseUnsolicitedUpdateInMain === 'function') {
      asyncPeerUnsubscribers.push(
        onMuseUnsolicitedUpdateInMain((update) => {
          const sessionId = update.sessionId?.trim()
          if (!sessionId) return
          if (isBusyInExecutor(museExecutor, update.accountId)) return
          void currentEngine
            .handleAsyncPeerMessage({
              platform: 'meta-muse',
              accountId: update.accountId,
              sessionId,
              messageId: update.messageId,
              text: update.text,
              unsolicited: update.unsolicited,
              ...(update.media?.length ? { media: update.media } : {}),
              ...(update.widgets?.length ? { widgets: update.widgets } : {}),
              ...(update.richWidgets?.length ? { richWidgets: update.richWidgets } : {}),
              ...(update.tools?.length ? { tools: update.tools } : {})
            })
            .catch((err) => console.error('[team-ipc] muse async update error', err))
        })
      )
    }
  }
  return engine
}

export function setTeamEngineMobileObserver(
  listener: ((state: TeamRoomState) => void) | null
): void {
  mobileObserver = listener
}

export function setTeamEngineMobileDeletedObserver(
  listener: ((roomId: string) => void) | null
): void {
  mobileDeletedObserver = listener
}

export function registerTeamEngineIpc(getWindow: () => BrowserWindow | null): void {
  windowProvider = getWindow
  ensureTeamEngine()
  if (registered) return
  registered = true

  ipcMain.handle(TEAM_ENGINE_CHANNELS.getState, (event, roomId: unknown): TeamRoomState | null => {
    assertDesktopSender(event)
    if (typeof roomId !== 'string' || !roomId.trim()) return null
    return ensureTeamEngine().getState(roomId)
  })

  ipcMain.handle(TEAM_ENGINE_CHANNELS.listStates, (event): TeamRoomState[] => {
    assertDesktopSender(event)
    return ensureTeamEngine().listStates()
  })

  ipcMain.handle(
    TEAM_ENGINE_CHANNELS.syncRoster,
    async (event, roomId: unknown, members: unknown, brief?: unknown): Promise<TeamRoomState> => {
      assertDesktopSender(event)
      if (typeof roomId !== 'string' || !roomId.trim()) {
        throw new Error('roomId is required')
      }
      const validMembers = validateTeamMembers(members)
      if (!validMembers) {
        throw new Error('Invalid team roster members')
      }
      return ensureTeamEngine().syncRoster(
        roomId,
        validMembers,
        typeof brief === 'string' ? brief : undefined
      )
    }
  )

  ipcMain.handle(
    TEAM_ENGINE_CHANNELS.intent,
    async (event, raw: unknown): Promise<TeamRoomState> => {
      assertDesktopSender(event)
      const validIntent = validateTeamUserIntent(raw)
      if (!validIntent) {
        throw new Error('Invalid team intent')
      }
      return ensureTeamEngine().handleIntent(validIntent)
    }
  )

  ipcMain.handle(
    TEAM_ENGINE_CHANNELS.getConductorSettings,
    (event): ConductorSettings => {
      assertDesktopSender(event)
      return getTeamConductorSettings()
    }
  )

  ipcMain.handle(
    TEAM_ENGINE_CHANNELS.setConductorSettings,
    (event, raw: unknown): ConductorSettings => {
      assertDesktopSender(event)
      const patch = validateConductorSettingsPatch(raw)
      if (!patch) {
        throw new Error('Invalid conductor settings')
      }
      return updateTeamConductorSettings(patch)
    }
  )

  ipcMain.on(TEAM_ENGINE_CHANNELS.adapterEvent, (event, raw: unknown) => {
    try {
      assertDesktopSender(event)
    } catch {
      return
    }
    const valid = validateTeamAdapterEvent(raw)
    if (!valid || isMainOwnedAttempt(valid.roomId, valid.attemptId)) return
    void ensureTeamEngine()
      .handleAdapterEvent(valid)
      .catch((err) => {
        console.error('[team-ipc] adapter event error', err)
      })
  })

  ipcMain.on(TEAM_ENGINE_CHANNELS.executeTurnAck, (event, attemptId: unknown, result: unknown) => {
    try {
      assertDesktopSender(event)
    } catch {
      return
    }
    if (typeof attemptId !== 'string' || !attemptId) return
    const rec = result && typeof result === 'object' ? (result as Record<string, unknown>) : null
    const accepted = rec?.accepted === true
    const error = typeof rec?.error === 'string' ? rec.error : undefined
    acknowledgeDesktopExecuteTurn(attemptId, { accepted, ...(error ? { error } : {}) })
  })

  ipcMain.on(TEAM_ENGINE_CHANNELS.rendererReady, (event, mounted: unknown) => {
    try {
      assertDesktopSender(event)
    } catch {
      return
    }
    setDesktopRendererBridgeMounted(Boolean(mounted))
  })

  ipcMain.on(TEAM_ENGINE_CHANNELS.updateAvailability, (event, rawKeys: unknown, rawDiag?: unknown) => {
    try {
      assertDesktopSender(event)
    } catch {
      return
    }
    if (!Array.isArray(rawKeys)) return
    const changed = liveAvailability.update(rawKeys)
    if (harkTraceEnabled()) {
      const diag = rawDiag && typeof rawDiag === 'object' ? JSON.stringify(rawDiag).slice(0, 2000) : ''
      if (diag !== lastAvailabilityDiag) {
        lastAvailabilityDiag = diag
        traceHark({ ev: 'team_availability', keys: liveAvailability.liveKeys.map((k) => k.slice(-10)), diag })
      }
    }
    if (!changed) return
    // Availability moved: a dispatch queued on a busy member may go now (engine re-checks busy).
    void engine?.handleAvailabilityChanged().catch((err) => {
      console.error('[team-ipc] handleAvailabilityChanged failed', err)
    })
  })
}

/**
 * Called when the renderer reloads or crashes.
 * Marks the renderer bridge unmounted, fails any un-acked executeTurn calls, and
 * immediately reaps orphaned live attempts into visible `stuck` state with Retry/Skip.
 */
export function notifyTeamRendererUnavailable(): void {
  setDesktopRendererBridgeMounted(false)
  liveAvailability.clear()
  void engine?.handleRendererUnavailable().catch((err) => {
    console.error('[team-ipc] handleRendererUnavailable failed', err)
  })
}

export function disposeTeamEngine(): void {
  setDesktopRendererBridgeMounted(false)
  harkRoomObserver?.dispose()
  harkRoomObserver = null
  while (asyncPeerUnsubscribers.length > 0) {
    const unsub = asyncPeerUnsubscribers.pop()
    try {
      unsub?.()
    } catch {
      /* ignore */
    }
  }
  harkExecutor?.cancelAll()
  dotExecutor?.cancelAll()
  grokExecutor?.cancelAll()
  museExecutor?.cancelAll()
  harkExecutor = null
  dotExecutor = null
  grokExecutor = null
  museExecutor = null
  mainOwnedAttempts.clear()
  stateThrottler?.dispose()
  stateThrottler = null
  liveAvailability.clear()
  engine?.dispose()
  engine = null
}

export function resetTeamEngineForTests(): void {
  disposeTeamEngine()
  registered = false
  windowProvider = null
  mobileObserver = null
  mobileDeletedObserver = null
  for (const ch of [
    TEAM_ENGINE_CHANNELS.getState,
    TEAM_ENGINE_CHANNELS.listStates,
    TEAM_ENGINE_CHANNELS.syncRoster,
    TEAM_ENGINE_CHANNELS.intent,
    TEAM_ENGINE_CHANNELS.getConductorSettings,
    TEAM_ENGINE_CHANNELS.setConductorSettings
  ]) {
    try {
      ipcMain.removeHandler(ch)
    } catch {
      /* not registered */
    }
  }
  for (const ch of [
    TEAM_ENGINE_CHANNELS.adapterEvent,
    TEAM_ENGINE_CHANNELS.executeTurnAck,
    TEAM_ENGINE_CHANNELS.rendererReady,
    TEAM_ENGINE_CHANNELS.updateAvailability
  ]) {
    try {
      ipcMain.removeAllListeners(ch)
    } catch {
      /* ignore */
    }
  }
}
