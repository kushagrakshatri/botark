import { describe, expect, it } from 'vitest'
import type { GrokMainEvent, GrokRpcRequest, GrokRpcResponse } from '@shared/ipc'
import type { TeamAdapterCallbackEvent, TeamExecuteTurnCommand, TeamMemberInfo } from '@shared/teamEngine'
import { MockConductor } from '../../team/conductor'
import { TeamEngine } from '../../team/engine'
import { MemoryEventLog } from '../../team/eventLog'
import { createDesktopTransport } from '../../team/teamIpc'
import { MainGrokTeamExecutor, type GrokTurnDriver } from './grokExecutor'

const GROK: TeamMemberInfo = { botId: 'grok', accountId: 'acc_grok', platform: 'grok', name: 'Grok', agentId: 'agent', sessionId: 'session' }
const cmd = (over: Partial<TeamExecuteTurnCommand> = {}): TeamExecuteTurnCommand => ({
  roomId: 'room', taskId: 'task', epoch: 1, wave: 1, attemptId: 'att', member: GROK, prompt: 'hello', ...over
})
const ok = (data: unknown): GrokRpcResponse => ({ ok: true, data })
function manualDriver(opts: { busy?: boolean; tools?: boolean; sendFailure?: GrokRpcResponse } = {}) {
  const requests: Array<GrokRpcRequest & { watermarkOnly?: boolean }> = []
  let emit!: (ev: GrokMainEvent) => void
  let resolve!: (res: GrokRpcResponse) => void
  let watchSignal: AbortSignal | undefined
  const driver: GrokTurnDriver = {
    hasWorkspaceTools: async () => Boolean(opts.tools),
    isMemberBusy: () => Boolean(opts.busy),
    async rpc(req, signal, onEvent) {
      requests.push(req)
      switch (req.op) {
        case 'listAgents': return ok({ agents: [{ agentId: 'agent' }] })
        case 'listTranscriptEntries': return ok({ currentUpdatedSeq: '123' })
        case 'sendUserMessage': return opts.sendFailure ?? ok({})
        case 'watchUntilReply':
          watchSignal = signal
          emit = onEvent!
          return new Promise<GrokRpcResponse>((r) => {
            resolve = r
            signal?.addEventListener('abort', () => r({ ok: false, status: 0, message: 'aborted' }), { once: true })
          })
        case 'call': return ok({})
        default: throw new Error('unexpected RPC')
      }
    }
  }
  return { driver, requests, emit: (ev: GrokMainEvent) => emit(ev), resolve: (res: GrokRpcResponse) => resolve(res), watchSignal: () => watchSignal }
}

async function until(pred: () => boolean): Promise<void> {
  const deadline = Date.now() + 2000
  while (!pred() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5))
  expect(pred()).toBe(true)
}
function stream(text: string, over: Partial<Extract<GrokMainEvent, { type: 'stream' }>> = {}): GrokMainEvent {
  return { type: 'stream', accountId: 'acc_grok', agentId: 'agent', sessionId: 'session', conversationId: 'team-turn-att', messageId: 'm1', done: true, text, ...over }
}
function setup(opts?: Parameters<typeof manualDriver>[0]) {
  const d = manualDriver(opts)
  const events: TeamAdapterCallbackEvent[] = []
  const exec = new MainGrokTeamExecutor(d.driver, { adapterEvent: (e) => events.push(e) })
  return { d, events, exec }
}
const terminal = (events: TeamAdapterCallbackEvent[]) => events.filter((e) => e.type === 'completed' || e.type === 'failed')
const watched = () => ({ terminalIdle: true, messages: [{ messageId: 'm1', text: 'first' }, { messageId: 'm2', text: 'second' }] })

describe('MainGrokTeamExecutor', () => {
  it('captures exact send anchor and waits for authoritative completion even when bubble arrives before any activity', async () => {
    const { d, events, exec } = setup()
    expect(exec.dispatch(cmd())).toEqual({ accepted: true })
    await until(() => d.requests.some((r) => r.op === 'watchUntilReply'))
    const sent = d.requests.find((r) => r.op === 'sendUserMessage')
    expect(sent).toMatchObject({ text: 'hello', sessionId: 'session', agentId: 'agent' })
    expect(d.requests.find((r) => r.op === 'watchUntilReply')).toMatchObject({
      afterUpdatedSeq: '123',
      afterMessageId: sent?.op === 'sendUserMessage' ? sent.messageId : undefined,
      conversationId: 'team-turn-att'
    })
    d.emit(stream('The investigation is underway.'))
    expect(events.find((e) => e.type === 'interim')).toMatchObject({ text: 'The investigation is underway.', messageId: 'grok_m1' })
    expect(terminal(events)).toHaveLength(0)
    expect(exec.isBusy(GROK)).toBe(true)
    d.resolve(ok(watched()))
    await until(() => terminal(events).length === 1)
    // m1 was posted as its own interim: it is upgraded in place, and the completion carries only m2.
    expect(events.filter((e) => e.type === 'interim').at(-1)).toMatchObject({ text: 'first', messageId: 'grok_m1' })
    expect(terminal(events)).toEqual([expect.objectContaining({ type: 'completed', text: 'second', messageId: 'grok_m2' })])
    expect(exec.activeCount).toBe(0)
  })

  it('does not allow any unrelated stream/activity event to enter this attempt', async () => {
    const { d, events, exec } = setup()
    exec.dispatch(cmd())
    await until(() => d.requests.some((r) => r.op === 'watchUntilReply'))
    const count = events.length
    d.emit(stream('wrong account', { accountId: 'other' }))
    d.emit(stream('wrong session', { sessionId: 'other' }))
    d.emit(stream('wrong conversation', { conversationId: 'team-turn-other' }))
    d.emit(stream('wrong agent', { agentId: 'other' }))
    d.emit({ type: 'activity', accountId: 'acc_grok', agentId: 'agent', sessionId: 'other', busy: true, activityCode: 'thinking' })
    expect(events).toHaveLength(count)
    d.resolve(ok(watched()))
    await until(() => terminal(events).length === 1)
  })

  it('rejects a result containing replies but no terminal idle; never polls transcript fallback', async () => {
    const { d, events, exec } = setup()
    exec.dispatch(cmd())
    await until(() => d.requests.some((r) => r.op === 'watchUntilReply'))
    d.emit(stream('Ack'))
    d.resolve(ok({ messages: [{ messageId: 'm1', text: 'Ack' }] }))
    await until(() => terminal(events).length === 1)
    expect(terminal(events)[0]).toMatchObject({ type: 'failed', error: expect.stringContaining('authoritative idle') })
    expect(d.requests.filter((r) => r.op === 'listTranscriptEntries')).toHaveLength(1)
  })

  it('fails on explicit provider timeout even when partial text was received', async () => {
    const { d, events, exec } = setup()
    exec.dispatch(cmd())
    await until(() => d.requests.some((r) => r.op === 'watchUntilReply'))
    d.emit(stream('Acknowledged'))
    d.resolve(ok({ messages: [{ messageId: 'm1', text: 'Acknowledged' }], turnFailed: { code: 'TEAM_IDLE_NOT_OBSERVED', summary: 'idle missing' } }))
    await until(() => terminal(events).length === 1)
    expect(terminal(events)[0]).toMatchObject({ type: 'failed', error: 'idle missing' })
  })

  it('fails closed on running tools despite idle marker', async () => {
    const { d, events, exec } = setup()
    exec.dispatch(cmd())
    await until(() => d.requests.some((r) => r.op === 'watchUntilReply'))
    d.resolve(ok({ terminalIdle: true, messages: [{ messageId: 'm1', text: 'x', tools: [{ status: 'running' }] }] }))
    await until(() => terminal(events).length === 1)
    expect(terminal(events)[0]).toMatchObject({ type: 'failed', error: expect.stringContaining('unfinished tools') })
  })

  it('empty idle is an immediate no-output failure, not a false completion', async () => {
    const { d, events, exec } = setup()
    exec.dispatch(cmd())
    await until(() => d.requests.some((r) => r.op === 'watchUntilReply'))
    d.resolve(ok({ terminalIdle: true, messages: [] }))
    await until(() => terminal(events).length === 1)
    expect(terminal(events)[0]).toMatchObject({ type: 'failed', reason: 'no_output' })
  })

  it('cancel only interrupts the dispatched agent/session and fences subsequent events', async () => {
    const { d, events, exec } = setup()
    exec.dispatch(cmd())
    await until(() => d.requests.some((r) => r.op === 'watchUntilReply'))
    expect(exec.cancel({ attemptId: 'other' })).toBe(false)
    expect(exec.cancel({ attemptId: 'att' })).toBe(true)
    expect(d.watchSignal()?.aborted).toBe(true)
    await until(() => d.requests.some((r) => r.op === 'call'))
    expect(d.requests.find((r) => r.op === 'call')).toMatchObject({
      method: 'InterruptGrokBotAgentRun', params: { agent_id: 'agent', session_id: 'session' }
    })
    d.emit(stream('late'))
    d.resolve(ok(watched()))
    await until(() => exec.activeCount === 0)
    expect(terminal(events)).toHaveLength(0)
  })

  it('deduplicates the same attempt and rejects a second turn on the same account', async () => {
    const { d, exec } = setup()
    expect(exec.dispatch(cmd()).accepted).toBe(true)
    expect(exec.dispatch(cmd()).accepted).toBe(true)
    expect(exec.dispatch(cmd({ attemptId: 'other' })).accepted).toBe(false)
    await until(() => d.requests.some((r) => r.op === 'watchUntilReply'))
    expect(d.requests.filter((r) => r.op === 'sendUserMessage')).toHaveLength(1)
    exec.cancelAll()
    await until(() => exec.activeCount === 0)
  })

  it('falls back to the first agent only when member has no assigned agent; keeps workspace tools on approval-enabled route', async () => {
    const { d, events, exec } = setup()
    expect(await exec.canRun(cmd())).toBe(true)
    expect(await setup({ tools: true }).exec.canRun(cmd())).toBe(false)
    expect(setup({ busy: true }).exec.dispatch(cmd()).accepted).toBe(false)
    exec.dispatch(cmd({ member: { ...GROK, agentId: undefined } }))
    await until(() => d.requests.some((r) => r.op === 'watchUntilReply'))
    expect(d.requests[0]).toMatchObject({ op: 'listAgents' })
    expect(d.requests.find((r) => r.op === 'sendUserMessage')).toMatchObject({ agentId: 'agent' })
    d.resolve(ok(watched()))
    await until(() => terminal(events).length === 1)
  })

  it('does not watch a refused send', async () => {
    const { d, events, exec } = setup({ sendFailure: { ok: false, status: 422, message: 'refused' } })
    exec.dispatch(cmd())
    await until(() => terminal(events).length === 1)
    expect(terminal(events)[0]).toMatchObject({ type: 'failed', error: 'refused' })
    expect(d.requests.some((r) => r.op === 'watchUntilReply')).toBe(false)
  })
})

describe('Grok no-progress cap (matrix item 3, live round 24)', () => {
  const capped = () => {
    const d = manualDriver()
    const events: TeamAdapterCallbackEvent[] = []
    const exec = new MainGrokTeamExecutor(d.driver, { adapterEvent: (e) => events.push(e) }, { noProgressMs: 120 })
    return { d, events, exec }
  }

  it('fails and frees the account when Grok shows nothing for the cap, without interrupting the agent', async () => {
    const { d, events, exec } = capped()
    exec.dispatch(cmd())
    await until(() => d.requests.some((r) => r.op === 'watchUntilReply'))
    expect(exec.isBusy(GROK)).toBe(true)
    await until(() => terminal(events).length === 1)
    expect(terminal(events)[0]).toMatchObject({ type: 'failed', error: expect.stringContaining('No progress from Grok') })
    expect(d.watchSignal()?.aborted).toBe(true)
    await until(() => exec.activeCount === 0)
    expect(exec.isBusy(GROK)).toBe(false)
    expect(d.requests.some((r) => r.op === 'call')).toBe(false)
    // A late reply after the cap never produces a second terminal event.
    d.emit(stream('late'))
    expect(terminal(events)).toHaveLength(1)
  })

  it('keeps a turn alive while Grok keeps showing progress', async () => {
    const { d, events, exec } = capped()
    exec.dispatch(cmd())
    await until(() => d.requests.some((r) => r.op === 'watchUntilReply'))
    for (let i = 0; i < 8; i++) {
      await new Promise((r) => setTimeout(r, 40))
      d.emit({ type: 'activity', accountId: 'acc_grok', agentId: 'agent', sessionId: 'session', busy: true, activityCode: 'thinking' })
    }
    expect(terminal(events)).toHaveLength(0)
    expect(exec.isBusy(GROK)).toBe(true)
    d.resolve(ok(watched()))
    await until(() => terminal(events).length === 1)
    expect(terminal(events)[0]).toMatchObject({ type: 'completed' })
  })
})

describe('Grok main-process executor wired into TeamEngine', () => {
  it('survives renderer unavailable immediately after interim; settles exactly once and automatically finishes', async () => {
    const eventLog = new MemoryEventLog()
    const d = manualDriver()
    let engine!: TeamEngine
    const exec = new MainGrokTeamExecutor(d.driver, { adapterEvent: (ev) => void engine.handleAdapterEvent(ev) })
    let rendererSends = 0
    const transport = createDesktopTransport({
      isMounted: () => false,
      send: () => { rendererSends++; return false },
      isMemberBusy: () => false,
      mainExecutors: { grok: exec }
    })
    const conductor = new MockConductor([
      { action: 'dispatch', to: ['grok'], asks: { grok: 'hello' }, flag: 'Go' },
      { action: 'finish', to: [], asks: {}, flag: 'Done' }
    ])
    engine = new TeamEngine({ eventLog, conductor, transport, config: { reapIntervalMs: 0 } })
    try {
      await engine.syncRoster('room', [GROK])
      await engine.handleIntent({ type: 'user_message', roomId: 'room', text: 'hello' })
      await until(() => d.requests.some((r) => r.op === 'watchUntilReply'))
      const req = d.requests.find((r) => r.op === 'watchUntilReply')
      d.emit(stream('The investigation is underway.', { conversationId: req?.op === 'watchUntilReply' ? req.conversationId : undefined }))
      await until(() => eventLog.readAll('room').some((e) => e.type === 'PeerInterim'))
      await engine.handleRendererUnavailable()
      expect(engine.getState('room')!.items[0]?.status).toBe('running')
      d.resolve(ok(watched()))
      await until(() => eventLog.readAll('room').some((e) => e.type === 'TaskFinished'))
      const events = eventLog.readAll('room')
      expect(events.filter((e) => e.type === 'PeerCompleted')).toHaveLength(1)
      expect(events.filter((e) => e.type === 'WaveDispatched')).toHaveLength(1)
      expect(events.some((e) => e.type === 'PeerTimedOut')).toBe(false)
      expect(rendererSends).toBe(0)
    } finally {
      exec.cancelAll()
      engine.dispose()
    }
  })
})

describe('Grok shows each bubble once (matrix live round 34)', () => {
  // r34: two closed bubbles streamed as interims ("Checking ..." then the bullets). The
  // completion took the last bubble's id but joined BOTH texts, so the first showed twice.
  const r34 = {
    first: { messageId: 'grok_659s2844', text: 'Checking current Even Realities R1 ring pricing now.' },
    second: { messageId: 'grok_659s2845', text: '- **Standard retail:** **`$249`** direct\n- **Sale:** none found' }
  }

  it('completion carries only bubbles not already posted as their own interim (plus the last one)', async () => {
    const { d, events, exec } = setup()
    exec.dispatch(cmd())
    await until(() => d.requests.some((r) => r.op === 'watchUntilReply'))
    d.emit(stream(r34.first.text, { messageId: r34.first.messageId }))
    d.emit(stream(r34.second.text, { messageId: r34.second.messageId }))
    expect(events.filter((e) => e.type === 'interim').map((e) => e.messageId)).toEqual([r34.first.messageId, r34.second.messageId])
    d.resolve(ok({ terminalIdle: true, messages: [r34.first, r34.second] }))
    await until(() => terminal(events).length === 1)
    expect(terminal(events)[0]).toMatchObject({ type: 'completed', messageId: r34.second.messageId, text: r34.second.text })
    // Every bubble text appears exactly once across what the room shows (interims upgraded by id).
    const shown = new Map<string, string>()
    for (const e of events) if ((e.type === 'interim' || e.type === 'completed') && e.messageId) shown.set(e.messageId, e.text ?? '')
    const joined = [...shown.values()].join('\n')
    expect(joined.split(r34.first.text)).toHaveLength(2)
    expect(joined.split(r34.second.text)).toHaveLength(2)
  })

  it('a bubble never posted as an interim still reaches the room in the completion', async () => {
    const { d, events, exec } = setup()
    exec.dispatch(cmd())
    await until(() => d.requests.some((r) => r.op === 'watchUntilReply'))
    d.emit(stream(r34.first.text, { messageId: r34.first.messageId }))
    d.resolve(ok({ terminalIdle: true, messages: [r34.first, { messageId: 'grok_mid', text: 'middle' }, r34.second] }))
    await until(() => terminal(events).length === 1)
    expect(terminal(events)[0]).toMatchObject({ type: 'completed', messageId: r34.second.messageId, text: `middle\n\n${r34.second.text}` })
  })

  it('a posted bubble whose final text changed is upgraded in place, not repeated in the completion', async () => {
    const { d, events, exec } = setup()
    exec.dispatch(cmd())
    await until(() => d.requests.some((r) => r.op === 'watchUntilReply'))
    d.emit(stream('Checking', { messageId: r34.first.messageId }))
    d.resolve(ok({ terminalIdle: true, messages: [r34.first, r34.second] }))
    await until(() => terminal(events).length === 1)
    const interims = events.filter((e) => e.type === 'interim' && e.messageId === r34.first.messageId)
    expect(interims.at(-1)).toMatchObject({ text: r34.first.text })
    expect(terminal(events)[0]).toMatchObject({ text: r34.second.text })
  })
})
