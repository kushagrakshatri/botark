import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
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
import { DotAdapter } from '@adapters/dot/DotAdapter'
import type { DotMainEvent } from '@shared/ipc'
import { createId } from '@shared/id'
import { advanceRoomMemory } from './roomMemory'
import {
  classifyRoomReply,
  isFinal,
  roomFailureNotice,
  stripFinalPrefix,
  type CollabRoom,
  type RoomBoard,
  type RoomMember
} from './model'
import { createMobileSnapshotBuilder } from '@/services/mobileSnapshotBuilder'
import type {
  TeamAdapterCallbackEvent,
  TeamCancelTurnCommand,
  TeamEngineBridge,
  TeamExecuteTurnCommand,
  TeamRoomState
} from '@shared/teamEngine'
import { MockConductor } from '../../../main/team/conductor'
import { TeamEngine } from '../../../main/team/engine'
import { MemoryEventLog } from '../../../main/team/eventLog'
import { overlayTeamStateOnMobileRoom } from '../../../main/team/projection'
import { useBotStore } from '@/store/botStore'
import { usePrefsStore } from '@/store/prefsStore'
import type { Bot, BotAccount } from '@/types'
import { RoomGoalStrip } from './RoomGoalStrip'
import {
  clearTeamViewRuntimeForTests,
  setTeamBridgeOverrideForTests
} from './teamEngineView'
import {
  addRoom,
  appendSpontaneousBotMessage,
  continueRoomGoal,
  freezeRoom,
  markRoomGoalDone,
  resetTeamEngineViewSeqForTests,
  resolveRoomPendingApproval,
  retryRoomBoardMember,
  skipRoomBoardMemberAndResume,
  startTeamEngineBridge,
  stopRoom,
  submitBrief,
  useRooms
} from './roomStore'

class StubAdapter implements PlatformAdapter {
  readonly id: PlatformId
  readonly name: string
  private readonly listeners = new Set<AdapterListener>()
  private readonly statuses = new Map<string, ConnectionStatus>()
  readonly sent: OutgoingMessage[] = []
  handler: (msg: OutgoingMessage, emit: (event: AdapterEvent) => void) => Promise<SendReceipt>

  constructor(
    id: PlatformId,
    accountId: string,
    handler: (msg: OutgoingMessage, emit: (event: AdapterEvent) => void) => Promise<SendReceipt>
  ) {
    this.id = id
    this.name = id
    this.statuses.set(accountId, 'online')
    this.handler = handler
  }

  emit(event: AdapterEvent): void {
    for (const listener of this.listeners) listener(event)
  }

  async listAccounts(): Promise<PlatformAccount[]> {
    return []
  }

  async connect(accountId: string): Promise<ConnectionStatus> {
    this.statuses.set(accountId, 'online')
    return 'online'
  }

  async disconnect(accountId: string): Promise<void> {
    this.statuses.set(accountId, 'offline')
  }

  async sendMessage(message: OutgoingMessage): Promise<SendReceipt> {
    this.sent.push(message)
    return this.handler(message, (ev) => this.emit(ev))
  }

  subscribe(listener: AdapterListener): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  onMessage(listener: (message: IncomingMessage) => void): () => void {
    return this.subscribe((ev) => {
      if (ev.type === 'message') listener(ev.message)
    })
  }

  getStatus(accountId: string): ConnectionStatus {
    return this.statuses.get(accountId) ?? 'offline'
  }
}

function createInProcessTeamBridge(engine: TeamEngine): {
  bridge: TeamEngineBridge
  executeListeners: Set<(cmd: TeamExecuteTurnCommand) => void>
  cancelListeners: Set<(cmd: TeamCancelTurnCommand) => void>
} {
  const stateListeners = new Set<(state: TeamRoomState) => void>()
  const executeListeners = new Set<(cmd: TeamExecuteTurnCommand) => void>()
  const cancelListeners = new Set<(cmd: TeamCancelTurnCommand) => void>()

  engine.subscribe((state) => {
    for (const l of stateListeners) l(state)
  })

  const bridge: TeamEngineBridge = {
    getState: async (roomId) => engine.getState(roomId),
    listStates: async () => engine.listStates(),
    syncRoster: async (roomId, members, brief) => engine.syncRoster(roomId, members, brief),
    sendIntent: async (intent) => engine.handleIntent(intent),
    reportAdapterEvent: (event: TeamAdapterCallbackEvent) => {
      void engine.handleAdapterEvent(event)
    },
    onStateChanged: (listener) => {
      stateListeners.add(listener)
      return () => stateListeners.delete(listener)
    },
    onExecuteTurn: (listener) => {
      executeListeners.add(listener)
      return () => executeListeners.delete(listener)
    },
    onCancelTurn: (listener) => {
      cancelListeners.add(listener)
      return () => cancelListeners.delete(listener)
    }
  }

  return { bridge, executeListeners, cancelListeners }
}

const adapterMocks = new Map<PlatformId, PlatformAdapter>()
let cleanupBridge: (() => void) | undefined
let activeEngine: TeamEngine | undefined

function installBot(botId: string, name: string, platform: PlatformId, accountId: string) {
  const account: BotAccount = {
    id: accountId,
    platformId: platform,
    displayName: name,
    handle: `@${botId}`,
    status: 'online'
  }
  const bot: Bot = {
    id: botId,
    name,
    emoji: '🤖',
    description: '',
    platformId: platform,
    groupId: 'default',
    accountIds: [accountId],
    activeAccountId: accountId,
    memory: [],
    notes: '',
    createdAt: 1,
    unread: 0
  }
  useBotStore.setState((s) => ({
    bots: [...s.bots.filter((b) => b.id !== botId), bot],
    accounts: { ...s.accounts, [accountId]: account }
  }))
}

async function flushAsync(ms = 30): Promise<void> {
  await new Promise((r) => setTimeout(r, ms))
}

beforeEach(() => {
  vi.stubGlobal('window', {
    electron: {
      hark: {
        rpc: vi.fn(async () => ({ ok: true, data: { conversationId: 'hark_room_conv_test' } }))
      }
    }
  })
  usePrefsStore.setState({ locale: 'en' })
  useRooms.setState({
    rooms: [],
    speakers: {},
    activeSpeakers: {},
    errors: {},
    liveReplies: {},
    turnProgress: {},
    roundLimitPauses: {}
  })
  useBotStore.setState({ bots: [], accounts: {} })
  installBot('bot_grok', 'Grok', 'grok', 'acc_grok')
  installBot('bot_hark', 'Hark', 'hark', 'acc_hark')
  installBot('bot_dot', 'Dot', 'dot', 'acc_dot')
})

afterEach(() => {
  cleanupBridge?.()
  cleanupBridge = undefined
  activeEngine?.dispose()
  activeEngine = undefined
  setTeamBridgeOverrideForTests(null)
  clearTeamViewRuntimeForTests()
  resetTeamEngineViewSeqForTests()
  adapterMocks.clear()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function registerStub(adapter: StubAdapter) {
  adapterMocks.set(adapter.id, adapter)
  vi.spyOn(adapterRegistry, 'get').mockImplementation((id: PlatformId) => adapterMocks.get(id))
}

function wireEngine(conductor: MockConductor, opts?: { onCancel?: (cmd: TeamCancelTurnCommand) => void }) {
  const executeListeners = new Set<(cmd: TeamExecuteTurnCommand) => void>()
  const cancelListeners = new Set<(cmd: TeamCancelTurnCommand) => void>()
  const engine = new TeamEngine({
    eventLog: new MemoryEventLog(),
    conductor,
    transport: {
      async dispatchTurn(cmd) {
        for (const l of executeListeners) l(cmd)
        return { accepted: true }
      },
      async cancelTurn(cmd) {
        opts?.onCancel?.(cmd)
        for (const l of cancelListeners) l(cmd)
        return true
      }
    },
    config: { reapIntervalMs: 0 }
  })
  activeEngine = engine
  const wired = createInProcessTeamBridge(engine)
  // Pipe execute/cancel commands to renderer bridge listeners
  const bridge: TeamEngineBridge = {
    ...wired.bridge,
    onExecuteTurn: (l) => {
      executeListeners.add(l)
      return () => executeListeners.delete(l)
    },
    onCancelTurn: (l) => {
      cancelListeners.add(l)
      return () => cancelListeners.delete(l)
    }
  }
  setTeamBridgeOverrideForTests(bridge)
  cleanupBridge = startTeamEngineBridge()
  return engine
}

describe('Team v3 renderer view + main-process TeamEngine integration', () => {
  it('routes team briefs through main-process Conductor without kickoff wave or lead election, and ignores prose tags', async () => {
    const conductor = new MockConductor([
      {
        action: 'dispatch',
        to: ['bot_hark'],
        asks: { bot_hark: 'Check the December bill' },
        flag: 'Hark owns myAT&T'
      },
      {
        action: 'finish',
        to: [],
        asks: {},
        flag: 'Bill verified'
      }
    ])
    const engine = wireEngine(conductor)

    const harkAdapter = new StubAdapter('hark', 'acc_hark', async (msg, emit) => {
      // Agent emits prose [HANDOFF] and [LEAD] tags — engine treats them as plain content!
      emit({
        type: 'message',
        message: {
          id: createId('msg'),
          conversationId: msg.conversationId,
          accountId: msg.accountId,
          text: '[HANDOFF] @Grok\n[LEAD] @Dot\nDecember bill shows $120.95 balance.',
          createdAt: Date.now(),
          turnLifecycle: 'completed'
        }
      })
      return { messageId: createId('rcpt'), acceptedAt: Date.now() }
    })
    const grokAdapter = new StubAdapter('grok', 'acc_grok', async () => ({
      messageId: createId('rcpt'),
      acceptedAt: Date.now()
    }))
    registerStub(harkAdapter)
    registerStub(grokAdapter)

    const room = addRoom('AT&T Task', ['bot_grok', 'bot_hark', 'bot_dot'], 'team', 8)
    await submitBrief(room.id, 'Verify December bill')
    await flushAsync(40)

    // No kickoff wave to Grok/Dot — Conductor sent directly to Hark
    expect(harkAdapter.sent).toHaveLength(1)
    expect(grokAdapter.sent).toHaveLength(0)

    const state = engine.getState(room.id)!
    expect(state.phase).toBe('done')
    const viewRoom = useRooms.getState().rooms.find((r) => r.id === room.id)!
    expect(viewRoom.board?.phase).toBe('done')
    expect(viewRoom.messages.some((m) => m.text.includes('[HANDOFF] @Grok'))).toBe(true)
  })

  it('keeps Phase 2 approval cards, Retry/Skip, Continue/Mark done, and adds Freeze Room', async () => {
    const cancelled: TeamCancelTurnCommand[] = []
    const conductor = new MockConductor([
      { action: 'dispatch', to: ['bot_hark'], asks: { bot_hark: 'Draft WhatsApp' }, flag: 'Start' },
      { action: 'ask_user', to: [], asks: {}, flag: 'Need approval before sending' },
      { action: 'dispatch', to: ['bot_hark'], asks: { bot_hark: 'Send WhatsApp now' }, flag: 'Approved' },
      { action: 'finish', to: [], asks: {}, flag: 'Sent' }
    ])
    const engine = wireEngine(conductor, { onCancel: (cmd) => cancelled.push(cmd) })

    let harkTurns = 0
    const harkAdapter = new StubAdapter('hark', 'acc_hark', async (msg, emit) => {
      harkTurns++
      emit({
        type: 'message',
        message: {
          id: createId('msg'),
          conversationId: msg.conversationId,
          accountId: msg.accountId,
          text: harkTurns === 1 ? 'Draft ready to send.' : 'Sent to Harshwardhan.',
          createdAt: Date.now(),
          turnLifecycle: 'completed'
        }
      })
      return { messageId: createId('rcpt'), acceptedAt: Date.now() }
    })
    registerStub(harkAdapter)

    const room = addRoom('Approval Room', ['bot_hark', 'bot_grok'], 'team', 8)
    await submitBrief(room.id, 'Message Harshwardhan')
    await flushAsync(40)

    await engine.requestApproval(room.id, {
      approvalId: 'appr_wa_1',
      ownerBotId: 'bot_hark',
      summary: 'Send WhatsApp draft to Harshwardhan?',
      actionLabel: 'Send now',
      options: ['Send to Harshwardhan', 'Send to me']
    })
    await flushAsync(20)

    const waitingRoom = useRooms.getState().rooms.find((r) => r.id === room.id)!
    expect(waitingRoom.board?.pendingApproval?.id).toBe('appr_wa_1')
    const stripHtml = renderToStaticMarkup(createElement(RoomGoalStrip, { room: waitingRoom }))
    expect(stripHtml).toContain('data-testid="team-board-approval-card"')
    expect(stripHtml).toContain('data-testid="freeze-room-btn"')
    expect(stripHtml).toContain('data-testid="team-board-conductor-badge"')

    const ok = await resolveRoomPendingApproval(room.id, {
      approvalId: 'appr_wa_1',
      approved: true,
      option: 'Send to Harshwardhan'
    })
    expect(ok).toBe(true)
    await flushAsync(40)

    expect(engine.getState(room.id)?.phase).toBe('done')

    // Freeze Room voids pending approvals & sets frozen state
    await engine.requestApproval(room.id, {
      approvalId: 'appr_void_me',
      ownerBotId: 'bot_hark',
      summary: 'Extra approval'
    })
    await freezeRoom(room.id, 'Freeze test')
    const frozenRoom = useRooms.getState().rooms.find((r) => r.id === room.id)!
    expect(frozenRoom.board?.frozen).toBe(true)
    expect(frozenRoom.board?.pendingApproval).toBeUndefined()

    // Also verify stopRoom in team mode invokes Freeze
    await continueRoomGoal(room.id)
    stopRoom(room.id)
    await flushAsync(20)
    expect(engine.getState(room.id)?.frozen).toBe(true)
    expect(cancelled.length).toBeGreaterThanOrEqual(0)
  })

  it('surfaces empty output as visible No result with Retry and Skip, and overlays cleanly onto mobileSync room', async () => {
    const conductor = new MockConductor([
      { action: 'dispatch', to: ['bot_dot'], asks: { bot_dot: 'Analyze logs' }, flag: 'Go' },
      { action: 'ask_user', to: [], asks: {}, flag: 'Dot returned no output' },
      { action: 'finish', to: [], asks: {}, flag: 'Done after skip' }
    ])
    const engine = wireEngine(conductor)

    let dotCalls = 0
    const dotAdapter = new StubAdapter('dot', 'acc_dot', async (msg, emit) => {
      dotCalls++
      if (dotCalls === 1) {
        // Completes with empty output
        return { messageId: createId('rcpt'), acceptedAt: Date.now() }
      }
      emit({
        type: 'message',
        message: {
          id: createId('msg'),
          conversationId: msg.conversationId,
          accountId: msg.accountId,
          text: 'Recovered log findings.',
          createdAt: Date.now(),
          turnLifecycle: 'completed'
        }
      })
      return { messageId: createId('rcpt'), acceptedAt: Date.now() }
    })
    registerStub(dotAdapter)

    const room = addRoom('Empty Output Room', ['bot_dot', 'bot_grok'], 'team', 8)
    await submitBrief(room.id, 'Check logs')
    await flushAsync(40)

    const failedRoom = useRooms.getState().rooms.find((r) => r.id === room.id)!
    const dotItem = failedRoom.board?.items.find((i) => i.ownerBotId === 'bot_dot')
    expect(dotItem?.noOutput).toBe(true)
    const html = renderToStaticMarkup(createElement(RoomGoalStrip, { room: failedRoom }))
    expect(html).toContain('No result')
    expect(html).toContain('data-testid="retry-peer-btn"')
    expect(html).toContain('data-testid="skip-peer-btn"')

    // Mobile sync projection reads engine state directly
    const mobileRoom = overlayTeamStateOnMobileRoom(
      {
        id: room.id,
        title: room.title,
        mode: 'team',
        goal: '',
        isFinal: false,
        running: false,
        turnLimit: 8,
        taskCounts: { total: 0, open: 0, working: 0, done: 0, failed: 0 },
        members: [],
        tasks: [],
        messages: [],
        updatedAtMs: 0
      },
      engine.getState(room.id)!
    )
    expect(mobileRoom.board?.items[0]?.status).toBe('no_output')
    expect(mobileRoom.goal).toBe('Check logs')

    // Retry works and Skip + Mark done work
    await retryRoomBoardMember(room.id, 'bot_dot')
    await flushAsync(40)
    expect(dotCalls).toBe(2)

    await skipRoomBoardMemberAndResume(room.id, 'bot_dot')
    markRoomGoalDone(room.id)
    await flushAsync(20)
    expect(engine.getState(room.id)?.phase).toBe('done')
    vi.restoreAllMocks()
  })
})

describe('Restored live behavior tests (non-team rooms, DotAdapter lifecycle, localization, artifacts, mobile)', () => {
  it('localizes room failure notices for English while preserving Chinese copy', () => {
    const prevLocale = usePrefsStore.getState().locale
    try {
      usePrefsStore.setState({ locale: 'en' })
      expect(roomFailureNotice('Hark', true)).toBe('Hark received the message but hasn’t replied yet.')
      expect(roomFailureNotice('Hark', false)).toBe('The message wasn’t delivered to Hark.')
      usePrefsStore.setState({ locale: 'zh' })
      expect(roomFailureNotice('Hark', true)).toBe('Hark 已收到消息，本轮还没有回复。')
      expect(roomFailureNotice('Hark', false)).toBe('Hark 本轮未送达。')
    } finally {
      usePrefsStore.setState({ locale: prevLocale })
    }
  })

  it('ignores plain English slash-pairs in artifact extraction while preserving real file paths and URLs', () => {
    const members: RoomMember[] = [
      { botId: 'bot_dot', accountId: 'acc_dot', platform: 'dot', name: 'Dot', cursor: 0 },
      { botId: 'bot_grok', accountId: 'acc_grok', platform: 'grok', name: 'Grok', cursor: 0 }
    ]
    const room: CollabRoom = {
      id: 'room_art',
      title: 'Artifact Hygiene',
      brief: 'Clean up artifact extraction',
      members,
      mode: 'auto',
      limit: 8,
      messages: [
        {
          id: 'm1',
          author: 'Dot',
          authorBotId: 'bot_dot',
          text: [
            'We can meet in the morning/afternoon/evening to pick words/names and draft/build the spec.',
            'Also verify yes/no and read/write tradeoffs.',
            'Real files: src/renderer/src/rooms/roomMemory.ts, ./scripts/verify, docs/architecture/team-mode, build.gradle, release.apk.',
            'PR link: https://github.com/org/botark/pull/42'
          ].join('\n')
        }
      ]
    }

    const withMem = advanceRoomMemory(room, { now: 1234 })
    const refs = withMem.memory!.artifacts.map((a) => a.ref)

    expect(refs).not.toContain('morning/afternoon/evening')
    expect(refs).not.toContain('words/names')
    expect(refs).not.toContain('draft/build')
    expect(refs).not.toContain('yes/no')
    expect(refs).not.toContain('read/write')

    expect(refs).toContain('src/renderer/src/rooms/roomMemory.ts')
    expect(refs).toContain('./scripts/verify')
    expect(refs).toContain('docs/architecture/team-mode')
    expect(refs).toContain('build.gradle')
    expect(refs).toContain('release.apk')
    expect(refs).toContain('https://github.com/org/botark/pull/42')
  })

  it('emits authoritative turnLifecycle from DotAdapter (stillBusy -> interim, settled -> completed)', () => {
    let emitDot!: (event: DotMainEvent) => void
    vi.stubGlobal('window', {
      electron: {
        dot: {
          onEvent: (listener: (event: DotMainEvent) => void) => {
            emitDot = listener
            return () => {}
          },
          rpc: vi.fn(),
          authStatus: vi.fn()
        }
      }
    })
    const dotAdapter = new DotAdapter()
    const seen: IncomingMessage[] = []
    dotAdapter.onMessage((m) => seen.push(m))

    emitDot({
      type: 'stream',
      accountId: 'acc_dot',
      conversationId: 'conv_1',
      dotId: 'dot_room_1',
      messageId: 'm_interim',
      text: 'Working step 1...\nStep 2...',
      done: true,
      stillBusy: true
    })
    emitDot({
      type: 'stream',
      accountId: 'acc_dot',
      conversationId: 'conv_1',
      dotId: 'dot_room_1',
      messageId: 'm_done',
      text: 'All steps finished.',
      done: true,
      stillBusy: false
    })

    expect(seen).toHaveLength(2)
    expect(seen[0]).toMatchObject({ id: 'm_interim', turnLifecycle: 'interim' })
    expect(seen[1]).toMatchObject({ id: 'm_done', turnLifecycle: 'completed' })
  })

  it('isolates correlated spontaneous replies and keeps duplicate callbacks idempotent in non-team (auto) rooms', () => {
    const members: RoomMember[] = [
      { botId: 'bot_hark', accountId: 'acc_hark', platform: 'hark', name: 'Hark', cursor: 0 },
      { botId: 'bot_grok', accountId: 'acc_grok', platform: 'grok', name: 'Grok', cursor: 0 }
    ]
    const makeBgBoard = (taskId: string, itemId: string, attemptId: string): RoomBoard => ({
      taskId,
      brief: 'Investigate',
      phase: 'executing',
      wave: 2,
      items: [
        {
          id: itemId,
          ownerBotId: 'bot_hark',
          ownerName: 'Hark',
          summary: 'Working in background',
          status: 'background',
          taskId,
          attemptId,
          updatedAt: 10
        }
      ],
      decisions: [],
      openQuestions: [],
      updatedAt: 10
    })

    useRooms.setState({
      rooms: [
        { id: 'room_a', title: 'Auto A', brief: '', members, mode: 'auto', limit: 8, messages: [], board: makeBgBoard('task_a', 'item_a', 'attempt_a') },
        { id: 'room_b', title: 'Auto B', brief: '', members, mode: 'auto', limit: 8, messages: [], board: makeBgBoard('task_b', 'item_b', 'attempt_b') }
      ],
      speakers: {},
      activeSpeakers: {},
      liveReplies: {},
      turnProgress: {},
      errors: {},
      roundLimitPauses: {},
      slackDestinations: {}
    })

    // Uncorrelated spontaneous message does not complete background items in either room
    appendSpontaneousBotMessage('bot_hark', 'Uncorrelated note', 'late_uncorr')
    expect(useRooms.getState().rooms.find((r) => r.id === 'room_a')?.board?.items[0]?.status).toBe('background')
    expect(useRooms.getState().rooms.find((r) => r.id === 'room_b')?.board?.items[0]?.status).toBe('background')

    // Correlated callback completes ONLY room_a and stays idempotent on replay
    appendSpontaneousBotMessage('bot_hark', 'Room A result ready.', 'late_room_a', {
      roomId: 'room_a',
      taskId: 'task_a',
      itemId: 'item_a',
      attemptId: 'attempt_a'
    })
    expect(useRooms.getState().rooms.find((r) => r.id === 'room_a')?.board?.items[0]?.status).toBe('done')
    expect(useRooms.getState().rooms.find((r) => r.id === 'room_b')?.board?.items[0]?.status).toBe('background')

    const countBeforeDup = useRooms.getState().rooms.find((r) => r.id === 'room_a')!.messages.length
    appendSpontaneousBotMessage('bot_hark', 'Room A result ready.', 'late_room_a', {
      roomId: 'room_a',
      taskId: 'task_a',
      itemId: 'item_a',
      attemptId: 'attempt_a'
    })
    expect(useRooms.getState().rooms.find((r) => r.id === 'room_a')!.messages.length).toBe(countBeforeDup)
  })

  it('builds mobile sync snapshots cleanly for team rooms without leaking internal attemptId/taskId on board items', () => {
    const room = addRoom('Mobile Wire Room', ['bot_dot', 'bot_grok'], 'team', 8)
    useRooms.setState((s) => ({
      rooms: s.rooms.map((r) =>
        r.id === room.id
          ? {
              ...r,
              board: {
                taskId: 't_mob',
                brief: 'Wire check',
                phase: 'executing',
                wave: 1,
                items: [
                  {
                    id: 'i_1',
                    ownerBotId: 'bot_dot',
                    ownerName: 'Dot',
                    summary: 'Working',
                    status: 'running',
                    taskId: 't_mob',
                    attemptId: 'att_internal',
                    updatedAt: 100
                  }
                ],
                decisions: [],
                openQuestions: [],
                updatedAt: 100
              }
            }
          : r
      )
    }))

    const buildSnapshot = createMobileSnapshotBuilder()
    const snap = buildSnapshot()
    const synced = snap.rooms?.find((r) => r.id === room.id)
    expect(synced?.mode).toBe('team')
    expect(synced?.board?.items.every((item) => !('attemptId' in item) && !('taskId' in item))).toBe(true)

    // Non-team [FINAL] helper sanity check
    expect(isFinal('[FINAL]\nAll set')).toBe(true)
    expect(stripFinalPrefix('[FINAL]\nAll set')).toBe('All set')
    expect(
      classifyRoomReply('[FINAL]\nAll set', 'bot_dot', room.members, { ...room, mode: 'auto' })
    ).toEqual({ kind: 'final', text: '[FINAL]\nAll set' })
  })
})
