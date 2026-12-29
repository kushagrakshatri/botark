import { describe, expect, it } from 'vitest'
import type { TeamExecuteTurnCommand, TeamMemberInfo } from '@shared/teamEngine'
import { MockConductor } from './conductor'
import { TeamEngine, type TeamAdapterTransport } from './engine'
import { MemoryEventLog } from './eventLog'
import { LiveMemberAvailability } from './memberAvailability'

/**
 * Live Dec 28 16:05 (room_my7y21l83re82j4 seq 12): after Dot completed, the conductor dispatched
 * Grok, but Grok was busy with a turn in another room (the scratch-room smoke). The validator
 * blocked the double dispatch (correct) and, with nothing in flight in the room, turned the
 * decision into ask_user "Blocked double-dispatch to Grok Bot: adapter reports busy": the room
 * gave up and waited on the user. A busy bot means wait: queue the dispatch and send it when
 * the member's structured busy signal clears.
 */
const GROK: TeamMemberInfo = { botId: 'grok', accountId: 'acc_grok', platform: 'grok', name: 'Grok Bot' }
const DOT: TeamMemberInfo = { botId: 'dot', accountId: 'acc_dot', platform: 'dot', name: 'Dot' }

function harness(decisions: ConstructorParameters<typeof MockConductor>[0]) {
  const sent: TeamExecuteTurnCommand[] = []
  const busy = new Set<string>()
  const transport: TeamAdapterTransport = {
    async dispatchTurn(cmd) { sent.push(cmd); busy.add(cmd.member.accountId); return { accepted: true } },
    isMemberBusy: (m) => busy.has(m.accountId),
    isMemberAvailable: () => true
  }
  const eventLog = new MemoryEventLog()
  const engine = new TeamEngine({ eventLog, conductor: new MockConductor(decisions), transport, config: { reapIntervalMs: 0 } })
  return { engine, eventLog, sent, busy }
}

const decisionsOf = (log: MemoryEventLog, room: string) =>
  log.readAll(room).filter((e) => e.type === 'ConductorDecision') as Array<{ decision: { action: string }; overriddenAction?: string; skippedTargets?: Array<{ code: string }> }>

describe('busy member: queue the dispatch instead of asking the user', () => {
  it('waits (not ask_user) and dispatches once the member is free (16:05 seq 12 shape)', async () => {
    const h = harness([
      { action: 'dispatch', to: ['grok'], asks: { grok: 'retry the AT&T unlock request' }, flag: 'Retry unlock' },
      { action: 'finish', to: [], asks: {}, flag: 'done' }
    ])
    await h.engine.syncRoster('room_k', [DOT, GROK])
    h.busy.add(GROK.accountId) // busy elsewhere
    const state = await h.engine.handleIntent({ type: 'user_message', roomId: 'room_k', text: 'try the unlock request' })
    expect(h.sent).toHaveLength(0)
    const d = decisionsOf(h.eventLog, 'room_k').at(-1)!
    expect(d.decision.action).toBe('wait')
    expect(d.skippedTargets).toEqual([expect.objectContaining({ code: 'adapter_busy' })])
    expect(state.phase).not.toBe('waiting_user')

    // Still busy: an availability signal must not dispatch (double-dispatch guard holds).
    await h.engine.handleAvailabilityChanged()
    expect(h.sent).toHaveLength(0)

    h.busy.delete(GROK.accountId)
    await h.engine.handleAvailabilityChanged()
    expect(h.sent).toHaveLength(1)
    expect(h.sent[0]).toMatchObject({ roomId: 'room_k', member: expect.objectContaining({ botId: 'grok' }), ask: 'retry the AT&T unlock request' })
    expect(h.eventLog.readAll('room_k').filter((e) => e.type === 'WaveDispatched')).toHaveLength(1)

    // Nothing queued any more: a second signal sends nothing.
    h.busy.delete(GROK.accountId)
    await h.engine.handleAvailabilityChanged()
    expect(h.sent).toHaveLength(1)
    h.engine.dispose()
  })

  it('dispatches the queued turn when the busy turn in another room completes', async () => {
    const h = harness([
      { action: 'dispatch', to: ['grok'], asks: { grok: 'long tool in scratch' }, flag: 'scratch' },
      { action: 'dispatch', to: ['grok'], asks: { grok: 'kush ask' }, flag: 'kush' },
      { action: 'finish', to: [], asks: {}, flag: 'scratch done' }
    ])
    await h.engine.syncRoster('room_scratch', [GROK])
    await h.engine.syncRoster('room_k', [GROK])
    await h.engine.handleIntent({ type: 'user_message', roomId: 'room_scratch', text: 'go' })
    expect(h.sent).toHaveLength(1)
    await h.engine.handleIntent({ type: 'user_message', roomId: 'room_k', text: 'ask grok' })
    expect(h.sent).toHaveLength(1)
    expect(decisionsOf(h.eventLog, 'room_k').at(-1)!.decision.action).toBe('wait')

    const first = h.sent[0]!
    h.busy.delete(GROK.accountId) // the executor frees the account before reporting completion
    await h.engine.handleAdapterEvent({
      type: 'completed', roomId: first.roomId, taskId: first.taskId, epoch: first.epoch, attemptId: first.attemptId,
      botId: 'grok', botName: 'Grok Bot', messageId: 'm1', text: 'long-done', lifecycle: 'completed'
    })
    await new Promise((r) => setTimeout(r, 20))
    expect(h.sent).toHaveLength(2)
    expect(h.sent[1]).toMatchObject({ roomId: 'room_k', ask: 'kush ask' })
    h.engine.dispose()
  })

  it('a newer conductor decision in the room drops the queued dispatch', async () => {
    const h = harness([
      { action: 'dispatch', to: ['grok'], asks: { grok: 'old ask' }, flag: 'old' },
      { action: 'finish', to: [], asks: {}, flag: 'user changed their mind' }
    ])
    await h.engine.syncRoster('room_k', [GROK])
    h.busy.add(GROK.accountId)
    await h.engine.handleIntent({ type: 'user_message', roomId: 'room_k', text: 'ask grok' })
    await h.engine.handleIntent({ type: 'user_message', roomId: 'room_k', text: 'never mind' })
    h.busy.delete(GROK.accountId)
    await h.engine.handleAvailabilityChanged()
    expect(h.sent).toHaveLength(0)
    h.engine.dispose()
  })

  it('dispatches free targets now and queues only the busy one', async () => {
    const h = harness([
      { action: 'dispatch', to: ['dot', 'grok'], asks: { dot: 'dot part', grok: 'grok part' }, flag: 'both' }
    ])
    await h.engine.syncRoster('room_k', [DOT, GROK])
    h.busy.add(GROK.accountId)
    await h.engine.handleIntent({ type: 'user_message', roomId: 'room_k', text: 'both of you' })
    expect(h.sent.map((c) => c.member.botId)).toEqual(['dot'])
    h.busy.delete(GROK.accountId)
    await h.engine.handleAvailabilityChanged()
    expect(h.sent.map((c) => c.member.botId)).toEqual(['dot', 'grok'])
    expect(h.sent[1]).toMatchObject({ ask: 'grok part' })
    h.engine.dispose()
  })

  it('a frozen room never flushes its queue', async () => {
    const h = harness([{ action: 'dispatch', to: ['grok'], asks: { grok: 'x' }, flag: 'x' }])
    await h.engine.syncRoster('room_k', [GROK])
    h.busy.add(GROK.accountId)
    await h.engine.handleIntent({ type: 'user_message', roomId: 'room_k', text: 'ask grok' })
    await h.engine.handleIntent({ type: 'freeze_room', roomId: 'room_k' })
    h.busy.delete(GROK.accountId)
    await h.engine.handleAvailabilityChanged()
    expect(h.sent).toHaveLength(0)
    h.engine.dispose()
  })
})

describe('busy queue flush vs renderer availability (live r80, Dec 28 16:44)', () => {
  function liveHarness(decisions: ConstructorParameters<typeof MockConductor>[0]) {
    const sent: TeamExecuteTurnCommand[] = []
    const busy = new Set<string>()
    const live = new LiveMemberAvailability()
    const transport: TeamAdapterTransport = {
      async dispatchTurn(cmd) { sent.push(cmd); busy.add(cmd.member.accountId); return { accepted: true } },
      isMemberBusy: (m) => busy.has(m.accountId),
      isMemberAvailable: (m) => !live.isUnavailable(m)
    }
    const eventLog = new MemoryEventLog()
    const engine = new TeamEngine({ eventLog, conductor: new MockConductor(decisions), transport, config: { reapIntervalMs: 0 } })
    return { engine, eventLog, sent, busy, live }
  }

  it('roster synced while the member was busy elsewhere: once free it dispatches, not ask_user "offline or unavailable"', async () => {
    const h = liveHarness([{ action: 'dispatch', to: ['grok'], asks: { grok: 'reply kiwi-80' }, flag: 'round 80' }])
    h.busy.add(GROK.accountId)
    h.live.update([GROK.accountId])
    // The renderer's roster snapshot at the user message says Grok is unavailable (it was busy).
    await h.engine.syncRoster('room_s', [{ ...GROK, available: false }])
    await h.engine.handleIntent({ type: 'user_message', roomId: 'room_s', text: 'round 80' })
    expect(decisionsOf(h.eventLog, 'room_s').at(-1)!.decision.action).toBe('wait')

    // Renderer clears first, main later (r80 order), then a reaper/attempt-end re-check.
    h.live.update(['acc_offline_other'])
    await h.engine.handleAvailabilityChanged()
    expect(h.sent).toHaveLength(0)
    h.busy.delete(GROK.accountId)
    await h.engine.handleAvailabilityChanged()
    expect(h.sent).toHaveLength(1)
    expect(h.sent[0]).toMatchObject({ roomId: 'room_s', ask: 'reply kiwi-80' })
    expect(decisionsOf(h.eventLog, 'room_s').some((d) => d.decision.action === 'ask_user')).toBe(false)
    h.engine.dispose()
  })

  it('main frees before the renderer does: the queue holds (no ask_user) and goes on the renderer push', async () => {
    const h = liveHarness([{ action: 'dispatch', to: ['grok'], asks: { grok: 'reply kiwi' }, flag: 'r' }])
    await h.engine.syncRoster('room_s', [GROK])
    h.busy.add(GROK.accountId)
    h.live.update([GROK.accountId])
    await h.engine.handleIntent({ type: 'user_message', roomId: 'room_s', text: 'go' })
    expect(decisionsOf(h.eventLog, 'room_s').at(-1)!.decision.action).toBe('wait')

    h.busy.delete(GROK.accountId) // main free, renderer still lists Grok
    await h.engine.handleAvailabilityChanged()
    expect(h.sent).toHaveLength(0)
    expect(decisionsOf(h.eventLog, 'room_s').some((d) => d.decision.action === 'ask_user')).toBe(false)

    h.live.update([])
    await h.engine.handleAvailabilityChanged()
    expect(h.sent).toHaveLength(1)
    h.engine.dispose()
  })
})
