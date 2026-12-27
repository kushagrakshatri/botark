import { app, ipcMain, type BrowserWindow, type IpcMainEvent, type IpcMainInvokeEvent } from 'electron'
import { join } from 'node:path'
import {
  TEAM_ENGINE_CHANNELS,
  type TeamAdapterCallbackEvent,
  type TeamCancelTurnCommand,
  type TeamExecuteTurnCommand,
  type TeamMemberInfo,
  type TeamRoomState,
  type TeamUserIntent
} from '@shared/teamEngine'
import { credentials as geminiCredentials, listAccounts as listGeminiAccounts } from '../gemini/geminiStore'
import { TeamEngine, type TeamAdapterTransport } from './engine'
import { JsonlEventLog } from './eventLog'
import { GeminiConductorProvider } from './geminiConductor'

const TEAM_EVENTS_DIR = 'team-events'

let registered = false
let windowProvider: (() => BrowserWindow | null) | null = null
let engine: TeamEngine | null = null
let mobileObserver: ((state: TeamRoomState) => void) | null = null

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

function createDesktopTransport(): TeamAdapterTransport {
  return {
    async dispatchTurn(cmd: TeamExecuteTurnCommand) {
      const sent = sendToMainWindow(TEAM_ENGINE_CHANNELS.executeTurn, cmd)
      if (!sent) {
        return { accepted: false, error: 'Desktop renderer is not available to execute turn' }
      }
      return { accepted: true }
    },
    async cancelTurn(cmd: TeamCancelTurnCommand) {
      return sendToMainWindow(TEAM_ENGINE_CHANNELS.cancelTurn, cmd)
    }
  }
}

export function getTeamEngine(): TeamEngine | null {
  return engine
}

export function ensureTeamEngine(): TeamEngine {
  if (!engine) {
    const dir = join(app.getPath('userData'), TEAM_EVENTS_DIR)
    const eventLog = new JsonlEventLog(dir)
    const conductor = new GeminiConductorProvider({
      apiKey: resolveDefaultGeminiApiKey
    })
    engine = new TeamEngine({
      eventLog,
      conductor,
      transport: createDesktopTransport()
    })
    engine.subscribe((state) => {
      sendToMainWindow(TEAM_ENGINE_CHANNELS.stateChanged, state)
      try {
        mobileObserver?.(state)
      } catch (err) {
        console.error('[team-ipc] mobile observer error', err)
      }
    })
  }
  return engine
}

export function setTeamEngineMobileObserver(
  listener: ((state: TeamRoomState) => void) | null
): void {
  mobileObserver = listener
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
      if (!Array.isArray(members)) {
        throw new Error('members must be an array')
      }
      return ensureTeamEngine().syncRoster(
        roomId,
        members as TeamMemberInfo[],
        typeof brief === 'string' ? brief : undefined
      )
    }
  )

  ipcMain.handle(
    TEAM_ENGINE_CHANNELS.intent,
    async (event, raw: unknown): Promise<TeamRoomState> => {
      assertDesktopSender(event)
      if (!raw || typeof raw !== 'object' || typeof (raw as { type?: unknown }).type !== 'string') {
        throw new Error('Invalid team intent')
      }
      return ensureTeamEngine().handleIntent(raw as TeamUserIntent)
    }
  )

  ipcMain.on(TEAM_ENGINE_CHANNELS.adapterEvent, (event, raw: unknown) => {
    try {
      assertDesktopSender(event)
    } catch {
      return
    }
    if (!raw || typeof raw !== 'object' || typeof (raw as { type?: unknown }).type !== 'string') {
      return
    }
    void ensureTeamEngine()
      .handleAdapterEvent(raw as TeamAdapterCallbackEvent)
      .catch((err) => {
        console.error('[team-ipc] adapter event error', err)
      })
  })
}

/**
 * Called when the renderer reloads or crashes. The engine keeps its state and
 * event log intact across reloads and immediately sweeps expired items.
 */
export function notifyTeamRendererUnavailable(): void {
  engine?.reapAllRooms()
}

export function disposeTeamEngine(): void {
  engine?.dispose()
  engine = null
}

export function resetTeamEngineForTests(): void {
  disposeTeamEngine()
  registered = false
  windowProvider = null
  mobileObserver = null
  for (const ch of [
    TEAM_ENGINE_CHANNELS.getState,
    TEAM_ENGINE_CHANNELS.listStates,
    TEAM_ENGINE_CHANNELS.syncRoster,
    TEAM_ENGINE_CHANNELS.intent
  ]) {
    try {
      ipcMain.removeHandler(ch)
    } catch {
      /* not registered */
    }
  }
  try {
    ipcMain.removeAllListeners(TEAM_ENGINE_CHANNELS.adapterEvent)
  } catch {
    /* ignore */
  }
}
