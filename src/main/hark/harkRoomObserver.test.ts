import type { Session } from 'electron'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { TeamExecuteTurnCommand, TeamMemberInfo, TeamRoomState } from '@shared/teamEngine'
import { MockConductor } from '../team/conductor'
import { TeamEngine } from '../team/engine'
import { MemoryEventLog } from '../team/eventLog'
import { createInitialTeamRoomState } from '../team/reducer'
import { HarkApiError, HarkConversationSyncState } from './harkClient'
import {
  HarkRoomAsyncObserver,
  type HarkRoomObserverDeps,
  type HarkUnsolicitedMessage
} from './harkRoomObserver'

vi.mock('electron', () => ({
  session: { fromPartition: () => ({ fetch: vi.fn() }) }
}))
vi.mock('../webContentsViewManager', () => ({ partitionForAccount: (id: string) => id }))
vi.mock('../muse/accountProxy', () => ({ applyProxyToPartition: vi.fn() }))

const FAKE_SESSION = {} as Session

interface StreamController {
  accountId: string
  conversationId: string
  dial: string
  keepAliveOnHeartbeat?: boolean
  signal: AbortSignal
  pushFrame: (frame: string) => void
  close: () => void
  fail: (err: unknown) => void
}

function makeHarness(opts?: {
  isBusy?: (accountId: string, conversationId: string) => boolean
  onUnsolicitedMessage?: (msg: HarkUnsolicitedMessage) => void | Promise<void>
  pollImpl?: HarkRoomObserverDeps['pollHarkConversation']
  deps?: Partial<HarkRoomObserverDeps>
}) {
  const streams: StreamController[] = []
  const emitted: HarkUnsolicitedMessage[] = []
  const registeredStops = new Map<string, Set<() => void>>()
  let uuidCounter = 0

  const pollMock = vi.fn<HarkRoomObserverDeps['pollHarkConversation']>(
    opts?.pollImpl ?? (async () => ({ frames: [] }))
  )

  const readHarkStream = vi.fn<HarkRoomObserverDeps['readHarkStream']>(
    async (_ses, conversationId, _manager, dial, signal, onFrame, _idleMs, keepAliveOnHeartbeat) => {
      return await new Promise<void>((resolve, reject) => {
        const ctrl: StreamController = {
          accountId: '',
          conversationId,
          dial,
          keepAliveOnHeartbeat,
          signal,
          pushFrame: (frame) => {
            if (!signal.aborted) onFrame(frame)
          },
          close: () => {
            signal.removeEventListener('abort', onAbort)
            resolve()
          },
          fail: (err) => {
            signal.removeEventListener('abort', onAbort)
            reject(err)
          }
        }
        const onAbort = () => {
          resolve()
        }
        if (signal.aborted) {
          resolve()
          return
        }
        signal.addEventListener('abort', onAbort, { once: true })
        streams.push(ctrl)
      })
    }
  )

  const observer = new HarkRoomAsyncObserver({
    isBusy: opts?.isBusy ?? (() => false),
    onUnsolicitedMessage: (msg) => {
      emitted.push(msg)
      return opts?.onUnsolicitedMessage?.(msg)
    },
    deps: {
      preparedSessionForAccount: vi.fn(async () => FAKE_SESSION),
      readHarkStream,
      pollHarkConversation: pollMock,
      registerHarkViewStop: (accountId, stop) => {
        let set = registeredStops.get(accountId)
        if (!set) {
          set = new Set()
          registeredStops.set(accountId, set)
        }
        set.add(stop)
        return () => {
          set?.delete(stop)
          if (set && set.size === 0) registeredStops.delete(accountId)
        }
      },
      createSyncState: () => new HarkConversationSyncState(),
      sleep: async () => undefined,
      randomUUID: () => `uuid-${++uuidCounter}`,
      now: () => 1_000_000,
      pollDelayMs: 0,
      maxPollsPerFallback: 2,
      reconnectBackoffBaseMs: 0,
      reconnectBackoffMaxMs: 0,
      ...(opts?.deps ?? {})
    }
  })

  return { observer, streams, emitted, pollMock, readHarkStream, registeredStops }
}

function makeRoomState(overrides: Partial<TeamRoomState> = {}): TeamRoomState {
  const epoch = overrides.epoch ?? 1
  const taskId = 'taskId' in overrides ? overrides.taskId : 'task_1'
  return {
    ...createInitialTeamRoomState(overrides.roomId ?? 'room_1'),
    seq: 1,
    epoch,
    wave: 1,
    frozen: false,
    phase: 'waiting_user',
    taskId,
    brief: 'Investigate issue',
    members: [
      {
        botId: 'hark',
        accountId: 'acc_hark',
        platform: 'hark',
        name: 'Hark',
        sessionId: 'conv_room_1'
      }
    ],
    items: [
      {
        id: 'item_1',
        taskId: taskId ?? 'task_1',
        epoch,
        wave: 1,
        attemptId: 'att_1',
        ownerBotId: 'hark',
        ownerName: 'Hark',
        summary: 'Started background job',
        status: 'done',
        lifecycle: 'completed',
        artifactUrls: [],
        startedAt: 100,
        lastHeartbeatAt: 200,
        expiresAt: 10_000,
        updatedAt: 200
      }
    ],
    leases: [],
    messages: [],
    completedAttemptIds: ['att_1'],
    updatedAt: 200,
    ...overrides
  }
}

function snapshotFrame(messages: Array<Record<string, unknown>>): string {
  return JSON.stringify({ type: 'snapshot', data: { messages } })
}

function addMessageFrame(id: string, value: Record<string, unknown>): string {
  return JSON.stringify({
    type: 'patches',
    data: [{ op: 'message_add', id, value }]
  })
}

function updateMessageFrame(id: string, fields: Record<string, unknown>): string {
  return JSON.stringify({
    type: 'patches',
    data: [{ op: 'message_update', id, fields }]
  })
}

async function flushMicrotasks(turns = 4): Promise<void> {
  for (let i = 0; i < turns; i++) {
    await Promise.resolve()
  }
}

const activeObservers: HarkRoomAsyncObserver[] = []
afterEach(() => {
  while (activeObservers.length > 0) {
    activeObservers.pop()!.dispose()
  }
  vi.restoreAllMocks()
})

describe('HarkRoomAsyncObserver', () => {
  it('1. gates watches strictly to active rooms where Hark participated in the current epoch and tears down immediately on done/frozen/sign-out', async () => {
    const h = makeHarness()
    activeObservers.push(h.observer)

    // None of these qualify: idle, done, frozen, missing taskId, no current-epoch participation, or missing sessionId
    h.observer.syncDesiredRooms([
      makeRoomState({ roomId: 'r_idle', phase: 'idle' }),
      makeRoomState({ roomId: 'r_done', phase: 'done' }),
      makeRoomState({ roomId: 'r_frozen', phase: 'executing', frozen: true }),
      makeRoomState({ roomId: 'r_notask', phase: 'waiting_user', taskId: undefined }),
      makeRoomState({
        roomId: 'r_old_epoch',
        phase: 'waiting_user',
        epoch: 2,
        items: [
          {
            ...makeRoomState().items[0]!,
            epoch: 1
          }
        ]
      }),
      makeRoomState({
        roomId: 'r_no_session',
        phase: 'waiting_user',
        members: [{ botId: 'hark', accountId: 'acc_hark', platform: 'hark', name: 'Hark' }]
      })
    ])
    await flushMicrotasks()
    expect(h.observer.activeWatchCount()).toBe(0)
    expect(h.streams).toHaveLength(0)

    // Active waiting_user room where Hark participated opens 1 stream with keepAliveOnHeartbeat=true
    const activeRoom = makeRoomState({ roomId: 'r_active', phase: 'waiting_user' })
    h.observer.syncDesiredRooms([activeRoom])
    await vi.waitFor(() => expect(h.streams).toHaveLength(1))
    expect(h.observer.activeWatchCount()).toBe(1)
    expect(h.observer.isWatching('acc_hark', 'conv_room_1')).toBe(true)
    expect(h.streams[0]!.conversationId).toBe('conv_room_1')
    expect(h.streams[0]!.keepAliveOnHeartbeat).toBe(true)
    expect(h.streams[0]!.signal.aborted).toBe(false)

    // Transition to done immediately aborts stream and drops activeWatchCount to 0
    h.observer.syncDesiredRooms([{ ...activeRoom, phase: 'done' }])
    expect(h.streams[0]!.signal.aborted).toBe(true)
    expect(h.observer.activeWatchCount()).toBe(0)

    // Re-open in executing, then freeze -> aborts immediately
    const executingRoom = makeRoomState({ roomId: 'r_exec', phase: 'executing' })
    h.observer.syncDesiredRooms([executingRoom])
    await vi.waitFor(() => expect(h.streams).toHaveLength(2))
    expect(h.observer.activeWatchCount()).toBe(1)

    h.observer.syncDesiredRooms([{ ...executingRoom, frozen: true, phase: 'frozen' }])
    expect(h.streams[1]!.signal.aborted).toBe(true)
    expect(h.observer.activeWatchCount()).toBe(0)

    // Account sign-out via registerHarkViewStop immediately tears down watch
    h.observer.syncDesiredRooms([activeRoom])
    await vi.waitFor(() => expect(h.streams).toHaveLength(3))
    expect(h.observer.activeWatchCount()).toBe(1)
    const stops = [...(h.registeredStops.get('acc_hark') ?? [])]
    expect(stops).toHaveLength(1)
    stops[0]!()
    expect(h.streams[2]!.signal.aborted).toBe(true)
    expect(h.observer.activeWatchCount()).toBe(0)
  })

  it('2. suppresses initial baseline snapshot history and emits only brand-new settled assistant messages', async () => {
    const h = makeHarness()
    activeObservers.push(h.observer)

    h.observer.syncDesiredRooms([
      makeRoomState({
        messages: [
          {
            id: 'hark_already_posted',
            author: 'Hark',
            authorBotId: 'hark',
            text: 'Already in room',
            createdAt: 150
          }
        ]
      })
    ])
    await vi.waitFor(() => expect(h.streams).toHaveLength(1))

    // Initial snapshot with 3 prior settled assistant messages -> 0 emissions
    h.streams[0]!.pushFrame(
      snapshotFrame([
        { id: 'u1', role: 'user', content: 'Run the job' },
        { id: 'm1', role: 'assistant', content: 'Prior message 1', jobStatus: 'completed' },
        { id: 'm2', role: 'assistant', content: 'Prior message 2', jobStatus: 'completed' },
        { id: 'm3', role: 'assistant', content: 'Prior message 3', jobStatus: 'completed' }
      ])
    )
    expect(h.emitted).toHaveLength(0)

    // Message already known from state.messages is also suppressed if added later
    h.streams[0]!.pushFrame(
      addMessageFrame('already_posted', {
        role: 'assistant',
        content: 'Already in room',
        isStreaming: false,
        jobStatus: 'completed'
      })
    )
    expect(h.emitted).toHaveLength(0)

    // Brand-new settled assistant message -> emits exactly 1 update with hark_<id>
    h.streams[0]!.pushFrame(
      addMessageFrame('m4', {
        role: 'assistant',
        content: 'Background job finished with PR #42',
        isStreaming: false,
        jobStatus: 'completed'
      })
    )
    expect(h.emitted).toHaveLength(1)
    expect(h.emitted[0]).toEqual({
      accountId: 'acc_hark',
      conversationId: 'conv_room_1',
      messageId: 'hark_m4',
      text: 'Background job finished with PR #42'
    })

    // Repeated snapshot containing m4 does NOT duplicate
    h.streams[0]!.pushFrame(
      snapshotFrame([
        { id: 'u1', role: 'user', content: 'Run the job' },
        { id: 'm1', role: 'assistant', content: 'Prior message 1', jobStatus: 'completed' },
        { id: 'm4', role: 'assistant', content: 'Background job finished with PR #42', jobStatus: 'completed' }
      ])
    )
    expect(h.emitted).toHaveLength(1)
  })

  it('3. waits while assistant messages are streaming/running and emits combined multi-bubble output once settled', async () => {
    const h = makeHarness()
    activeObservers.push(h.observer)

    h.observer.syncDesiredRooms([makeRoomState()])
    await vi.waitFor(() => expect(h.streams).toHaveLength(1))

    // Initial snapshot has 1 settled message AND 1 already-running background job (must NOT be marked known!)
    h.streams[0]!.pushFrame(
      snapshotFrame([
        { id: 'old_1', role: 'assistant', content: 'Kickoff acknowledged', jobStatus: 'completed' },
        { id: 'bg_1', role: 'assistant', content: 'Working...', isStreaming: true, jobStatus: 'running' }
      ])
    )
    expect(h.emitted).toHaveLength(0)

    // Still pending/queued -> 0 emits
    h.streams[0]!.pushFrame(
      updateMessageFrame('bg_1', {
        content: 'Still running checks...',
        isStreaming: false,
        jobStatus: 'pending'
      })
    )
    expect(h.emitted).toHaveLength(0)

    // A second bubble arrives while bg_1 finishes; bg_2 is still streaming -> wait!
    h.streams[0]!.pushFrame(
      updateMessageFrame('bg_1', {
        content: 'Step 1 complete.',
        isStreaming: false,
        jobStatus: 'completed',
        artifacts: [{ name: 'report.png', path: 'files/report.png', downloadUrl: 'https://cdn.hark.com/report.png' }]
      })
    )
    // Wait: if bg_1 just completed and bg_2 hasn't arrived yet, bg_1 would emit.
    // Let's verify single-bubble completion first, then multi-bubble completion!
    expect(h.emitted).toHaveLength(1)
    expect(h.emitted[0]).toMatchObject({
      messageId: 'hark_bg_1',
      text: 'Step 1 complete.',
      media: [{ kind: 'image', path: 'https://cdn.hark.com/report.png', name: 'report.png' }]
    })

    // Multi-bubble run: bubble A settles while bubble B is still streaming -> 0 emits until B settles
    h.streams[0]!.pushFrame(
      snapshotFrame([
        { id: 'old_1', role: 'assistant', content: 'Kickoff acknowledged', jobStatus: 'completed' },
        { id: 'bg_1', role: 'assistant', content: 'Step 1 complete.', jobStatus: 'completed' },
        { id: 'bg_2a', role: 'assistant', content: 'Part A summary', isStreaming: false, jobStatus: 'completed' },
        { id: 'bg_2b', role: 'assistant', content: 'Part B streaming...', isStreaming: true, jobStatus: 'queued' }
      ])
    )
    expect(h.emitted).toHaveLength(1)

    // Now bg_2b settles with an action widget -> combines bg_2a + bg_2b cleanly once using hark_bg_2b
    h.streams[0]!.pushFrame(
      updateMessageFrame('bg_2b', {
        content: 'Part B final verdict',
        isStreaming: false,
        jobStatus: 'completed',
        actions: [{ kind: 'connect', connector: 'github', label: 'Connect GitHub' }]
      })
    )
    expect(h.emitted).toHaveLength(2)
    expect(h.emitted[1]).toEqual({
      accountId: 'acc_hark',
      conversationId: 'conv_room_1',
      messageId: 'hark_bg_2b',
      text: 'Part A summary\n\nPart B final verdict',
      richWidgets: [
        {
          kind: 'text_with_button',
          widgetId: 'hark_act_bg_2b',
          text: '',
          buttons: [
            {
              label: 'Connect GitHub',
              actionText: 'Connect github',
              command: 'hark:connect:github'
            }
          ]
        }
      ]
    })
  })

  it('4. isolates active busy turns so messages settled while isBusy=true are marked known and never re-emitted', async () => {
    let busy = false
    const h = makeHarness({ isBusy: () => busy })
    activeObservers.push(h.observer)

    h.observer.syncDesiredRooms([makeRoomState()])
    await vi.waitFor(() => expect(h.streams).toHaveLength(1))

    // Seed baseline
    h.streams[0]!.pushFrame(
      snapshotFrame([{ id: 'm0', role: 'assistant', content: 'Initial', jobStatus: 'completed' }])
    )
    expect(h.emitted).toHaveLength(0)

    // Active executor turn starts
    busy = true
    h.streams[0]!.pushFrame(
      addMessageFrame('turn_reply_1', {
        role: 'assistant',
        content: 'Handled by MainHarkTeamExecutor',
        isStreaming: false,
        jobStatus: 'completed'
      })
    )
    expect(h.emitted).toHaveLength(0)

    // Active turn ends -> busy flips false -> subsequent frame must NOT retroactively emit turn_reply_1
    busy = false
    h.streams[0]!.pushFrame(
      snapshotFrame([
        { id: 'm0', role: 'assistant', content: 'Initial', jobStatus: 'completed' },
        { id: 'turn_reply_1', role: 'assistant', content: 'Handled by MainHarkTeamExecutor', jobStatus: 'completed' }
      ])
    )
    expect(h.emitted).toHaveLength(0)

    // A genuinely new unsolicited message after busy=false IS emitted
    h.streams[0]!.pushFrame(
      addMessageFrame('async_followup_2', {
        role: 'assistant',
        content: 'Async alert arrived later',
        isStreaming: false,
        jobStatus: 'completed'
      })
    )
    expect(h.emitted).toHaveLength(1)
    expect(h.emitted[0]).toMatchObject({
      messageId: 'hark_async_followup_2',
      text: 'Async alert arrived later'
    })
  })

  it('5. auto-wakes TeamEngine from waiting_user on unsolicited Hark reply and never routes unrelated DM conversations', async () => {
    const ROSTER: TeamMemberInfo[] = [
      {
        botId: 'hark',
        accountId: 'acc_hark',
        platform: 'hark',
        name: 'Hark',
        sessionId: 'conv_team_room'
      },
      {
        botId: 'grok',
        accountId: 'acc_grok',
        platform: 'grok',
        name: 'Grok',
        sessionId: 'sess_grok_1'
      }
    ]
    const dispatched: TeamExecuteTurnCommand[] = []
    const conductor = new MockConductor([
      // 1. User starts task -> dispatch Hark
      { action: 'dispatch', to: ['hark'], asks: { hark: 'Start background audit' }, flag: 'Start audit' },
      // 2. Hark returns interim/kickoff and pauses in waiting_user
      { action: 'ask_user', to: [], asks: {}, flag: 'Waiting for Hark background job or user input' },
      // 3. Auto-wake on PeerAsyncUpdate -> Conductor dispatches Grok to verify
      { action: 'dispatch', to: ['grok'], asks: { grok: 'Verify Hark audit findings' }, flag: 'Verify audit' }
    ])

    const engine = new TeamEngine({
      eventLog: new MemoryEventLog(),
      conductor,
      transport: {
        async dispatchTurn(cmd) {
          dispatched.push(cmd)
        }
      },
      config: { reapIntervalMs: 0 }
    })

    const h = makeHarness({
      onUnsolicitedMessage: (update) => {
        void engine.handleAsyncPeerMessage({
          platform: 'hark',
          accountId: update.accountId,
          sessionId: update.conversationId,
          messageId: update.messageId,
          text: update.text,
          unsolicited: true,
          ...(update.media?.length ? { media: update.media } : {}),
          ...(update.richWidgets?.length ? { richWidgets: update.richWidgets } : {})
        })
      }
    })
    activeObservers.push(h.observer)
    engine.subscribe(() => {
      h.observer.syncDesiredRooms(engine.listStates())
    })

    try {
      await engine.syncRoster('room_wake', ROSTER)
      await engine.handleIntent({ type: 'user_message', roomId: 'room_wake', text: 'Run audit' })
      expect(dispatched).toHaveLength(1)
      expect(dispatched[0]!.member.botId).toBe('hark')

      // Hark completes kickoff turn -> room transitions to waiting_user
      await engine.handleAdapterEvent({
        type: 'completed',
        roomId: 'room_wake',
        taskId: dispatched[0]!.taskId,
        epoch: dispatched[0]!.epoch,
        attemptId: dispatched[0]!.attemptId,
        botId: 'hark',
        botName: 'Hark',
        messageId: 'hark_kickoff_1',
        text: 'Kickoff started, monitoring asynchronously.',
        lifecycle: 'completed',
        sessionId: 'conv_team_room'
      })

      expect(engine.getState('room_wake')?.phase).toBe('waiting_user')
      await vi.waitFor(() => expect(h.streams).toHaveLength(1))
      expect(h.observer.isWatching('acc_hark', 'conv_team_room')).toBe(true)
      expect(h.observer.isWatching('acc_hark', 'conv_unrelated_dm')).toBe(false)

      // An unrelated Hark DM conversation is never routed even if passed directly to handleAsyncPeerMessage
      const dmResult = await engine.handleAsyncPeerMessage({
        platform: 'hark',
        accountId: 'acc_hark',
        sessionId: 'conv_unrelated_dm',
        messageId: 'hark_dm_999',
        text: 'Personal DM reply',
        unsolicited: true
      })
      expect(dmResult).toBeNull()

      // Initial snapshot seeds baseline (including kickoff message) -> no wake
      h.streams[0]!.pushFrame(
        snapshotFrame([
          { id: 'kickoff_1', role: 'assistant', content: 'Kickoff started, monitoring asynchronously.', jobStatus: 'completed' }
        ])
      )
      await flushMicrotasks()
      expect(dispatched).toHaveLength(1)

      // Hark SSE delivers a settled background completion -> auto-wakes TeamEngine -> dispatches Grok!
      h.streams[0]!.pushFrame(
        addMessageFrame('bg_done_2', {
          role: 'assistant',
          content: 'Audit finished: 0 critical vulnerabilities found.',
          isStreaming: false,
          jobStatus: 'completed'
        })
      )

      await vi.waitFor(() => expect(dispatched).toHaveLength(2))
      expect(dispatched[1]!.member.botId).toBe('grok')
      const stateAfter = engine.getState('room_wake')!
      expect(stateAfter.phase).toBe('executing')
      expect(
        stateAfter.messages.some(
          (m) => m.id === 'hark_bg_done_2' && m.text.includes('0 critical vulnerabilities')
        )
      ).toBe(true)
    } finally {
      engine.dispose()
    }
  })

  it('6a. recovers missed settled assistant messages via /api/sync/poll fallback after SSE drops without duplicating on reconnect', async () => {
    let pollCalls = 0
    const h = makeHarness({
      pollImpl: async (_ses, _convId, _mgr, opts) => {
        pollCalls++
        if (pollCalls === 1) {
          expect(opts.first).toBe(true)
          return {
            cursor: 'cur_1',
            floor: 'flr_1',
            frames: [
              snapshotFrame([
                { id: 'm1', role: 'assistant', content: 'Initial', jobStatus: 'completed' },
                { id: 'm2_missed', role: 'assistant', content: 'Arrived while SSE was down', jobStatus: 'completed' }
              ])
            ]
          }
        }
        expect(opts.first).toBe(false)
        expect(opts.cursor).toBe('cur_1')
        expect(opts.floor).toBe('flr_1')
        return { cursor: 'cur_2', floor: 'flr_1', frames: [] }
      }
    })
    activeObservers.push(h.observer)

    h.observer.syncDesiredRooms([makeRoomState()])
    await vi.waitFor(() => expect(h.streams).toHaveLength(1))
    expect(h.streams[0]!.dial).toBe('initial')

    // Seed baseline on initial SSE
    h.streams[0]!.pushFrame(
      snapshotFrame([{ id: 'm1', role: 'assistant', content: 'Initial', jobStatus: 'completed' }])
    )
    expect(h.emitted).toHaveLength(0)

    // SSE stream closes cleanly -> enters poll fallback -> recovers m2_missed -> reconnects SSE with dial='reconnect'
    h.streams[0]!.close()

    await vi.waitFor(() => expect(h.emitted).toHaveLength(1))
    expect(h.emitted[0]).toEqual({
      accountId: 'acc_hark',
      conversationId: 'conv_room_1',
      messageId: 'hark_m2_missed',
      text: 'Arrived while SSE was down'
    })

    await vi.waitFor(() => expect(h.streams).toHaveLength(2))
    expect(h.streams[1]!.dial).toBe('reconnect')
    expect(h.pollMock).toHaveBeenCalledTimes(2)

    // Reconnect SSE snapshot repeats m2_missed -> must NOT duplicate
    h.streams[1]!.pushFrame(
      snapshotFrame([
        { id: 'm1', role: 'assistant', content: 'Initial', jobStatus: 'completed' },
        { id: 'm2_missed', role: 'assistant', content: 'Arrived while SSE was down', jobStatus: 'completed' }
      ])
    )
    expect(h.emitted).toHaveLength(1)
  })

  it('6b. stops cleanly without looping on HarkApiError(401) from SSE or poll', async () => {
    const h = makeHarness()
    activeObservers.push(h.observer)

    const room = makeRoomState()
    h.observer.syncDesiredRooms([room])
    await vi.waitFor(() => expect(h.streams).toHaveLength(1))

    // Fail SSE with 401 -> stops immediately without polling or reconnecting
    h.streams[0]!.fail(new HarkApiError(401, JSON.stringify({ error: 'Unauthorized' })))
    await vi.waitFor(() => expect(h.observer.activeWatchCount()).toBe(0))
    await flushMicrotasks(8)

    expect(h.readHarkStream).toHaveBeenCalledTimes(1)
    expect(h.pollMock).toHaveBeenCalledTimes(0)

    // Subsequent syncDesiredRooms for the same still-active room does NOT re-spawn an infinite 401 loop
    h.observer.syncDesiredRooms([room])
    await flushMicrotasks(6)
    expect(h.observer.activeWatchCount()).toBe(0)
    expect(h.readHarkStream).toHaveBeenCalledTimes(1)

    // Also verify 401 during poll fallback stops cleanly without reconnecting SSE
    const h2 = makeHarness({
      pollImpl: async () => {
        throw new HarkApiError(401, 'Session expired')
      }
    })
    activeObservers.push(h2.observer)
    h2.observer.syncDesiredRooms([room])
    await vi.waitFor(() => expect(h2.streams).toHaveLength(1))
    h2.streams[0]!.close()

    await vi.waitFor(() => expect(h2.observer.activeWatchCount()).toBe(0))
    await flushMicrotasks(8)
    expect(h2.readHarkStream).toHaveBeenCalledTimes(1)
    expect(h2.pollMock).toHaveBeenCalledTimes(1)
  })

  it('7. does not block unsolicited follow-ups when an earlier tool is waiting_for_input', async () => {
    const h = makeHarness()
    activeObservers.push(h.observer)

    h.observer.syncDesiredRooms([makeRoomState({ roomId: 'r_wait_input', phase: 'waiting_user' })])
    await vi.waitFor(() => expect(h.streams).toHaveLength(1))

    h.streams[0]!.pushFrame(
      snapshotFrame([
        {
          id: 'aaa53074',
          role: 'assistant',
          content: '',
          isStreaming: false,
          toolCalls: [{ dispatchId: 'tc_1', toolName: 'browser', status: 'waiting_for_input' }]
        }
      ])
    )
    h.streams[0]!.pushFrame(
      addMessageFrame('57d6a0e3', {
        id: '57d6a0e3',
        role: 'assistant',
        content: 'Need your confirmation to continue.',
        isStreaming: false,
        inputNeeded: true
      })
    )

    expect(h.emitted).toHaveLength(1)
    expect(h.emitted[0]).toMatchObject({
      messageId: 'hark_57d6a0e3',
      text: 'Need your confirmation to continue.'
    })
  })
})
