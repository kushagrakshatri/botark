import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { electronHarness } from './harness/electronMock'

vi.mock('electron', async () => {
  const { getElectronMockModule } = await import('./harness/electronMock')
  return getElectronMockModule()
})

vi.mock('@main/grok/grokSandAuth', () => ({
  listGrokAccountIds: () => [],
  loadGrokCredential: async () => null,
  extractAccountHandleFromJwt: () => undefined
}))

import { adapterRegistry } from '@adapters/registry'
import type { IncomingMessage, OutgoingMessage, PlatformAdapter, SendReceipt } from '@adapters/types'
import {
  registerDispatchMcpIpc,
  resetDispatchMcpForTests,
  setDispatchTunnelEnabled,
  stopDispatchConnector
} from '@main/mcp/dispatchIpc'
import {
  DISPATCH_MCP_CHANNEL,
  makeBotArkDispatchAgentId,
  type DispatchMcpRequest,
  type DispatchMcpStateView
} from '@shared/dispatchMcp'
import { resetRoomArtifactStoreForTests, roomArtifactStore } from '@/rooms/roomArtifactRuntime'
import { addRoom, stopRoom, submitBrief, useRooms } from '@/rooms/roomStore'
import { roomWorkScope } from '@/rooms/roomWorkScope'
import { useBotStore } from '@/store/botStore'
import type { Bot, BotAccount } from '@/types'

function ipc(request: DispatchMcpRequest): Promise<DispatchMcpStateView> {
  return electronHarness.invokeIpc(DISPATCH_MCP_CHANNEL, request)
}

async function connectMcp(url: string, token: string): Promise<Client> {
  const client = new Client({ name: 'e2e-team-dispatch-peer', version: '1.0.0' })
  await client.connect(
    new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } }
    })
  )
  return client
}

function parseToolResult(result: Awaited<ReturnType<Client['callTool']>>): Record<string, unknown> {
  return JSON.parse((result.content as Array<{ text: string }>)[0]!.text) as Record<string, unknown>
}

describe('E2E: Team mode handoff, artifact evidence, and dispatch lease final gate', () => {
  const clients: Client[] = []

  beforeEach(() => {
    electronHarness.reset()
    resetDispatchMcpForTests()
    resetRoomArtifactStoreForTests()
    useRooms.setState({
      rooms: [],
      speakers: {},
      activeSpeakers: {},
      liveReplies: {},
      turnProgress: {},
      errors: {},
      roundLimitPauses: {},
      slackDestinations: {},
      externalAudiences: {}
    })
    useBotStore.setState({
      bots: [],
      accounts: {},
      messages: {},
      activity: {},
      typing: {},
      groups: [{ id: 'g1', name: 'Workspace' }]
    })

    const win = electronHarness.ensurePrimaryWindow()
    setDispatchTunnelEnabled(false)
    registerDispatchMcpIpc(() => win as unknown as Electron.BrowserWindow)

    vi.stubGlobal('window', {
      electron: {
        dispatchMcp: {
          request: (req: DispatchMcpRequest) => electronHarness.invokeIpc(DISPATCH_MCP_CHANNEL, req)
        }
      }
    })
  })

  afterEach(async () => {
    for (const room of useRooms.getState().rooms) stopRoom(room.id)
    for (const client of clients.splice(0)) await client.close().catch(() => undefined)
    await stopDispatchConnector()
    resetDispatchMcpForTests()
    resetRoomArtifactStoreForTests()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  afterAll(() => {
    electronHarness.cleanup()
  })

  it('holds [FINAL] as checkpoint when same-goal lease is active or PR claim mismatches, and closes once released with matching evidence', async () => {
    // 1. Start real local ephemeral loopback Dispatch MCP server with isolated temp store.
    const allowTarget = { accountId: 'acc_lead', agentId: makeBotArkDispatchAgentId('bot_lead') }
    await ipc({ op: 'setAllowlist', targets: [allowTarget] })
    const issued = await ipc({ op: 'issueToken', label: 'Peer', targets: [allowTarget] })
    const peerToken = issued.issuedToken!.token
    const started = await ipc({ op: 'start' })
    expect(started.runtime.running).toBe(true)
    expect(started.runtime.mcpUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/)

    const peerMcp = await connectMcp(started.runtime.mcpUrl!, peerToken)
    clients.push(peerMcp)

    // Keep an unrelated-scope lease active throughout to prove scope isolation.
    const unrelatedScope = roomWorkScope('room_unrelated', 'task_unrelated')
    const unrelatedClaim = parseToolResult(
      await peerMcp.callTool({
        name: 'claim_resource',
        arguments: {
          kind: 'pull_request',
          target: 'org/repo#999',
          reason: 'unrelated room merge',
          scope: unrelatedScope
        }
      })
    )
    expect(unrelatedClaim['granted']).toBe(true)

    // 2. Wire deterministic local scripted fake bots through production adapterRegistry + roomStore.
    const accounts: Record<string, BotAccount> = {
      acc_lead: { id: 'acc_lead', platformId: 'dot', displayName: 'Lead', handle: '@lead', status: 'online' },
      acc_peer: { id: 'acc_peer', platformId: 'dot', displayName: 'Peer', handle: '@peer', status: 'online' }
    }
    const bots: Bot[] = [
      {
        id: 'bot_lead',
        name: 'Lead',
        emoji: '🤖',
        description: '',
        platformId: 'dot',
        groupId: 'g1',
        accountIds: ['acc_lead'],
        activeAccountId: 'acc_lead',
        memory: [],
        notes: '',
        createdAt: 1,
        unread: 0
      },
      {
        id: 'bot_peer',
        name: 'Peer',
        emoji: '🤖',
        description: '',
        platformId: 'dot',
        groupId: 'g1',
        accountIds: ['acc_peer'],
        activeAccountId: 'acc_peer',
        memory: [],
        notes: '',
        createdAt: 1,
        unread: 0
      }
    ]
    useBotStore.setState({ bots, accounts, activity: {}, typing: {} })

    const listeners = new Set<(msg: IncomingMessage) => void>()
    const calledBy: string[] = []
    let msgSeq = 0
    let leadTurn = 0
    let peerPromptScope: string | undefined
    let sameGoalFence: number | undefined
    let leadPostHandoffPrompt = ''

    const fakeAdapter = {
      id: 'dot',
      getStatus: () => 'online',
      onMessage: (listener: (msg: IncomingMessage) => void) => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
      sendMessage: async (m: OutgoingMessage): Promise<SendReceipt> => {
        const botId = m.accountId === 'acc_lead' ? 'bot_lead' : 'bot_peer'
        calledBy.push(botId)
        let text: string
        if (botId === 'bot_lead') {
          leadTurn++
          if (leadTurn === 1) {
            text = '[HANDOFF] ["bot_peer"]\n@Peer please prepare PR #42 and hold the PR lock while merging.'
          } else if (leadTurn === 2) {
            leadPostHandoffPrompt = m.text
            text = '[FINAL] {"evidence":["https://github.com/org/repo/pull/42"]}\nMerged PR #42 cleanly.'
          } else if (leadTurn === 3) {
            text = '[FINAL] {"evidence":["https://github.com/org/repo/pull/99"]}\nMerged PR #99.'
          } else {
            text = '[FINAL] {"evidence":["https://github.com/org/repo/pull/42"]}\nMerged PR #42.'
          }
        } else {
          // Peer extracts the room/task work scope from the real Team Board prompt and takes a real MCP lease.
          const scopeMatch = /^Work scope:\s*(\S+)$/m.exec(m.text)
          peerPromptScope = scopeMatch?.[1]
          expect(peerPromptScope).toBeTruthy()
          const claimed = parseToolResult(
            await peerMcp.callTool({
              name: 'claim_resource',
              arguments: {
                kind: 'pull_request',
                target: 'org/repo#42',
                reason: 'merging PR #42',
                scope: peerPromptScope!
              }
            })
          )
          expect(claimed['granted']).toBe(true)
          sameGoalFence = claimed['fencing_token'] as number
          text = '[RESULT]\nPR #42 ready and verified.\n[ARTIFACT] https://github.com/org/repo/pull/42'
        }
        m.onAccepted?.()
        const incoming: IncomingMessage = {
          id: `inc_${++msgSeq}`,
          conversationId: m.conversationId,
          accountId: m.accountId,
          text,
          sessionId: m.sessionId ?? `sess_${botId}`,
          createdAt: Date.now()
        }
        for (const listener of [...listeners]) listener(incoming)
        return { messageId: incoming.id, acceptedAt: Date.now(), sessionId: incoming.sessionId }
      }
    } as unknown as PlatformAdapter

    vi.spyOn(adapterRegistry, 'get').mockReturnValue(fakeAdapter)

    const room = addRoom('Team Dispatch Integration', ['bot_lead', 'bot_peer'], 'team', 8)

    // 3. Brief 1: Lead hands off to Peer; Peer contributes PR #42 artifact + holds same-goal lease;
    //    Lead's matching [FINAL] must be held as a checkpoint while the same-goal lease is active.
    await submitBrief(room.id, '@Lead coordinate PR #42')

    const afterBrief1 = useRooms.getState().rooms.find((r) => r.id === room.id)!
    const taskId = afterBrief1.board!.taskId
    const expectedScope = roomWorkScope(room.id, taskId)

    expect(calledBy).toEqual(['bot_lead', 'bot_peer', 'bot_lead'])
    expect(peerPromptScope).toBe(expectedScope)
    expect(sameGoalFence).toEqual(expect.any(Number))
    expect(leadPostHandoffPrompt).toContain('https://github.com/org/repo/pull/42')

    // Peer's concrete PR artifact is captured on both the Team Board and the artifact store.
    expect(afterBrief1.board?.items.find((i) => i.ownerBotId === 'bot_peer')).toMatchObject({
      status: 'done',
      taskId,
      artifactUrl: 'https://github.com/org/repo/pull/42'
    })
    expect(roomArtifactStore().listByTask(room.id, taskId)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'pr',
          createdByBotId: 'bot_peer',
          uri: 'https://github.com/org/repo/pull/42'
        })
      ])
    )

    // Real isolated lease store persisted both leases, and real listOpenWork IPC exposes both.
    const leaseFilePath = join(electronHarness.userDataDir, 'dispatch-leases.json')
    const persistedLeases = JSON.parse(await readFile(leaseFilePath, 'utf8')) as { leases: Array<{ key: string; scope?: string }> }
    expect(persistedLeases.leases.map((l) => l.key).sort()).toEqual([
      'pull_request:org/repo#42',
      'pull_request:org/repo#999'
    ])
    const openWorkBeforeRelease = (await ipc({ op: 'listOpenWork' })).openWork!
    expect(openWorkBeforeRelease.leases.map((l) => ({ key: l.key, scope: l.scope }))).toEqual(
      expect.arrayContaining([
        { key: 'pull_request:org/repo#42', scope: expectedScope },
        { key: 'pull_request:org/repo#999', scope: unrelatedScope }
      ])
    )

    // Same-goal active lease holds Lead's [FINAL] as a checkpoint instead of closing as done.
    expect(afterBrief1.board?.phase).not.toBe('done')
    expect(afterBrief1.board?.checkpoint?.kind).toBe('checkpoint')
    expect(afterBrief1.board?.checkpoint?.reasons).toEqual([
      'Peer holds the lock on pull_request:org/repo#42 (merging PR #42)'
    ])
    expect(afterBrief1.board?.verificationNotes).toBeUndefined()
    expect(afterBrief1.finalId).toBeUndefined()
    const brief1Last = afterBrief1.messages.at(-1)!
    expect(brief1Last.text.startsWith('[CHECKPOINT]')).toBe(true)
    expect(brief1Last.final).toBeUndefined()

    // 4. Release the same-goal lease via real MCP release_resource; unrelated lease stays active.
    const released = parseToolResult(
      await peerMcp.callTool({
        name: 'release_resource',
        arguments: {
          kind: 'pull_request',
          target: 'org/repo#42',
          fencing_token: sameGoalFence!
        }
      })
    )
    expect(released).toEqual({ released: true })

    const openWorkAfterRelease = (await ipc({ op: 'listOpenWork' })).openWork!
    expect(openWorkAfterRelease.leases.map((l) => ({ key: l.key, scope: l.scope }))).toEqual([
      { key: 'pull_request:org/repo#999', scope: unrelatedScope }
    ])

    // 5. Same-task routed follow-up with a mismatched PR claim (#99 instead of recorded #42) is held as a checkpoint.
    calledBy.length = 0
    await submitBrief(room.id, 'go ahead')

    const afterMismatch = useRooms.getState().rooms.find((r) => r.id === room.id)!
    expect(calledBy).toEqual(['bot_lead'])
    expect(afterMismatch.board?.taskId).toBe(taskId)
    expect(afterMismatch.board?.brief).toBe('@Lead coordinate PR #42')
    expect(afterMismatch.board?.phase).not.toBe('done')
    expect(afterMismatch.board?.checkpoint?.kind).toBe('checkpoint')
    expect(afterMismatch.board?.checkpoint?.reasons).toEqual(['done claim without recorded evidence'])
    expect(afterMismatch.board?.verificationNotes).toBeUndefined()
    expect(afterMismatch.finalId).toBeUndefined()
    const mismatchLast = afterMismatch.messages.at(-1)!
    expect(mismatchLast.text.startsWith('[CHECKPOINT]')).toBe(true)
    expect(mismatchLast.final).toBeUndefined()

    // 6. Same-task routed follow-up with matching PR #42 evidence closes cleanly as done, ignoring the unrelated-scope lease.
    calledBy.length = 0
    await submitBrief(room.id, 'proceed')

    const afterClose = useRooms.getState().rooms.find((r) => r.id === room.id)!
    expect(calledBy).toEqual(['bot_lead'])
    expect(afterClose.board?.taskId).toBe(taskId)
    expect(afterClose.board?.phase).toBe('done')
    expect(afterClose.board?.checkpoint).toBeUndefined()
    expect(afterClose.board?.verificationNotes).toBeUndefined()
    const finalMsg = afterClose.messages.at(-1)!
    expect(afterClose.finalId).toBe(finalMsg.id)
    expect(finalMsg.final).toBe(true)
    expect(finalMsg.text).toContain('Merged PR #42.')
    expect(finalMsg.text.startsWith('[CHECKPOINT]')).toBe(false)

    // Confirm the unrelated-scope lease is still held in Dispatch IPC and was ignored by the final gate.
    const openWorkAfterClose = (await ipc({ op: 'listOpenWork' })).openWork!
    expect(openWorkAfterClose.leases).toEqual([
      expect.objectContaining({ key: 'pull_request:org/repo#999', scope: unrelatedScope })
    ])

    // Clean up the unrelated lease before teardown.
    expect(
      parseToolResult(
        await peerMcp.callTool({
          name: 'release_resource',
          arguments: {
            kind: 'pull_request',
            target: 'org/repo#999',
            fencing_token: unrelatedClaim['fencing_token'] as number
          }
        })
      )
    ).toEqual({ released: true })
  })
})
