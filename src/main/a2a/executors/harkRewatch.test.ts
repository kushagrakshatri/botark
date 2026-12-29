import { afterEach, describe, expect, it, vi } from 'vitest'
import type { TeamAdapterCallbackEvent, TeamExecuteTurnCommand } from '@shared/teamEngine'
import { MainHarkTeamExecutor } from './harkExecutor'
import { realHarkTurnDriver } from './harkDriver'

const { sessionFetch } = vi.hoisted(() => ({ sessionFetch: vi.fn<typeof fetch>() }))
vi.mock('electron', () => ({
  session: { fromPartition: () => ({ fetch: sessionFetch }) },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: vi.fn(), on: vi.fn(), removeHandler: vi.fn() },
  app: { getPath: () => '/tmp', isPackaged: false },
  dialog: {}
}))
vi.mock('../../webContentsViewManager', () => ({ partitionForAccount: (id: string) => id }))
vi.mock('../../muse/accountProxy', () => ({ applyProxyToPartition: vi.fn() }))
vi.mock('../../mcp/workspacePortal', () => ({ openWorkspacePortalFromMain: async () => undefined }))
vi.mock('node:timers/promises', () => ({
  setTimeout: (ms: number, value?: unknown, opts?: { signal?: AbortSignal }) =>
    new Promise((resolve, reject) => {
      if (opts?.signal?.aborted) return reject(opts.signal.reason)
      const onAbort = () => { clearTimeout(timer); reject(opts?.signal?.reason) }
      const timer = setTimeout(() => { opts?.signal?.removeEventListener('abort', onAbort); resolve(value) }, ms)
      opts?.signal?.addEventListener('abort', onAbort, { once: true })
    })
}))

afterEach(() => sessionFetch.mockReset())

const snapshot = (messages: Array<Record<string, unknown>>) => JSON.stringify({ type: 'snapshot', data: { messages } })
const patches = (data: Array<Record<string, unknown>>) => JSON.stringify({ type: 'patches', data })
const encode = (frame: string) => new TextEncoder().encode(`data: ${frame}\n\n`)

/** Each driver.watch opens one SSE stream; `script(i)` gives watch i its frames (and later ones by time). */
function serveWatches(script: (i: number) => { frames: string[]; later?: Array<[number, string]> }) {
  let calls = 0
  sessionFetch.mockImplementation(async () => {
    const { frames, later = [] } = script(calls++)
    let ctl!: ReadableStreamDefaultController<Uint8Array>
    const timers: Array<ReturnType<typeof setTimeout>> = []
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        ctl = c
        for (const f of frames) c.enqueue(encode(f))
        for (const [ms, f] of later) timers.push(setTimeout(() => { try { ctl.enqueue(encode(f)) } catch { /* closed */ } }, ms))
      },
      cancel() { for (const t of timers) clearTimeout(t) }
    })
    return new Response(body, { headers: { 'content-type': 'text/event-stream' } })
  })
  return { get calls() { return calls } }
}

function runTurn(accountId: string, responseMessageId: string) {
  const events: TeamAdapterCallbackEvent[] = []
  const exec = new MainHarkTeamExecutor(
    { ...realHarkTurnDriver, async send() { return { responseMessageId } } },
    { adapterEvent: (e) => events.push(e), taskStatus: () => undefined },
    { watchTimeoutMs: 300, noSignAfterMs: 700, heartbeatIntervalMs: 50, rewatchDelayMs: 5 }
  )
  const cmd: TeamExecuteTurnCommand = {
    roomId: 'room_my826s5c7xn90ya', roomTitle: 'Team', taskId: 'task_1', epoch: 1, wave: 1, attemptId: 'att_rewatch',
    member: { botId: 'bot_hark', accountId, platform: 'hark', name: 'Hark', sessionId: 'a3557d39-6c1c-4bbd-950d-86f935a55c52' },
    prompt: 'review the PRs'
  }
  expect(exec.dispatch(cmd)).toEqual({ accepted: true })
  const done = async (ms = 5_000): Promise<void> => {
    const end = Date.now() + ms
    while (!events.some((e) => e.type === 'completed' || e.type === 'failed') && Date.now() < end) {
      await new Promise((r) => setTimeout(r, 10))
    }
  }
  return { events, done, exec }
}

// Shapes from hark-watch-trace.jsonl, Dec 28 (room_my826s5c7xn90ya). Hark answers with a send_bubble
// and starts a continuation job (answersPerson) for the same user message. The first watch switches
// its target to the continuation. Fresh snapshots drop jobStatus from settled messages, so the
// original response id reads as an empty, settled message on every later watch.
const OLD = [
  { id: '89b24351', role: 'assistant', content: 'x'.repeat(247), isStreaming: false, source: 'send_bubble', triggeredByMessageId: 'e3cca44f' },
  { id: '0cf67eb9', role: 'assistant', content: '', isStreaming: false, jobStatus: 'completed', answersPerson: true, source: 'child_agent' }
]

describe('Hark re-watch after a watch timeout follows the continuation (Dec 28 traces)', () => {
  // att_my85ahau803jp758 (19:27 PT): bubble 0ffb3b80, continuation 3a9c3729 still running when the 90 s
  // watch timed out; it completed during the re-watch (19:28:54) with no new bubble.
  const USER = { id: '19fe8912', role: 'user', content: 'review the PRs', source: 'web' }
  const R = 'b12bada3-ecd9-4966-a90f-e00a4c7397e4'
  const BUBBLE = '0ffb3b80-9f75-412e-b618-bd45cd78f1f8'
  const CONT = '3a9c3729-7e88-46fe-84e8-c3bc4dd69a1b'
  const bubbleText = 'PR #12 and #14 are ready; #13 needs a rebase. ' + 'y'.repeat(192)
  const bubble = { id: BUBBLE, role: 'assistant', content: bubbleText, isStreaming: false, source: 'send_bubble', triggeredByMessageId: '19fe8912' }
  const firstWatch = {
    frames: [
      snapshot([...OLD, USER, { id: R, role: 'assistant', content: '', isStreaming: true, jobStatus: 'running', answersPerson: true, source: 'web', triggeredByMessageId: '19fe8912' }])
    ],
    later: [
      [30, patches([{ op: 'message_add', id: BUBBLE, value: bubble }])],
      [60, patches([
        { op: 'message_add', id: CONT, value: { id: CONT, role: 'assistant', content: '', isStreaming: true, jobStatus: 'running', answersPerson: true, source: 'web', triggeredByMessageId: '19fe8912' } },
        { op: 'message_update', id: R, fields: { isStreaming: false, jobStatus: 'completed' } }
      ])]
    ] as Array<[number, string]>
  }
  const settledR = { id: R, role: 'assistant', content: '', isStreaming: false, answersPerson: true, source: 'web', triggeredByMessageId: '19fe8912' }
  const runningCont = { id: CONT, role: 'assistant', content: '', isStreaming: true, jobStatus: 'running', answersPerson: true, source: 'web', triggeredByMessageId: '19fe8912' }
  const settledCont = { id: CONT, role: 'assistant', content: '', isStreaming: false, answersPerson: true, source: 'web', triggeredByMessageId: '19fe8912' }

  it('continuation completes during the re-watch: completes with the bubble already sent, never "No reply"', async () => {
    serveWatches((i) => i === 0 ? firstWatch
      : i === 1 ? { frames: [snapshot([...OLD, USER, settledR, bubble, runningCont])], later: [[120, patches([{ op: 'message_update', id: CONT, fields: { isStreaming: false, jobStatus: 'completed' } }])]] }
      : { frames: [snapshot([...OLD, USER, settledR, bubble, settledCont])] })
    const t = runTurn('acc_rewatch_a', R)
    await t.done()
    expect(t.events.filter((e) => e.type === 'failed')).toEqual([])
    const completed = t.events.filter((e) => e.type === 'completed')
    expect(completed).toHaveLength(1)
    expect(completed[0]).toMatchObject({ text: bubbleText, messageId: `hark_${BUBBLE}` })
  })

  it('continuation already settled before the re-watch starts: completes with the bubble already sent', async () => {
    serveWatches((i) => i === 0 ? firstWatch : { frames: [snapshot([...OLD, USER, settledR, bubble, settledCont])] })
    const t = runTurn('acc_rewatch_b', R)
    await t.done()
    expect(t.events.filter((e) => e.type === 'failed')).toEqual([])
    expect(t.events.filter((e) => e.type === 'completed')).toMatchObject([{ text: bubbleText }])
  })

  it('continuation settles with no bubble in this turn: never takes an older turn\'s bubble as the reply', async () => {
    const noBubbleFirst = { frames: firstWatch.frames, later: [firstWatch.later[1]!] }
    serveWatches((i) => i === 0 ? noBubbleFirst : { frames: [snapshot([...OLD, USER, settledR, settledCont])] })
    const t = runTurn('acc_rewatch_d', R)
    await t.done()
    expect(t.events.filter((e) => e.type === 'completed')).toEqual([])
    expect(t.events.filter((e) => e.type === 'failed')).toHaveLength(1)
  })

  // att_my82r6r562l5pw59 (18:16 PT): bubble 401fb6ef, continuation ad8fc00a still running (isStreaming)
  // across several re-watches. A running continuation is a sign of life: no "No reply" failure.
  it('continuation running across several watch timeouts keeps the turn alive, then completes', async () => {
    const U = { id: '16f3aadb', role: 'user', content: 'go', source: 'web' }
    const R1 = 'f74158f5-faf9-4a65-b952-b060053a655b'
    const B1 = '401fb6ef-1fa4-4ad9-8f8a-333899c77937'
    const C1 = 'ad8fc00a-852f-432d-8036-e31c1d7e3ebc'
    const text1 = 'On it: reading both PRs now. ' + 'z'.repeat(140)
    const b1 = { id: B1, role: 'assistant', content: text1, isStreaming: false, source: 'send_bubble', triggeredByMessageId: '16f3aadb' }
    const c1Running = { id: C1, role: 'assistant', content: '', isStreaming: true, jobStatus: 'running', answersPerson: true, source: 'web', triggeredByMessageId: '16f3aadb' }
    const r1Settled = { id: R1, role: 'assistant', content: '', isStreaming: false, answersPerson: true, source: 'web', triggeredByMessageId: '16f3aadb' }
    serveWatches((i) => {
      if (i === 0) return {
        frames: [snapshot([...OLD, U, { id: R1, role: 'assistant', content: '', isStreaming: true, jobStatus: 'running', answersPerson: true, source: 'web', triggeredByMessageId: '16f3aadb' }])],
        later: [
          [30, patches([{ op: 'message_add', id: B1, value: b1 }])],
          [60, patches([
            { op: 'message_add', id: C1, value: c1Running },
            { op: 'message_update', id: R1, fields: { isStreaming: false, jobStatus: 'completed' } }
          ])]
        ]
      }
      if (i < 4) return { frames: [snapshot([...OLD, U, r1Settled, b1, c1Running])] }
      if (i === 4) return { frames: [snapshot([...OLD, U, r1Settled, b1, c1Running])], later: [[100, patches([{ op: 'message_update', id: C1, fields: { isStreaming: false, jobStatus: 'completed' } }])]] }
      return { frames: [snapshot([...OLD, U, r1Settled, b1, { ...c1Running, isStreaming: false, jobStatus: undefined }])] }
    })
    const started = Date.now()
    const t = runTurn('acc_rewatch_c', R1)
    await t.done(8_000)
    expect(t.events.filter((e) => e.type === 'failed')).toEqual([])
    expect(Date.now() - started).toBeGreaterThan(700)
    expect(t.events.filter((e) => e.type === 'completed')).toMatchObject([{ text: text1 }])
  })
})
