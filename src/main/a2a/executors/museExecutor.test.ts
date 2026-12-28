import { describe, expect, it } from 'vitest'
import type { TeamAdapterCallbackEvent, TeamExecuteTurnCommand, TeamMemberInfo } from '@shared/teamEngine'
import { MockConductor } from '../../team/conductor'
import { TeamEngine } from '../../team/engine'
import { MemoryEventLog } from '../../team/eventLog'
import { createDesktopTransport } from '../../team/teamIpc'
import { MainMuseTeamExecutor, type MuseTeamSendRequest, type MuseTurnDriver, type MuseTurnEvent } from './museExecutor'

const member: TeamMemberInfo = { botId: 'muse', accountId: 'acc', name: 'Muse', platform: 'meta-muse' }
const command: TeamExecuteTurnCommand = { member, roomId: 'room', taskId: 'task', epoch: 1, wave: 1, attemptId: 'attempt', prompt: 'say hi' }

function fixture(onEvent?: (ev: TeamAdapterCallbackEvent) => void) {
  const events: TeamAdapterCallbackEvent[] = []
  const sends: MuseTeamSendRequest[] = []
  let emit!: (e: MuseTurnEvent) => void
  let finish!: () => void
  let reject!: (error: Error) => void
  const driver: MuseTurnDriver = {
    hasWorkspaceTools: async () => false,
    isAccountBusy: () => false,
    send(req, cb, signal) {
      emit = cb
      sends.push(req)
      return new Promise((resolve, fail) => {
        finish = () => resolve({ sessionId: 'sess' })
        reject = fail
        signal.addEventListener('abort', () => fail(new Error('cancelled')), { once: true })
      })
    }
  }
  const executor = new MainMuseTeamExecutor(driver, { adapterEvent: (ev) => { events.push(ev); onEvent?.(ev) } })
  const stream = (id: string, text: string, over: Partial<MuseTurnEvent> = {}): void => {
    emit({ type: 'stream', accountId: 'acc', conversationId: sends[0].conversationId, sendId: sends[0].sendId,
      sessionId: 'sess', messageId: id, text, done: true, ...over } as MuseTurnEvent)
  }
  return { events, sends, executor, stream, finish: () => finish(), fail: (e: Error) => reject(e) }
}

describe('MainMuseTeamExecutor', () => {
  it('publishes interim bubbles, then emits one completion after authoritative RPC resolves (no renderer)', async () => {
    const f = fixture()
    expect(f.executor.dispatch(command)).toEqual({ accepted: true })
    expect(f.executor.dispatch(command)).toEqual({ accepted: true })
    expect(f.sends).toHaveLength(1)
    expect(f.sends[0]).toMatchObject({ conversationId: 'team-turn-attempt', text: 'say hi' })
    expect(f.sends[0].sessionId).toBeUndefined()
    f.stream('unrelated', 'ignore', { sendId: 'wrong' })
    f.stream('a', 'Underway')
    expect(f.events.filter((e) => e.type === 'completed')).toHaveLength(0)
    expect(f.events.filter((e) => e.type === 'interim')).toEqual([expect.objectContaining({ text: 'Underway' })])
    f.stream('b', 'Result')
    f.finish()
    await Promise.resolve()
    expect(f.events.filter((e) => e.type === 'completed')).toEqual([
      expect.objectContaining({ text: 'Underway\n\nResult', sessionId: 'sess', messageId: 'b', attemptId: 'attempt' })
    ])
    expect(f.executor.activeCount).toBe(0)
  })

  it('rejects competing sends and fences cancelled results', async () => {
    const f = fixture()
    f.executor.dispatch(command)
    expect(f.executor.dispatch({ ...command, attemptId: 'other' }).accepted).toBe(false)
    expect(f.executor.cancel(command)).toBe(true)
    f.stream('a', 'Late')
    f.finish()
    await Promise.resolve()
    expect(f.events).toEqual([])
    expect(f.executor.activeCount).toBe(0)
  })

  it('propagates failure instead of completing from a partial reply', async () => {
    const f = fixture()
    f.executor.dispatch(command)
    f.stream('a', 'Partial')
    f.fail(new Error('native timed out'))
    await Promise.resolve()
    expect(f.events.filter((e) => e.type === 'completed')).toHaveLength(0)
    expect(f.events.filter((e) => e.type === 'failed')).toEqual([expect.objectContaining({ error: 'native timed out' })])
  })

  it('does not complete if structured tool output is still in-flight', async () => {
    const f = fixture()
    f.executor.dispatch(command)
    f.stream('a', 'Partial', { tools: [{ id: 'x', name: 'web', status: 'running' }] } as Partial<MuseTurnEvent>)
    f.finish()
    await Promise.resolve()
    expect(f.events.some((e) => e.type === 'completed')).toBe(false)
    expect(f.events.some((e) => e.type === 'failed')).toBe(true)
  })
})

describe('Muse main-process TeamEngine recovery', () => {
  it('continues a team goal after renderer detach with one correlated completion', async () => {
    const log = new MemoryEventLog()
    let engine!: TeamEngine
    const f = fixture((ev) => { void engine.handleAdapterEvent(ev) })
    let rendererSends = 0
    const transport = createDesktopTransport({
      isMounted: () => false,
      send: () => { rendererSends++; return false },
      isMemberBusy: () => false,
      mainExecutors: { muse: f.executor }
    })
    engine = new TeamEngine({
      eventLog: log, transport, conductor: new MockConductor([
        { action: 'dispatch', to: ['muse'], asks: { muse: 'say hi' }, flag: 'Go' },
        { action: 'finish', to: [], asks: {}, flag: 'Done' }
      ]), config: { reapIntervalMs: 0 }
    })
    const until = async (pred: () => boolean) => {
      const end = Date.now() + 2000
      while (!pred() && Date.now() < end) await new Promise((r) => setTimeout(r, 5))
      expect(pred()).toBe(true)
    }
    try {
      await engine.syncRoster('muse_room_reload', [member])
      await engine.handleIntent({ type: 'user_message', roomId: 'muse_room_reload', text: 'hi Muse' })
      await until(() => f.sends.length === 1)
      f.stream('a', 'Underway')
      await until(() => log.readAll('muse_room_reload').some((e) => e.type === 'PeerInterim'))
      await engine.handleRendererUnavailable()
      expect(engine.getState('muse_room_reload')!.items[0]?.status).toBe('running')
      f.stream('b', 'Result')
      f.finish()
      await until(() => log.readAll('muse_room_reload').some((e) => e.type === 'TaskFinished'))
      const events = log.readAll('muse_room_reload')
      expect(events.filter((e) => e.type === 'PeerCompleted')).toEqual([
        expect.objectContaining({ text: 'Underway\n\nResult' })
      ])
      expect(events.filter((e) => e.type === 'WaveDispatched')).toHaveLength(1)
      expect(events.some((e) => e.type === 'PeerTimedOut')).toBe(false)
      expect(rendererSends).toBe(0)
    } finally { engine.dispose() }
  })
})
