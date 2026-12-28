import { describe, expect, it } from 'vitest'
import type { A2aTaskStateJson } from '@shared/a2aTypes'
import { TaskCompletionCoordinator, type CompletionMode, type CoordinatorEvent } from './completionCoordinator'
import { FakeClock } from './fakeClock'

function setup(mode: CompletionMode = 'terminal_plus_settle', extra: Partial<{ noTextAfterToolsWindowMs: number; claimHoldTimeoutMs: number }> = {}) {
  const clock = new FakeClock()
  const events: CoordinatorEvent[] = []
  const c = new TaskCompletionCoordinator({
    taskId: 't1',
    mode,
    settleWindowMs: 8_000,
    selfReportToolNames: ['submit_task_result', 'report_task_progress'],
    emit: (e) => events.push(e),
    clock,
    ...extra
  })
  c.start()
  const states = () => events.filter((e) => e.type === 'status').map((e) => (e as { state: A2aTaskStateJson }).state)
  const terminals = () => events.filter((e) => e.type === 'status' && e.final)
  const lastStatus = () => [...events].reverse().find((e) => e.type === 'status') as Extract<CoordinatorEvent, { type: 'status' }>
  return { c, clock, events, states, terminals, lastStatus }
}

const running = (name = 'browser', id = 'b1') => ({ kind: 'tools_snapshot' as const, tools: [{ id, name, status: 'running' as const }] })
const done = (name = 'browser', id = 'b1') => ({ kind: 'tools_snapshot' as const, tools: [{ id, name, status: 'completed' as const }] })

describe('TaskCompletionCoordinator: platform signals', () => {
  it('Dec 27 Hark repro: terminal signal right after a tool finishes does not complete until the answer bubble closes', () => {
    const t = setup('terminal_plus_settle', { noTextAfterToolsWindowMs: 45_000 })
    t.c.observe(running())
    t.c.observe(done())
    t.c.observe({ kind: 'stream_closed', hasTerminalSignal: true })
    t.clock.advance(10_000)
    expect(t.terminals()).toHaveLength(0)
    t.c.observe({ kind: 'bubble_closed', bubbleId: 'm2', text: 'Example Domain' })
    t.clock.advance(8_000)
    expect(t.terminals()).toHaveLength(1)
    expect(t.lastStatus()).toMatchObject({ state: 'TASK_STATE_COMPLETED', signal: { kind: 'completion_meta', channel: 'terminal_signal' } })
    const art = t.events.find((e) => e.type === 'artifact') as Extract<CoordinatorEvent, { type: 'artifact' }>
    expect(art.artifact.parts).toEqual([{ text: 'Example Domain' }])
    expect(art.lastChunk).toBe(true)
  })

  it('never completes while a tool is running, even with a terminal signal and a closed bubble', () => {
    const t = setup('terminal_signal')
    t.c.observe(running())
    t.c.observe({ kind: 'bubble_closed', bubbleId: 'm1', text: 'Opening the page' })
    t.c.observe({ kind: 'stream_closed', hasTerminalSignal: true })
    t.clock.advance(600_000)
    expect(t.terminals()).toHaveLength(0)
    expect(t.c.currentState).toBe('TASK_STATE_WORKING')
  })

  it('terminal_signal mode completes immediately when quiescent with output', () => {
    const t = setup('terminal_signal')
    t.c.observe({ kind: 'bubble_closed', bubbleId: 'm1', text: 'hi' })
    t.c.observe({ kind: 'stream_closed', hasTerminalSignal: true })
    expect(t.terminals()).toHaveLength(1)
  })

  it('platform busy blocks completion; an empty terminal while busy stays WORKING', () => {
    const t = setup('terminal_signal')
    t.c.observe({ kind: 'activity', code: 'thinking', busy: true })
    t.c.observe({ kind: 'stream_closed', hasTerminalSignal: true })
    expect(t.terminals()).toHaveLength(0)
    t.c.observe({ kind: 'activity', code: 'idle', busy: false })
    expect(t.terminals()).toHaveLength(1)
    expect(t.lastStatus().signal).toMatchObject({ kind: 'completion_meta', noOutput: true })
  })

  it('Dec 27 Dot repro: an interim bubble then platform idle completes once with that reply', () => {
    const t = setup('terminal_plus_settle')
    t.c.observe({ kind: 'activity', code: 'working', busy: true })
    t.c.observe({ kind: 'bubble_closed', bubbleId: 'd1', text: 'Dot here' })
    t.clock.advance(30_000)
    expect(t.terminals()).toHaveLength(0)
    t.c.observe({ kind: 'platform_idle' })
    t.clock.advance(8_000)
    expect(t.terminals()).toHaveLength(1)
    t.c.observe({ kind: 'platform_idle' })
    t.c.observe({ kind: 'stream_closed', hasTerminalSignal: true })
    t.clock.advance(60_000)
    expect(t.terminals()).toHaveLength(1)
  })

  it('settle window resets on structural progress (8s gate)', () => {
    const t = setup('settle_window')
    t.c.observe({ kind: 'bubble_closed', bubbleId: 'a', text: 'part 1' })
    t.clock.advance(7_000)
    t.c.observe({ kind: 'text_delta', bubbleId: 'b', text: 'part' })
    t.clock.advance(7_000)
    expect(t.terminals()).toHaveLength(0)
    t.c.observe({ kind: 'bubble_closed', bubbleId: 'b', text: 'part 2' })
    t.clock.advance(7_999)
    expect(t.terminals()).toHaveLength(0)
    t.clock.advance(1)
    expect(t.lastStatus()).toMatchObject({ state: 'TASK_STATE_COMPLETED', signal: { channel: 'settle_fallback', settledAfterMs: 8_000 } })
    const art = t.events.find((e) => e.type === 'artifact') as Extract<CoordinatorEvent, { type: 'artifact' }>
    expect(art.artifact.parts).toEqual([{ text: 'part 1' }, { text: 'part 2' }])
  })

  it('a tool starting during the settle window cancels it', () => {
    const t = setup('terminal_plus_settle')
    t.c.observe({ kind: 'bubble_closed', bubbleId: 'a', text: 'x' })
    t.c.observe({ kind: 'stream_closed', hasTerminalSignal: true })
    t.clock.advance(5_000)
    t.c.observe(running('shell', 's1'))
    t.clock.advance(60_000)
    expect(t.terminals()).toHaveLength(0)
  })

  it('platform approvals move to AUTH_REQUIRED and back to WORKING; never complete while pending', () => {
    const t = setup('terminal_signal')
    t.c.observe({ kind: 'approval_pending', approvalId: 'ap1', approvalKind: 'sentinel', title: 'Allow purchase?', options: ['approve', 'deny'] })
    expect(t.c.currentState).toBe('TASK_STATE_AUTH_REQUIRED')
    t.c.observe({ kind: 'bubble_closed', bubbleId: 'm', text: 'done' })
    t.c.observe({ kind: 'stream_closed', hasTerminalSignal: true })
    expect(t.terminals()).toHaveLength(0)
    t.c.observe({ kind: 'approval_cleared', approvalId: 'ap1' })
    expect(t.states()).toContain('TASK_STATE_WORKING')
    expect(t.terminals()).toHaveLength(1)
  })

  it('platform errors map to FAILED/REJECTED with failure_meta, once', () => {
    const t = setup()
    t.c.observe({ kind: 'platform_error', code: 'http_401', message: 'expired', retryable: false, authExpired: true })
    expect(t.lastStatus()).toMatchObject({ state: 'TASK_STATE_FAILED', final: true, signal: { kind: 'failure_meta', code: 'AUTH_EXPIRED', retryable: false } })
    t.c.observe({ kind: 'bubble_closed', bubbleId: 'x', text: 'late' })
    t.c.observe({ kind: 'platform_error', code: 'x', message: 'x', retryable: true })
    expect(t.terminals()).toHaveLength(1)
    const r = setup()
    r.c.observe({ kind: 'platform_error', code: 'policy', message: 'no', retryable: false, rejected: true })
    expect(r.lastStatus().state).toBe('TASK_STATE_REJECTED')
  })

  it('a platform input widget pauses as INPUT_REQUIRED until new activity', () => {
    const t = setup('terminal_signal')
    t.c.observe({ kind: 'input_widget', widgetId: 'w1', question: 'Which size?', options: ['S', 'M'] })
    expect(t.c.currentState).toBe('TASK_STATE_INPUT_REQUIRED')
    t.c.observe({ kind: 'stream_closed', hasTerminalSignal: true })
    expect(t.terminals()).toHaveLength(0)
    t.c.observe({ kind: 'text_delta', bubbleId: 'm', text: 'M it is' })
    expect(t.c.currentState).toBe('TASK_STATE_WORKING')
  })
})

describe('TaskCompletionCoordinator: MCP report trust gate', () => {
  it('quiescent MCP completion wins immediately and the trailing chat echo is dropped', () => {
    const t = setup()
    const ack = t.c.applyMcpResult({ outcome: 'completed', summary: 'Title is Example Domain', artifacts: [] })
    expect(ack).toEqual({ accepted: true, duplicate: false, disposition: 'completed' })
    expect(t.lastStatus()).toMatchObject({ state: 'TASK_STATE_COMPLETED', signal: { channel: 'mcp_report' } })
    t.c.observe({ kind: 'bubble_closed', bubbleId: 'echo', text: 'Done!' })
    t.c.observe({ kind: 'stream_closed', hasTerminalSignal: true })
    expect(t.terminals()).toHaveLength(1)
    expect(t.c.applyMcpResult({ outcome: 'completed', summary: 'again', artifacts: [] })).toMatchObject({ duplicate: true, accepted: false })
  })

  it('the self report tool running does not block its own completion', () => {
    const t = setup()
    t.c.observe(running('submit_task_result', 'self'))
    expect(t.c.applyMcpResult({ outcome: 'completed', summary: 'ok', artifacts: [] }).disposition).toBe('completed')
  })

  it('MCP completion while a browser runs is held, then promoted when the tool finishes', () => {
    const t = setup()
    t.c.observe(running())
    const ack = t.c.applyMcpResult({ outcome: 'completed', summary: 'early', artifacts: [{ artifactId: 'a1', parts: [{ text: 'early' }] }] })
    expect(ack.disposition).toBe('completion_claim_held')
    expect(t.c.pendingClaim).toMatchObject({ reasonHeld: 'tools_running', summary: 'early' })
    expect(t.lastStatus()).toMatchObject({ state: 'TASK_STATE_WORKING', signal: { kind: 'completion_claim_held', runningTools: ['browser'] } })
    expect(t.terminals()).toHaveLength(0)
    t.c.observe({ kind: 'bubble_closed', bubbleId: 'after', text: 'more output' })
    t.c.observe(done())
    expect(t.lastStatus()).toMatchObject({ state: 'TASK_STATE_COMPLETED', signal: { channel: 'mcp_report', postClaimPlatformActivity: true } })
  })

  it('a held claim still running after 60s is flagged, stays WORKING, and records the discrepancy', () => {
    const t = setup()
    t.c.observe(running())
    t.c.applyMcpResult({ outcome: 'completed', summary: 'early', artifacts: [] })
    t.clock.advance(59_999)
    expect(t.events.some((e) => e.type === 'status' && e.signal?.kind === 'completion_claim_flagged')).toBe(false)
    t.clock.advance(1)
    expect(t.lastStatus()).toMatchObject({ state: 'TASK_STATE_WORKING', signal: { kind: 'completion_claim_flagged', stillRunningTools: ['browser'] } })
    expect(t.terminals()).toHaveLength(0)
    expect(t.c.completionClaimDiscrepancy).toBe(true)
    t.c.observe(done())
    expect(t.lastStatus()).toMatchObject({ state: 'TASK_STATE_COMPLETED', signal: { completionClaimDiscrepancy: true } })
  })

  it('the claim hold timer pauses while an approval is pending', () => {
    const t = setup()
    t.c.observe(running())
    t.c.applyMcpResult({ outcome: 'completed', summary: 's', artifacts: [] })
    t.clock.advance(30_000)
    t.c.observe({ kind: 'approval_pending', approvalId: 'ap', approvalKind: 'grok_review', title: 'Review', options: ['ok'] })
    expect(t.c.currentState).toBe('TASK_STATE_AUTH_REQUIRED')
    t.clock.advance(300_000)
    expect(t.c.pendingClaim?.flaggedAt).toBeUndefined()
    t.c.observe({ kind: 'approval_cleared', approvalId: 'ap' })
    t.clock.advance(29_999)
    expect(t.c.pendingClaim?.flaggedAt).toBeUndefined()
    t.clock.advance(1)
    expect(t.c.pendingClaim?.flaggedAt).toBeDefined()
  })

  it('MCP completion can never clear a pending approval', () => {
    const t = setup()
    t.c.observe({ kind: 'approval_pending', approvalId: 'ap', approvalKind: 'hermes_cmd', title: 'Run rm?', options: ['yes', 'no'] })
    expect(t.c.applyMcpResult({ outcome: 'completed', summary: 'done', artifacts: [] }).disposition).toBe('completion_claim_held')
    expect(t.c.currentState).toBe('TASK_STATE_AUTH_REQUIRED')
    expect(t.terminals()).toHaveLength(0)
    t.c.observe({ kind: 'approval_cleared', approvalId: 'ap' })
    expect(t.lastStatus().state).toBe('TASK_STATE_COMPLETED')
  })

  it('a later claim supersedes the held one', () => {
    const t = setup()
    t.c.observe(running())
    t.c.applyMcpResult({ outcome: 'completed', summary: 'first', artifacts: [] })
    t.c.applyMcpResult({ outcome: 'completed', summary: 'second', artifacts: [] })
    expect(t.c.pendingClaim?.summary).toBe('second')
    t.c.observe(done())
    const art = [...t.events].reverse().find((e) => e.type === 'artifact') as Extract<CoordinatorEvent, { type: 'artifact' }>
    expect(art.artifact.parts).toEqual([{ text: 'second' }])
  })

  it('MCP failure is accepted immediately', () => {
    const t = setup()
    t.c.observe(running())
    expect(t.c.applyMcpResult({ outcome: 'failed', summary: '', artifacts: [], error: { code: 'blocked', message: 'captcha', retryable: true } }))
      .toEqual({ accepted: true, duplicate: false, disposition: 'failed' })
    expect(t.lastStatus()).toMatchObject({ state: 'TASK_STATE_FAILED', signal: { code: 'TURN_FAILED', detail: 'blocked' } })
  })

  it('MCP interrupts raise INPUT_REQUIRED / AUTH_REQUIRED and resume on resolve', () => {
    const t = setup()
    const i = t.c.applyMcpInterrupt({ kind: 'input', question: 'Which address?' })
    expect(i.state).toBe('TASK_STATE_INPUT_REQUIRED')
    t.c.resolveInterrupt(i.interruptId)
    expect(t.c.currentState).toBe('TASK_STATE_WORKING')
    const a = t.c.applyMcpInterrupt({ kind: 'auth', question: 'Sign in to AT&T', authUrl: 'https://att.com' })
    expect(a.state).toBe('TASK_STATE_AUTH_REQUIRED')
    expect(t.lastStatus().signal).toMatchObject({ kind: 'auth_request', approvalKind: 'oauth_login', opensUrl: 'https://att.com' })
  })

  it('progress after close tells the bot to stop; a fenced task rejects results', () => {
    const t = setup()
    t.c.markFenced('IDLE_TIMEOUT')
    expect(t.c.applyMcpProgress({ activity: 'still going' })).toEqual({ ok: false, shouldStop: true })
    expect(t.c.applyMcpResult({ outcome: 'completed', summary: 'x', artifacts: [] }).disposition).toBe('rejected_fenced')
    expect(t.terminals()).toHaveLength(0)
    expect(t.c.fenceCode).toBe('IDLE_TIMEOUT')
  })

  it('cancel emits exactly one CANCELED and settles the promise', async () => {
    const t = setup()
    t.c.cancel()
    t.c.cancel()
    expect(t.terminals()).toHaveLength(1)
    await expect(t.c.settled).resolves.toBe('TASK_STATE_CANCELED')
    expect(t.clock.pending).toBe(0)
  })
})
