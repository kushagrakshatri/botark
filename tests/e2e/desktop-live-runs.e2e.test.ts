import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { electronHarness } from './harness/electronMock'

vi.mock('electron', async () => {
  const { getElectronMockModule } = await import('./harness/electronMock')
  return getElectronMockModule()
})

let releaseDelegated: (() => void) | undefined
let delegatedSignal: AbortSignal | undefined

vi.mock('@main/grok/grokRpc', () => ({
  isGrokMemberBusy: () => false,
  runGrokRpc: vi.fn(async (req: { op: string; method?: string }, signal?: AbortSignal) => {
    if (req.op === 'listAgents') {
      return {
        ok: true,
        data: {
          agents: [
            { agentId: 'agent-public', name: 'Public Agent' },
            { agentId: 'agent-private', name: 'Private Agent' }
          ]
        }
      }
    }
    if (req.method === 'StartFreshGrokBotConversation') return { ok: true, data: { sessionId: 'sess_e2e' } }
    if (req.op === 'sendUserMessage') return { ok: true }
    if (req.op === 'watchUntilReply') {
      delegatedSignal = signal
      return new Promise((_resolve, reject) => {
        releaseDelegated = () => reject(new DOMException('Aborted', 'AbortError'))
        signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true })
      })
    }
    return { ok: true, data: {} }
  })
}))

vi.mock('@main/grok/grokSandAuth', () => ({
  listGrokAccountIds: () => ['acc-1'],
  loadGrokCredential: async () => ({ tokens: { accessToken: 'tok', selectedTeamId: 'team-1' } }),
  extractAccountHandleFromJwt: () => 'alice@example.com'
}))

import { adapterRegistry } from '@adapters/registry'
import type { IncomingMessage, OutgoingMessage, PlatformAdapter, SendReceipt } from '@adapters/types'
import {
  DISPATCH_MCP_CHANNEL,
  DISPATCH_MCP_RUN_EVENT_CHANNEL,
  DISPATCH_MCP_RUNTIME_REQUEST_CHANNEL,
  DISPATCH_MCP_RUNTIME_RESULT_CHANNEL,
  DISPATCH_RUNS_CHANGED_CHANNEL,
  DISPATCH_RUNS_LIST_CHANNEL,
  DISPATCH_RUNS_STOP_CHANNEL,
  type DesktopLiveRunStopResult,
  type DesktopLiveRunsSnapshot,
  type DispatchMcpRequest,
  type DispatchMcpStateView,
  type DispatchRendererRuntimeRequest,
  type DispatchRendererRuntimeResponse,
  type DispatchRunLifecycleEvent
} from '@shared/dispatchMcp'
import {
  registerDispatchMcpIpc,
  resetDispatchMcpForTests,
  setDispatchApprovalTimeoutMs,
  setDispatchTunnelEnabled,
  stopDispatchConnector
} from '@main/mcp/dispatchIpc'
import { getActiveRunsRegistry, resetDispatchRuntimeForTests } from '@main/mcp/dispatchRuntimeBridge'
import { addRoom, flushRoomPersistence, isRoomRunning, stopRoom, submitBrief, useRooms } from '@/rooms/roomStore'
import { startDispatchRuntimeBridge } from '@/services/dispatchRuntimeBridge'
import { useBotStore } from '@/store/botStore'
import { useOutboxStore } from '@/store/outboxStore'
import type { Bot } from '@/types'

function dispatchIpc(request: DispatchMcpRequest): Promise<DispatchMcpStateView> {
  return electronHarness.invokeIpc<DispatchMcpStateView>(DISPATCH_MCP_CHANNEL, request)
}

function listLocalRuns(): Promise<DesktopLiveRunsSnapshot> {
  return electronHarness.invokeIpc<DesktopLiveRunsSnapshot>(DISPATCH_RUNS_LIST_CHANNEL)
}

function stopLocalRun(runId: unknown): Promise<DesktopLiveRunStopResult> {
  return electronHarness.invokeIpc<DesktopLiveRunStopResult>(DISPATCH_RUNS_STOP_CHANNEL, runId)
}

async function connectMcp(url: string, token: string): Promise<Client> {
  const client = new Client({ name: 'e2e-live-runs-caller', version: '1.0.0' })
  await client.connect(
    new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } }
    })
  )
  return client
}

function parseResult(result: Awaited<ReturnType<Client['callTool']>>): Record<string, unknown> {
  return JSON.parse((result.content as Array<{ text: string }>)[0]!.text) as Record<string, unknown>
}

describe('E2E: Desktop Live Runs panel IPC over the Active Runs Registry', () => {
  const clients: Client[] = []
  let stopBridge: (() => void) | undefined
  let pushedSnapshots: DesktopLiveRunsSnapshot[] = []

  beforeEach(() => {
    electronHarness.reset()
    resetDispatchMcpForTests()
    resetDispatchRuntimeForTests()
    releaseDelegated = undefined
    delegatedSignal = undefined
    pushedSnapshots = []

    const storage = new Map<string, string>()
    vi.stubGlobal('localStorage', {
      get length() { return storage.size },
      key: (index: number) => [...storage.keys()][index] ?? null,
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => { storage.set(key, String(value)) },
      removeItem: (key: string) => { storage.delete(key) }
    })

    useOutboxStore.setState({ queues: {} })
    useRooms.setState({
      rooms: [],
      speakers: {},
      liveReplies: {},
      turnProgress: {},
      errors: {},
      roundLimitPauses: {},
      slackDestinations: {},
      externalAudiences: {}
    })
    useBotStore.setState({
      bots: [
        { id: 'bot-active', name: 'Active Bot', platformId: 'dot', accountIds: ['acc-active'], activeAccountId: 'acc-active', activeSessionId: 'sess-secret-active' } as Bot,
        { id: 'bot-idle', name: 'Idle Bot', platformId: 'dot', accountIds: ['acc-idle'], activeAccountId: 'acc-idle' } as Bot,
        { id: 'muse', name: 'Muse', platformId: 'dot', accountIds: ['acc_muse'], activeAccountId: 'acc_muse' } as Bot,
        { id: 'dot', name: 'Dot', platformId: 'dot', accountIds: ['acc_dot'], activeAccountId: 'acc_dot' } as Bot
      ],
      accounts: {
        'acc-active': { id: 'acc-active', platformId: 'dot', displayName: 'Active', handle: 'active', status: 'online' },
        'acc-idle': { id: 'acc-idle', platformId: 'dot', displayName: 'Idle', handle: 'idle', status: 'online' },
        acc_muse: { id: 'acc_muse', platformId: 'dot', displayName: 'Muse', handle: 'muse', status: 'online' },
        acc_dot: { id: 'acc_dot', platformId: 'dot', displayName: 'Dot', handle: 'dot', status: 'online' }
      },
      typing: { 'bot-active': true },
      activity: {},
      messages: {},
      groups: [{ id: 'g1', name: 'Workspace' }]
    })
  })

  afterEach(async () => {
    stopBridge?.()
    stopBridge = undefined
    for (const room of useRooms.getState().rooms) stopRoom(room.id)
    flushRoomPersistence()
    useRooms.setState({ rooms: [] })
    for (const client of clients.splice(0)) await client.close().catch(() => undefined)
    await stopDispatchConnector()
    resetDispatchMcpForTests()
    resetDispatchRuntimeForTests()
    setDispatchApprovalTimeoutMs(60_000)
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  afterAll(() => {
    electronHarness.cleanup()
  })

  it('lists all local runs without a token, stops bot/room/delegated runs via the stop_run path, and keeps external MCP scoping intact', async () => {
    const win = electronHarness.ensurePrimaryWindow()
    setDispatchTunnelEnabled(false)
    setDispatchApprovalTimeoutMs(60_000)
    registerDispatchMcpIpc(() => win as unknown as Electron.BrowserWindow)

    // Connect the real renderer dispatch runtime bridge to the mocked Electron IPC.
    const runtimeListeners = new Set<(request: DispatchRendererRuntimeRequest) => Promise<DispatchRendererRuntimeResponse> | DispatchRendererRuntimeResponse>()
    vi.stubGlobal('window', {
      electron: {
        workspace: { manage: vi.fn(async () => ({ tools: [] })) },
        dispatchRuntime: {
          pushRunEvent: (event: DispatchRunLifecycleEvent) => {
            electronHarness.ipcListeners.get(DISPATCH_MCP_RUN_EVENT_CHANNEL)?.(
              { sender: win.webContents, senderFrame: win.webContents.mainFrame },
              event
            )
          },
          onRequest: (listener: (request: DispatchRendererRuntimeRequest) => Promise<DispatchRendererRuntimeResponse> | DispatchRendererRuntimeResponse) => {
            runtimeListeners.add(listener)
            return () => { runtimeListeners.delete(listener) }
          }
        }
      }
    })
    electronHarness.onChannelEvent(DISPATCH_MCP_RUNTIME_REQUEST_CHANNEL, (requestId, request) => {
      const id = requestId as string
      const req = request as DispatchRendererRuntimeRequest
      const listener = [...runtimeListeners][0]
      if (!listener) return
      void Promise.resolve(listener(req)).then((response) => {
        electronHarness.ipcListeners.get(DISPATCH_MCP_RUNTIME_RESULT_CHANNEL)?.(
          { sender: win.webContents, senderFrame: win.webContents.mainFrame },
          id,
          response
        )
      })
    })
    electronHarness.onChannelEvent(DISPATCH_RUNS_CHANGED_CHANNEL, (snapshot) => {
      pushedSnapshots.push(snapshot as DesktopLiveRunsSnapshot)
    })
    stopBridge = startDispatchRuntimeBridge()

    // Start a live manual-mode collaboration room turn whose adapter send never resolves until aborted.
    vi.spyOn(adapterRegistry, 'get').mockReturnValue({
      getStatus: () => 'online',
      onMessage: (_listener: (msg: IncomingMessage) => void) => () => {},
      sendMessage: vi.fn((_msg: OutgoingMessage) => new Promise<SendReceipt>(() => {}))
    } as unknown as PlatformAdapter)
    const room = addRoom('Launch Room', ['muse', 'dot'], 'manual', 6)
    void submitBrief(room.id, '@Muse Draft launch plan')
    expect(isRoomRunning(room.id)).toBe(true)

    // Simulate a stale renderer entry for an idle bot (its `end` event was missed).
    electronHarness.ipcListeners.get(DISPATCH_MCP_RUN_EVENT_CHANNEL)?.(
      { sender: win.webContents, senderFrame: win.webContents.mainFrame },
      {
        op: 'upsert',
        run: {
          runId: 'bot:bot-idle',
          kind: 'bot',
          botId: 'bot-idle',
          botName: 'Idle Bot',
          platformId: 'dot',
          accountId: 'acc-idle',
          agentId: 'agent-private',
          sessionId: 'sess-secret-idle',
          phase: 'streaming'
        }
      } satisfies DispatchRunLifecycleEvent
    )

    // 1. Local desktop list sees every run with no token, and never leaks internal correlation ids.
    const local = await listLocalRuns()
    const localIds = local.runs.map((r) => r.runId)
    expect(localIds).toEqual(expect.arrayContaining(['bot:bot-active', 'bot:bot-idle', `room:${room.id}`]))
    expect(local.stuckThresholdMs).toBeGreaterThan(0)
    for (const row of local.runs) {
      expect(row).not.toHaveProperty('accountId')
      expect(row).not.toHaveProperty('agentId')
      expect(row).not.toHaveProperty('sessionId')
      expect(row).not.toHaveProperty('ownerWebContentsId')
    }
    expect(JSON.stringify(local)).not.toContain('sess-secret')
    expect(JSON.stringify(local)).not.toContain('acc-active')

    // 2. Sender validation: subframe and non-primary WebContents are rejected on both local channels.
    const listHandler = electronHarness.ipcHandlers.get(DISPATCH_RUNS_LIST_CHANNEL)!
    const stopHandler = electronHarness.ipcHandlers.get(DISPATCH_RUNS_STOP_CHANNEL)!
    expect(() => listHandler({ sender: win.webContents, senderFrame: { id: 999 } })).toThrow('Desktop window required')
    expect(() => listHandler({ sender: win.webContents, senderFrame: undefined })).toThrow('Desktop window required')
    await expect(
      Promise.resolve().then(() => stopHandler({ sender: { id: 404, mainFrame: {} }, senderFrame: {} }, 'bot:bot-active'))
    ).rejects.toThrow('Desktop window required')

    // 3. External MCP list_active_runs / stop_run still enforce token scope and manage=deny (#303 regression check).
    await dispatchIpc({
      op: 'setAllowlist',
      targets: [
        { accountId: 'acc-1', agentId: 'agent-public' },
        { accountId: 'acc-1', agentId: 'agent-private' }
      ]
    })
    const issued = await dispatchIpc({
      op: 'issueToken',
      label: 'Public Only',
      targets: [{ accountId: 'acc-1', agentId: 'agent-public' }]
    })
    const started = await dispatchIpc({ op: 'start' })
    const client = await connectMcp(started.runtime.mcpUrl!, issued.issuedToken!.token)
    clients.push(client)

    const scoped = parseResult(await client.callTool({ name: 'list_active_runs', arguments: {} }))
    // None of the local bot/room runs match the token's (acc-1, agent-public) scope.
    expect(scoped['runs']).toEqual([])

    const externalStop = await client.callTool({ name: 'stop_run', arguments: { run_id: 'bot:bot-active' } })
    expect(externalStop.isError).toBe(true)
    expect(parseResult(externalStop)['error']).toBe('policy_denied')
    expect((await dispatchIpc({ op: 'listPendingDecisions' })).decisions ?? []).toHaveLength(0)
    expect(getActiveRunsRegistry().get('bot:bot-active')).toBeDefined()

    // 4. Stopping an idle bot is a clean no-op: `cancelGeneration` is never called (no outbox pause).
    const cancelSpy = vi.spyOn(useBotStore.getState(), 'cancelGeneration').mockResolvedValue(undefined)
    const idleStop = await stopLocalRun('bot:bot-idle')
    expect(idleStop).toEqual({ ok: true, stopped: false, code: 'not_found' })
    expect(cancelSpy).not.toHaveBeenCalled()
    expect(getActiveRunsRegistry().get('bot:bot-idle')).toBeUndefined()

    // 5. Stopping the active bot run delegates to `cancelGeneration` exactly like `stop_run`.
    const botStop = await stopLocalRun('bot:bot-active')
    expect(botStop).toEqual({ ok: true, stopped: true })
    expect(cancelSpy).toHaveBeenCalledTimes(1)
    expect(cancelSpy).toHaveBeenCalledWith('bot-active')
    expect(getActiveRunsRegistry().get('bot:bot-active')).toBeUndefined()

    // 6. Stopping the room turn calls `stopRoom` and preserves the room's manual mode.
    const roomStop = await stopLocalRun(`room:${room.id}`)
    expect(roomStop).toEqual({ ok: true, stopped: true })
    expect(isRoomRunning(room.id)).toBe(false)
    expect(useRooms.getState().rooms.find((r) => r.id === room.id)?.mode).toBe('manual')
    expect(getActiveRunsRegistry().get(`room:${room.id}`)).toBeUndefined()

    // 7. Main-owned delegated runs appear locally and are aborted via the server's stopLocalRun hook.
    await dispatchIpc({ op: 'setCategoryPolicy', category: 'send', policy: 'allow' })
    const delegated = client.callTool({
      name: 'delegate_task',
      arguments: { agent_id: 'acc-1:agent-public', task: 'long running task' }
    })
    let delegatedRunId = ''
    await vi.waitFor(async () => {
      const snapshot = await listLocalRuns()
      const match = snapshot.runs.find((r) => r.runId.startsWith('dispatch:'))
      expect(match).toBeDefined()
      delegatedRunId = match!.runId
    })
    const delegatedStop = await stopLocalRun(delegatedRunId)
    expect(delegatedStop).toEqual({ ok: true, stopped: true })
    expect(delegatedSignal?.aborted).toBe(true)
    expect(parseResult(await delegated)['status']).toBe('failed')
    releaseDelegated?.()

    // 8. Change pushes were emitted to the primary window as runs started and ended.
    await vi.waitFor(() => expect(pushedSnapshots.length).toBeGreaterThan(0))
    expect(pushedSnapshots.at(-1)!.runs).toEqual([])
  })
})
