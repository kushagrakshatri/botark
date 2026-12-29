import { afterEach, describe, expect, it, vi } from 'vitest'
import { hasInFlightTools, type TeamAdapterCallbackEvent, type TeamExecuteTurnCommand, type TeamMemberInfo } from '@shared/teamEngine'
import { MockConductor } from '../../team/conductor'
import { TeamEngine } from '../../team/engine'
import { MemoryEventLog } from '../../team/eventLog'
import { createDesktopTransport } from '../../team/teamIpc'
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

describe('Hark waiting_for_input live replay through MainHarkTeamExecutor + TeamEngine (Dec 29 att_my95gqxub50vtdic)', () => {
  const USER_ID = '4073e51b'
  const ROOT_ID = 'aaa53074-dd1f-4ee5-bffd-ece6655ce2a3'
  const INTERIM_ID = 'ba4035e4-1111-4444-8888-000000000001'
  const AE_ID = 'ae6c2204-1111-4444-8888-000000000002'
  const CHILD1_ID = '55b942b9-1111-4444-8888-000000000003'
  const FINAL_ID = '57d6a0e3-1111-4444-8888-000000000004'
  const CHILD2_ID = '6a0b377e-1111-4444-8888-000000000005'

  const INTERIM_TEXT = 'Started checking the deployment target; I will report back once the form finishes.' // 82 chars
  const FINAL_TEXT = 'I reached the confirmation prompt and need your input before submitting. ' + 'x'.repeat(413) // 486 chars

  const until = async (pred: () => boolean, ms = 5_000): Promise<void> => {
    const end = Date.now() + ms
    while (!pred() && Date.now() < end) await new Promise((r) => setTimeout(r, 10))
  }

  function wireEngine(accountId: string, opts?: { watchTimeoutMs?: number }) {
    const eventLog = new MemoryEventLog()
    const member: TeamMemberInfo = {
      botId: 'hark',
      accountId,
      platform: 'hark',
      name: 'Hark',
      sessionId: 'bda6c4eb-9bba-4a61-a619-f561419c1bc5'
    }
    let engine!: TeamEngine
    const exec = new MainHarkTeamExecutor(
      { ...realHarkTurnDriver, async send() { return { responseMessageId: ROOT_ID, userMessageId: USER_ID } } },
      {
        adapterEvent: (ev) => void engine.handleAdapterEvent(ev),
        taskStatus: (r) => void engine.handleTaskStatus(r)
      },
      { watchTimeoutMs: opts?.watchTimeoutMs ?? 15_000, noSignAfterMs: 30_000, heartbeatIntervalMs: 60_000, rewatchDelayMs: 5 }
    )
    const conductor = new MockConductor([
      { action: 'dispatch', to: ['hark'], asks: { hark: 'run the check' }, flag: 'Go' },
      { action: 'finish', to: [], asks: {}, flag: 'Done' }
    ])
    engine = new TeamEngine({
      eventLog,
      conductor,
      transport: createDesktopTransport({
        isMounted: () => false,
        send: () => false,
        isMemberBusy: () => false,
        mainExecutors: { hark: exec }
      }),
      config: { reapIntervalMs: 0 }
    })
    return { engine, eventLog, exec, member }
  }

  it('replays Dec 29 12:20->12:23:26 wire sequence: waits across the 2.6s gap, settles cleanly on 57d6a0e3, delivers once each with zero running tools, and wakes Conductor', async () => {
    let ctl!: ReadableStreamDefaultController<Uint8Array>
    const open = new Promise<void>((resolve) => {
      sessionFetch.mockImplementationOnce(async () => {
        const body = new ReadableStream<Uint8Array>({
          start(c) {
            ctl = c
            // 12:20:00 -> 12:20:03: user 4073e51b, aaa53074 tool running, 87-char interim ba4035e4, ae6c2204 settled.
            c.enqueue(encode(snapshot([
              { id: USER_ID, role: 'user', content: 'run the check', source: 'web' },
              {
                id: ROOT_ID,
                role: 'assistant',
                content: '',
                isStreaming: false,
                toolCalls: [{ dispatchId: 'tc_live', toolName: 'browser', status: 'running' }],
                triggeredByMessageId: USER_ID
              },
              { id: INTERIM_ID, role: 'assistant', content: INTERIM_TEXT, isStreaming: false, source: 'send_bubble', triggeredByMessageId: USER_ID },
              { id: AE_ID, role: 'assistant', content: '', isStreaming: false, jobStatus: 'running', triggeredByMessageId: USER_ID }
            ])))
            c.enqueue(encode(patches([
              { op: 'message_update', id: AE_ID, fields: { jobStatus: 'completed', isStreaming: false } },
              { op: 'message_update', id: AE_ID, fields: { jobStatus: '' } }
            ])))
            resolve()
          }
        })
        return new Response(body, { headers: { 'content-type': 'text/event-stream' } })
      })
    })

    const { engine, eventLog, exec, member } = wireEngine('acc_dec29_live')
    try {
      await engine.syncRoster('room_dec29_live', [member])
      await engine.handleIntent({ type: 'user_message', roomId: 'room_dec29_live', text: 'run the check' })
      await open

      // 12:23:11.445: tool transitions running -> waiting_for_input (before child_ag 55b942b9 starts 2.6s later).
      ctl.enqueue(encode(patches([
        { op: 'tool_update', id: ROOT_ID, dispatchId: 'tc_live', fields: { status: 'waiting_for_input' } }
      ])))

      // Must NOT settle prematurely with only ba4035e4 during the gap.
      await new Promise((r) => setTimeout(r, 200))
      expect(eventLog.readAll('room_dec29_live').filter((e) => e.type === 'PeerCompleted')).toHaveLength(0)
      expect(exec.activeCount).toBe(1)

      // 12:23:14.068: child_ag 55b942b9 starts running -> cancels settle timer and publishes ba4035e4 as interim.
      ctl.enqueue(encode(patches([
        {
          op: 'message_add',
          id: CHILD1_ID,
          value: {
            id: CHILD1_ID,
            role: 'assistant',
            content: '',
            isStreaming: true,
            jobStatus: 'running',
            source: 'child_ag',
            triggeredByMessageId: USER_ID
          }
        }
      ])))

      await until(() => eventLog.readAll('room_dec29_live').some((e) => e.type === 'PeerInterim'))
      expect(eventLog.readAll('room_dec29_live').filter((e) => e.type === 'PeerCompleted')).toHaveLength(0)

      // 12:23:23.766 -> 12:23:24.180: 57d6a0e3 (send_bubble, inputNeeded: true, 486 chars) arrives, 55b942b9 completes, 6a0b377e runs.
      ctl.enqueue(encode(patches([
        {
          op: 'message_add',
          id: FINAL_ID,
          value: {
            id: FINAL_ID,
            role: 'assistant',
            content: FINAL_TEXT,
            isStreaming: false,
            inputNeeded: true,
            source: 'send_bubble',
            triggeredByMessageId: USER_ID
          }
        },
        { op: 'message_update', id: CHILD1_ID, fields: { isStreaming: false, jobStatus: 'completed' } },
        {
          op: 'message_add',
          id: CHILD2_ID,
          value: {
            id: CHILD2_ID,
            role: 'assistant',
            content: '',
            isStreaming: true,
            jobStatus: 'running',
            source: 'child_ag',
            triggeredByMessageId: USER_ID
          }
        }
      ])))

      await new Promise((r) => setTimeout(r, 60))
      expect(eventLog.readAll('room_dec29_live').filter((e) => e.type === 'PeerCompleted')).toHaveLength(0)

      // 12:23:26.899: 6a0b377e completes -> settles promptly without timing out!
      const finishedAt = Date.now()
      ctl.enqueue(encode(patches([
        { op: 'message_update', id: CHILD2_ID, fields: { isStreaming: false, jobStatus: 'completed' } }
      ])))

      await until(() => engine.getState('room_dec29_live')?.phase === 'done')
      await until(() => exec.activeCount === 0)
      expect(Date.now() - finishedAt).toBeLessThan(1_000)

      const events = eventLog.readAll('room_dec29_live')
      const completed = events.filter((e) => e.type === 'PeerCompleted')
      expect(completed).toHaveLength(1)
      expect(completed[0]).toMatchObject({
        messageId: `hark_${FINAL_ID}`,
        text: FINAL_TEXT
      })
      expect(hasInFlightTools((completed[0] as { tools?: unknown[] }).tools)).toBe(false)

      const state = engine.getState('room_dec29_live')!
      expect(state.phase).toBe('done')
      const harkMsgs = state.messages.filter((m) => m.authorBotId === 'hark')
      expect(harkMsgs).toHaveLength(2)
      expect(harkMsgs[0]).toMatchObject({ id: `hark_${INTERIM_ID}`, text: INTERIM_TEXT, lifecycle: 'interim' })
      expect(harkMsgs[1]).toMatchObject({ id: `hark_${FINAL_ID}`, text: FINAL_TEXT, lifecycle: 'completed' })
    } finally {
      exec.cancelAll()
      engine.dispose()
    }
  })

  it('fresh-snapshot re-watch (w41): settles immediately when aaa53074 is already waiting_for_input and 57d6a0e3 (inputNeeded: true) is already in snapshot', async () => {
    const runningSnapshot = snapshot([
      { id: USER_ID, role: 'user', content: 'run the check', source: 'web' },
      {
        id: ROOT_ID,
        role: 'assistant',
        content: '',
        isStreaming: false,
        toolCalls: [{ dispatchId: 'tc_live', toolName: 'browser', status: 'running' }],
        triggeredByMessageId: USER_ID
      },
      { id: INTERIM_ID, role: 'assistant', content: INTERIM_TEXT, isStreaming: false, source: 'send_bubble', triggeredByMessageId: USER_ID }
    ])
    const w41SettledSnapshot = snapshot([
      { id: USER_ID, role: 'user', content: 'run the check', source: 'web' },
      {
        id: ROOT_ID,
        role: 'assistant',
        content: '',
        isStreaming: false,
        toolCalls: [{ dispatchId: 'tc_live', toolName: 'browser', status: 'waiting_for_input' }],
        triggeredByMessageId: USER_ID
      },
      { id: INTERIM_ID, role: 'assistant', content: INTERIM_TEXT, isStreaming: false, source: 'send_bubble', triggeredByMessageId: USER_ID },
      { id: AE_ID, role: 'assistant', content: '', isStreaming: false, triggeredByMessageId: USER_ID },
      { id: CHILD1_ID, role: 'assistant', content: '', isStreaming: false, triggeredByMessageId: USER_ID },
      { id: FINAL_ID, role: 'assistant', content: FINAL_TEXT, isStreaming: false, inputNeeded: true, source: 'send_bubble', triggeredByMessageId: USER_ID },
      { id: CHILD2_ID, role: 'assistant', content: '', isStreaming: false, triggeredByMessageId: USER_ID }
    ])

    let w41StartedAt = 0
    serveWatches((i) => {
      if (i === 0) return { frames: [runningSnapshot] }
      w41StartedAt = Date.now()
      return { frames: [w41SettledSnapshot] }
    })

    const { engine, eventLog, exec, member } = wireEngine('acc_dec29_w41_engine', { watchTimeoutMs: 120 })
    try {
      await engine.syncRoster('room_dec29_w41', [member])
      await engine.handleIntent({ type: 'user_message', roomId: 'room_dec29_w41', text: 'run the check' })

      await until(() => engine.getState('room_dec29_w41')?.phase === 'done')
      await until(() => exec.activeCount === 0)
      expect(w41StartedAt).toBeGreaterThan(0)
      expect(Date.now() - w41StartedAt).toBeLessThan(1_000)

      const completed = eventLog.readAll('room_dec29_w41').filter((e) => e.type === 'PeerCompleted')
      expect(completed).toHaveLength(1)
      expect(completed[0]).toMatchObject({ messageId: `hark_${FINAL_ID}`, text: FINAL_TEXT })
      expect(hasInFlightTools((completed[0] as { tools?: unknown[] }).tools)).toBe(false)

      const harkMsgs = engine.getState('room_dec29_w41')!.messages.filter((m) => m.authorBotId === 'hark')
      expect(harkMsgs).toHaveLength(2)
      expect(harkMsgs[0]).toMatchObject({ id: `hark_${INTERIM_ID}`, text: INTERIM_TEXT, lifecycle: 'interim' })
      expect(harkMsgs[1]).toMatchObject({ id: `hark_${FINAL_ID}`, text: FINAL_TEXT, lifecycle: 'completed' })
    } finally {
      exec.cancelAll()
      engine.dispose()
    }
  })
})
