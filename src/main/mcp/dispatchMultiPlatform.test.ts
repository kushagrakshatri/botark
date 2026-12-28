import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BrowserWindow } from 'electron'
import {
  DISPATCH_MCP_CHANNEL,
  makeBotArkDispatchAgentId,
  type DispatchMcpRequest,
  type DispatchMcpStateView,
  type DispatchRendererBotSnapshot
} from '@shared/dispatchMcp'

const mocks = vi.hoisted(() => ({
  confirm: vi.fn(),
  handle: vi.fn(),
  userDataDir: '',
  runGrokRpc: vi.fn(),
  listRendererBots: vi.fn<() => Promise<DispatchRendererBotSnapshot[]>>(),
  runRendererBotTask: vi.fn<
    (params: { taskId: string; botId: string; accountId: string; task: string }, signal?: AbortSignal) => Promise<string>
  >()
}))

vi.mock('./cloudflaredTunnel', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./cloudflaredTunnel')>()),
  startCloudflaredQuickTunnel: vi.fn(),
  startCloudflaredNamedTunnel: vi.fn(),
  stopCloudflaredTunnel: vi.fn()
}))

vi.mock('electron', () => ({
  BrowserWindow: {},
  ipcMain: { handle: mocks.handle, on: vi.fn() },
  dialog: { showMessageBox: mocks.confirm },
  app: { getPath: () => mocks.userDataDir, getLocale: () => 'en-US', isReady: () => false }
}))

vi.mock('../grok/grokRpc', () => ({ runGrokRpc: mocks.runGrokRpc, isGrokMemberBusy: () => false }))
vi.mock('../grok/grokSandAuth', () => ({
  listGrokAccountIds: () => ['acc-grok'],
  loadGrokCredential: async () => ({ tokens: { accessToken: 'tok', selectedTeamId: 'team-1' } }),
  extractAccountHandleFromJwt: () => 'grok@example.com'
}))

vi.mock('./dispatchRuntimeBridge', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./dispatchRuntimeBridge')>()),
  listRendererBots: (...args: Parameters<typeof mocks.listRendererBots>) => mocks.listRendererBots(...args),
  runRendererBotTask: (...args: Parameters<typeof mocks.runRendererBotTask>) => mocks.runRendererBotTask(...args)
}))

import {
  registerDispatchMcpIpc,
  resetDispatchMcpForTests,
  setDispatchTunnelEnabled,
  stopDispatchConnector
} from './dispatchIpc'

const sender = { mainFrame: {} }
const win = { webContents: sender, isDestroyed: () => false }
let registeredHandler: ((event: unknown, request: DispatchMcpRequest) => Promise<unknown>) | undefined

function ipc(request: DispatchMcpRequest): Promise<DispatchMcpStateView> {
  registeredHandler ??= mocks.handle.mock.calls.find((call) => call[0] === DISPATCH_MCP_CHANNEL)?.[1]
  if (!registeredHandler) throw new Error('IPC handler not registered')
  return registeredHandler({ sender, senderFrame: sender.mainFrame }, request) as Promise<DispatchMcpStateView>
}

describe('dispatch MCP multi-platform routing', () => {
  let tempDir: string

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'botark-dispatch-multi-'))
    mocks.userDataDir = tempDir
    mocks.handle.mockReset()
    mocks.confirm.mockReset()
    mocks.confirm.mockResolvedValue({ response: 1 })
    mocks.runGrokRpc.mockReset()
    mocks.runGrokRpc.mockImplementation(async (req: { op: string; method?: string }) => {
      if (req.op === 'listAgents') {
        return {
          ok: true,
          data: { agents: [{ agentId: 'grok-1', name: 'Grok Researcher', description: 'xAI agent' }] }
        }
      }
      if (req.method === 'StartFreshGrokBotConversation') return { ok: true, data: { sessionId: 'sess_1' } }
      if (req.op === 'sendUserMessage') return { ok: true }
      if (req.op === 'watchUntilReply') return { ok: true, data: { messages: [{ text: 'grok reply' }] } }
      return { ok: true, data: {} }
    })
    mocks.listRendererBots.mockReset()
    mocks.listRendererBots.mockResolvedValue([
      {
        botId: 'hark-bot',
        accountId: 'acc-hark',
        name: 'Hark Browser',
        platformId: 'hark',
        online: true,
        description: 'Hark · researcher@example.com',
        accountLabel: 'researcher@example.com'
      },
      {
        botId: 'agy-bot',
        accountId: 'acc-agy',
        name: 'Antigravity Dev',
        platformId: 'antigravity',
        online: true,
        description: 'Antigravity · dev@example.com',
        accountLabel: 'dev@example.com'
      }
    ])
    mocks.runRendererBotTask.mockReset()
    mocks.runRendererBotTask.mockImplementation(async ({ botId, task }) => `renderer:${botId}:${task}`)

    registeredHandler = undefined
    resetDispatchMcpForTests()
    setDispatchTunnelEnabled(false)
    registerDispatchMcpIpc(() => win as unknown as BrowserWindow)
  })

  afterEach(async () => {
    await stopDispatchConnector()
    resetDispatchMcpForTests()
    await rm(tempDir, { recursive: true, force: true })
  })

  it('merges Grok and renderer bots in listAgents / list_agents and routes botark_ tasks to runRendererBotTask', async () => {
    const listedAll = await ipc({ op: 'listAgents' })
    expect(listedAll.agents?.map((a) => a.id)).toEqual([
      'acc-grok:grok-1',
      `acc-hark:${makeBotArkDispatchAgentId('hark-bot')}`,
      `acc-agy:${makeBotArkDispatchAgentId('agy-bot')}`
    ])

    await ipc({
      op: 'setAllowlist',
      targets: [
        { accountId: 'acc-grok', agentId: 'grok-1' },
        { accountId: 'acc-hark', agentId: makeBotArkDispatchAgentId('hark-bot') }
      ]
    })
    await ipc({ op: 'setCategoryPolicy', category: 'send', policy: 'allow' })
    const started = await ipc({ op: 'start' })
    const mcpUrl = started.runtime.mcpUrl!
    const token = started.token!

    const callTool = async (name: string, args: Record<string, unknown>) => {
      const res = await fetch(mcpUrl, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream'
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
      })
      expect(res.status).toBe(200)
      const body = (await res.json()) as { result: { isError?: boolean; content: Array<{ text: string }> } }
      return JSON.parse(body.result.content[0]!.text) as Record<string, unknown>
    }

    const mcpAgents = await callTool('list_agents', {})
    expect(mcpAgents['agents']).toEqual([
      { id: 'acc-grok:grok-1', name: 'Grok Researcher', description: 'xAI agent' },
      {
        id: 'acc-hark:botark_hark-bot',
        name: 'Hark Browser',
        description: 'Hark · researcher@example.com',
        platform: 'hark',
        online: true
      }
    ])

    const harkRes = await callTool('delegate_task', {
      agent_id: 'acc-hark:botark_hark-bot',
      task: 'check pricing'
    })
    expect(harkRes).toMatchObject({ status: 'completed', result: 'renderer:hark-bot:check pricing' })
    expect(mocks.runRendererBotTask).toHaveBeenCalledWith(
      expect.objectContaining({ botId: 'hark-bot', accountId: 'acc-hark', task: 'check pricing' }),
      expect.any(AbortSignal)
    )

    const grokRes = await callTool('delegate_task', {
      agent_id: 'acc-grok:grok-1',
      task: 'quick fact'
    })
    expect(grokRes).toMatchObject({ status: 'completed', result: 'grok reply' })
  })
})
