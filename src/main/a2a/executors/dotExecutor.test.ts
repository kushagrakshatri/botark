import { describe, expect, it } from 'vitest'
import type { DotRpcResponse } from '@shared/ipc'
import type { DotTurnEvent } from '@shared/dotTarget'
import { hasInFlightTools, type TeamAdapterCallbackEvent, type TeamExecuteTurnCommand, type TeamMemberInfo } from '@shared/teamEngine'
import { dotWidgetAttachment, normalizeRoomMessage } from '../../dot/dotNormalizers'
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

  it('completion carries only bubbles not already posted as their own interim (Dec 28 16:05 att_my7y2lb9pt8pq0s)', async () => {
    // Live in a real room: PeerInterim seq 8 (bubble 1), PeerInterim seq 10 (bubble 2), then
    // PeerCompleted seq 11 with bubble 2's id but text = bubble 1 + bubble 2 joined, so the room
    // showed bubble 1 twice (its interim, then again inside the completion).
    const S = '9c3727d72fd88193870a053099437db5'
    const b1 = `${S}~${S}~CalpicoMessage~Sentinel_399b351e5c148191b96a3a0026c3e6fd`
    const b2 = `${S}~${S}~CalpicoMessage~Sentinel_af41476b6d9081918d7121a6283c2c67`
    const t1 = 'I have the earlier payoff and unlock details. I will check the hold first.'
    const t2 = 'The 48 hours have passed. Wait for the actual unlock approval before porting.'
    const d = manualDriver()
    const events: TeamAdapterCallbackEvent[] = []
    const exec = new MainDotTeamExecutor(d.driver, { adapterEvent: (e) => events.push(e) })
    exec.dispatch(cmd())
    await until(() => d.sends.length === 1)
    d.emit({ type: 'stream', accountId: 'acc_dot', messageId: b1, text: t1, done: true, stillBusy: true } as DotTurnEvent)
    d.emit({ type: 'stream', accountId: 'acc_dot', messageId: b2, text: t2, done: true, stillBusy: true } as DotTurnEvent)
    d.resolve(ok({ mode: 'dot', roomId: S, replies: [{ id: b1, text: t1 }, { id: b2, text: t2 }] }))
    await until(() => events.some((e) => e.type === 'completed'))
    expect(events.filter((e) => e.type === 'interim').map((e) => (e as { messageId: string }).messageId)).toEqual([`dot_${b1}`, `dot_${b2}`])
    expect(events.filter((e) => e.type === 'completed')).toEqual([
      expect.objectContaining({ messageId: `dot_${b2}`, text: t2, lifecycle: 'completed' })
    ])
  })

  it('a posted bubble whose final text changed is upgraded by its own id, not folded into the completion', async () => {
    const d = manualDriver()
    const events: TeamAdapterCallbackEvent[] = []
    const exec = new MainDotTeamExecutor(d.driver, { adapterEvent: (e) => events.push(e) })
    exec.dispatch(cmd())
    await until(() => d.sends.length === 1)
    d.emit({ type: 'stream', accountId: 'acc_dot', messageId: 'm1', text: 'Checking', done: true, stillBusy: true } as DotTurnEvent)
    d.resolve(ok({ roomId: 'room_dot_1', replies: [{ id: 'm1', text: 'Checking now.' }, { id: 'm2', text: 'done: 42' }, { id: 'm3', text: 'bye' }] }))
    await until(() => events.some((e) => e.type === 'completed'))
    expect(events.filter((e) => e.type === 'interim')).toEqual([
      expect.objectContaining({ messageId: 'dot_m1', text: 'Checking' }),
      expect.objectContaining({ messageId: 'dot_m1', text: 'Checking now.' })
    ])
    expect(events.filter((e) => e.type === 'completed')).toEqual([
      expect.objectContaining({ messageId: 'dot_m3', text: 'done: 42\n\nbye' })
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

  it('terminal RPC with running tool + usable reply text settles as completed with no in-flight tools', async () => {
    const d = manualDriver()
    const events: TeamAdapterCallbackEvent[] = []
    const exec = new MainDotTeamExecutor(d.driver, { adapterEvent: (e) => events.push(e) })
    exec.dispatch(cmd())
    await until(() => d.sends.length === 1)

    d.resolve(
      ok({
        mode: 'native',
        threadId: 'thread_1',
        reply: {
          id: 'm1',
          text: 'Build verified cleanly.',
          tools: [{ id: 't1', name: 'shell', status: 'running' }]
        }
      })
    )
    await until(() => events.some((e) => e.type === 'completed'))
    const completed = events.filter((e) => e.type === 'completed')
    expect(completed).toHaveLength(1)
    expect(completed[0]).toMatchObject({
      messageId: 'dot_m1',
      text: 'Build verified cleanly.',
      lifecycle: 'completed',
      sessionId: 'thread_1'
    })
    expect(hasInFlightTools((completed[0] as { tools?: unknown[] }).tools)).toBe(false)
    expect(events.some((e) => e.type === 'failed')).toBe(false)
    await until(() => exec.activeCount === 0)
  })

  it('terminal RPC with running tool + no reply content settles immediately as failed (no_output) instead of hanging', async () => {
    const d = manualDriver()
    const events: TeamAdapterCallbackEvent[] = []
    const exec = new MainDotTeamExecutor(d.driver, { adapterEvent: (e) => events.push(e) })
    exec.dispatch(cmd())
    await until(() => d.sends.length === 1)

    d.resolve(
      ok({
        mode: 'native',
        threadId: 'thread_2',
        reply: {
          id: 'm2',
          text: '',
          tools: [{ id: 't1', name: 'shell', status: 'running' }]
        }
      })
    )
    await until(() => events.some((e) => e.type === 'failed'))
    const failed = events.filter((e) => e.type === 'failed')
    expect(failed).toHaveLength(1)
    expect(failed[0]).toMatchObject({
      reason: 'no_output',
      error: 'Dot RPC ended with unfinished tools and no reply'
    })
    expect(events.some((e) => e.type === 'completed')).toBe(false)
    await until(() => exec.activeCount === 0)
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

  it('surfaces structured widget approval prompt as ApprovalRequested (waiting_user) instead of hanging silently', async () => {
    // Verify dotNormalizers preserves structured `type: 'widget'` attachments for Dot permission cards
    const normalized = normalizeRoomMessage(
      {
        id: 'Sentinel_8d230286',
        room_id: 'room_dot_1',
        role: 'assistant',
        content: {
          text: 'Allow Computer Use to use "BotArk"?',
          attachments: [{ attachment_id: 'w_cu_1', type: 'widget' }]
        }
      },
      'room_dot_1'
    )
    const widget = dotWidgetAttachment(normalized.attachments)
    expect(widget).toMatchObject({ attachmentId: 'w_cu_1', type: 'widget' })

    const eventLog = new MemoryEventLog()
    const d = manualDriver()
    let engine!: TeamEngine
    const exec = new MainDotTeamExecutor(d.driver, {
      adapterEvent: (ev) => void engine.handleAdapterEvent(ev),
      requestApproval: (params) => void engine.requestApproval(params.roomId, params)
    })
    const transport = createDesktopTransport({
      isMounted: () => false,
      send: () => false,
      isMemberBusy: () => false,
      mainExecutors: { dot: exec }
    })
    const conductor = new MockConductor([
      { action: 'dispatch', to: ['dot'], asks: { dot: 'verify reload' }, flag: 'Go' },
      { action: 'finish', to: [], asks: {}, flag: 'Done' }
    ])
    engine = new TeamEngine({ eventLog, conductor, transport, config: { reapIntervalMs: 0 } })
    await engine.syncRoster('room_appr', [DOT])
    await engine.handleIntent({ type: 'user_message', roomId: 'room_appr', text: 'check BotArk reload' })
    await until(() => d.sends.length === 1)

    d.emit({
      type: 'stream',
      accountId: 'acc_dot',
      messageId: 'dot_Sentinel_8d230286',
      text: 'Allow Computer Use to use "BotArk"?',
      done: true,
      stillBusy: true,
      requiresApproval: true,
      approvalWidgetId: 'w_cu_1'
    } as DotTurnEvent)

    await until(() => eventLog.readAll('room_appr').some((e) => e.type === 'ApprovalRequested'))
    const state = engine.getState('room_appr')!
    expect(state.phase).toBe('waiting_user')
    expect(state.pendingApproval).toMatchObject({
      id: 'dot_appr_w_cu_1',
      ownerBotId: 'dot',
      ownerName: 'Dot',
      summary: 'Allow Computer Use to use "BotArk"?',
      actionLabel: 'Approve in Dot'
    })

    // Cleanup active turn
    exec.cancelAll()
    engine.dispose()
  })
})
