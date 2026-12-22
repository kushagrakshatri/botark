import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { adapterRegistry } from '@adapters/registry'
import type { ConnectionStatus, IncomingMessage, OutgoingMessage, PlatformAdapter, SendReceipt } from '@adapters/types'
import { useBotStore } from '@/store/botStore'
import { selectRoomOutboxQueues, useOutboxStore } from '@/store/outboxStore'
import type { Bot, BotAccount } from '@/types'
import type { CollabRoom, RoomMember } from './model'
import { continueRoom, deliverQueuedRoomMemberTurn, flushRoomPersistence, stopRoom, submitBrief, useRooms } from './roomStore'

function member(botId: string, name: string): RoomMember {
  return { botId, name, accountId: `acc_${botId}`, platform: 'hark', cursor: 0 }
}

function setup(opts: {
  roster: RoomMember[]
  limit?: number
  statuses?: Record<string, ConnectionStatus>
  getStatus?: (accountId: string) => ConnectionStatus
  sendMessage: (msg: OutgoingMessage, emit: (m: IncomingMessage) => void) => Promise<SendReceipt | void>
}) {
  vi.stubGlobal('window', {
    electron: {
      hark: { rpc: vi.fn().mockResolvedValue({ ok: true, data: { conversationId: 'conv-1' } }) }
    }
  })
  const room: CollabRoom = {
    id: 'room-outbox',
    title: 'Outbox Room',
    brief: '',
    members: opts.roster,
    mode: 'auto',
    limit: opts.limit ?? 4,
    messages: []
  }
  useRooms.setState({ rooms: [room], speakers: {}, liveReplies: {}, turnProgress: {}, errors: {}, roundLimitPauses: {} })
  const accounts: Record<string, BotAccount> = {}
  const bots: Bot[] = opts.roster.map((m) => {
    accounts[m.accountId] = {
      id: m.accountId,
      platformId: m.platform,
      displayName: m.name,
      handle: m.name,
      status: opts.statuses?.[m.accountId] ?? 'online'
    }
    return {
      id: m.botId,
      name: m.name,
      emoji: '',
      description: '',
      platformId: m.platform,
      groupId: 'g1',
      accountIds: [m.accountId],
      activeAccountId: m.accountId,
      memory: [],
      notes: '',
      createdAt: 1,
      unread: 0
    }
  })
  useBotStore.setState({ bots, accounts, typing: {}, activity: {}, messages: {} })
  const listeners = new Set<(msg: IncomingMessage) => void>()
  const adapter = {
    id: 'hark',
    name: 'Hark',
    getStatus: (accountId: string) => opts.getStatus?.(accountId) ?? accounts[accountId]?.status ?? 'online',
    connect: vi.fn(async (accountId: string) => opts.getStatus?.(accountId) ?? 'online'),
    subscribe: () => () => {},
    onMessage: (cb: (msg: IncomingMessage) => void) => {
      listeners.add(cb)
      return () => { listeners.delete(cb) }
    },
    sendMessage: async (msg: OutgoingMessage): Promise<SendReceipt> => {
      const emit = (m: IncomingMessage) => {
        for (const listener of [...listeners]) listener(m)
      }
      const receipt = await opts.sendMessage(msg, emit)
      return receipt ?? { messageId: 'rcpt', acceptedAt: Date.now(), sessionId: msg.sessionId ?? 'conv-1' }
    }
  } as unknown as PlatformAdapter
  vi.spyOn(adapterRegistry, 'get').mockReturnValue(adapter)
  return { room, adapter }
}

describe('Collaboration room busy/offline member outbox (#244)', () => {
  beforeEach(() => {
    useOutboxStore.setState({ available: false, hydrated: true, queues: {}, forceSendIds: {}, error: null })
  })

  afterEach(() => {
    for (const room of useRooms.getState().rooms) stopRoom(room.id)
    flushRoomPersistence()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('enqueues a [HANDOFF] to a busy member instead of dropping the turn, and delivers once idle', async () => {
    const roster = [member('alpha', 'Alpha'), member('beta', 'Beta')]
    const sentTo: string[] = []
    let betaBusy = true
    setup({
      roster,
      getStatus: (acc) => (acc === 'acc_beta' && betaBusy ? 'busy' : 'online'),
      sendMessage: async (msg, emit) => {
        sentTo.push(msg.accountId)
        msg.onAccepted?.()
        emit({
          id: `r_${sentTo.length}`,
          conversationId: msg.conversationId,
          accountId: msg.accountId,
          text: msg.accountId === 'acc_alpha' ? '[HANDOFF] ["beta"]\nPlease check edge cases' : '[FINAL]\nChecked',
          createdAt: Date.now()
        })
      }
    })
    useBotStore.setState((s) => ({ typing: { ...s.typing, beta: true } }))

    await submitBrief('room-outbox', '@Alpha review plan')

    expect(sentTo).toEqual(['acc_alpha'])
    const roomQueues = selectRoomOutboxQueues('room-outbox')(useOutboxStore.getState())
    expect(roomQueues).toHaveLength(1)
    expect(roomQueues[0]?.key).toBe('room:room-outbox:beta')
    expect(roomQueues[0]?.items).toHaveLength(1)
    expect(useRooms.getState().rooms[0]?.messages.some((m) => m.notice)).toBe(false)

    // Beta finishes its 1:1 turn -> room-member follow-up can be delivered.
    betaBusy = false
    useBotStore.setState((s) => ({ typing: { ...s.typing, beta: false } }))
    const queuedItem = roomQueues[0]!.items[0]!
    const result = await deliverQueuedRoomMemberTurn(queuedItem)

    expect(result.ok).toBe(true)
    expect(result.accepted).toBe(true)
    expect(sentTo).toEqual(['acc_alpha', 'acc_beta'])
    const finalRoom = useRooms.getState().rooms[0]!
    expect(finalRoom.messages.at(-1)).toMatchObject({ author: 'Beta', final: true })
    expect(finalRoom.messages.find((m) => m.author === 'Alpha')?.handoffBotIds).toContain('beta')
  })

  it('queues multiple follow-ups per (roomId, memberBotId) in FIFO order when offline', async () => {
    const roster = [member('alpha', 'Alpha'), member('beta', 'Beta')]
    setup({
      roster,
      statuses: { acc_alpha: 'online', acc_beta: 'offline' },
      getStatus: (acc) => (acc === 'acc_beta' ? 'offline' : 'online'),
      sendMessage: async (msg, emit) => {
        msg.onAccepted?.()
        emit({ id: 'ok', conversationId: msg.conversationId, accountId: msg.accountId, text: 'ok', createdAt: 1 })
      }
    })

    await submitBrief('room-outbox', '@Beta first task')
    await useOutboxStore.getState().enqueue({
      id: 'out_beta_second',
      target: { kind: 'room-member', roomId: 'room-outbox', memberBotId: 'beta', accountId: 'acc_beta' },
      text: '@Beta second task',
      roomTriggerId: useRooms.getState().rooms[0]!.messages[0]!.id,
      roomRoundBudget: 3
    })

    const items = useOutboxStore.getState().queues['room:room-outbox:beta']?.items ?? []
    expect(items).toHaveLength(2)
    expect(items[1]?.id).toBe('out_beta_second')
  })

  it('pauses pending room-member queues on stopRoom so a stopped room never fires paid turns', async () => {
    const roster = [member('alpha', 'Alpha'), member('beta', 'Beta')]
    setup({
      roster,
      statuses: { acc_beta: 'offline' },
      getStatus: (acc) => (acc === 'acc_beta' ? 'offline' : 'online'),
      sendMessage: async (msg, emit) => {
        emit({ id: 'ok', conversationId: msg.conversationId, accountId: msg.accountId, text: 'ok', createdAt: 1 })
      }
    })

    await submitBrief('room-outbox', '@Beta hello')
    expect(useOutboxStore.getState().queues['room:room-outbox:beta']?.items).toHaveLength(1)

    stopRoom('room-outbox')
    await vi.waitFor(() => {
      expect(useOutboxStore.getState().queues['room:room-outbox:beta']?.paused?.reason).toBe('room-stopped')
    })
  })

  it('preserves room.limit accounting for deferred turns and resumes them on continueRoom', async () => {
    const roster = [member('alpha', 'Alpha'), member('beta', 'Beta')]
    const calls: string[] = []
    let betaOffline = true
    setup({
      roster,
      limit: 1,
      getStatus: (acc) => (acc === 'acc_beta' && betaOffline ? 'offline' : 'online'),
      sendMessage: async (msg, emit) => {
        calls.push(msg.accountId)
        msg.onAccepted?.()
        emit({
          id: `r_${calls.length}`,
          conversationId: msg.conversationId,
          accountId: msg.accountId,
          text: msg.accountId === 'acc_alpha' ? '@Beta please finish' : 'Done',
          createdAt: 1
        })
      }
    })

    await submitBrief('room-outbox', '@Alpha start')
    // Alpha used round 1 of limit=1; Beta's handoff must hit the round cap, not fire a free extra round.
    expect(calls).toEqual(['acc_alpha'])
    expect(useRooms.getState().roundLimitPauses['room-outbox']?.pending.map((p) => p.botId)).toEqual(['beta'])

    betaOffline = false
    await continueRoom('room-outbox', 1)
    expect(calls).toEqual(['acc_alpha', 'acc_beta'])
  })

  it('bounds deferred continuations to their reserved round budget instead of granting a fresh room.limit', async () => {
    const roster = [member('alpha', 'Alpha'), member('beta', 'Beta')]
    const calls: string[] = []
    let betaOffline = true
    setup({
      roster,
      limit: 2,
      getStatus: (acc) => (acc === 'acc_beta' && betaOffline ? 'offline' : 'online'),
      sendMessage: async (msg, emit) => {
        calls.push(msg.accountId)
        msg.onAccepted?.()
        emit({
          id: `r_${calls.length}`,
          conversationId: msg.conversationId,
          accountId: msg.accountId,
          text: msg.accountId === 'acc_alpha' ? '@Beta take round 2' : '@Alpha round 3 would exceed limit',
          createdAt: 1
        })
      }
    })

    await submitBrief('room-outbox', '@Alpha start')
    expect(calls).toEqual(['acc_alpha'])
    const queued = useOutboxStore.getState().queues['room:room-outbox:beta']?.items[0]
    expect(queued?.roomRoundBudget).toBe(1)

    betaOffline = false
    await deliverQueuedRoomMemberTurn(queued!)
    // Beta ran its 1 reserved round; its handoff back to Alpha must pause at the cap, not fire round 3.
    expect(calls).toEqual(['acc_alpha', 'acc_beta'])
    expect(useRooms.getState().roundLimitPauses['room-outbox']?.pending.map((p) => p.botId)).toEqual(['alpha'])
  })
})
