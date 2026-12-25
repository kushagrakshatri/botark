import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WebSocket } from 'ws'

vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: vi.fn(), on: vi.fn() },
  app: { getPath: () => tmpdir(), getLocale: () => 'en-US' }
}))

import { adapterRegistry } from '@adapters/registry'
import type { DesktopLiveRunsSnapshot } from '@shared/dispatchMcp'
import {
  MOBILE_SYNC_DECISIONS_CAPABILITY,
  MOBILE_SYNC_EXTENDED_PLATFORMS_CAPABILITY,
  MOBILE_SYNC_LIVE_RUNS_CAPABILITY,
  MOBILE_SYNC_ORCA_PLATFORM_CAPABILITY,
  MOBILE_SYNC_ROOM_CREATE_CAPABILITY,
  MOBILE_SYNC_ROOM_MEMORY_CAPABILITY,
  MOBILE_SYNC_SECRET_INPUT_CAPABILITY,
  MOBILE_SYNC_SNAPSHOT_PATCH_CAPABILITY,
  parsePairingUri,
  type MobilePromptTemplate,
  type MobileSyncedLiveRun,
  type MobileSyncStateView,
  type MobileTranscriptExportCommand,
  type MobileTranscriptExportResult,
  type MobileWorkspaceSnapshot,
  type MobileWorkspaceSnapshotPatch,
  type MobileWorkspaceSnapshotUpdate
} from '@shared/mobileSync'
import { getActiveRunsRegistry, resetDispatchRuntimeForTests } from '@main/mcp/dispatchRuntimeBridge'
import {
  buildDesktopLiveRunsSnapshot,
  registerLiveRunsIpc,
  resetLiveRunsIpcForTests,
  stopMobileLiveRun
} from '@main/mcp/liveRunsIpc'
import { toMobilePromptTemplates } from '@main/mobileSync/mobilePromptTemplates'
import { MobileSyncServer } from '@main/mobileSync/mobileSyncServer'
import { PromptTemplateStore } from '@main/promptTemplates/promptTemplateStore'
import { addRoom, isRoomRunning, useRooms } from '@/rooms/roomStore'
import { resetDesktopLiveRunsSyncForTests } from '@/services/desktopLiveRunsSync'
import { handleDispatchRuntimeRequest } from '@/services/dispatchRuntimeBridge'
import { startMobileSyncBridge } from '@/services/mobileSyncBridge'
import { useBotStore } from '@/store/botStore'
import { usePrefsStore } from '@/store/prefsStore'
import type { Bot } from '@/types'

const LEGACY_P0_CAPS = [
  MOBILE_SYNC_SNAPSHOT_PATCH_CAPABILITY,
  MOBILE_SYNC_ORCA_PLATFORM_CAPABILITY,
  MOBILE_SYNC_EXTENDED_PLATFORMS_CAPABILITY,
  MOBILE_SYNC_ROOM_CREATE_CAPABILITY,
  MOBILE_SYNC_ROOM_MEMORY_CAPABILITY,
  MOBILE_SYNC_DECISIONS_CAPABILITY,
  MOBILE_SYNC_SECRET_INPUT_CAPABILITY
].join(',')
const P1_CAPS = `${LEGACY_P0_CAPS},${MOBILE_SYNC_LIVE_RUNS_CAPABILITY}`

function makeBot(id: string, platformId: Bot['platformId'], name: string): Bot {
  return {
    id,
    name,
    emoji: '',
    description: '',
    platformId,
    groupId: 'g1',
    accountIds: [`acc_${id}`],
    activeAccountId: `acc_${id}`,
    activeSessionId: 'sess-secret',
    memory: [],
    notes: '',
    createdAt: 1,
    unread: 0
  }
}

describe('Mobile Sync P1 end-to-end (live runs, prompt templates, transcript export)', () => {
  let dir: string
  let server: MobileSyncServer | undefined
  let stopBridge: (() => void) | undefined
  const sockets: WebSocket[] = []

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'botark-mobile-p1-e2e-'))
    resetDispatchRuntimeForTests()
    resetLiveRunsIpcForTests()
    resetDesktopLiveRunsSyncForTests()
    usePrefsStore.setState({ locale: 'en' })
    useBotStore.setState({
      bots: [makeBot('bot_hermes', 'hermes', 'Hermes'), makeBot('bot_qwen', 'qwen', 'Qwen')],
      accounts: {
        acc_bot_hermes: { id: 'acc_bot_hermes', platformId: 'hermes', status: 'online', handle: '', displayName: 'Hermes' },
        acc_bot_qwen: { id: 'acc_bot_qwen', platformId: 'qwen', status: 'online', handle: '', displayName: 'Qwen' }
      },
      groups: [{ id: 'g1', name: 'Workspace' }],
      collapsedGroups: {},
      typing: {},
      activity: {},
      messages: {
        bot_hermes: [
          { id: 'm1', botId: 'bot_hermes', accountId: 'acc_bot_hermes', role: 'user', text: 'Hi Hermes', createdAt: 1 },
          {
            id: 'm2',
            botId: 'bot_hermes',
            accountId: 'acc_bot_hermes',
            role: 'bot',
            text: 'Hello!',
            createdAt: 2,
            tools: [{ id: 't1', name: 'request_secret', status: 'completed', summary: 'API_KEY' }]
          }
        ],
        bot_qwen: [{ id: 'q1', botId: 'bot_qwen', accountId: 'acc_bot_qwen', role: 'bot', text: 'Qwen here', createdAt: 3 }]
      }
    })
    useRooms.setState({ rooms: [], speakers: {}, liveReplies: {}, turnProgress: {}, errors: {} })
    vi.spyOn(adapterRegistry, 'list').mockReturnValue([])
    vi.spyOn(adapterRegistry, 'get').mockReturnValue(undefined)
  })

  afterEach(async () => {
    stopBridge?.()
    stopBridge = undefined
    for (const ws of sockets.splice(0)) ws.terminate()
    await server?.stop()
    server = undefined
    resetLiveRunsIpcForTests()
    resetDispatchRuntimeForTests()
    resetDesktopLiveRunsSyncForTests()
    rmSync(dir, { recursive: true, force: true })
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('streams live runs only to live-runs-v1 clients, stops runs via the real liveness path, and serves templates + exports', async () => {
    const registry = getActiveRunsRegistry()
    const promptStore = new PromptTemplateStore({ filePath: join(dir, 'prompts.json'), now: () => 1_800_000_000_000 })
    promptStore.create({ title: 'Review', trigger: 'review', body: 'Review {{repo}} at {{cursor}} with {{clipboard}}' })

    // Wire the real desktop Live Runs stop path to the real renderer `stop_run` handler.
    registerLiveRunsIpc(() => null, {
      stopRenderer: async (record) => {
        const response = await handleDispatchRuntimeRequest({
          op: 'stop_run',
          runId: record.runId,
          kind: record.kind,
          ...(record.roomId ? { roomId: record.roomId } : {}),
          ...(record.botId ? { botId: record.botId } : {})
        })
        return response.ok && response.op === 'stop_run'
          ? { ok: true, stopped: response.stopped }
          : { ok: false, stopped: false, message: 'unavailable' }
      },
      stopLocalRun: () => false
    })

    let stateListener: ((state: MobileSyncStateView) => void) | undefined
    let runsListener: ((snapshot: DesktopLiveRunsSnapshot) => void) | undefined
    let exportListener: ((cmd: MobileTranscriptExportCommand) => Promise<MobileTranscriptExportResult> | MobileTranscriptExportResult) | undefined
    const unsubscribeRegistry = registry.subscribe(() => {
      queueMicrotask(() => runsListener?.(buildDesktopLiveRunsSnapshot(registry)))
    })

    const srv = new MobileSyncServer({
      defaultPort: 0,
      onStateChange: (state) => stateListener?.(state),
      refreshSnapshot: async () => {
        stateListener?.({ ...srv.getState(), snapshotRequestId: `req_${Math.random().toString(36).slice(2)}` })
      },
      onStopLiveRun: (runId) => stopMobileLiveRun(runId),
      listPromptTemplates: () => toMobilePromptTemplates(promptStore.templates),
      onExportTranscript: async (command) => {
        if (!exportListener) return { ok: false, status: 503, code: 'unavailable', message: 'No renderer' }
        return exportListener(command)
      }
    })
    server = srv

    const unsubscribe = () => undefined
    vi.stubGlobal('window', {
      electron: {
        mobileSync: {
          getState: async () => srv.getState(),
          pushSnapshot: (update: MobileWorkspaceSnapshotUpdate) => {
            const { snapshotRequestId, publishSnapshot, syncEpoch, syncRevision, ...workspace } = update
            srv.updateSnapshot(workspace, snapshotRequestId ? Boolean(publishSnapshot) : true, {
              epoch: syncEpoch,
              revision: syncRevision
            })
          },
          pushSnapshotPatch: (patch: MobileWorkspaceSnapshotPatch) => srv.applySnapshotPatch(patch),
          pushEvent: (event: Parameters<MobileSyncServer['broadcastLiveEvent']>[0]) => srv.broadcastLiveEvent(event),
          onStateChanged: (listener: typeof stateListener) => { stateListener = listener; return unsubscribe },
          onCommand: () => unsubscribe,
          onSendCommand: () => unsubscribe,
          onSendRoomCommand: () => unsubscribe,
          onExportTranscriptCommand: (listener: typeof exportListener) => { exportListener = listener; return unsubscribe }
        },
        dispatchRuns: {
          list: async () => buildDesktopLiveRunsSnapshot(registry),
          stop: (runId: string) => stopMobileLiveRun(runId) as never,
          onChanged: (listener: typeof runsListener) => { runsListener = listener; return unsubscribe }
        }
      }
    })
    stopBridge = startMobileSyncBridge()

    const room = addRoom('Launch Room', ['bot_hermes', 'bot_qwen'], 'manual', 4)
    await srv.start()
    const base = `http://127.0.0.1:${srv.getState().port}`

    const pairDevice = async (caps: string) => {
      const token = parsePairingUri(srv.getState().pairUri!)!.token
      const res = await fetch(`${base}/api/mobile/v1/pair?caps=${caps}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pairToken: token, deviceName: 'Phone' })
      })
      expect(res.status).toBe(200)
      return res.json() as Promise<{ deviceToken: string; snapshot: MobileWorkspaceSnapshot }>
    }
    const legacy = await pairDevice(LEGACY_P0_CAPS)
    const p1 = await pairDevice(P1_CAPS)
    expect('activeRuns' in legacy.snapshot).toBe(false)
    expect(p1.snapshot.activeRuns).toEqual([])

    const connect = async (token: string, caps: string) => {
      const ws = new WebSocket(`${base.replace('http:', 'ws:')}/api/mobile/v1/ws?token=${token}&caps=${caps}`)
      sockets.push(ws)
      const raw: string[] = []
      ws.on('message', (chunk) => raw.push(String(chunk)))
      await vi.waitFor(() => expect(raw.length).toBeGreaterThanOrEqual(1))
      return { raw, frames: () => raw.map((line) => JSON.parse(line) as Record<string, any>) }
    }
    const legacyWs = await connect(legacy.deviceToken, LEGACY_P0_CAPS)
    const p1Ws = await connect(p1.deviceToken, P1_CAPS)

    // Start a room run and an active bot run in the main registry + renderer stores.
    useRooms.setState((s) => ({ speakers: { ...s.speakers, [room.id]: 'Hermes' } }))
    useBotStore.setState({ typing: { bot_hermes: true } })
    const cancelGeneration = vi.fn(async (botId: string) => {
      useBotStore.setState((s) => ({ typing: { ...s.typing, [botId]: false } }))
    })
    useBotStore.setState({ cancelGeneration })

    registry.upsert(
      { runId: `room:${room.id}`, kind: 'room', botId: '', botName: 'Launch Room', platformId: 'hermes', roomId: room.id, phase: 'streaming', lastSummary: 'Streaming reply' },
      { source: 'renderer', ownerWebContentsId: 1 }
    )
    registry.upsert(
      { runId: 'bot:bot_qwen', kind: 'bot', botId: 'bot_qwen', botName: 'Qwen', platformId: 'qwen', phase: 'waiting_tool', lastSummary: 'Waiting on tool' },
      { source: 'renderer', ownerWebContentsId: 1 }
    )

    await vi.waitFor(() => {
      const patches = p1Ws.frames().filter((f) => f.type === 'snapshot_patch' && f.patch.activeRuns)
      const latest = patches.at(-1)?.patch.activeRuns as MobileSyncedLiveRun[] | undefined
      expect(latest?.map((r) => r.runId).sort()).toEqual(['bot:bot_qwen', `room:${room.id}`])
    }, { timeout: 5_000 })
    const latestRuns = p1Ws.frames().filter((f) => f.type === 'snapshot_patch' && f.patch.activeRuns).at(-1)!.patch.activeRuns as MobileSyncedLiveRun[]
    expect(latestRuns.find((r) => r.kind === 'room')).toMatchObject({ roomId: room.id, roomTitle: 'Launch Room', platformId: 'hermes' })
    for (const frame of legacyWs.raw) expect(frame).not.toContain('activeRuns')

    // Stop the room run through the mobile endpoint -> real `stopRoom` clears the speaker.
    const stopRoomRes = await fetch(`${base}/api/mobile/v1/live-runs/${encodeURIComponent(`room:${room.id}`)}/stop`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${p1.deviceToken}` }
    })
    expect(stopRoomRes.status).toBe(200)
    expect(await stopRoomRes.json()).toEqual({ ok: true, stopped: true })
    expect(isRoomRunning(room.id)).toBe(false)

    // Stopping the idle qwen bot reports stopped: false without calling cancelGeneration.
    const idleRes = await fetch(`${base}/api/mobile/v1/live-runs/${encodeURIComponent('bot:bot_qwen')}/stop`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${p1.deviceToken}` }
    })
    expect(idleRes.status).toBe(200)
    expect(await idleRes.json()).toEqual({ ok: true, stopped: false })
    expect(cancelGeneration).not.toHaveBeenCalled()

    // Active bot run stops through `cancelGeneration`.
    registry.upsert(
      { runId: 'bot:bot_hermes', kind: 'bot', botId: 'bot_hermes', botName: 'Hermes', platformId: 'hermes', phase: 'streaming' },
      { source: 'renderer', ownerWebContentsId: 1 }
    )
    const botRes = await fetch(`${base}/api/mobile/v1/live-runs/${encodeURIComponent('bot:bot_hermes')}/stop`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${p1.deviceToken}` }
    })
    expect(await botRes.json()).toEqual({ ok: true, stopped: true })
    expect(cancelGeneration).toHaveBeenCalledExactlyOnceWith('bot_hermes')

    // Unknown run -> 404 run_not_found.
    const missingRes = await fetch(`${base}/api/mobile/v1/live-runs/${encodeURIComponent('bot:gone')}/stop`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${p1.deviceToken}` }
    })
    expect(missingRes.status).toBe(404)
    expect(await missingRes.json()).toMatchObject({ ok: false, code: 'run_not_found' })

    // Prompt templates from the real store.
    const templatesRes = await fetch(`${base}/api/mobile/v1/prompt-templates`, {
      headers: { Authorization: `Bearer ${p1.deviceToken}` }
    })
    expect(templatesRes.status).toBe(200)
    const templatesBody = await templatesRes.json() as { ok: true; templates: MobilePromptTemplate[] }
    expect(templatesBody.templates).toHaveLength(1)
    expect(templatesBody.templates[0]).toMatchObject({ title: 'Review', trigger: 'review', variables: ['repo'] })

    // Transcript exports: bot (md + json) and room (md).
    const auth = { Authorization: `Bearer ${legacy.deviceToken}` }
    const botMd = await (await fetch(`${base}/api/mobile/v1/bots/bot_hermes/export`, { headers: auth })).json() as Record<string, any>
    expect(botMd).toMatchObject({ ok: true, format: 'md', filename: 'Hermes-Hermes.md', truncated: false })
    expect(botMd.content).toContain('Hello!')
    expect(botMd.content).not.toContain('request_secret')
    expect(botMd.content).not.toContain('acc_bot_hermes')
    expect(botMd.content).not.toContain('sess-secret')

    const botJson = await (await fetch(`${base}/api/mobile/v1/bots/bot_hermes/export?format=json`, { headers: auth })).json() as Record<string, any>
    expect(botJson).toMatchObject({ ok: true, format: 'json', filename: 'Hermes-Hermes.json' })
    expect(JSON.parse(botJson.content).messages).toHaveLength(2)
    expect(botJson.content).not.toContain('sess-secret')

    const roomMd = await (await fetch(`${base}/api/mobile/v1/rooms/${room.id}/export`, { headers: auth })).json() as Record<string, any>
    expect(roomMd).toMatchObject({ ok: true, format: 'md', filename: 'Launch-Room.md' })

    // Legacy client (no extended-platforms-v1) gets 404 for the Qwen bot; P1 client gets 200.
    const legacyOnly = await pairDevice(MOBILE_SYNC_LIVE_RUNS_CAPABILITY)
    expect((await fetch(`${base}/api/mobile/v1/bots/bot_qwen/export`, {
      headers: { Authorization: `Bearer ${legacyOnly.deviceToken}` }
    })).status).toBe(404)
    expect((await fetch(`${base}/api/mobile/v1/bots/bot_qwen/export?caps=${P1_CAPS}`, {
      headers: { Authorization: `Bearer ${legacyOnly.deviceToken}` }
    })).status).toBe(200)

    unsubscribeRegistry()
  })
})
