import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { TeamExecuteTurnCommand, TeamMemberInfo } from '@shared/teamEngine'
import { MockConductor } from './conductor'
import { TeamEngine } from './engine'
import { JsonlEventLog, MemoryEventLog } from './eventLog'
import {
  acknowledgeDesktopExecuteTurn,
  createDesktopTransport
} from './teamIpc'
import { KeyedThrottler } from './throttle'
import { dispatchMobileCommand, handleMobileSendRoomMessage } from '../mobileSync/mobileSyncIpc'

const ROSTER: TeamMemberInfo[] = [
  { botId: 'grok', accountId: 'acc_grok', platform: 'grok', name: 'Grok' },
  { botId: 'hark', accountId: 'acc_hark', platform: 'hark', name: 'Hark' }
]

const tempDirs: string[] = []
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'botark-hb-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('Item 5: Heartbeat coalescing & KeyedThrottler', () => {
  it('coalesces 200 streaming heartbeats into at most 1 persisted PeerHeartbeat per 10s while keeping lastHeartbeatAt fresh in memory', async () => {
    let clock = 100_000
    const dispatched: TeamExecuteTurnCommand[] = []
    const dir = makeTempDir()
    const log = new JsonlEventLog(dir)
    const appendSpy = vi.spyOn(log, 'append')
    const conductor = new MockConductor([
      { action: 'dispatch', to: ['grok'], asks: { grok: 'Stream long answer' }, flag: 'Go' }
    ])
    const engine = new TeamEngine({
      eventLog: log,
      conductor,
      transport: {
        async dispatchTurn(cmd) {
          dispatched.push(cmd)
        }
      },
      config: {
        now: () => clock,
        reapIntervalMs: 0,
        heartbeatPersistIntervalMs: 10_000
      }
    })

    await engine.syncRoster('room_hb', ROSTER)
    await engine.handleIntent({ type: 'user_message', roomId: 'room_hb', text: 'Write essay' })
    const cmd = dispatched[0]!
    const appendsBefore = appendSpy.mock.calls.length

    // 200 streaming tokens over 4 seconds (every 20ms)
    for (let i = 0; i < 200; i++) {
      clock += 20
      await engine.handleAdapterEvent({
        type: 'heartbeat',
        roomId: 'room_hb',
        taskId: cmd.taskId,
        epoch: cmd.epoch,
        attemptId: cmd.attemptId,
        botId: 'grok'
      })
    }

    const heartbeatAppendsAfterBurst = appendSpy.mock.calls
      .slice(appendsBefore)
      .filter(([, evt]) => evt.type === 'PeerHeartbeat')
    expect(heartbeatAppendsAfterBurst.length).toBeLessThanOrEqual(1)
    expect(engine.getState('room_hb')?.items[0]?.lastHeartbeatAt).toBe(clock)

    // After 10s elapses, next heartbeat persists one more time
    clock += 10_000
    await engine.handleAdapterEvent({
      type: 'heartbeat',
      roomId: 'room_hb',
      taskId: cmd.taskId,
      epoch: cmd.epoch,
      attemptId: cmd.attemptId,
      botId: 'grok'
    })
    const heartbeatAppendsAfter10s = appendSpy.mock.calls
      .slice(appendsBefore)
      .filter(([, evt]) => evt.type === 'PeerHeartbeat')
    expect(heartbeatAppendsAfter10s.length).toBe(2)

    engine.dispose()
  })

  it('throttles rapid state emits with leading + trailing delivery of latest value', async () => {
    vi.useFakeTimers()
    try {
      const emitted: number[] = []
      const throttler = new KeyedThrottler<number>(250, (_key, val) => emitted.push(val))
      throttler.push('r1', 1)
      throttler.push('r1', 2)
      throttler.push('r1', 3)
      throttler.push('r1', 4)
      expect(emitted).toEqual([1])

      vi.advanceTimersByTime(250)
      expect(emitted).toEqual([1, 4])
      throttler.dispose()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('Item 10 & Item 14: Mobile double-fire fix & deleted room rejection', () => {
  it('handles stopRoom, markRoomGoalDone, and continueRoomGoal ONCE in TeamEngine without forwarding to renderer', async () => {
    const conductor = new MockConductor([
      { action: 'dispatch', to: ['grok'], asks: { grok: 'Work' }, flag: 'Start' },
      { action: 'dispatch', to: ['hark'], asks: { hark: 'Continue' }, flag: 'Continue' }
    ])
    const engine = new TeamEngine({
      eventLog: new MemoryEventLog(),
      conductor,
      transport: { async dispatchTurn() {} },
      config: { reapIntervalMs: 0 }
    })
    await engine.syncRoster('room_mob', ROSTER)
    await engine.handleIntent({ type: 'user_message', roomId: 'room_mob', text: 'Go' })

    const forwarded: unknown[] = []
    const handleSpy = vi.spyOn(engine, 'handleIntent')

    dispatchMobileCommand({ kind: 'continueRoomGoal', roomId: 'room_mob' }, engine, (cmd) =>
      forwarded.push(cmd)
    )
    dispatchMobileCommand({ kind: 'markRoomGoalDone', roomId: 'room_mob' }, engine, (cmd) =>
      forwarded.push(cmd)
    )
    dispatchMobileCommand({ kind: 'stopRoom', roomId: 'room_mob' }, engine, (cmd) =>
      forwarded.push(cmd)
    )

    expect(forwarded).toHaveLength(0)
    expect(handleSpy).toHaveBeenCalledTimes(3)

    // Non-team room (unknown to TeamEngine) MUST still forward to renderer
    dispatchMobileCommand({ kind: 'stopRoom', roomId: 'regular_room' }, engine, (cmd) =>
      forwarded.push(cmd)
    )
    expect(forwarded).toEqual([{ kind: 'stopRoom', roomId: 'regular_room' }])

    engine.dispose()
  })

  it('clears and deletes engine log/state and rejects mobile messages to deleted rooms with 404', async () => {
    const dir = makeTempDir()
    const log = new JsonlEventLog(dir)
    const deletedIds: string[] = []
    const engine = new TeamEngine({
      eventLog: log,
      conductor: new MockConductor([
        { action: 'dispatch', to: ['grok'], asks: { grok: 'Go' }, flag: 'Start' }
      ]),
      transport: { async dispatchTurn() {} },
      config: { reapIntervalMs: 0 }
    })
    engine.onRoomDeleted((id) => deletedIds.push(id))

    await engine.syncRoster('room_del', ROSTER)
    await engine.handleIntent({ type: 'user_message', roomId: 'room_del', text: 'Hello' })
    expect(log.readAll('room_del').length).toBeGreaterThan(0)

    // clear_room clears log & messages while keeping roster
    const cleared = await engine.handleIntent({ type: 'clear_room', roomId: 'room_del' })
    expect(cleared.messages).toHaveLength(0)
    expect(cleared.members).toHaveLength(2)
    expect(log.readAll('room_del')).toHaveLength(0)

    // delete_room clears log, removes state, fires observer, and rejects mobile sends with 404
    await engine.handleIntent({ type: 'delete_room', roomId: 'room_del' })
    expect(engine.getState('room_del')).toBeNull()
    expect(engine.isRoomDeleted('room_del')).toBe(true)
    expect(deletedIds).toEqual(['room_del'])
    expect(log.readAll('room_del')).toHaveLength(0)

    const forwardSpy = vi.fn(async () => ({ ok: true as const, messageId: 'm1' }))
    const res = await handleMobileSendRoomMessage(
      { roomId: 'room_del', text: 'Are you there?', clientMessageId: 'mob_1' },
      engine,
      forwardSpy
    )
    expect(res).toEqual({ ok: false, status: 404, message: 'Room has been deleted' })
    expect(forwardSpy).not.toHaveBeenCalled()

    engine.dispose()
  })
})

describe('Item 13 & Item 4: Desktop transport ack, availability, and renderer unavailable reaping', () => {
  it('refuses dispatchTurn when renderer bridge is unmounted and succeeds only on ack', async () => {
    const unmounted = createDesktopTransport({
      isMounted: () => false,
      send: () => true
    })
    const res1 = await unmounted.dispatchTurn({
      roomId: 'r1',
      taskId: 't1',
      epoch: 1,
      wave: 1,
      attemptId: 'att_unmounted',
      member: ROSTER[0]!,
      prompt: 'hi'
    })
    expect(res1?.accepted).toBe(false)

    // Mounted transport awaits renderer ack
    const mounted = createDesktopTransport({
      isMounted: () => true,
      ackTimeoutMs: 500,
      send: (_ch, payload) => {
        const cmd = payload as TeamExecuteTurnCommand
        queueMicrotask(() => {
          acknowledgeDesktopExecuteTurn(cmd.attemptId, { accepted: true })
        })
        return true
      }
    })
    const res2 = await mounted.dispatchTurn({
      roomId: 'r1',
      taskId: 't1',
      epoch: 1,
      wave: 1,
      attemptId: 'att_acked',
      member: ROSTER[0]!,
      prompt: 'hi'
    })
    expect(res2).toEqual({ accepted: true })

    // isMemberAvailable checks member.available flag
    expect(mounted.isMemberAvailable?.({ ...ROSTER[0]!, available: false })).toBe(false)
    expect(mounted.isMemberAvailable?.({ ...ROSTER[0]!, available: true })).toBe(true)
  })

  it('reaps orphaned live attempts immediately on handleRendererUnavailable to visible stuck state', async () => {
    const engine = new TeamEngine({
      eventLog: new MemoryEventLog(),
      conductor: new MockConductor([
        { action: 'dispatch', to: ['grok'], asks: { grok: 'Check' }, flag: 'Start' }
      ]),
      transport: { async dispatchTurn() {} },
      config: { reapIntervalMs: 0 }
    })
    await engine.syncRoster('room_reload', ROSTER)
    await engine.handleIntent({ type: 'user_message', roomId: 'room_reload', text: 'Start' })
    expect(engine.getState('room_reload')?.items[0]?.status).toBe('running')

    await engine.handleRendererUnavailable()
    const afterReload = engine.getState('room_reload')!
    expect(afterReload.items[0]?.status).toBe('stuck')
    expect(afterReload.items[0]?.timedOut).toBe(true)
    expect(afterReload.items[0]?.error).toContain('renderer reload')
    engine.dispose()
  })
})
