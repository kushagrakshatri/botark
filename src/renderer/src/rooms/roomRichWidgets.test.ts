import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { adapterRegistry } from '@adapters/registry'
import type { AdapterEvent, OutgoingMessage, PlatformAdapter, SendReceipt } from '@adapters/types'
import type { MuseMainEvent } from '@shared/ipc'
import { useBotStore } from '@/store/botStore'
import type { Bot, BotAccount, ChatOptionWidget, ChatRichWidget, ChatToolCall } from '@/types'
import type { CollabRoom, RoomMember, RoomMessage } from './model'
import { createShardedRoomStorage } from './roomStorage'
import type { TeamCancelTurnCommand, TeamEngineBridge, TeamExecuteTurnCommand, TeamRoomState } from '@shared/teamEngine'
import { MockConductor } from '../../../main/team/conductor'
import { TeamEngine } from '../../../main/team/engine'
import { MemoryEventLog } from '../../../main/team/eventLog'
import { clearTeamViewRuntimeForTests, setTeamBridgeOverrideForTests } from './teamEngineView'
import { flushRoomPersistence, resetTeamEngineViewSeqForTests, startTeamEngineBridge, stopRoom, submitBrief, useRooms } from './roomStore'

let activeTestTeamCleanup: (() => void) | undefined
let activeTestEngine: TeamEngine | undefined

function setupTeamRoom(opts: {
  mode?: CollabRoom['mode']
  museSend: (msg: OutgoingMessage, emit: (event: AdapterEvent) => void) => Promise<SendReceipt | void>
  harkSend?: (msg: OutgoingMessage, emit: (event: AdapterEvent) => void) => Promise<SendReceipt | void>
}) {
  const roster: RoomMember[] = [
    { botId: 'bot_muse', name: 'Muse', platform: 'meta-muse', accountId: 'acc_muse', cursor: 0, sessionId: 'sess_muse' },
    { botId: 'bot_hark', name: 'Hark', platform: 'hark', accountId: 'acc_hark', cursor: 0, sessionId: 'conv_hark' }
  ]
  const room: CollabRoom = {
    id: 'room-rich-widgets',
    title: 'Rich Widgets Team Room',
    brief: '',
    members: roster,
    mode: opts.mode ?? 'team',
    limit: 6,
    messages: []
  }
  useRooms.setState({
    rooms: [room],
    speakers: {},
    activeSpeakers: {},
    liveReplies: {},
    turnProgress: {},
    errors: {},
    slackDestinations: {},
    externalAudiences: {}
  })

  const accounts: Record<string, BotAccount> = {}
  const bots: Bot[] = roster.map((member) => {
    accounts[member.accountId] = {
      id: member.accountId,
      platformId: member.platform,
      displayName: member.name,
      handle: member.name.toLowerCase(),
      status: 'online'
    }
    return {
      id: member.botId,
      name: member.name,
      emoji: '',
      description: '',
      platformId: member.platform,
      groupId: 'g1',
      accountIds: [member.accountId],
      activeAccountId: member.accountId,
      memory: [],
      notes: '',
      createdAt: 1,
      unread: 0
    }
  })
  useBotStore.setState({ bots, accounts, typing: {}, activity: {} })

  const listenersByPlatform = {
    'meta-muse': new Set<(event: AdapterEvent) => void>(),
    hark: new Set<(event: AdapterEvent) => void>()
  }

  const makeAdapter = (platform: 'meta-muse' | 'hark'): PlatformAdapter => {
    const listeners = listenersByPlatform[platform]
    const send = platform === 'meta-muse' ? opts.museSend : opts.harkSend
    return {
      id: platform,
      name: platform,
      listAccounts: async () => [],
      connect: async () => 'online',
      disconnect: async () => undefined,
      getStatus: () => 'online',
      subscribe: (listener) => {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
      onMessage: (cb) => {
        const listener = (event: AdapterEvent) => {
          if (event.type === 'message') cb(event.message)
        }
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
      sendMessage: async (msg) => {
        const emit = (event: AdapterEvent) => {
          for (const listener of [...listeners]) listener(event)
        }
        const receipt = send
          ? await send(msg, emit)
          : (() => {
              msg.onAccepted?.()
              emit({
                type: 'message',
                message: {
                  id: 'hark_reply',
                  conversationId: msg.conversationId,
                  accountId: msg.accountId,
                  text: '[FINAL]\nHark synthesized the results.',
                  createdAt: Date.now()
                }
              })
              return undefined
            })()
        return receipt ?? { messageId: 'receipt', acceptedAt: Date.now(), sessionId: msg.sessionId }
      }
    }
  }

  const museAdapter = makeAdapter('meta-muse')
  const harkAdapter = makeAdapter('hark')
  vi.spyOn(adapterRegistry, 'get').mockImplementation((id) =>
    id === 'meta-muse' ? museAdapter : id === 'hark' ? harkAdapter : undefined
  )

  let museStreamListener: ((event: MuseMainEvent & { sessionId?: string }) => void) | undefined
  vi.stubGlobal('window', {
    electron: {
      muse: {
        startSession: vi.fn().mockResolvedValue({ sessionId: 'sess_muse' }),
        cancelChat: vi.fn().mockResolvedValue({ ok: true }),
        onEvent: (listener: typeof museStreamListener) => {
          museStreamListener = listener
          return vi.fn()
        }
      },
      hark: {
        rpc: vi.fn().mockResolvedValue({ ok: true, data: { conversationId: 'conv_hark' } })
      }
    }
  })

  if ((opts.mode ?? 'team') === 'team') {
    const stateListeners = new Set<(state: TeamRoomState) => void>()
    const executeListeners = new Set<(cmd: TeamExecuteTurnCommand) => void>()
    const cancelListeners = new Set<(cmd: TeamCancelTurnCommand) => void>()
    const conductor = new MockConductor([
      { action: 'dispatch', to: ['bot_muse', 'bot_hark'], asks: { bot_muse: 'Find hotels', bot_hark: 'Review' }, flag: 'Go' },
      { action: 'wait', to: [], asks: {}, flag: 'Wait for sibling' },
      { action: 'finish', to: [], asks: {}, flag: 'Done' }
    ])
    const engine = new TeamEngine({
      eventLog: new MemoryEventLog(),
      conductor,
      transport: {
        async dispatchTurn(cmd) {
          for (const l of executeListeners) l(cmd)
          return { accepted: true }
        },
        async cancelTurn(cmd) {
          for (const l of cancelListeners) l(cmd)
          return true
        }
      },
      config: { reapIntervalMs: 0 }
    })
    engine.subscribe((st) => {
      for (const l of stateListeners) l(st)
    })
    activeTestEngine = engine
    const bridge: TeamEngineBridge = {
      getState: async (rid) => engine.getState(rid),
      listStates: async () => engine.listStates(),
      syncRoster: async (rid, members, brief) => engine.syncRoster(rid, members, brief),
      sendIntent: async (intent) => engine.handleIntent(intent),
      reportAdapterEvent: (ev) => { void engine.handleAdapterEvent(ev) },
      onStateChanged: (l) => { stateListeners.add(l); return () => stateListeners.delete(l) },
      onExecuteTurn: (l) => { executeListeners.add(l); return () => executeListeners.delete(l) },
      onCancelTurn: (l) => { cancelListeners.add(l); return () => cancelListeners.delete(l) }
    }
    setTeamBridgeOverrideForTests(bridge)
    activeTestTeamCleanup = startTeamEngineBridge()
  }

  return {
    room,
    emitMuseStream: (event: MuseMainEvent & { sessionId?: string }) => museStreamListener?.(event)
  }
}

describe('Team Room richWidgets and option widgets preservation', () => {
  beforeEach(() => {
    vi.stubGlobal('window', { electron: {} })
  })

  afterEach(() => {
    for (const room of useRooms.getState().rooms) stopRoom(room.id)
    activeTestTeamCleanup?.()
    activeTestTeamCleanup = undefined
    activeTestEngine?.dispose()
    activeTestEngine = undefined
    setTeamBridgeOverrideForTests(null)
    clearTeamViewRuntimeForTests()
    resetTeamEngineViewSeqForTests()
    flushRoomPersistence()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('preserves richWidgets, widgets, and tools emitted by an adapter in a Team Room message', async () => {
    const richWidgets: ChatRichWidget[] = [
      {
        kind: 'hotel_results',
        widgetId: 'hotels_1',
        hotels: [
          { name: 'Park Hyatt Tokyo', price: '$420/night', rating: '4.9', url: 'https://example.com/hyatt', location: 'Shinjuku' }
        ]
      },
      {
        kind: 'text_with_button',
        widgetId: 'cta_1',
        text: 'Ready to book or compare more options?',
        buttons: [{ label: 'Compare flights', actionText: 'Compare flights to Tokyo' }]
      }
    ]
    const widgets: ChatOptionWidget[] = [
      {
        kind: 'option',
        widgetId: 'opt_1',
        options: ['Shinjuku', 'Shibuya'],
        buttonStyle: 'center_aligned_filled',
        baseVersion: 1
      }
    ]
    const tools: ChatToolCall[] = [
      { id: 'tool_1', name: 'hotel_search', status: 'completed', summary: 'Found 1 hotel' }
    ]

    const { room } = setupTeamRoom({
      mode: 'team',
      museSend: async (msg, emit) => {
        msg.onAccepted?.()
        emit({
          type: 'message',
          message: {
            id: 'muse_team_rich_1',
            conversationId: msg.conversationId,
            accountId: msg.accountId,
            sessionId: 'sess_muse',
            text: '[LEAD] @Hark\nTop Tokyo hotel recommendation attached.',
            richWidgets,
            widgets,
            tools,
            createdAt: Date.now()
          }
        })
      },
      harkSend: async (msg, emit) => {
        msg.onAccepted?.()
        emit({
          type: 'message',
          message: {
            id: 'hark_team_1',
            conversationId: msg.conversationId,
            accountId: msg.accountId,
            text: '[FINAL]\nApproved the Tokyo hotel plan.',
            createdAt: Date.now()
          }
        })
      }
    })

    await submitBrief(room.id, 'Find a great Tokyo hotel for the team offsite')

    const finalRoom = useRooms.getState().rooms.find((r) => r.id === room.id)!
    const musePost = finalRoom.messages.find((m) => m.authorBotId === 'bot_muse')
    expect(musePost).toBeDefined()
    expect(musePost?.richWidgets).toEqual(richWidgets)
    expect(musePost?.widgets).toEqual(widgets)
    expect(musePost?.tools).toEqual(tools)
    expect(musePost?.mediaSource).toMatchObject({ accountId: 'acc_muse', platform: 'meta-muse' })
  })

  it('treats a widget-only reply with empty text as non-empty in Team Rooms and manual rooms', async () => {
    const widgetOnlyRich: ChatRichWidget[] = [
      {
        kind: 'idea_cards',
        widgetId: 'ideas_1',
        cards: [{ id: 'c1', title: 'Draft launch checklist', prompt: 'Draft a launch checklist' }]
      }
    ]
    const widgetOnlyOptions: ChatOptionWidget[] = [
      {
        kind: 'option',
        widgetId: 'opt_only',
        options: ['Option A', 'Option B'],
        buttonStyle: 'dotted_lines',
        baseVersion: 2
      }
    ]

    const { room } = setupTeamRoom({
      mode: 'manual',
      museSend: async (msg, emit) => {
        msg.onAccepted?.()
        emit({
          type: 'message',
          message: {
            id: 'muse_widget_only',
            conversationId: msg.conversationId,
            accountId: msg.accountId,
            sessionId: 'sess_muse',
            text: '   ',
            richWidgets: widgetOnlyRich,
            widgets: widgetOnlyOptions,
            createdAt: Date.now()
          }
        })
      }
    })

    await submitBrief(room.id, '@Muse give me quick choices')

    const finalRoom = useRooms.getState().rooms.find((r) => r.id === room.id)!
    expect(useRooms.getState().errors[room.id]).toBeUndefined()
    const musePost = finalRoom.messages.find((m) => m.authorBotId === 'bot_muse')
    expect(musePost).toBeDefined()
    expect(musePost?.text).toBe('')
    expect(musePost?.richWidgets).toEqual(widgetOnlyRich)
    expect(musePost?.widgets).toEqual(widgetOnlyOptions)
    expect(musePost?.localOnly).toBe(true)
  })

  it('persists richWidgets and widgets in roomStorage while filtering html blobs > 64KB', () => {
    const map = new Map<string, string>()
    const store = {
      get length() { return map.size },
      key: (i: number) => [...map.keys()][i] ?? null,
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => { map.set(k, v) },
      removeItem: (k: string) => { map.delete(k) }
    }
    const KEY = 'botark-collaboration-rooms'
    const persistence = createShardedRoomStorage({ name: KEY, backing: () => store, debounceMs: 0 })

    const smallHtml: ChatRichWidget = { kind: 'html', widgetId: 'small_html', html: '<div>ok</div>' }
    const hugeHtml: ChatRichWidget = { kind: 'html', widgetId: 'huge_html', html: `<div>${'x'.repeat(70 * 1024)}</div>` }
    const markdownCard: ChatRichWidget = { kind: 'markdown', widgetId: 'md_1', title: 'Spec', markdown: '# Spec' }
    const optionWidget: ChatOptionWidget = {
      kind: 'option',
      widgetId: 'opt_persist',
      options: ['Yes', 'No'],
      buttonStyle: 'dotted_lines',
      baseVersion: 1
    }

    const msg: RoomMessage = {
      id: 'm_rich',
      author: 'Muse',
      authorBotId: 'bot_muse',
      text: 'Widgets attached',
      richWidgets: [smallHtml, hugeHtml, markdownCard],
      widgets: [optionWidget],
      createdAt: 1_760_000_000_000
    }
    const persistedRoom: CollabRoom = {
      id: 'room-storage-rich',
      title: 'Storage Test',
      members: [{ botId: 'bot_muse', accountId: 'acc_muse', platform: 'meta-muse', name: 'Muse', cursor: 1 }],
      messages: [msg],
      mode: 'team',
      limit: 6,
      brief: 'Persist rich widgets'
    }

    persistence.storage.setItem(KEY, { state: { rooms: [persistedRoom] }, version: 0 })
    const reader = createShardedRoomStorage({ name: KEY, backing: () => store, debounceMs: 0 })
    const restored = reader.storage.getItem(KEY) as { state: { rooms: CollabRoom[] } } | null
    const restoredMsg = restored?.state.rooms[0]?.messages[0]

    expect(restoredMsg?.richWidgets).toEqual([smallHtml, markdownCard])
    expect(restoredMsg?.widgets).toEqual([optionWidget])
  })
})
