import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { adapterRegistry } from '@adapters/registry'
import type {
  AdapterEvent,
  AdapterListener,
  ConnectionStatus,
  IncomingMessage,
  OutgoingMessage,
  PlatformAccount,
  PlatformAdapter,
  PlatformId,
  SendReceipt
} from '@adapters/types'
import type {
  TeamAdapterCallbackEvent,
  TeamExecuteTurnCommand,
  TeamUserIntent
} from '@shared/teamEngine'
import { buildPeerTurnPrompt } from '../../../main/team/engine'
import { createInitialTeamRoomState } from '../../../main/team/reducer'
import { useBotStore } from '@/store/botStore'
import type { Bot, BotAccount } from '@/types'
import { activeRoomAccounts, roomTurnLockKey } from './roomLocks'
import {
  clearTeamViewRuntimeForTests,
  executeRendererTeamTurn,
  formatCollabRoomWorkingActivity,
  forwardLateTeamAdapterMessage,
  forwardTeamHeartbeat,
  projectTeamStateToRoomBoard,
  registerKnownTeamSessions,
  setTeamBridgeOverrideForTests
} from './teamEngineView'
import {
  addMemberToRoom,
  addRoom,
  appendSpontaneousBotMessage,
  clearRoomTranscript,
  deleteRoom,
  forwardCorrelatedRoomReply,
  moveMemberToRoom,
  removeMember,
  resetTeamEngineViewSeqForTests,
  useRooms
} from './roomStore'

class TestAdapter implements PlatformAdapter {
  readonly id: PlatformId
  readonly name: string
  completionRule?: PlatformAdapter['completionRule']
  private readonly listeners = new Set<AdapterListener>()
  status: ConnectionStatus = 'online'
  connectCalls = 0
  readonly sent: OutgoingMessage[] = []
  onSend: (msg: OutgoingMessage, emit: (ev: AdapterEvent) => void) => Promise<SendReceipt>

  constructor(
    id: PlatformId,
    onSend: (msg: OutgoingMessage, emit: (ev: AdapterEvent) => void) => Promise<SendReceipt>
  ) {
    this.id = id
    this.name = id
    this.onSend = onSend
  }

  async listAccounts(): Promise<PlatformAccount[]> {
    return []
  }

  async connect(): Promise<ConnectionStatus> {
    this.connectCalls++
    this.status = 'online'
    return 'online'
  }

  async disconnect(): Promise<void> {
    this.status = 'offline'
  }

  getStatus(): ConnectionStatus {
    return this.status
  }

  subscribe(listener: AdapterListener): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  onMessage(listener: (msg: IncomingMessage) => void): () => void {
    return this.subscribe((ev) => {
      if (ev.type === 'message') listener(ev.message)
    })
  }

  async sendMessage(message: OutgoingMessage): Promise<SendReceipt> {
    this.sent.push(message)
    return this.onSend(message, (ev) => {
      for (const l of this.listeners) l(ev)
    })
  }
}

const savedAdapters = new Map<PlatformId, PlatformAdapter | undefined>()
function installAdapter(adapter: PlatformAdapter) {
  if (!savedAdapters.has(adapter.id)) {
    savedAdapters.set(adapter.id, adapterRegistry.get(adapter.id))
  }
  adapterRegistry.register(adapter)
}

function makeCmd(overrides: Partial<TeamExecuteTurnCommand> = {}): TeamExecuteTurnCommand {
  return {
    roomId: 'room_1',
    roomTitle: 'Test Team Room',
    taskId: 'task_1',
    epoch: 1,
    wave: 1,
    attemptId: 'att_1',
    member: {
      botId: 'bot_grok',
      accountId: 'acc_grok',
      platform: 'grok',
      name: 'Grok'
    },
    prompt: 'Do the work',
    ...overrides
  }
}

beforeEach(() => {
  clearTeamViewRuntimeForTests()
  resetTeamEngineViewSeqForTests()
  activeRoomAccounts.clear()
  setTeamBridgeOverrideForTests(null)
  useRooms.setState({
    rooms: [],
    speakers: {},
    activeSpeakers: {},
    liveReplies: {},
    turnProgress: {},
    errors: {},
    roundLimitPauses: {}
  })
  const accounts: Record<string, BotAccount> = {
    acc_grok: { id: 'acc_grok', platformId: 'grok', displayName: 'Grok', handle: '@grok', status: 'online' },
    acc_hark: { id: 'acc_hark', platformId: 'hark', displayName: 'Hark', handle: '@hark', status: 'online' },
    acc_muse: { id: 'acc_muse', platformId: 'meta-muse', displayName: 'Muse', handle: '@muse', status: 'online' },
    acc_hermes: { id: 'acc_hermes', platformId: 'hermes', displayName: 'Hermes', handle: '@hermes', status: 'online' }
  }
  const bots: Bot[] = [
    { id: 'bot_grok', name: 'Grok', emoji: 'G', description: '', platformId: 'grok', groupId: 'g', accountIds: ['acc_grok'], activeAccountId: 'acc_grok', memory: [], notes: '', createdAt: 1, unread: 0 },
    { id: 'bot_hark', name: 'Hark', emoji: 'H', description: '', platformId: 'hark', groupId: 'g', accountIds: ['acc_hark'], activeAccountId: 'acc_hark', memory: [], notes: '', createdAt: 1, unread: 0 },
    { id: 'bot_muse', name: 'Muse', emoji: 'M', description: '', platformId: 'meta-muse', groupId: 'g', accountIds: ['acc_muse'], activeAccountId: 'acc_muse', memory: [], notes: '', createdAt: 1, unread: 0 },
    { id: 'bot_hermes', name: 'Hermes', emoji: 'E', description: '', platformId: 'hermes', groupId: 'g', accountIds: ['acc_hermes'], activeAccountId: 'acc_hermes', memory: [], notes: '', createdAt: 1, unread: 0 }
  ]
  useBotStore.setState({ bots, accounts, typing: {}, activity: {} })
})

afterEach(() => {
  clearTeamViewRuntimeForTests()
  activeRoomAccounts.clear()
  setTeamBridgeOverrideForTests(null)
  for (const [id, prev] of savedAdapters) {
    if (prev) adapterRegistry.register(prev)
    else (adapterRegistry as unknown as { adapters: Map<string, PlatformAdapter> }).adapters.delete(id)
  }
  savedAdapters.clear()
  vi.unstubAllGlobals()
})

describe('Item 4: executeRendererTeamTurn feature parity with memberReply', () => {
  it('creates a per-room Hark conversation when sessionId is missing and NEVER falls through to personal mainConversation on failure', async () => {
    const harkAdapter = new TestAdapter('hark', async (msg, emit) => {
      emit({
        type: 'message',
        message: {
          id: 'm_hark',
          conversationId: msg.conversationId,
          accountId: msg.accountId,
          sessionId: msg.sessionId,
          text: 'Checked myAT&T bill.',
          createdAt: Date.now(),
          turnLifecycle: 'completed'
        }
      })
      return { messageId: 'r1', acceptedAt: Date.now(), sessionId: msg.sessionId }
    })
    installAdapter(harkAdapter)

    // Case A: hark.rpc unavailable -> MUST fail with unavailable and NEVER call sendMessage
    vi.stubGlobal('window', { electron: {} })
    const failedEvents: TeamAdapterCallbackEvent[] = []
    await executeRendererTeamTurn(
      makeCmd({
        attemptId: 'att_hark_fail',
        member: { botId: 'bot_hark', accountId: 'acc_hark', platform: 'hark', name: 'Hark' }
      }),
      (ev) => failedEvents.push(ev)
    )
    expect(harkAdapter.sent).toHaveLength(0)
    expect(failedEvents[0]).toMatchObject({ type: 'failed', reason: 'unavailable' })

    // Case B: hark.rpc creates per-room conversation -> sendMessage receives the created conversationId
    const rpcSpy = vi.fn(async () => ({ ok: true, data: { conversationId: 'conv_room_isolated_42' } }))
    vi.stubGlobal('window', { electron: { hark: { rpc: rpcSpy } } })
    const okEvents: TeamAdapterCallbackEvent[] = []
    const allocated: Array<{ roomId: string; botId: string; sessionId: string }> = []
    await executeRendererTeamTurn(
      makeCmd({
        attemptId: 'att_hark_ok',
        member: { botId: 'bot_hark', accountId: 'acc_hark', platform: 'hark', name: 'Hark' }
      }),
      (ev) => okEvents.push(ev),
      undefined,
      {
        roomTitle: 'Billing Team',
        onSessionAllocated: (roomId, botId, sessionId) => allocated.push({ roomId, botId, sessionId })
      }
    )
    expect(rpcSpy).toHaveBeenCalledWith({
      accountId: 'acc_hark',
      op: 'createConversation',
      title: 'Billing Team'
    })
    expect(harkAdapter.sent).toHaveLength(1)
    expect(harkAdapter.sent[0]!.sessionId).toBe('conv_room_isolated_42')
    expect(allocated).toEqual([{ roomId: 'room_1', botId: 'bot_hark', sessionId: 'conv_room_isolated_42' }])
    expect(okEvents.find((e) => e.type === 'completed')).toMatchObject({
      type: 'completed',
      sessionId: 'conv_room_isolated_42'
    })
  })

  it('gives Hark (refusesRoomFrame) plain natural-language prompt and includes file references', () => {
    const state = createInitialTeamRoomState('room_ref')
    state.taskId = 'task_ref'
    state.brief = 'Review attached bill'
    state.messages.push({
      id: 'u1',
      author: 'User',
      text: 'See bill',
      createdAt: 1000,
      references: [{ label: 'bill.pdf', text: 'Amount due: $120.95' }]
    })

    const harkPrompt = buildPeerTurnPrompt(
      state,
      { botId: 'bot_hark', accountId: 'acc_hark', platform: 'hark', name: 'Hark' },
      'Verify $120.95'
    )
    expect(harkPrompt).not.toContain('Do not emit control tags')
    expect(harkPrompt).not.toContain('@Hark')
    expect(harkPrompt).toContain('[Attachment: bill.pdf]')
    expect(harkPrompt).toContain('Amount due: $120.95')

    const grokPrompt = buildPeerTurnPrompt(
      state,
      { botId: 'bot_grok', accountId: 'acc_grok', platform: 'grok', name: 'Grok' },
      'Cross-check Gmail'
    )
    expect(grokPrompt).toContain('Your assignment (@Grok)')
    expect(grokPrompt).toContain('Work scope (for claim_resource): room:room_ref/task:task_ref')
    expect(grokPrompt).toContain('[Attachment: bill.pdf]')
  })

  it('calls Muse startSession, isolates Hermes hermesSessionKey, accumulates multi-bubble replies, and cleans reply text', async () => {
    const startSessionSpy = vi.fn(async () => ({ sessionId: 'muse_sess_99' }))
    vi.stubGlobal('window', { electron: { muse: { startSession: startSessionSpy } } })

    const museAdapter = new TestAdapter('meta-muse', async (msg, emit) => {
      emit({
        type: 'message',
        message: {
          id: 'b1',
          conversationId: msg.conversationId,
          accountId: msg.accountId,
          text: 'Bubble one findings.',
          createdAt: 1000
        }
      })
      emit({
        type: 'message',
        message: {
          id: 'b2',
          conversationId: msg.conversationId,
          accountId: msg.accountId,
          text: 'Bubble two conclusion.',
          createdAt: 1001,
          turnLifecycle: 'completed'
        }
      })
      return { messageId: 'r_m', acceptedAt: 1002, sessionId: msg.sessionId }
    })
    installAdapter(museAdapter)

    const museEvents: TeamAdapterCallbackEvent[] = []
    await executeRendererTeamTurn(
      makeCmd({
        attemptId: 'att_muse',
        member: { botId: 'bot_muse', accountId: 'acc_muse', platform: 'meta-muse', name: 'Muse' }
      }),
      (ev) => museEvents.push(ev)
    )
    expect(startSessionSpy).toHaveBeenCalledWith('acc_muse')
    expect(museAdapter.sent[0]!.sessionId).toBe('muse_sess_99')
    const completed = museEvents.find((e) => e.type === 'completed')
    expect(completed?.type === 'completed' ? completed.text : '').toBe(
      'Bubble one findings.\n\nBubble two conclusion.'
    )

    // Hermes hermesSessionKey isolation
    const hermesAdapter = new TestAdapter('hermes', async (msg, emit) => {
      emit({
        type: 'message',
        message: {
          id: 'h1',
          conversationId: msg.conversationId,
          accountId: msg.accountId,
          text: 'Hermes answer',
          createdAt: 1000,
          turnLifecycle: 'completed'
        }
      })
      return { messageId: 'r_h', acceptedAt: 1001 }
    })
    installAdapter(hermesAdapter)
    await executeRendererTeamTurn(
      makeCmd({
        roomId: 'room_iso',
        attemptId: 'att_hermes',
        member: { botId: 'bot_hermes', accountId: 'acc_hermes', platform: 'hermes', name: 'Hermes' }
      }),
      () => undefined
    )
    expect(hermesAdapter.sent[0]!.hermesSessionKey).toBe('room_iso-bot_hermes')
  })

  it('supports workspace [TOOL] execution, portal for Hark, activeAccounts lock, adapter.connect(), and active Grok heartbeats', async () => {
    // 1. Workspace [TOOL] execution + adapter.connect() when offline
    const runToolSpy = vi.fn(async () => 'README contents: hello')
    let grokOnEventListener: ((ev: unknown) => void) | undefined
    vi.stubGlobal('window', {
      electron: {
        workspace: {
          manage: vi.fn(async () => ({
            tools: [{ name: 'read_file', description: 'Read file', inputSchema: {} }]
          })),
          run: runToolSpy
        },
        grok: {
          onEvent: (fn: (ev: unknown) => void) => {
            grokOnEventListener = fn
            return () => {
              grokOnEventListener = undefined
            }
          }
        }
      }
    })

    let turnCall = 0
    const grokAdapter = new TestAdapter('grok', async (msg, emit) => {
      turnCall++
      // Simulate Grok main-process activity & stream progress events while turn is active
      grokOnEventListener?.({
        type: 'activity',
        accountId: 'acc_grok',
        agentId: '',
        busy: true,
        activityText: 'Browsing web'
      })
      // Also verify forwardTeamHeartbeat reaches activeTurnMeta!
      forwardTeamHeartbeat('acc_grok', undefined, 'Streaming')
      if (turnCall === 1) {
        emit({
          type: 'message',
          message: {
            id: 'tool_req_1',
            conversationId: msg.conversationId,
            accountId: msg.accountId,
            text: '[TOOL] {"name":"read_file","args":{"path":"README.md"}}',
            createdAt: 1000
          }
        })
      } else {
        emit({
          type: 'message',
          message: {
            id: 'final_after_tool',
            conversationId: msg.conversationId,
            accountId: msg.accountId,
            text: 'Read README: hello',
            createdAt: 1001,
            turnLifecycle: 'completed'
          }
        })
      }
      return { messageId: `r_${turnCall}`, acceptedAt: 1000 }
    })
    grokAdapter.status = 'offline'
    installAdapter(grokAdapter)

    const reported: TeamAdapterCallbackEvent[] = []
    setTeamBridgeOverrideForTests({
      getState: async () => null,
      listStates: async () => [],
      syncRoster: async () => createInitialTeamRoomState('room_1'),
      sendIntent: async () => createInitialTeamRoomState('room_1'),
      reportAdapterEvent: (ev) => reported.push(ev),
      onStateChanged: () => () => undefined,
      onExecuteTurn: () => () => undefined,
      onCancelTurn: () => () => undefined
    })

    await executeRendererTeamTurn(makeCmd({ attemptId: 'att_tool' }), (ev) => reported.push(ev))
    expect(grokAdapter.connectCalls).toBe(1)
    expect(runToolSpy).toHaveBeenCalledWith(
      'room_1',
      'read_file',
      { path: 'README.md' },
      'Test Team Room',
      { botId: 'bot_grok', accountId: 'acc_grok' }
    )
    expect(grokAdapter.sent).toHaveLength(2)
    expect(grokAdapter.sent[0]!.text).toContain('To request one workspace tool')
    expect(grokAdapter.sent[1]!.text).toContain('README contents: hello')
    expect(reported.filter((e) => e.type === 'heartbeat').length).toBeGreaterThanOrEqual(2)
    expect(reported.find((e) => e.type === 'completed')).toMatchObject({
      type: 'completed',
      text: 'Read README: hello'
    })

    // 2. activeRoomAccounts lock rejects concurrent turn on same account
    const lockKey = roomTurnLockKey({ accountId: 'acc_grok' })
    activeRoomAccounts.add(lockKey)
    const lockedEvents: TeamAdapterCallbackEvent[] = []
    await executeRendererTeamTurn(makeCmd({ attemptId: 'att_locked' }), (ev) => lockedEvents.push(ev))
    expect(lockedEvents[0]).toMatchObject({ type: 'failed', reason: 'unavailable' })
    activeRoomAccounts.delete(lockKey)
  })
})

describe('Items 13, 14 & prose guards: post-reload late replies, roster/clear/delete intents, no prose board mutation', () => {
  it('routes post-reload late replies on persisted team sessions to TeamEngine (never 1-1 DM)', () => {
    const reported: TeamAdapterCallbackEvent[] = []
    setTeamBridgeOverrideForTests({
      getState: async () => null,
      listStates: async () => [],
      syncRoster: async () => createInitialTeamRoomState('room_reload'),
      sendIntent: async () => createInitialTeamRoomState('room_reload'),
      reportAdapterEvent: (ev) => reported.push(ev),
      onStateChanged: () => () => undefined,
      onExecuteTurn: () => () => undefined,
      onCancelTurn: () => () => undefined
    })

    // Simulate hydrated state after renderer reload (awaitingLateTurns is empty!)
    const hydrated = createInitialTeamRoomState('room_reload')
    hydrated.epoch = 2
    hydrated.taskId = 'task_r'
    hydrated.members = [
      { botId: 'bot_grok', accountId: 'acc_grok', platform: 'grok', name: 'Grok', sessionId: 'sess_persisted_7' }
    ]
    hydrated.items = [
      {
        id: 'i1',
        taskId: 'task_r',
        epoch: 1,
        wave: 1,
        attemptId: 'att_old',
        ownerBotId: 'bot_grok',
        ownerName: 'Grok',
        summary: 'Interrupted by renderer reload',
        status: 'stuck',
        lifecycle: 'unknown',
        sessionId: 'sess_persisted_7',
        artifactUrls: [],
        startedAt: 1000,
        lastHeartbeatAt: 1000,
        expiresAt: 60_000,
        updatedAt: 2000
      }
    ]
    registerKnownTeamSessions(hydrated)

    const swallowed = forwardLateTeamAdapterMessage({
      accountId: 'acc_grok',
      sessionId: 'sess_persisted_7',
      messageId: 'late_after_reload',
      text: 'Finished after reload!',
      turnLifecycle: 'completed'
    })
    expect(swallowed).toBe(true)
    expect(reported).toHaveLength(1)
    expect(reported[0]).toMatchObject({
      type: 'completed',
      roomId: 'room_reload',
      attemptId: 'att_old',
      epoch: 1
    })

    // Orphaned team-turn-* conversationId is also swallowed and never leaks to 1-1 DM
    expect(
      forwardLateTeamAdapterMessage({
        accountId: 'acc_grok',
        conversationId: 'team-turn-orphan_1',
        messageId: 'm_orphan',
        text: 'Orphaned reply'
      })
    ).toBe(true)
  })

  it('sends clear_room, delete_room, and syncRoster intents on transcript clear, room delete, and roster edits', () => {
    const intents: TeamUserIntent[] = []
    const rosterSyncs: Array<{ roomId: string; memberIds: string[] }> = []
    setTeamBridgeOverrideForTests({
      getState: async () => null,
      listStates: async () => [],
      syncRoster: async (roomId, members) => {
        rosterSyncs.push({ roomId, memberIds: members.map((m) => m.botId) })
        return createInitialTeamRoomState(roomId)
      },
      sendIntent: async (intent) => {
        intents.push(intent)
        return createInitialTeamRoomState(intent.roomId)
      },
      reportAdapterEvent: () => undefined,
      onStateChanged: () => () => undefined,
      onExecuteTurn: () => () => undefined,
      onCancelTurn: () => () => undefined
    })

    const roomA = addRoom('Team A', ['bot_grok', 'bot_hark'], 'team', 8)
    const roomB = addRoom('Team B', ['bot_muse', 'bot_hermes'], 'team', 8)
    expect(rosterSyncs.some((s) => s.roomId === roomA.id && s.memberIds.length === 2)).toBe(true)

    // addMemberToRoom, removeMember, moveMemberToRoom all sync roster
    expect(removeMember(roomA.id, 'bot_hark').ok).toBe(true)
    expect(rosterSyncs.at(-1)).toEqual({ roomId: roomA.id, memberIds: ['bot_grok'] })

    expect(addMemberToRoom(roomA.id, 'bot_hark').ok).toBe(true)
    expect(rosterSyncs.at(-1)).toEqual({ roomId: roomA.id, memberIds: ['bot_grok', 'bot_hark'] })

    expect(moveMemberToRoom(roomA.id, 'bot_hark', roomB.id).ok).toBe(true)
    expect(rosterSyncs.slice(-2)).toEqual([
      { roomId: roomA.id, memberIds: ['bot_grok'] },
      { roomId: roomB.id, memberIds: ['bot_muse', 'bot_hermes', 'bot_hark'] }
    ])

    // clearRoomTranscript sends clear_room intent
    clearRoomTranscript(roomA.id)
    expect(intents.some((i) => i.type === 'clear_room' && i.roomId === roomA.id)).toBe(true)

    // deleteRoom sends delete_room intent
    deleteRoom(roomA.id)
    expect(intents.some((i) => i.type === 'delete_room' && i.roomId === roomA.id)).toBe(true)
  })

  it('blocks forwardCorrelatedRoomReply and appendSpontaneousBotMessage from mutating team rooms from prose', () => {
    const room = addRoom('No Prose Team', ['bot_grok', 'bot_hark'], 'team', 8)
    useRooms.setState((s) => ({
      rooms: s.rooms.map((r) =>
        r.id === room.id
          ? {
              ...r,
              members: r.members.map((m) =>
                m.botId === 'bot_grok' ? { ...m, sessionId: 'sess_team_grok' } : m
              ),
              board: {
                taskId: 't1',
                brief: 'Test',
                phase: 'executing',
                wave: 1,
                items: [
                  {
                    id: 'i1',
                    ownerBotId: 'bot_grok',
                    ownerName: 'Grok',
                    summary: 'Working',
                    status: 'background',
                    sessionId: 'sess_team_grok',
                    updatedAt: Date.now()
                  }
                ],
                decisions: [],
                openQuestions: [],
                updatedAt: Date.now()
              }
            }
          : r
      )
    }))

    const forwarded = forwardCorrelatedRoomReply(
      'acc_grok',
      'sess_team_grok',
      '[CLAIM] deploy prod\n[FINAL] Done',
      'ref_1'
    )
    expect(forwarded).toBe(false)

    appendSpontaneousBotMessage('bot_grok', '[CLAIM] deploy prod\nAll done!', 'ref_2', {
      roomId: room.id,
      sessionId: 'sess_team_grok'
    })
    const after = useRooms.getState().rooms.find((r) => r.id === room.id)!
    expect(after.board?.items[0]?.status).toBe('background')
    expect(after.board?.claims).toBeUndefined()
    expect(after.messages).toHaveLength(0)
  })

  it('does not double-emit completed when adapterBridge forwards messages during an active executeRendererTeamTurn with a known sessionId', async () => {
    const reported: TeamAdapterCallbackEvent[] = []
    setTeamBridgeOverrideForTests({
      getState: async () => null,
      listStates: async () => [],
      syncRoster: async () => createInitialTeamRoomState('room_dup'),
      sendIntent: async () => createInitialTeamRoomState('room_dup'),
      reportAdapterEvent: (ev) => reported.push(ev),
      onStateChanged: () => () => undefined,
      onExecuteTurn: () => () => undefined,
      onCancelTurn: () => () => undefined
    })

    const startSessionSpy = vi.fn(async () => ({ sessionId: 'muse_known_sess_1' }))
    vi.stubGlobal('window', { electron: { muse: { startSession: startSessionSpy } } })

    const museAdapter = new TestAdapter('meta-muse', async (msg, emit) => {
      // Interim update on the known session while the turn is active
      emit({
        type: 'message',
        message: {
          id: 'm_interim_1',
          conversationId: msg.conversationId,
          accountId: msg.accountId,
          sessionId: msg.sessionId,
          text: 'Working on analysis...',
          createdAt: 1000,
          turnLifecycle: 'interim'
        }
      })
      // Final completed message on the known session while sendMessage is still resolving
      emit({
        type: 'message',
        message: {
          id: 'm_final_1',
          conversationId: msg.conversationId,
          accountId: msg.accountId,
          sessionId: msg.sessionId,
          text: 'Synthetic analysis complete.',
          createdAt: 1001,
          turnLifecycle: 'completed'
        }
      })
      return { messageId: 'r_muse_1', acceptedAt: 1002, sessionId: msg.sessionId }
    })
    installAdapter(museAdapter)

    // Simulate startAdapterBridge's global adapter subscriber running concurrently with executeRendererTeamTurn
    const leakedToDm: IncomingMessage[] = []
    const unsubGlobalBridge = museAdapter.subscribe((ev) => {
      if (ev.type !== 'message') return
      const m = ev.message
      const swallowed = forwardLateTeamAdapterMessage({
        accountId: m.accountId,
        sessionId: m.sessionId,
        conversationId: m.conversationId,
        messageId: m.id,
        text: m.text,
        turnLifecycle: m.turnLifecycle
      })
      if (!swallowed) leakedToDm.push(m)
    })

    try {
      await executeRendererTeamTurn(
        makeCmd({
          roomId: 'room_dup',
          attemptId: 'att_muse_single',
          member: { botId: 'bot_muse', accountId: 'acc_muse', platform: 'meta-muse', name: 'Muse' }
        }),
        (ev) => reported.push(ev)
      )
    } finally {
      unsubGlobalBridge()
    }

    expect(leakedToDm).toHaveLength(0)
    const completedEvents = reported.filter((e) => e.type === 'completed')
    expect(completedEvents).toHaveLength(1)
    expect(completedEvents[0]).toMatchObject({
      type: 'completed',
      attemptId: 'att_muse_single',
      messageId: 'm_final_1',
      text: 'Synthetic analysis complete.'
    })
    expect(reported.filter((e) => e.type === 'interim')).toHaveLength(1)
  })

  it('treats an adapter message with running tools as heartbeat progress (never completed) until final completion arrives', async () => {
    const reported: TeamAdapterCallbackEvent[] = []
    setTeamBridgeOverrideForTests({
      getState: async () => null,
      listStates: async () => [],
      syncRoster: async () => createInitialTeamRoomState('room_running_tool'),
      sendIntent: async () => createInitialTeamRoomState('room_running_tool'),
      reportAdapterEvent: (ev) => reported.push(ev),
      onStateChanged: () => () => undefined,
      onExecuteTurn: () => () => undefined,
      onCancelTurn: () => () => undefined
    })

    const harkAdapter = new TestAdapter('hark', async (msg, emit) => {
      // Adapter prematurely emits completed while browser tool is still running
      emit({
        type: 'message',
        message: {
          id: 'hark_m1',
          conversationId: msg.conversationId,
          accountId: msg.accountId,
          sessionId: msg.sessionId,
          text: '',
          createdAt: 1000,
          turnLifecycle: 'completed',
          tools: [{ id: 'b1', name: 'browser', status: 'running' }]
        }
      })
      return { messageId: 'r_hark', acceptedAt: 1001, sessionId: msg.sessionId, noReply: true }
    })
    installAdapter(harkAdapter)

    await executeRendererTeamTurn(
      makeCmd({
        roomId: 'room_running_tool',
        attemptId: 'att_hark_browser',
        member: {
          botId: 'bot_hark',
          accountId: 'acc_hark',
          platform: 'hark',
          name: 'Hark',
          sessionId: 'proj_browser_1'
        }
      }),
      (ev) => reported.push(ev)
    )

    expect(reported.filter((e) => e.type === 'completed')).toHaveLength(0)
    expect(reported.some((e) => e.type === 'heartbeat' && e.activityLabel === 'Running browser')).toBe(true)

    // Late message with running tool still stays in awaitingLateTurns as heartbeat only
    const swallowedRunning = forwardLateTeamAdapterMessage({
      accountId: 'acc_hark',
      sessionId: 'proj_browser_1',
      messageId: 'hark_m1',
      text: '',
      turnLifecycle: 'completed',
      tools: [{ id: 'b1', name: 'browser', status: 'running' }]
    })
    expect(swallowedRunning).toBe(true)
    expect(reported.filter((e) => e.type === 'completed')).toHaveLength(0)

    // Final message with completed tool and final text -> emits one completed event
    const swallowedFinal = forwardLateTeamAdapterMessage({
      accountId: 'acc_hark',
      sessionId: 'proj_browser_1',
      messageId: 'hark_m1',
      text: 'Browser work finished cleanly.',
      turnLifecycle: 'completed',
      tools: [{ id: 'b1', name: 'browser', status: 'completed' }]
    })
    expect(swallowedFinal).toBe(true)
    expect(reported.filter((e) => e.type === 'completed')).toEqual([
      expect.objectContaining({
        type: 'completed',
        attemptId: 'att_hark_browser',
        text: 'Browser work finished cleanly.'
      })
    ])
  })

  it('enforces the 8s structured settle window for web-chat adapters with no explicit terminal signal', async () => {
    vi.useFakeTimers()
    try {
      const reported: TeamAdapterCallbackEvent[] = []
      let emitEvent!: (ev: AdapterEvent) => void
      const webAdapter = new TestAdapter('gemini-web', async (msg, emit) => {
        emitEvent = emit
        emit({
          type: 'message',
          message: {
            id: 'gw_m1',
            conversationId: msg.conversationId,
            accountId: msg.accountId,
            sessionId: 'gw_sess_1',
            text: 'First part of answer.',
            createdAt: Date.now()
          }
        })
        return { messageId: 'r_gw', acceptedAt: Date.now(), sessionId: 'gw_sess_1' }
      })
      webAdapter.completionRule = {
        kind: 'settle_window',
        settleWindowMs: 8_000,
        signal: 'Stream closed + 8s quiet window'
      }
      installAdapter(webAdapter)

      const turnPromise = executeRendererTeamTurn(
        makeCmd({
          roomId: 'room_settle',
          attemptId: 'att_gw_settle',
          member: {
            botId: 'bot_gw',
            accountId: 'acc_gw',
            platform: 'gemini-web',
            name: 'Gemini Web'
          }
        }),
        (ev) => reported.push(ev)
      )

      // Wait for sendMessage microtasks
      await vi.advanceTimersByTimeAsync(100)
      expect(reported.filter((e) => e.type === 'completed')).toHaveLength(0)

      // Still working at 5s; new output arrives and resets the 8s settle window
      await vi.advanceTimersByTimeAsync(5_000)
      expect(reported.filter((e) => e.type === 'completed')).toHaveLength(0)
      emitEvent({
        type: 'message',
        message: {
          id: 'gw_m2',
          conversationId: 'team-turn-att_gw_settle',
          accountId: 'acc_gw',
          sessionId: 'gw_sess_1',
          text: 'Second part after follow-up chunk.',
          createdAt: Date.now()
        }
      })

      // 7.9s after second message -> still settling, not completed
      await vi.advanceTimersByTimeAsync(7_900)
      expect(reported.filter((e) => e.type === 'completed')).toHaveLength(0)

      // Crosses 8s quiet window -> emits exactly one merged completion
      await vi.advanceTimersByTimeAsync(200)
      await turnPromise

      expect(reported.filter((e) => e.type === 'completed')).toEqual([
        expect.objectContaining({
          type: 'completed',
          attemptId: 'att_gw_settle',
          lifecycle: 'completed',
          text: 'First part of answer.\n\nSecond part after follow-up chunk.'
        })
      ])
    } finally {
      vi.useRealTimers()
    }
  })

  it('projects structured activity labels into RoomBoardItem and formats room working status without reading prose', () => {
    const state = createInitialTeamRoomState('room_activity')
    state.taskId = 'task_1'
    state.epoch = 1
    state.wave = 1
    state.phase = 'executing'
    state.members = [
      { botId: 'bot_hark', accountId: 'acc_hark', platform: 'hark', name: 'Hark' },
      { botId: 'bot_grok', accountId: 'acc_grok', platform: 'grok', name: 'Grok' }
    ]
    state.items = [
      {
        id: 'item_1',
        taskId: 'task_1',
        epoch: 1,
        wave: 1,
        attemptId: 'att_1',
        ownerBotId: 'bot_hark',
        ownerName: 'Hark',
        summary: 'using browser',
        activity: 'using browser',
        status: 'running',
        lifecycle: 'interim',
        artifactUrls: [],
        startedAt: 1000,
        lastHeartbeatAt: 2000,
        expiresAt: 100_000,
        updatedAt: 2000
      },
      {
        id: 'item_2',
        taskId: 'task_1',
        epoch: 1,
        wave: 1,
        attemptId: 'att_2',
        ownerBotId: 'bot_grok',
        ownerName: 'Grok',
        summary: 'searching',
        activity: 'searching',
        status: 'running',
        lifecycle: 'interim',
        artifactUrls: [],
        startedAt: 1000,
        lastHeartbeatAt: 2000,
        expiresAt: 100_000,
        updatedAt: 2000
      }
    ]

    const board = projectTeamStateToRoomBoard(state)
    expect(board?.items[0]?.activity).toBe('using browser')
    expect(board?.items[1]?.activity).toBe('searching')

    const statusLine = formatCollabRoomWorkingActivity({
      board,
      members: [
        { botId: 'bot_hark', accountId: 'acc_hark', platform: 'hark', name: 'Hark', cursor: 0 },
        { botId: 'bot_grok', accountId: 'acc_grok', platform: 'grok', name: 'Grok', cursor: 0 }
      ]
    })
    expect(statusLine).toBe('Hark · using browser, Grok · searching')
  })
})
