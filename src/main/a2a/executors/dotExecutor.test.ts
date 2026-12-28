import { describe, expect, it } from 'vitest'
import type { DotRpcResponse } from '@shared/ipc'
import type { DotTurnEvent } from '@shared/dotTarget'
import type { TeamAdapterCallbackEvent, TeamExecuteTurnCommand, TeamMemberInfo } from '@shared/teamEngine'
import { MockConductor } from '../../team/conductor'
import { TeamEngine } from '../../team/engine'
import { MemoryEventLog } from '../../team/eventLog'
import { createDesktopTransport } from '../../team/teamIpc'
import { MainDotTeamExecutor, type DotTeamSendRequest, type DotTurnDriver } from './dotExecutor'

const DOT: TeamMemberInfo = { botId: 'dot', accountId: 'acc_dot', platform: 'dot', name: 'Dot', sessionId: 'room_dot_1' }

/** Driver whose turn the test drives by hand: emit events, then resolve the RPC. */
function manualDriver(opts: { tools?: boolean } = {}) {
  const sends: DotTeamSendRequest[] = []
  const cancels: string[] = []
  let emit!: (ev: DotTurnEvent) => void
  let resolve!: (res: DotRpcResponse) => void
  const driver: DotTurnDriver = {
    async hasWorkspaceTools() { return Boolean(opts.tools) },
    isAccountBusy: () => false,
    send(req, onEvent) {
      sends.push(req)
      emit = onEvent
      return new Promise<DotRpcResponse>((r) => { resolve = r })
    },
    async cancel(_a, turnId) {
      cancels.push(turnId)
      resolve?.({ ok: false, status: 0, message: 'cancelled' })
    }
  }
  return { driver, sends, cancels, emit: (ev: DotTurnEvent) => emit(ev), resolve: (r: DotRpcResponse) => resolve(r) }
}

function cmd(over: Partial<TeamExecuteTurnCommand> = {}): TeamExecuteTurnCommand {
  return { roomId: 'room_1', taskId: 'task_1', epoch: 1, wave: 1, attemptId: 'att_1', member: DOT, prompt: 'say hi', ...over }
}

async function until(pred: () => boolean, ms = 2_000): Promise<void> {
  const end = Date.now() + ms
  while (!pred() && Date.now() < end) await new Promise((r) => setTimeout(r, 5))
}

const ok = (data: unknown): DotRpcResponse => ({ ok: true, data } as DotRpcResponse)

describe('MainDotTeamExecutor', () => {
  it('interim -> completed with the same id when the RPC resolves (Dec 28 round 12 shape)', async () => {
    const d = manualDriver()
    const events: TeamAdapterCallbackEvent[] = []
    const exec = new MainDotTeamExecutor(d.driver, { adapterEvent: (e) => events.push(e) })
    expect(exec.dispatch(cmd())).toEqual({ accepted: true })
    await until(() => d.sends.length === 1)
    expect(d.sends[0]).toMatchObject({ accountId: 'acc_dot', botId: 'team-turn-att_1', roomId: 'room_dot_1', text: 'say hi' })
    expect(exec.isBusy(DOT)).toBe(true)

    d.emit({ type: 'sent', accountId: 'acc_dot' } as DotTurnEvent)
    d.emit({ type: 'activity', accountId: 'acc_dot', activityCode: 'thinking', busy: true } as DotTurnEvent)
    d.emit({ type: 'stream', accountId: 'acc_dot', messageId: 'dot_m1', text: 'On it', done: true, stillBusy: true } as DotTurnEvent)
    expect(events.filter((e) => e.type === 'interim')).toEqual([
      expect.objectContaining({ messageId: 'dot_m1', text: 'On it', lifecycle: 'interim' })
    ])
    expect(events.some((e) => e.type === 'completed')).toBe(false)

    d.resolve(ok({ mode: 'dot', roomId: 'room_dot_1', replies: [{ id: 'dot_m1', text: 'On it' }], reply: { id: 'dot_m1', text: 'On it' } }))
    await until(() => events.some((e) => e.type === 'completed'))
    const completed = events.filter((e) => e.type === 'completed')
    expect(completed).toHaveLength(1)
    expect(completed[0]).toMatchObject({ messageId: 'dot_m1', text: 'On it', lifecycle: 'completed', sessionId: 'room_dot_1' })
    expect(events.filter((e) => e.type === 'heartbeat').length).toBeGreaterThanOrEqual(2)
    await until(() => exec.activeCount === 0)
    expect(exec.isBusy(DOT)).toBe(false)
  })

  it('publishes every bubble of a multi-bubble reply, in order, with final text', async () => {
    const d = manualDriver()
    const events: TeamAdapterCallbackEvent[] = []
    const exec = new MainDotTeamExecutor(d.driver, { adapterEvent: (e) => events.push(e) })
    exec.dispatch(cmd())
    await until(() => d.sends.length === 1)
    d.emit({ type: 'stream', accountId: 'acc_dot', messageId: 'm1', text: 'alpha', done: true } as DotTurnEvent)
    d.resolve(ok({ roomId: 'room_dot_1', replies: [{ id: 'm1', text: 'alpha' }, { id: 'm2', text: 'beta' }] }))
    await until(() => events.some((e) => e.type === 'completed'))
    expect(events.filter((e) => e.type === 'completed')).toEqual([
      expect.objectContaining({ text: 'alpha\n\nbeta', messageId: 'dot_m2' })
    ])
  })

  it('a failed RPC fails the turn; 401 marks the member unavailable', async () => {
    const d = manualDriver()
    const events: TeamAdapterCallbackEvent[] = []
    const exec = new MainDotTeamExecutor(d.driver, { adapterEvent: (e) => events.push(e) })
    exec.dispatch(cmd())
    await until(() => d.sends.length === 1)
    d.resolve({ ok: false, status: 401, message: 'expired' })
    await until(() => events.some((e) => e.type === 'failed'))
    expect(events.find((e) => e.type === 'failed')).toMatchObject({ reason: 'unavailable', error: 'expired' })
    await until(() => exec.activeCount === 0)
  })

  it('cancel aborts Dot turn by turnId, emits nothing, frees the account', async () => {
    const d = manualDriver()
    const events: TeamAdapterCallbackEvent[] = []
    const exec = new MainDotTeamExecutor(d.driver, { adapterEvent: (e) => events.push(e) })
    exec.dispatch(cmd())
    await until(() => d.sends.length === 1)
    expect(exec.cancel({ attemptId: 'att_1' })).toBe(true)
    expect(d.cancels).toEqual([d.sends[0]!.turnId])
    expect(exec.isBusy(DOT)).toBe(false)
    await new Promise((r) => setTimeout(r, 20))
    expect(events.filter((e) => e.type === 'completed' || e.type === 'failed')).toHaveLength(0)
  })

  it('refuses a second turn on a busy account and never sends it', async () => {
    const d = manualDriver()
    const exec = new MainDotTeamExecutor(d.driver, { adapterEvent: () => undefined })
    exec.dispatch(cmd())
    await until(() => d.sends.length === 1)
    expect(exec.dispatch(cmd({ attemptId: 'att_2' })).accepted).toBe(false)
    expect(d.sends).toHaveLength(1)
  })

  it('canRun is false when the room has workspace tools', async () => {
    const exec = new MainDotTeamExecutor(manualDriver({ tools: true }).driver, { adapterEvent: () => undefined })
    expect(await exec.canRun(cmd())).toBe(false)
    const exec2 = new MainDotTeamExecutor(manualDriver().driver, { adapterEvent: () => undefined })
    expect(await exec2.canRun(cmd())).toBe(true)
  })
})

describe('Dot main-process executor wired into TeamEngine', () => {
  it('Dec 28 round 13 repro: Cmd+R right after the interim does not drop the turn; completes exactly once', async () => {
    const eventLog = new MemoryEventLog()
    const d = manualDriver()
    let engine!: TeamEngine
    const exec = new MainDotTeamExecutor(d.driver, { adapterEvent: (ev) => void engine.handleAdapterEvent(ev) })
    let rendererSends = 0
    const transport = createDesktopTransport({
      isMounted: () => false,
      send: () => { rendererSends++; return false },
      isMemberBusy: () => false,
      mainExecutors: { dot: exec }
    })
    const conductor = new MockConductor([
      { action: 'dispatch', to: ['dot'], asks: { dot: 'say hi' }, flag: 'Go' },
      { action: 'finish', to: [], asks: {}, flag: 'Done' }
    ])
    engine = new TeamEngine({ eventLog, conductor, transport, config: { reapIntervalMs: 0 } })
    await engine.syncRoster('room_d', [DOT])
    await engine.handleIntent({ type: 'user_message', roomId: 'room_d', text: 'hi dot' })
    await until(() => d.sends.length === 1)
    expect(rendererSends).toBe(0)

    d.emit({ type: 'stream', accountId: 'acc_dot', messageId: 'dot_m1', text: 'On it', done: true, stillBusy: true } as DotTurnEvent)
    await until(() => eventLog.readAll('room_d').some((e) => e.type === 'PeerInterim'))

    // Cmd+R: renderer goes away right after the interim.
    await engine.handleRendererUnavailable()
    expect(engine.getState('room_d')!.items[0]?.status).toBe('running')

    d.resolve(ok({ mode: 'dot', roomId: 'room_dot_1', replies: [{ id: 'dot_m1', text: 'On it — hi!' }] }))
    await until(() => eventLog.readAll('room_d').some((e) => e.type === 'PeerCompleted'))
    const events = eventLog.readAll('room_d')
    const completed = events.filter((e) => e.type === 'PeerCompleted')
    expect(completed).toHaveLength(1)
    expect(completed[0]).toMatchObject({ text: 'On it — hi!' })
    expect(events.filter((e) => e.type === 'WaveDispatched')).toHaveLength(1)
    expect(events.some((e) => e.type === 'PeerTimedOut')).toBe(false)
    engine.dispose()
  })
})
