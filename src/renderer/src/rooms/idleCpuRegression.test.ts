import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { adapterRegistry } from '@adapters/registry'
import { MuseAdapter } from '@adapters/meta-muse/adapter'
import type { AdapterEvent, PlatformAdapter, PlatformId } from '@adapters/types'
import type { TeamEngineBridge, TeamRoomState } from '@shared/teamEngine'
import { createInitialTeamRoomState } from '../../../main/team/reducer'
import { shouldPlayGrokMotion } from '@/components/ui/GrokBotMark'
import { createAppearance, createMotionEngine } from '@/components/ui/grokMotionEngine'
import { useBotStore } from '@/store/botStore'
import { usePrefsStore } from '@/store/prefsStore'
import type { Bot, BotAccount } from '@/types'
import { LiveMemberAvailability } from '../../../main/team/memberAvailability'
import { RoomGoalStrip } from './RoomGoalStrip'
import type { CollabRoom } from './model'
import {
  addRoom,
  applyTeamEngineState,
  clearRoomTranscript,
  resetTeamEngineViewSeqForTests,
  startTeamEngineBridge,
  updateRoomConfig,
  useRooms
} from './roomStore'
import {
  activeSpeakersFromTeamState,
  clearTeamViewRuntimeForTests,
  effectiveRoomActiveSpeakers,
  setTeamBridgeOverrideForTests
} from './teamEngineView'

function makeAccount(id: string, platformId: PlatformId = 'meta-muse'): BotAccount {
  return { id, platformId, displayName: id, handle: `@${id}`, status: 'online' }
}

function makeBot(id: string, accountId: string, platformId: PlatformId = 'meta-muse'): Bot {
  return {
    id,
    name: id,
    emoji: '🤖',
    description: '',
    platformId,
    groupId: 'default',
    accountIds: [accountId],
    activeAccountId: accountId,
    memory: [],
    notes: '',
    createdAt: 1,
    unread: 0
  }
}

describe('renderer & GPU idle CPU regressions', () => {
  const cleanups: Array<() => void> = []
  const originalLocale = usePrefsStore.getState().locale

  beforeEach(() => {
    usePrefsStore.setState({ locale: 'en' })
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
    resetTeamEngineViewSeqForTests()
  })

  afterEach(() => {
    for (const fn of cleanups.splice(0)) fn()
    setTeamBridgeOverrideForTests(null)
    clearTeamViewRuntimeForTests()
    resetTeamEngineViewSeqForTests()
    usePrefsStore.setState({ locale: originalLocale })
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('deduplicates identical availability pushes across store updates and repeated adapter status events', () => {
    const museListeners = new Set<(e: unknown) => void>()
    const emitMuse = (e: unknown) => {
      for (const cb of [...museListeners]) cb(e)
    }
    vi.stubGlobal('window', {
      electron: {
        muse: {
          onEvent: (cb: (e: unknown) => void) => {
            museListeners.add(cb)
            return () => {
              museListeners.delete(cb)
            }
          },
          ensure: vi.fn(),
          rpc: vi.fn(),
          openHttps: vi.fn(),
          selectOption: vi.fn()
        }
      }
    })

    const muse = new MuseAdapter()
    const statusEvents: AdapterEvent[] = []
    cleanups.push(muse.subscribe((ev) => {
      if (ev.type === 'status') statusEvents.push(ev)
    }))

    const adapters = new Map<PlatformId, PlatformAdapter>([['meta-muse', muse]])
    vi.spyOn(adapterRegistry, 'get').mockImplementation((id: PlatformId) => adapters.get(id))
    vi.spyOn(adapterRegistry, 'list').mockImplementation(() => [...adapters.values()])

    useBotStore.setState({
      bots: [makeBot('bot_muse', 'acc_muse')],
      accounts: { acc_muse: makeAccount('acc_muse') },
      activity: {},
      typing: {}
    })

    const availabilityPushes: string[][] = []
    const bridge = {
      getState: async () => null,
      listStates: async () => [],
      syncRoster: async () => null,
      sendIntent: async () => null,
      reportAdapterEvent: () => undefined,
      onStateChanged: () => () => undefined,
      onExecuteTurn: () => () => undefined,
      onCancelTurn: () => () => undefined,
      updateAvailability: (keys: string[]) => {
        availabilityPushes.push(keys)
      }
    } as unknown as TeamEngineBridge
    setTeamBridgeOverrideForTests(bridge)

    cleanups.push(startTeamEngineBridge())
    // Initial mount pushes once.
    expect(availabilityPushes).toHaveLength(1)

    // Repeated identical store object replacements must NOT re-trigger IPC serialization.
    useBotStore.setState((s) => ({ accounts: { ...s.accounts } }))
    useBotStore.setState((s) => ({ activity: { ...s.activity } }))
    useBotStore.setState((s) => ({ typing: { ...s.typing } }))
    expect(availabilityPushes).toHaveLength(1)

    // Repeated identical main-process Muse status events with a non-empty detail (e.g. 12s poll)
    // must emit only once and must NOT spam availability IPC.
    const pollStatus = {
      type: 'status',
      status: {
        accountId: 'acc_muse',
        signedIn: true,
        ready: true,
        pendingApprovals: 0,
        hook: 'none'
      }
    }
    emitMuse(pollStatus)
    emitMuse(pollStatus)
    emitMuse(pollStatus)
    // Repeated identical status+detail events emit only once on the adapter.
    expect(statusEvents).toHaveLength(1)
    // Because acc_muse was already available (not in unavailableKeys), availability IPC is NOT re-sent!
    expect(availabilityPushes).toHaveLength(1)

    // Actual state transition (typing=true) pushes once; repeating typing=true does not push again.
    useBotStore.setState({ typing: { bot_muse: true } })
    expect(availabilityPushes).toHaveLength(2)
    expect(availabilityPushes.at(-1)).toContain('acc_muse')

    useBotStore.setState({ typing: { bot_muse: true } })
    expect(availabilityPushes).toHaveLength(2)

    // Clearing typing pushes once more to restore empty unavailable list.
    useBotStore.setState({ typing: {} })
    expect(availabilityPushes).toHaveLength(3)
    expect(availabilityPushes.at(-1)).toEqual([])
  })

  it('deduplicates identical syncRoster IPC calls and skips duplicate TeamRoomState seq updates', () => {
    const accA = makeAccount('acc_a', 'grok')
    const accB = makeAccount('acc_b', 'hark')
    useBotStore.setState({
      bots: [makeBot('bot_a', 'acc_a', 'grok'), makeBot('bot_b', 'acc_b', 'hark')],
      accounts: { acc_a: accA, acc_b: accB },
      activity: {},
      typing: {}
    })

    const syncRosterCalls: Array<{ roomId: string; count: number; brief?: string }> = []
    const bridge = {
      getState: async () => null,
      listStates: async () => [],
      syncRoster: async (roomId: string, members: unknown[], brief?: string) => {
        syncRosterCalls.push({ roomId, count: members.length, brief })
        return createInitialTeamRoomState(roomId)
      },
      sendIntent: async (intent: { roomId: string }) => createInitialTeamRoomState(intent.roomId),
      reportAdapterEvent: () => undefined,
      onStateChanged: () => () => undefined,
      onExecuteTurn: () => () => undefined,
      onCancelTurn: () => () => undefined
    } as unknown as TeamEngineBridge
    setTeamBridgeOverrideForTests(bridge)

    const room = addRoom('Team Idle', ['bot_a', 'bot_b'], 'team', 8)
    expect(syncRosterCalls).toHaveLength(1)

    // Repeating config updates with unchanged roster/brief must NOT re-trigger syncRoster IPC.
    updateRoomConfig(room.id, { limit: 10 })
    updateRoomConfig(room.id, { limit: 12 })
    expect(syncRosterCalls).toHaveLength(1)

    // Clearing transcript invalidates the cached roster signature so future sync proceeds.
    clearRoomTranscript(room.id)
    updateRoomConfig(room.id, { limit: 8 })
    expect(syncRosterCalls).toHaveLength(2)

    // Applying the same TeamRoomState seq twice must notify useRooms subscribers only once.
    const state: TeamRoomState = {
      ...createInitialTeamRoomState(room.id),
      seq: 5,
      taskId: 'task_1',
      brief: 'Verify dedupe',
      phase: 'executing',
      wave: 1,
      items: [
        {
          id: 'item_1',
          taskId: 'task_1',
          epoch: 1,
          wave: 1,
          attemptId: 'att_1',
          ownerBotId: 'bot_a',
          ownerName: 'bot_a',
          ask: 'Check',
          summary: 'Done',
          status: 'done',
          artifactUrls: [],
          startedAt: 10,
          lastHeartbeatAt: 10,
          updatedAt: 20,
          expiresAt: 100,
          lifecycle: 'completed'
        }
      ],
      updatedAt: 20
    }

    let storeNotifications = 0
    cleanups.push(useRooms.subscribe(() => {
      storeNotifications += 1
    }))

    const speakersRefBefore = useRooms.getState().speakers
    const activeRefBefore = useRooms.getState().activeSpeakers
    applyTeamEngineState(state)
    expect(storeNotifications).toBe(1)
    // Zero in-flight items => speakers & activeSpeakers references stay untouched!
    expect(useRooms.getState().speakers).toBe(speakersRefBefore)
    expect(useRooms.getState().activeSpeakers).toBe(activeRefBefore)

    // Duplicate seq=5 must be a complete no-op.
    applyTeamEngineState({ ...state })
    expect(storeNotifications).toBe(1)
  })

  it('emits zero continuous working animations for an executing Team room with zero in-flight items', () => {
    const idleExecutingRoom: CollabRoom = {
      id: 'room_idle_exec',
      title: 'Idle Executing Team',
      brief: 'Long-running goal with no active workers',
      mode: 'team',
      limit: 8,
      members: [
        { botId: 'bot_a', name: 'Alpha', accountId: 'acc_a', platform: 'grok', cursor: 0 },
        { botId: 'bot_b', name: 'Beta', accountId: 'acc_b', platform: 'hark', cursor: 0 }
      ],
      messages: [
        { id: 'm1', author: 'User', text: 'Investigate idle CPU', createdAt: 100 }
      ],
      board: {
        taskId: 'task_idle',
        brief: 'Investigate idle CPU',
        phase: 'executing',
        wave: 1,
        items: [
          {
            id: 'i1',
            ownerBotId: 'bot_a',
            ownerName: 'Alpha',
            summary: 'Finished step 1',
            status: 'done',
            updatedAt: 150
          },
          {
            id: 'i2',
            ownerBotId: 'bot_b',
            ownerName: 'Beta',
            summary: 'Skipped step 2',
            status: 'skipped',
            updatedAt: 160
          }
        ],
        decisions: [],
        openQuestions: [],
        updatedAt: 160
      }
    }

    // Even if stale speaker names exist in the store, an executing Team room with 0 in-flight
    // items must NOT emit shimmer-text, animate-pulse, or animate-spin.
    useRooms.setState({
      rooms: [idleExecutingRoom],
      speakers: { [idleExecutingRoom.id]: 'Alpha, Beta' },
      activeSpeakers: { [idleExecutingRoom.id]: ['Alpha', 'Beta'] }
    })

    expect(
      effectiveRoomActiveSpeakers(idleExecutingRoom, 'Alpha, Beta', ['Alpha', 'Beta'])
    ).toEqual({ speaker: undefined, activeSpeakers: undefined })

    const idleHtml = renderToStaticMarkup(createElement(RoomGoalStrip, { room: idleExecutingRoom }))
    expect(idleHtml).toContain('Team Board')
    expect(idleHtml).not.toContain('shimmer-text')
    expect(idleHtml).not.toContain('animate-pulse')
    expect(idleHtml).not.toContain('animate-spin')

    // When items ARE actively running, the parallel shimmer indicator still renders.
    const activeExecutingRoom: CollabRoom = {
      ...idleExecutingRoom,
      id: 'room_active_exec',
      board: {
        ...idleExecutingRoom.board!,
        items: [
          {
            id: 'i1',
            ownerBotId: 'bot_a',
            ownerName: 'Alpha',
            summary: 'Running step 1',
            status: 'running',
            updatedAt: 200
          },
          {
            id: 'i2',
            ownerBotId: 'bot_b',
            ownerName: 'Beta',
            summary: 'Running step 2',
            status: 'background',
            updatedAt: 200
          }
        ]
      }
    }
    useRooms.setState({
      rooms: [activeExecutingRoom],
      speakers: { [activeExecutingRoom.id]: 'Alpha, Beta' },
      activeSpeakers: { [activeExecutingRoom.id]: ['Alpha', 'Beta'] }
    })

    expect(
      effectiveRoomActiveSpeakers(activeExecutingRoom, 'Alpha, Beta', ['Alpha', 'Beta'])
    ).toEqual({ speaker: 'Alpha, Beta', activeSpeakers: ['Alpha', 'Beta'] })

    const activeState: TeamRoomState = {
      ...createInitialTeamRoomState(activeExecutingRoom.id),
      seq: 2,
      taskId: 'task_idle',
      phase: 'executing',
      epoch: 1,
      wave: 1,
      items: [
        {
          id: 'i1',
          taskId: 'task_idle',
          epoch: 1,
          wave: 1,
          attemptId: 'att_1',
          ownerBotId: 'bot_a',
          ownerName: 'Alpha',
          ask: 'Work',
          summary: 'Running step 1',
          status: 'running',
          artifactUrls: [],
          startedAt: 100,
          lastHeartbeatAt: 100,
          updatedAt: 200,
          expiresAt: 1000,
          lifecycle: 'interim'
        },
        {
          id: 'i2',
          taskId: 'task_idle',
          epoch: 1,
          wave: 1,
          attemptId: 'att_2',
          ownerBotId: 'bot_b',
          ownerName: 'Beta',
          ask: 'Work',
          summary: 'Running step 2',
          status: 'background',
          artifactUrls: [],
          startedAt: 100,
          lastHeartbeatAt: 100,
          updatedAt: 200,
          expiresAt: 1000,
          lifecycle: 'interim'
        }
      ]
    }
    expect(activeSpeakersFromTeamState(activeState)).toEqual(['Alpha', 'Beta'])
    expect(
      activeSpeakersFromTeamState({
        ...activeState,
        items: activeState.items.map((item) => ({ ...item, status: 'done' as const }))
      })
    ).toEqual([])
  })

  it('pauses GrokBotMark motion loops when idle or document is hidden, and settles rAF cleanly', () => {
    expect(shouldPlayGrokMotion({ status: 'online', isWorking: false })).toBe(false)
    expect(shouldPlayGrokMotion({ status: 'attention', isWorking: false })).toBe(false)
    expect(shouldPlayGrokMotion({ status: 'error', isWorking: false })).toBe(false)
    expect(shouldPlayGrokMotion({ status: 'offline', isWorking: true })).toBe(false)
    expect(shouldPlayGrokMotion({ status: 'online', isWorking: true, isPaused: true })).toBe(false)
    expect(shouldPlayGrokMotion({ status: 'online', isWorking: true, isDocumentHidden: true })).toBe(false)
    expect(shouldPlayGrokMotion({ status: 'online', isWorking: true })).toBe(true)
    expect(shouldPlayGrokMotion({ status: 'busy', isWorking: false })).toBe(true)
    expect(shouldPlayGrokMotion({ status: 'online', grokState: 'thinking' })).toBe(true)
    expect(shouldPlayGrokMotion({ status: 'online', grokState: 'idle' })).toBe(false)

    // Verify the underlying grokMotionEngine does not loop rAF when idle (`isPlaying: false`)
    // and halts rAF immediately when `document.hidden === true`.
    let nextRafId = 1
    const rafQueue = new Map<number, (ts: number) => void>()
    vi.stubGlobal('requestAnimationFrame', (cb: (ts: number) => void) => {
      const id = nextRafId++
      rafQueue.set(id, cb)
      return id
    })
    vi.stubGlobal('cancelAnimationFrame', (id: number) => {
      rafQueue.delete(id)
    })

    let hidden = false
    const docListeners = new Map<string, Set<() => void>>()
    const fakeDoc = {
      get hidden() {
        return hidden
      },
      addEventListener: (type: string, cb: () => void) => {
        let set = docListeners.get(type)
        if (!set) docListeners.set(type, (set = new Set()))
        set.add(cb)
      },
      removeEventListener: (type: string, cb: () => void) => {
        docListeners.get(type)?.delete(cb)
      },
      createElementNS: () => {
        const node = {
          attributes: [] as Array<{ value: string }>,
          setAttribute: () => undefined,
          append: () => undefined,
          querySelectorAll: () => []
        }
        return node
      }
    }
    vi.stubGlobal('document', fakeDoc)

    const fakeHost = {} as HTMLElement
    const fakeCanvas = {
      ownerDocument: fakeDoc,
      firstChild: null,
      replaceChildren: () => undefined
    } as unknown as HTMLElement

    // 1. Resting idle engine (`isPlaying: false`) must NOT schedule an infinite rAF loop.
    const idleEngine = createMotionEngine({
      id: 'idle-test',
      seed: 'seed-1',
      body: 'sphere',
      appearance: createAppearance('#000'),
      state: 'idle',
      size: 36,
      maxFrameRate: 30,
      isPlaying: false
    })
    const detachIdle = idleEngine.attach({ host: fakeHost, canvas: fakeCanvas })
    let frames = 0
    let now = 100
    while (rafQueue.size > 0 && frames < 120) {
      const entries = [...rafQueue.entries()]
      rafQueue.clear()
      now += 40
      for (const [, cb] of entries) cb(now)
      frames++
    }
    // Resting idle engine settles immediately (0 pending rAFs).
    expect(rafQueue.size).toBe(0)
    detachIdle()

    // 2. Playing engine must stop rAF immediately when `document.hidden` becomes true.
    const workingEngine = createMotionEngine({
      id: 'working-test',
      seed: 'seed-2',
      body: 'sphere',
      appearance: createAppearance('#000'),
      state: 'working',
      size: 36,
      maxFrameRate: 30,
      isPlaying: true
    })
    const detachWorking = workingEngine.attach({ host: fakeHost, canvas: fakeCanvas })
    expect(rafQueue.size).toBe(1)

    hidden = true
    for (const cb of docListeners.get('visibilitychange') ?? []) cb()
    expect(rafQueue.size).toBe(0)
    detachWorking()
  })

  it('tracks LiveMemberAvailability changes without triggering work on identical key pushes', () => {
    const availability = new LiveMemberAvailability()
    expect(availability.update(['acc_1', 'acc_2'])).toBe(true)
    expect(availability.update(['acc_2', 'acc_1'])).toBe(false)
    expect(availability.update(['acc_1'])).toBe(true)
    expect(availability.update(['acc_1'])).toBe(false)
  })
})
