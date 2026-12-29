import { describe, expect, it } from 'vitest'
import type { TeamAdapterCallbackEvent, TeamExecuteTurnCommand } from '@shared/teamEngine'
import { MainHarkTeamExecutor, type HarkTurnDriver, type HarkTurnUpdate, type HarkWatchResult, type TeamTaskStatusReport } from './harkExecutor'

type Script = Array<{ updates: HarkTurnUpdate[]; result: HarkWatchResult } | 'hang'>

function fakeDriver(script: Script, calls: string[] = []): HarkTurnDriver {
  let i = 0
  return {
    async createConversation(accountId, title) {
      calls.push(`create:${accountId}:${title}`)
      return 'conv_new'
    },
    async workspacePortalSuffix() {
      return ''
    },
    async send(_a, conversationId, text) {
      calls.push(`send:${conversationId}:${text}`)
      return { responseMessageId: 'r1' }
    },
    async watch(_a, _c, opts) {
      const step = script[i++] ?? 'hang'
      if (step === 'hang') {
        await new Promise<void>((resolve) => opts.signal.addEventListener('abort', () => resolve(), { once: true }))
        return { outcome: 'cancelled' }
      }
      for (const u of step.updates) opts.onUpdate(u)
      return step.result
    }
  }
}

function cmd(over: Partial<TeamExecuteTurnCommand['member']> = {}): TeamExecuteTurnCommand {
  return {
    roomId: 'room_1',
    roomTitle: 'Smoke',
    taskId: 'task_1',
    epoch: 1,
    wave: 1,
    attemptId: 'att_1',
    member: { botId: 'bot_hark', accountId: 'acc_1', platform: 'hark', name: 'Hark', ...over },
    prompt: 'open example.com and tell me the title'
  }
}

function harness(script: Script) {
  const events: TeamAdapterCallbackEvent[] = []
  const statuses: TeamTaskStatusReport[] = []
  const calls: string[] = []
  const exec = new MainHarkTeamExecutor(fakeDriver(script, calls), {
    adapterEvent: (e) => events.push(e),
    taskStatus: (s) => statuses.push(s)
  }, { rewatchDelayMs: 5, heartbeatIntervalMs: 60_000 })
  const until = async (pred: () => boolean, ms = 2_000) => {
    const end = Date.now() + ms
    while (!pred() && Date.now() < end) await new Promise((r) => setTimeout(r, 5))
  }
  return { exec, events, statuses, calls, until }
}

const tool = (status: 'running' | 'completed') => [{ id: 't1', name: 'browser', status }]

describe('MainHarkTeamExecutor', () => {
  it('Dec 27 repro: completes once, with the answer that came after the browser tool', async () => {
    const h = harness([
      {
        updates: [
          { messageId: 'hark_m1', text: '', done: false, tools: tool('running'), activity: 'Running browser…' },
          { messageId: 'hark_m1', text: '', done: false, tools: tool('completed') },
          { messageId: 'hark_m2', text: 'Example Domain', done: false },
          { messageId: 'hark_m2', text: 'Example Domain', done: true }
        ],
        result: { outcome: 'completed' }
      }
    ])
    expect(h.exec.dispatch(cmd({ sessionId: 'conv_1' }))).toEqual({ accepted: true })
    await h.until(() => h.events.some((e) => e.type === 'completed'))
    const completed = h.events.filter((e) => e.type === 'completed')
    expect(completed).toHaveLength(1)
    expect(completed[0]).toMatchObject({ text: 'Example Domain', messageId: 'hark_m2', sessionId: 'conv_1', lifecycle: 'completed' })
    expect(h.events.some((e) => e.type === 'heartbeat' && e.activityLabel === 'Running browser…')).toBe(true)
    expect(h.statuses.map((s) => s.state)).toEqual(['TASK_STATE_WORKING', 'TASK_STATE_COMPLETED'])
    expect(h.statuses.at(-1)).toMatchObject({ final: true, channel: 'terminal_signal' })
    await h.until(() => h.exec.activeCount === 0)
    expect(h.exec.isBusy(cmd().member)).toBe(false)
  })

  it('a "done" while the browser still runs does not complete; the next watch finishes it', async () => {
    const h = harness([
      { updates: [{ messageId: 'hark_m1', text: 'Opening…', done: true, tools: tool('running') }], result: { outcome: 'timed-out' } },
      {
        updates: [{ messageId: 'hark_m1', text: 'Title: Example Domain', done: true, tools: tool('completed') }],
        result: { outcome: 'completed' }
      }
    ])
    h.exec.dispatch(cmd({ sessionId: 'conv_1' }))
    await h.until(() => h.events.some((e) => e.type === 'completed'))
    const completed = h.events.filter((e) => e.type === 'completed')
    expect(completed).toHaveLength(1)
    expect(completed[0]).toMatchObject({ text: 'Title: Example Domain' })
  })

  it('creates a per-room Hark conversation when the member has none and reports it as the session', async () => {
    const h = harness([{ updates: [{ messageId: 'hark_m1', text: 'hi', done: true }], result: { outcome: 'completed' } }])
    h.exec.dispatch(cmd())
    await h.until(() => h.events.some((e) => e.type === 'completed'))
    expect(h.calls[0]).toBe('create:acc_1:Smoke')
    expect(h.calls[1]).toMatch(/^send:conv_new:/)
    expect(h.events.find((e) => e.type === 'completed')).toMatchObject({ sessionId: 'conv_new' })
  })

  it('is busy while a turn runs and refuses a second turn on the same account', async () => {
    const h = harness(['hang'])
    h.exec.dispatch(cmd({ sessionId: 'c' }))
    expect(h.exec.isBusy(cmd().member)).toBe(true)
    expect(h.exec.dispatch({ ...cmd({ sessionId: 'c' }), attemptId: 'att_2' })).toMatchObject({ accepted: false })
    expect(h.exec.cancel({ attemptId: 'att_1' })).toBe(true)
    await h.until(() => h.exec.activeCount === 0)
    expect(h.exec.isBusy(cmd().member)).toBe(false)
    expect(h.events.filter((e) => e.type === 'completed' || e.type === 'failed')).toHaveLength(0)
    expect(h.statuses.at(-1)).toMatchObject({ state: 'TASK_STATE_CANCELED', final: true })
  })

  it('a failed Hark job reports one failed event', async () => {
    const h = harness([{ updates: [], result: { outcome: 'failed', error: 'job failed' } }])
    h.exec.dispatch(cmd({ sessionId: 'c' }))
    await h.until(() => h.exec.activeCount === 0)
    const failed = h.events.filter((e) => e.type === 'failed')
    expect(failed).toHaveLength(1)
    expect(failed[0]).toMatchObject({ reason: 'error', error: 'hark_failed' })
    expect(h.events.some((e) => e.type === 'completed')).toBe(false)
  })

  it('uses the final reply from the watch result when no done update arrived', async () => {
    const h = harness([
      {
        updates: [{ messageId: 'hark_m1', text: 'draft', done: false }],
        result: { outcome: 'completed', final: { messageId: 'hark_m1', text: 'final answer', done: true } }
      }
    ])
    h.exec.dispatch(cmd({ sessionId: 'c' }))
    await h.until(() => h.events.some((e) => e.type === 'completed'))
    expect(h.events.find((e) => e.type === 'completed')).toMatchObject({ text: 'final answer' })
  })

  it('publishes finalized send_bubble live as interim without duplicating it on completion, and skips token-by-token streaming interims', async () => {
    const h = harness([
      {
        updates: [
          { messageId: 'hark_b1', text: 'Checking both PRs now.', done: false, streaming: false },
          { messageId: 'hark_b2', text: 'PR #7 ', done: false, streaming: true },
          { messageId: 'hark_b2', text: 'PR #7 is ready.', done: false, streaming: true },
          { messageId: 'hark_b2', text: 'PR #7 is ready.', done: true, streaming: false }
        ],
        result: { outcome: 'completed' }
      }
    ])
    h.exec.dispatch(cmd({ sessionId: 'conv_1' }))
    await h.until(() => h.events.some((e) => e.type === 'completed'))
    const interims = h.events.filter((e) => e.type === 'interim')
    expect(interims).toEqual([
      expect.objectContaining({ messageId: 'hark_b1', text: 'Checking both PRs now.', lifecycle: 'interim' })
    ])
    const completed = h.events.filter((e) => e.type === 'completed')
    expect(completed).toHaveLength(1)
    expect(completed[0]).toMatchObject({
      messageId: 'hark_b2',
      text: 'PR #7 is ready.',
      lifecycle: 'completed'
    })
  })

  it('single-bubble send_bubble followed by empty continuation emits live interim and completes with that bubble text and id', async () => {
    const h = harness([
      {
        updates: [
          { messageId: 'hark_b1', text: 'On it — all checks passed.', done: false, streaming: false },
          { messageId: 'hark_cont', text: '', done: false, streaming: true }
        ],
        result: { outcome: 'timed-out' }
      },
      {
        updates: [
          { messageId: 'hark_b1', text: 'On it — all checks passed.', done: true, streaming: false }
        ],
        result: { outcome: 'completed' }
      }
    ])
    h.exec.dispatch(cmd({ sessionId: 'conv_1' }))
    await h.until(() => h.events.some((e) => e.type === 'completed'))
    const interims = h.events.filter((e) => e.type === 'interim')
    expect(interims).toEqual([
      expect.objectContaining({ messageId: 'hark_b1', text: 'On it — all checks passed.', lifecycle: 'interim' })
    ])
    const completed = h.events.filter((e) => e.type === 'completed')
    expect(completed).toHaveLength(1)
    expect(completed[0]).toMatchObject({
      messageId: 'hark_b1',
      text: 'On it — all checks passed.',
      lifecycle: 'completed'
    })
  })
})

describe('MainHarkTeamExecutor: no sign from Hark (Dec 28 repro)', () => {
  function quietHarness(driver: HarkTurnDriver) {
    const events: TeamAdapterCallbackEvent[] = []
    const statuses: TeamTaskStatusReport[] = []
    const exec = new MainHarkTeamExecutor(driver, {
      adapterEvent: (e) => events.push(e),
      taskStatus: (s) => statuses.push(s)
    }, { rewatchDelayMs: 5, heartbeatIntervalMs: 10, noSignAfterMs: 80 })
    return { exec, events, statuses }
  }
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

  it('a turn whose reply never shows up stops heartbeating, fails, and frees the account', async () => {
    // Dec 27 23:56 PT: Hark answered in its own conversation, but the watched reply never
    // appeared. A 20s timer kept heartbeating the dead turn for 57 minutes and Hark stayed busy.
    const h = quietHarness(fakeDriver(['hang']))
    h.exec.dispatch(cmd({ sessionId: 'conv_1' }))
    await wait(400)
    const failed = h.events.filter((e) => e.type === 'failed')
    expect(failed).toHaveLength(1)
    expect(failed[0]).toMatchObject({ attemptId: 'att_1' })
    expect(String((failed[0] as { error?: string }).error)).toMatch(/No reply from Hark/)
    const beatsAfterFail = h.events.slice(h.events.indexOf(failed[0]!)).filter((e) => e.type === 'heartbeat')
    expect(beatsAfterFail).toHaveLength(0)
    expect(h.events.filter((e) => e.type === 'heartbeat').length).toBeLessThan(10)
    expect(h.exec.activeCount).toBe(0)
    expect(h.exec.isBusy(cmd().member)).toBe(false)
  })

  it('a long tool turn that keeps showing signs is not failed', async () => {
    const driver: HarkTurnDriver = {
      async createConversation() { return 'conv_1' },
      async workspacePortalSuffix() { return '' },
      async send() { return { responseMessageId: 'r1' } },
      async watch(_a, _c, opts) {
        for (let i = 0; i < 10; i++) {
          opts.onUpdate({ messageId: 'hark_m1', text: '', done: false, tools: [{ id: 't1', name: 'browser', status: 'running' }] })
          await wait(30)
        }
        opts.onUpdate({ messageId: 'hark_m1', text: 'Done reading', done: true, tools: [{ id: 't1', name: 'browser', status: 'completed' }] })
        return { outcome: 'completed' }
      }
    }
    const h = quietHarness(driver)
    h.exec.dispatch(cmd({ sessionId: 'conv_1' }))
    await wait(600)
    expect(h.events.filter((e) => e.type === 'failed')).toHaveLength(0)
    expect(h.events.filter((e) => e.type === 'completed')).toHaveLength(1)
  })
})
