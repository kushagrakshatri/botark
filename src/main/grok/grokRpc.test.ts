import { afterEach, describe, expect, it, vi } from 'vitest'
import type { GrokConnectClient } from './connectClient'
import { isRoomProgressReply, runGrokRpc, watchUntilReply } from './grokRpc'
import { ensureGrokAccountWatch, stopGrokAccountWatch } from './grokWatchManager'
import { grokFrameMatchesScope } from './grokTranscriptWatch'

vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => [] },
  app: { isReady: () => false }
}))

vi.mock('./grokSandAuth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./grokSandAuth')>()
  return {
    ...actual,
    getValidGrokCredential: vi.fn(async () => ({ tokens: { accessToken: 'tok' }, machineId: 'mach' })),
    grokCredentialRevision: vi.fn(() => 1),
    activeGrokCredentialSignal: vi.fn(() => new AbortController().signal),
    grokFetcherForAccount: vi.fn(() => fetch)
  }
})

vi.mock('./grokMachineId', () => ({
  getOrCreateGrokMachineId: () => 'mach'
}))

const clientStub = vi.hoisted(() => ({
  listTranscriptEntries: vi.fn(),
  resolveAttachmentReads: vi.fn()
}))

vi.mock('./connectClient', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./connectClient')>()
  return {
    ...actual,
    GrokConnectClient: class {
      listTranscriptEntries = clientStub.listTranscriptEntries
      resolveAttachmentReads = clientStub.resolveAttachmentReads
      watchTranscripts = async function* (_req: unknown, signal?: AbortSignal) {
        await new Promise<void>((resolve) => signal?.addEventListener('abort', () => resolve(), { once: true }))
      }
    }
  }
})

afterEach(() => {
  stopGrokAccountWatch('*')
})

it('batches media resolution across transcript entries into one ResolveGrokBotAttachmentReads call', async () => {
  const entries = Array.from({ length: 8 }, (_, i) => ({
    entry_id: `e_${i}`,
    seq: String(i + 1),
    updated_seq: String(i + 1),
    kind: 'send-message',
    role: 'assistant',
    text: `Reply ${i}`,
    attachments: [{ path: `grokatt://doc_${i}.pdf`, name: `doc_${i}.pdf` }]
  }))
  const resolveAttachmentReads = clientStub.resolveAttachmentReads.mockImplementation(async ({ paths }: { paths: string[] }) => ({
    reads: paths.map((p) => ({ path: p, url: `https://cdn.example.test/${encodeURIComponent(p)}`, expiresAtMs: Date.now() + 600_000 }))
  }))
  const listTranscriptEntries = clientStub.listTranscriptEntries.mockResolvedValue({ entries, generation: 1, currentUpdatedSeq: '8' })

  const res = await runGrokRpc({ accountId: 'acc', op: 'listTranscriptEntries', agentId: 'a', sessionId: 's', limit: 20 })
  if (!res.ok) throw new Error(`RPC failed: ${res.status} ${res.message}`)
  expect(res.ok).toBe(true)
  expect(resolveAttachmentReads).toHaveBeenCalledTimes(1)
  expect(resolveAttachmentReads.mock.calls[0]![0].paths).toHaveLength(8)
  expect(listTranscriptEntries).toHaveBeenCalledTimes(1)
  const hydrated = (res.data as { hydrated: Array<{ media?: Array<{ path: string }> }> }).hydrated
  expect(hydrated).toHaveLength(8)
  expect(hydrated[0]?.media?.[0]?.path).toContain('https://cdn.example.test/')
})

const scope = { accountId: 'account', agentId: 'agent', sessionId: 'session', timeoutMs: 1000 }
const wireScope = { agent_id: scope.agentId, session_id: scope.sessionId }
const rows = (entries: Record<string, unknown>[], overrides: Record<string, unknown> = {}) => ({
  rows: { ...wireScope, replay: true, entries, ...overrides }
})
const user = { entry_id: 'echo', seq: '8', client_nonce: 'nonce', request_id: 'turn', kind: 'message', content: 'Question' }
const reply = (id: string, seq: string, fields: Record<string, unknown> = {}) => ({
  entry_id: id, seq, kind: 'send-message', content: id, ...fields
})

it('waits for a delayed group file link after a Grok progress reply', async () => {
  vi.useFakeTimers()
  const controller = new AbortController()
  const progress = reply('progress', '9', { content: '好的，我来查阅资料，整理后发给大家。' })
  const deliverable = reply('deliverable', '10', {
    content: '[FINAL]\n[报告](https://example.test/report.pdf)'
  })
  const watchTranscripts = async function* (_params: unknown, signal: AbortSignal) {
    yield rows([user, progress])
    yield { agent_state: { ...wireScope, is_running: false } }
    if (!signal.aborted) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 29_000)
        signal.addEventListener('abort', () => { clearTimeout(timer); resolve() }, { once: true })
      })
    }
    if (!signal.aborted) yield rows([deliverable])
  }
  const listTranscriptEntries = async () => ({ entries: [user, progress] })
  const delivered = vi.fn()
  const result = watchUntilReply({ watchTranscripts, listTranscriptEntries } as unknown as GrokConnectClient, {
    ...scope, conversationId: 'room-turn-fixture', afterMessageId: 'nonce', timeoutMs: 90_000, signal: controller.signal
  }).then(delivered, () => undefined)
  try {
    await vi.advanceTimersByTimeAsync(5_000)
    expect(delivered).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(28_000)
    expect(delivered).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      messages: [
        expect.objectContaining({ messageId: 'grok_progress', text: progress.content }),
        expect.objectContaining({ messageId: 'grok_deliverable', text: deliverable.content })
      ]
    }))
  } finally {
    controller.abort()
    await result
    vi.useRealTimers()
  }
})

it('recovers a completed zero-cursor reply when the replay omits its user anchor', async () => {
  const listTranscriptEntries = vi.fn(async () => ({ entries: [user] }))
  const getSendStatus = vi.fn(async () => ({ echo_entry_id: 'echo' }))
  const watchTranscripts = vi.fn(async function* () {
    yield rows([reply('before', '7'), reply('answer', '9'), reply('another-turn', '10', { request_id: 'other' })])
  })
  const result = await watchUntilReply({ listTranscriptEntries, getSendStatus, watchTranscripts } as unknown as GrokConnectClient, {
    ...scope, afterUpdatedSeq: '0', afterMessageId: 'nonce', timeoutMs: 80
  })
  expect(result.messages.map((entry) => entry.messageId)).toEqual(['grok_answer'])
  expect(getSendStatus).toHaveBeenCalledWith({ agentId: 'agent', sessionId: 'session', messageId: 'nonce' }, expect.any(AbortSignal))
  expect(listTranscriptEntries).toHaveBeenCalledOnce()
})

it('ignores foreign rows, failures and state frames on a per-send watch', async () => {
  const watchTranscripts = vi.fn(async function* (_params: unknown, signal?: AbortSignal) {
    yield { turn_failed: { ...wireScope, session_id: 'foreign', summary: 'foreign session' } }
    yield { turn_failed: { ...wireScope, agent_id: 'foreign', summary: 'foreign agent' } }
    yield { turn_failed: { ...wireScope, message_id: 'another-send', summary: 'foreign send' } }
    yield rows([user, reply('wrong-row', '9')], { session_id: 'foreign' })
    yield rows([user, reply('wrong-entry', '9', { agent_id: 'foreign' }), reply('answer', '10')])
    yield { turn_failed: { ...wireScope, message_id: 'nonce', code: 'REFUSED', summary: 'actual failure' } }
    expect(signal?.aborted).toBe(false)
  })
  const result = await watchUntilReply({ watchTranscripts } as unknown as GrokConnectClient, { ...scope, afterMessageId: 'nonce' })
  expect(result.turnFailed).toEqual({ code: 'REFUSED', summary: 'actual failure' })
  expect(result.messages.map((entry) => entry.messageId)).toEqual(['grok_answer'])
  expect(watchTranscripts.mock.calls[0]?.[0]).toMatchObject({ includeUnlistedAgents: false })
  expect(watchTranscripts.mock.calls[0]?.[1]?.aborted).toBe(true)
})

it('returns a matching turn failure with an empty messages array', async () => {
  const watchTranscripts = async function* () {
    yield { turnFailed: { agentId: 'agent', sessionId: 'session', code: 'LIMIT', summary: 'quota' } }
  }
  await expect(watchUntilReply({ watchTranscripts } as unknown as GrokConnectClient, scope)).resolves.toMatchObject({
    messages: [], turnFailed: { code: 'LIMIT', summary: 'quota' }
  })
})

it('uses row order for zero-sequence replies when the exact anchor and assistant arrive together', async () => {
  const watchTranscripts = async function* () {
    yield rows([
      reply('previous', '0', { timestampMs: 100 }),
      { ...user, seq: '0', timestampMs: 101 },
      reply('answer', '0', { timestampMs: 101 })
    ])
  }
  const result = await watchUntilReply({ watchTranscripts } as unknown as GrokConnectClient, {
    ...scope, afterMessageId: 'nonce', timeoutMs: 60
  })
  expect(result.messages.map((entry) => entry.messageId)).toEqual(['grok_answer'])
})

it('stops the stream and rejects on renderer cancellation', async () => {
  const controller = new AbortController()
  const watchTranscripts = vi.fn(async function* (_params: unknown, signal?: AbortSignal) {
    await new Promise<void>((resolve) => signal?.addEventListener('abort', () => resolve(), { once: true }))
    yield rows([user, reply('too-late', '9')])
  })
  const watched = watchUntilReply({ watchTranscripts } as unknown as GrokConnectClient, { ...scope, signal: controller.signal })
  const rejected = expect(watched).rejects.toMatchObject({ name: 'AbortError' })
  await vi.waitFor(() => expect(watchTranscripts).toHaveBeenCalledOnce())
  controller.abort()
  await rejected
  expect(watchTranscripts.mock.calls[0]?.[1]?.aborted).toBe(true)
})

it.each(['direct-grok', 'room-turn-grok'])('recovers the current reply on a silent stream for %s', async (conversationId) => {
  vi.useFakeTimers()
  const controller = new AbortController()
  const watchTranscripts = vi.fn(async function* (_params: unknown, signal: AbortSignal) {
    await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
  })
  const listTranscriptEntries = vi.fn(async () => ({
    entries: [
      reply('older-reply', '7'),
      user,
      reply('answer', '9'),
      { ...user, entry_id: 'another-question', seq: '10', client_nonce: 'different', request_id: 'different' },
      reply('answer-to-another-question', '11')
    ]
  }))
  const delivered = vi.fn()
  const result = watchUntilReply({ watchTranscripts, listTranscriptEntries } as unknown as GrokConnectClient, {
    ...scope, conversationId, afterUpdatedSeq: '7', afterMessageId: 'nonce', timeoutMs: 60_000, signal: controller.signal
  }).then(delivered, () => undefined)
  try {
    await vi.advanceTimersByTimeAsync(8_000)
    expect(listTranscriptEntries).toHaveBeenCalledWith(
      expect.objectContaining({ agentId: 'agent', sessionId: 'session', limit: 40 }), expect.any(AbortSignal)
    )
    expect(delivered).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      text: 'answer', messages: [expect.objectContaining({ messageId: 'grok_answer' })]
    }))
  } finally {
    controller.abort()
    await result
    vi.useRealTimers()
  }
})

it.each(['prompt', 'reply'])('uses history order when a zero-sequence %s was seen first', async (first) => {
  vi.useFakeTimers()
  const controller = new AbortController()
  const started = Date.now()
  const currentPrompt = { ...user, seq: '0', timestampMs: 101 }
  const answer = reply('answer', '0', { timestampMs: 101 })
  const olderPrompt = { ...currentPrompt, entry_id: 'earlier', client_nonce: 'earlier-nonce', request_id: 'earlier-turn' }
  const watchTranscripts = async function* (_params: unknown, signal: AbortSignal) {
    yield rows([first === 'prompt' ? currentPrompt : answer])
    if (!signal.aborted) {
      await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
    }
  }
  const listTranscriptEntries = async () => Date.now() - started < 4_000
    ? { entries: [], hasMore: false }
    : { entries: [olderPrompt, reply('old', '0', { timestampMs: 101 }), currentPrompt, answer] }
  const delivered = vi.fn()
  const result = watchUntilReply({ watchTranscripts, listTranscriptEntries } as unknown as GrokConnectClient, {
    ...scope, afterMessageId: 'nonce', timeoutMs: 60_000, signal: controller.signal
  }).then(delivered, () => undefined)
  try {
    await vi.advanceTimersByTimeAsync(8_000)
    expect(delivered).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      messages: [expect.objectContaining({ messageId: 'grok_answer' })]
    }))
  } finally {
    controller.abort()
    await result
    vi.useRealTimers()
  }
})

it('keeps receiving live replies while a history request is slow', async () => {
  vi.useFakeTimers()
  const controller = new AbortController()
  const watchTranscripts = async function* (_params: unknown, signal: AbortSignal) {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 5_000)
      signal.addEventListener('abort', () => { clearTimeout(timer); resolve() }, { once: true })
    })
    if (!signal.aborted) yield rows([user, reply('live-reply', '9')])
  }
  const listTranscriptEntries = vi.fn(async (_req: unknown, signal: AbortSignal) => {
    if (!signal.aborted) {
      await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
    }
    return { entries: [] }
  })
  const delivered = vi.fn()
  const result = watchUntilReply({ watchTranscripts, listTranscriptEntries } as unknown as GrokConnectClient, {
    ...scope, afterMessageId: 'nonce', timeoutMs: 60_000, signal: controller.signal
  }).then(delivered, () => undefined)
  try {
    await vi.advanceTimersByTimeAsync(8_000)
    expect(listTranscriptEntries).toHaveBeenCalledOnce()
    expect(delivered).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ text: 'live-reply' }))
  } finally {
    controller.abort()
    await result
    vi.useRealTimers()
  }
})

it('checks the next prompt across history pages before assigning an unidentified reply', async () => {
  vi.useFakeTimers()
  const controller = new AbortController()
  const watchTranscripts = async function* (_params: unknown, signal: AbortSignal) {
    await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
  }
  const getSendStatus = async () => ({ echo_entry_id: 'echo' })
  const listTranscriptEntries = vi.fn(async ({ beforeSeq }: { beforeSeq?: string }) => beforeSeq
    ? { entries: [user, { ...user, entry_id: 'another-question', seq: '9', client_nonce: 'different', request_id: 'different' }], hasMore: false }
    : { entries: [reply('another-answers', '49')], nextBeforeSeq: '10' })
  const delivered = vi.fn()
  const result = watchUntilReply({ watchTranscripts, listTranscriptEntries, getSendStatus } as unknown as GrokConnectClient, {
    ...scope, afterUpdatedSeq: '7', afterMessageId: 'nonce', timeoutMs: 8_500, signal: controller.signal
  }).then(delivered, () => undefined)
  try {
    await vi.advanceTimersByTimeAsync(9_000)
    expect(listTranscriptEntries).toHaveBeenCalledWith(expect.objectContaining({ beforeSeq: '10' }), expect.any(AbortSignal))
    expect(delivered).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ messages: [] }))
  } finally {
    controller.abort()
    await result
    vi.useRealTimers()
  }
})

it('reuses the account-level watch stream for a covered session without opening a second stream or history poller', async () => {
  vi.useFakeTimers()
  try {
    let pushFrame: ((frame: Record<string, unknown>) => void) | undefined
    const watchTranscripts = vi.fn(async function* (_params: unknown, signal?: AbortSignal) {
      const queue: Record<string, unknown>[] = []
      let wake: (() => void) | undefined
      pushFrame = (frame) => { queue.push(frame); wake?.() }
      while (!signal?.aborted) {
        while (queue.length) yield queue.shift()!
        await new Promise<void>((resolve) => {
          wake = resolve
          signal?.addEventListener('abort', () => resolve(), { once: true })
        })
      }
    })
    const listTranscriptEntries = vi.fn(async () => ({ generation: 1, current_updated_seq: '8', entries: [] }))
    const client = { watchTranscripts, listTranscriptEntries } as unknown as GrokConnectClient
    ensureGrokAccountWatch({
      accountId: scope.accountId,
      targets: [{ agentId: scope.agentId, sessionId: scope.sessionId, conversationId: 'conv-1' }],
      createClient: async () => client,
      emit: () => undefined
    })
    await vi.waitFor(() => expect(pushFrame).toBeTypeOf('function'))

    const pending = watchUntilReply(client, { ...scope, afterUpdatedSeq: '8', afterMessageId: 'nonce', timeoutMs: 30_000 })
    pushFrame!(rows([user]))
    pushFrame!(rows([reply('answer', '9')]))
    pushFrame!({ agent_state: { ...wireScope, is_running: false } })
    await vi.advanceTimersByTimeAsync(2_500)
    await expect(pending).resolves.toMatchObject({
      text: 'answer',
      messages: [expect.objectContaining({ messageId: 'grok_answer', text: 'answer' })]
    })
    expect(watchTranscripts).toHaveBeenCalledOnce()
    expect(listTranscriptEntries).toHaveBeenCalledOnce()
  } finally {
    vi.useRealTimers()
  }
})

it('falls back to history polling only while the tapped account stream is disconnected', async () => {
  vi.useFakeTimers()
  const controller = new AbortController()
  try {
    let attempts = 0
    const watchTranscripts = vi.fn(async function* (_params: unknown, signal?: AbortSignal) {
      if (++attempts === 1) {
        yield rows([user])
        return
      }
      await new Promise<void>((resolve) => signal?.addEventListener('abort', () => resolve(), { once: true }))
    })
    let seeded = false
    const listTranscriptEntries = vi.fn(async () => {
      if (!seeded) {
        seeded = true
        return { generation: 1, current_updated_seq: '8', entries: [] }
      }
      return { generation: 1, entries: [user, reply('recovered', '9')] }
    })
    const client = { watchTranscripts, listTranscriptEntries } as unknown as GrokConnectClient
    ensureGrokAccountWatch({
      accountId: scope.accountId,
      targets: [{ agentId: scope.agentId, sessionId: scope.sessionId, conversationId: 'conv-1' }],
      createClient: async () => client,
      emit: () => undefined
    })
    const delivered = vi.fn()
    const pending = watchUntilReply(client, {
      ...scope, afterUpdatedSeq: '8', afterMessageId: 'nonce', timeoutMs: 30_000, signal: controller.signal
    }).then(delivered, () => undefined)
    await vi.advanceTimersByTimeAsync(7_000)
    expect(delivered).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      text: 'recovered',
      messages: [expect.objectContaining({ messageId: 'grok_recovered' })]
    }))
    await pending
    expect(listTranscriptEntries.mock.calls.length).toBeGreaterThanOrEqual(2)
  } finally {
    controller.abort()
    vi.useRealTimers()
  }
})

it('rejects an unauthenticated Connect stream trailer as 401 without retrying the expired token in a loop', async () => {
  const { GrokConnectClient: LiveClient } = await vi.importActual<typeof import('./connectClient')>('./connectClient')
  const fetchImpl = vi.fn(async () => {
    const payload = Buffer.from(JSON.stringify({ error: { code: 'unauthenticated', message: 'token expired' } }))
    const header = Buffer.alloc(5)
    header[0] = 0x02
    header.writeUInt32BE(payload.length, 1)
    return new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(Buffer.concat([header, payload]))
        controller.close()
      }
    }), { status: 200 })
  })
  const client = new LiveClient({ auth: { accessToken: 'expired' }, fetchImpl: fetchImpl as unknown as typeof fetch })
  await expect(watchUntilReply(client, { ...scope, timeoutMs: 10_000 })).rejects.toMatchObject({ status: 401 })
  expect(fetchImpl).toHaveBeenCalledTimes(1)
})

it('settles a visible completed room reply even when agent_state keeps reporting isRunning (#237)', async () => {
  vi.useFakeTimers()
  const controller = new AbortController()
  const answer = reply('answer', '9', { content: '[FINAL]\nRoom reply ready.' })
  const watchTranscripts = async function* (_params: unknown, signal: AbortSignal) {
    yield { agent_state: { ...wireScope, is_running: true } }
    yield rows([user, answer])
    for (let beat = 0; beat < 5 && !signal.aborted; beat++) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 1_000)
        signal.addEventListener('abort', () => { clearTimeout(timer); resolve() }, { once: true })
      })
      if (!signal.aborted) yield { agent_state: { ...wireScope, is_running: true } }
    }
    await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
  }
  const delivered = vi.fn()
  const pending = watchUntilReply({ watchTranscripts } as unknown as GrokConnectClient, {
    ...scope, conversationId: 'room-turn-fixture', afterMessageId: 'nonce', timeoutMs: 90_000, signal: controller.signal
  }).then(delivered, () => undefined)
  try {
    await vi.advanceTimersByTimeAsync(15_000)
    expect(delivered).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      messages: [expect.objectContaining({ messageId: 'grok_answer', text: '[FINAL]\nRoom reply ready.' })]
    }))
  } finally {
    controller.abort()
    await pending
    vi.useRealTimers()
  }
})

it('does not settle watchUntilReply while a tool call is still running, then settles once the tool completes', async () => {
  vi.useFakeTimers()
  const controller = new AbortController()
  let pushFrame!: (frame: Record<string, unknown>) => void
  const queue: Array<Record<string, unknown>> = []
  let wake: (() => void) | undefined
  const watchTranscripts = async function* (_params: unknown, signal: AbortSignal) {
    pushFrame = (frame) => {
      queue.push(frame)
      wake?.()
      wake = undefined
    }
    const onAbort = () => {
      wake?.()
      wake = undefined
    }
    signal.addEventListener('abort', onAbort, { once: true })
    try {
      while (!signal.aborted) {
        if (queue.length > 0) {
          yield queue.shift()!
          continue
        }
        await new Promise<void>((resolve) => { wake = resolve })
      }
    } finally {
      signal.removeEventListener('abort', onAbort)
    }
  }

  const delivered = vi.fn()
  const pending = watchUntilReply({ watchTranscripts } as unknown as GrokConnectClient, {
    ...scope, conversationId: 'room-turn-tool', afterMessageId: 'nonce', timeoutMs: 90_000, signal: controller.signal
  }).then(delivered, () => undefined)

  try {
    await vi.waitFor(() => expect(pushFrame).toBeTypeOf('function'))
    pushFrame({ agent_state: { ...wireScope, is_running: true } })
    pushFrame(rows([
      user,
      {
        entryId: 'tool-1', seq: '8', updatedSeq: '8', createdAtMs: '1001',
        body: { kind: 'tool-call', event: { type: 'browser', status: 'running', summary: 'Checking page' } }
      },
      reply('interim', '9', { content: 'Checking the portal now with exact details.' })
    ]))

    // Must NOT settle after 20s while browser tool is still running.
    await vi.advanceTimersByTimeAsync(20_000)
    expect(delivered).not.toHaveBeenCalled()

    // Once tool finishes and final reply arrives, settles cleanly.
    pushFrame(rows([
      {
        entryId: 'tool-1', seq: '8', updatedSeq: '10', createdAtMs: '1001',
        body: { kind: 'tool-call', event: { type: 'browser', status: 'completed', summary: 'Done' } }
      },
      reply('final', '11', { content: 'Portal verified.' })
    ]))
    pushFrame({ agent_state: { ...wireScope, is_running: false } })
    await vi.advanceTimersByTimeAsync(2_500)
    expect(delivered).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      text: 'Portal verified.'
    }))
  } finally {
    controller.abort()
    await pending
    vi.useRealTimers()
  }
})

it('recognizes real Grok progress acks up to 360 chars while rejecting short completed answers and rich payloads', () => {
  const realAcks = [
    "Submitting the unlock request for `669-340-9846` on the live AT&T page now (4-digit passcode first, 6-digit fallback only if rejected; stopping immediately if both fail). I'll report the confirmation number or exact AT&T response in a couple of minutes.",
    'Setting up the Monday, Dec 28 AT&T unlock retry routine and pulling together the drafts for Harsh now.',
    'Reviewing `fix/team-continuity` (`1ebd58e`) for state-machine and restart races now.',
    '好的，我来查阅资料，整理后发给大家。'
  ]
  for (const text of realAcks) {
    expect(isRoomProgressReply({ messageId: 'm', text }), text).toBe(true)
  }

  const realAnswers = [
    'Confirmed: routine is active for Mon, Dec 28.',
    "Done. The PIN's made and good until Dec 30.",
    'Yes, August is still open.',
    '[NEEDS YOU]\nNeed your passcode.',
    '[FINAL]\nAll checks passed.',
    'I have the relevant details.',
    'Reviewing https://example.test/pr/1 now.',
    'Setting up the routine.\nSecond line with details.',
    'Checking ' + 'x'.repeat(360)
  ]
  for (const text of realAnswers) {
    expect(isRoomProgressReply({ messageId: 'm', text }), text).toBe(false)
  }

  // Media / widgets / richWidgets disqualify a bubble from being progress-only.
  expect(
    isRoomProgressReply({
      messageId: 'm',
      text: 'Checking the attachment now.',
      media: [{ kind: 'file', path: 'grokatt://a/b.pdf' }]
    })
  ).toBe(false)
  expect(
    isRoomProgressReply({
      messageId: 'm',
      text: 'Checking options now.',
      widgets: [{ kind: 'option', widgetId: 'w1', options: ['A'], buttonStyle: 'dotted_lines', baseVersion: 1 }]
    })
  ).toBe(false)
  expect(
    isRoomProgressReply({
      messageId: 'm',
      text: 'Checking form now.',
      richWidgets: [{ kind: 'grok_form', widgetId: 'rw1', formKind: 'secret-request', entryId: 'e1', title: 'Form', fields: [] }]
    })
  ).toBe(false)
})

it('waits past a 253-char AT&T unlock progress ack until the real Grok result arrives', async () => {
  vi.useFakeTimers()
  const controller = new AbortController()
  const ackText =
    "Submitting the unlock request for `669-340-9846` on the live AT&T page now (4-digit passcode first, 6-digit fallback only if rejected; stopping immediately if both fail). I'll report the confirmation number or exact AT&T response in a couple of minutes."
  const ack = reply('ack', '9', { content: ackText })
  const resultMsg = reply('result', '10', { content: 'Confirmed: unlock request submitted (#123456).' })
  const watchTranscripts = async function* (_params: unknown, signal: AbortSignal) {
    yield rows([user, ack])
    yield { agent_state: { ...wireScope, is_running: false } }
    if (!signal.aborted) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 25_000)
        signal.addEventListener('abort', () => { clearTimeout(timer); resolve() }, { once: true })
      })
    }
    if (!signal.aborted) yield rows([resultMsg])
  }
  const listTranscriptEntries = async () => ({ entries: [user, ack] })
  const delivered = vi.fn()
  const pending = watchUntilReply({ watchTranscripts, listTranscriptEntries } as unknown as GrokConnectClient, {
    ...scope, conversationId: 'room-turn-unlock', afterMessageId: 'nonce', timeoutMs: 90_000, signal: controller.signal
  }).then(delivered, () => undefined)
  try {
    await vi.advanceTimersByTimeAsync(10_000)
    expect(delivered).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(20_000)
    expect(delivered).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      messages: [
        expect.objectContaining({ messageId: 'grok_ack', text: ackText }),
        expect.objectContaining({ messageId: 'grok_result', text: resultMsg.content })
      ]
    }))
  } finally {
    controller.abort()
    await pending
    vi.useRealTimers()
  }
})

it('keeps a conductor team-turn progress ack interim while Grok still runs, then completes once on agent idle', async () => {
  vi.useFakeTimers()
  const controller = new AbortController()
  let pushFrame!: (frame: Record<string, unknown>) => void
  const queue: Array<Record<string, unknown>> = []
  let wake: (() => void) | undefined
  const watchTranscripts = async function* (_params: unknown, signal: AbortSignal) {
    pushFrame = (frame) => {
      queue.push(frame)
      wake?.()
      wake = undefined
    }
    const onAbort = () => {
      wake?.()
      wake = undefined
    }
    signal.addEventListener('abort', onAbort, { once: true })
    try {
      while (!signal.aborted) {
        if (queue.length > 0) {
          yield queue.shift()!
          continue
        }
        await new Promise<void>((resolve) => { wake = resolve })
      }
    } finally {
      signal.removeEventListener('abort', onAbort)
    }
  }

  const delivered = vi.fn()
  const pending = watchUntilReply({ watchTranscripts } as unknown as GrokConnectClient, {
    ...scope, conversationId: 'team-turn-att_fixture', afterMessageId: 'nonce', timeoutMs: 900_000, signal: controller.signal
  }).then(delivered, () => undefined)

  try {
    await vi.waitFor(() => expect(pushFrame).toBeTypeOf('function'))
    // Regression from room_my5hl8if2p44eko seq 15: this ack was recorded as PeerCompleted ~14s in.
    pushFrame({ agent_state: { ...wireScope, is_running: true } })
    pushFrame(rows([user, reply('ack', '9', { content: 'Checking the latest BotArk build commits and PRs now.' })]))
    for (let beat = 0; beat < 12; beat++) {
      await vi.advanceTimersByTimeAsync(10_000)
      pushFrame({ agent_state: { ...wireScope, is_running: true } })
    }
    expect(delivered).not.toHaveBeenCalled()

    pushFrame(rows([reply('answer', '10', { content: 'Build is e23c5af; branch is local only.' })]))
    pushFrame({ agent_state: { ...wireScope, is_running: false } })
    await vi.advanceTimersByTimeAsync(2_500)
    expect(delivered).toHaveBeenCalledTimes(1)
    const result = delivered.mock.calls[0]![0] as { messages?: Array<{ messageId: string }> }
    expect(result.messages?.map((m) => m.messageId)).toContain('grok_answer')
  } finally {
    controller.abort()
    await pending
    vi.useRealTimers()
  }
})

it('requires a new scoped explicit idle after the anchored team reply, independent of prose', async () => {
  vi.useFakeTimers()
  const controller = new AbortController()
  const onEvent = vi.fn()
  const wait = (ms: number, signal: AbortSignal) => new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms)
    signal.addEventListener('abort', () => { clearTimeout(timer); resolve() }, { once: true })
  })
  const watchTranscripts = async function* (_params: unknown, signal: AbortSignal) {
    yield { agent_state: { ...wireScope, is_running: false } } // initial snapshot
    yield rows([user, reply('early', '9', { content: 'The investigation is underway.' })])
    if (!signal.aborted) await wait(15_000, signal)
    if (signal.aborted) return
    yield { agent_state: { ...wireScope } } // missing boolean
    yield { agent_state: { ...wireScope, session_id: 'foreign', is_running: false } }
    yield { agent_state: { ...wireScope, request_id: 'foreign', is_running: false } }
    await wait(15_000, signal)
    if (signal.aborted) return
    yield rows([reply('answer', '10', { content: 'Checking the result was sufficient.' })])
    yield { agent_state: { ...wireScope, is_running: false, request_id: 'turn' } }
    await wait(60_000, signal)
  }
  const delivered = vi.fn()
  const pending = watchUntilReply({ watchTranscripts } as unknown as GrokConnectClient, {
    ...scope, conversationId: 'team-turn-edge', afterMessageId: 'nonce', timeoutMs: 90_000,
    signal: controller.signal, onEvent
  }).then(delivered, () => undefined)
  try {
    await vi.advanceTimersByTimeAsync(15_000)
    expect(delivered).not.toHaveBeenCalled()
    expect(onEvent).toHaveBeenCalledWith(expect.objectContaining({ type: 'stream', messageId: 'grok_early' }))
    await vi.advanceTimersByTimeAsync(14_000)
    expect(delivered).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(4_000)
    expect(delivered).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      terminalIdle: true,
      messages: [expect.objectContaining({ messageId: 'grok_early' }), expect.objectContaining({ messageId: 'grok_answer' })]
    }))
  } finally {
    controller.abort()
    await pending
    vi.useRealTimers()
  }
})

it('fails rather than completing a team turn when a partial reply has no idle confirmation', async () => {
  vi.useFakeTimers()
  const watchTranscripts = async function* (_params: unknown, signal: AbortSignal) {
    yield rows([user, reply('early', '9', { content: 'The investigation is underway.' })])
    if (!signal.aborted) await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
  }
  try {
    const pending = watchUntilReply({ watchTranscripts } as unknown as GrokConnectClient, {
      ...scope, conversationId: 'team-turn-timeout', afterMessageId: 'nonce', timeoutMs: 20_000
    })
    await vi.advanceTimersByTimeAsync(20_000)
    const result = await pending
    expect(result.terminalIdle).toBeUndefined()
    expect(result.turnFailed?.code).toBe('TEAM_IDLE_NOT_OBSERVED')
  } finally {
    vi.useRealTimers()
  }
})

it('completes a team turn on the live agentState settlement frame (Dec 28 Grok live wire shape)', async () => {
  // Captured live Dec 28 (Kush's room att_my7otlfvtaf2r6d timed out; scratch rounds 25-28 reproduced):
  // agentState arrives as { live: [{ agentId, isRunning?, activity?, lastTurnSettlement? }] } with no
  // session id; isRunning is omitted once idle and lastTurnSettlement.turnId equals the anchor's
  // request id. The old flat-shape reader never matched these frames, so the turn hung until timeout.
  vi.useFakeTimers()
  const controller = new AbortController()
  const onEvent = vi.fn()
  const live = (fields: Record<string, unknown>) => ({
    agentState: { live: [{ agentId: scope.agentId, updatedAtMs: '1', staleAfterMs: '30000', ...fields }] }
  })
  const wait = (ms: number, signal: AbortSignal) => new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms)
    signal.addEventListener('abort', () => { clearTimeout(timer); resolve() }, { once: true })
  })
  const watchTranscripts = async function* (_params: unknown, signal: AbortSignal) {
    yield live({ isRunning: true })
    yield rows([user])
    yield live({ isRunning: true, activity: { kind: 'thinking' } })
    yield live({ isRunning: true, activity: { kind: 'tool', tool: 'web_search', detail: 'x' } })
    if (!signal.aborted) await wait(2_600, signal)
    yield rows([reply('ack', '9', { request_id: 'turn', content: 'Checking current pricing now.' })])
    yield live({ isRunning: true, activity: { kind: 'tool', tool: 'web_search', detail: 'x' } })
    if (!signal.aborted) await wait(5_600, signal)
    yield rows([reply('answer', '10', { request_id: 'turn', content: '- $249 direct\n- $179.99 at Micro Center' })])
    yield live({ isRunning: true, activity: { kind: 'tool', tool: 'web_search', detail: 'x' } })
    yield live({ lastTurnSettlement: { turnId: 'turn', outcome: 'success', settledAtMs: '2' } })
    yield live({ lastTurnSettlement: { turnId: 'turn', outcome: 'success', settledAtMs: '2' } })
    await wait(600_000, signal)
  }
  const delivered = vi.fn()
  const pending = watchUntilReply({ watchTranscripts } as unknown as GrokConnectClient, {
    ...scope, conversationId: 'team-turn-live-shape', afterMessageId: 'nonce', timeoutMs: 600_000,
    signal: controller.signal, onEvent
  }).then(delivered, () => undefined)
  try {
    await vi.advanceTimersByTimeAsync(1_000)
    expect(onEvent).toHaveBeenCalledWith(expect.objectContaining({ type: 'activity', busy: true }))
    await vi.advanceTimersByTimeAsync(7_500)
    expect(delivered).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(5_000)
    expect(delivered).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      terminalIdle: true,
      messages: [expect.objectContaining({ messageId: 'grok_ack' }), expect.objectContaining({ messageId: 'grok_answer' })]
    }))
  } finally {
    controller.abort()
    await pending
    vi.useRealTimers()
  }
})

it('fails a team turn when the live settlement for its request reports a non-success outcome', async () => {
  vi.useFakeTimers()
  const controller = new AbortController()
  const live = (fields: Record<string, unknown>) => ({ agentState: { live: [{ agentId: scope.agentId, ...fields }] } })
  const watchTranscripts = async function* (_params: unknown, signal: AbortSignal) {
    yield rows([user, reply('ack', '9', { request_id: 'turn', content: 'Looking.' })])
    yield live({ lastTurnSettlement: { turnId: 'other', outcome: 'error' } })
    yield live({ lastTurnSettlement: { turnId: 'turn', outcome: 'error' } })
    await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
  }
  const delivered = vi.fn()
  const pending = watchUntilReply({ watchTranscripts } as unknown as GrokConnectClient, {
    ...scope, conversationId: 'team-turn-live-fail', afterMessageId: 'nonce', timeoutMs: 600_000, signal: controller.signal
  }).then(delivered, () => undefined)
  try {
    await vi.advanceTimersByTimeAsync(3_000)
    expect(delivered).toHaveBeenCalledTimes(1)
    const result = delivered.mock.calls[0]![0] as { terminalIdle?: true; turnFailed?: { code: string } }
    expect(result.terminalIdle).toBeUndefined()
    expect(result.turnFailed?.code).toBe('GROK_TURN_ERROR')
  } finally {
    controller.abort()
    await pending
    vi.useRealTimers()
  }
})

it('matches live agentState frames to the agent scope even without a session id', () => {
  const frame = { agentState: { live: [{ agentId: 'agent', isRunning: true }] } }
  expect(grokFrameMatchesScope(frame, 'agent', 'session')).toBe(true)
  expect(grokFrameMatchesScope(frame, 'agent', '')).toBe(true)
  expect(grokFrameMatchesScope(frame, 'other', 'session')).toBe(false)
})

describe('team turn resumed after subagents (live round 76)', () => {
  // Captured live Dec 28 round 76 (work/matrix/grok_subagents_r76.*): the prompt's run (request
  // 'turn') posts a progress bubble, spawns subagents and settles with hasRunningSubagents true.
  // When they finish Grok starts a new run (request 'cont', no user prompt) that writes the
  // answer and settles on its own id. The watch skipped 'cont' rows as another request's and
  // settled on the 'cont' settlement with only the progress bubble: a premature completion.
  const live = (fields: Record<string, unknown>) => ({
    agentState: { live: [{ agentId: scope.agentId, updatedAtMs: '1', staleAfterMs: '30000', ...fields }] }
  })
  const wait = (ms: number, signal: AbortSignal) => new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms)
    signal.addEventListener('abort', () => { clearTimeout(timer); resolve() }, { once: true })
  })
  const ack = reply('ack', '9', { request_id: 'turn', content: 'Running both checks in parallel now.' })
  const answer = reply('answer', '10', { request_id: 'cont', content: 'Example Domain | sub-b' })
  const run = async (frames: (signal: AbortSignal) => AsyncGenerator<unknown>, steps: number[]) => {
    vi.useFakeTimers()
    const controller = new AbortController()
    const delivered = vi.fn()
    const watchTranscripts = async function* (_params: unknown, signal: AbortSignal) {
      yield* frames(signal)
      await wait(600_000, signal)
    }
    const pending = watchUntilReply({ watchTranscripts } as unknown as GrokConnectClient, {
      ...scope, conversationId: 'team-turn-subagents', afterMessageId: 'nonce', timeoutMs: 600_000, signal: controller.signal
    }).then(delivered, () => undefined)
    const seen: number[] = []
    try {
      for (const ms of steps) {
        await vi.advanceTimersByTimeAsync(ms)
        seen.push(delivered.mock.calls.length)
      }
      return { delivered, seen }
    } finally {
      controller.abort()
      await pending
      vi.useRealTimers()
    }
  }
  const promptRun = async function* (signal: AbortSignal) {
    yield live({ isRunning: true })
    yield rows([user])
    yield live({ isRunning: true, activity: { kind: 'tool' } })
    if (!signal.aborted) await wait(7_000, signal)
    yield rows([ack])
    yield live({ isRunning: true, activity: { kind: 'tool' } })
    if (!signal.aborted) await wait(8_000, signal)
    yield live({ activity: { kind: 'tool' }, hasRunningSubagents: true, lastTurnSettlement: { turnId: 'turn', outcome: 'success' } })
    yield live({ activity: { kind: 'tool' }, lastTurnSettlement: { turnId: 'turn', outcome: 'success' } })
  }

  it('waits for the continuation run and completes with its answer (r76 order)', async () => {
    const { delivered, seen } = await run(async function* (signal) {
      yield* promptRun(signal)
      if (!signal.aborted) await wait(1_300, signal)
      yield live({ isRunning: true, activity: { kind: 'tool' } })
      if (!signal.aborted) await wait(10_500, signal)
      yield rows([answer])
      yield live({ isRunning: true, activity: { kind: 'tool' } })
      yield live({ lastTurnSettlement: { turnId: 'cont', outcome: 'success' } })
      yield live({ lastTurnSettlement: { turnId: 'cont', outcome: 'success' } })
    }, [26_000, 5_000])
    expect(seen[0]).toBe(0)
    expect(delivered).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      terminalIdle: true,
      messages: [expect.objectContaining({ messageId: 'grok_ack' }), expect.objectContaining({ messageId: 'grok_answer', text: 'Example Domain | sub-b' })]
    }))
  })

  it('does not settle on the prompt run when the continuation starts more than 2s after the subagents', async () => {
    const { delivered, seen } = await run(async function* (signal) {
      yield* promptRun(signal)
      if (!signal.aborted) await wait(5_000, signal)
      yield live({ isRunning: true, activity: { kind: 'tool' } })
      if (!signal.aborted) await wait(6_000, signal)
      yield rows([answer])
      yield live({ lastTurnSettlement: { turnId: 'cont', outcome: 'success' } })
    }, [25_000, 5_000])
    expect(seen[0]).toBe(0)
    expect(delivered).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      terminalIdle: true,
      messages: [expect.objectContaining({ messageId: 'grok_ack' }), expect.objectContaining({ messageId: 'grok_answer' })]
    }))
  })

  it('takes the continuation settlement that lands before its first row', async () => {
    const { delivered } = await run(async function* (signal) {
      yield* promptRun(signal)
      if (!signal.aborted) await wait(1_000, signal)
      yield live({ isRunning: true, activity: { kind: 'tool' } })
      if (!signal.aborted) await wait(5_000, signal)
      yield live({ lastTurnSettlement: { turnId: 'cont', outcome: 'success' } })
      yield rows([answer])
    }, [30_000])
    expect(delivered).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      terminalIdle: true,
      messages: [expect.objectContaining({ messageId: 'grok_ack' }), expect.objectContaining({ messageId: 'grok_answer' })]
    }))
  })

  it('still settles a subagent turn that is never resumed, after the continuation grace', async () => {
    const { delivered, seen } = await run(promptRun, [16_000, 5_000, 10_000])
    expect(seen).toEqual([0, 0, 1])
    expect(delivered).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      terminalIdle: true, messages: [expect.objectContaining({ messageId: 'grok_ack' })]
    }))
  })

  it('ignores another request after a new user prompt even when subagents ran', async () => {
    const other = { entry_id: 'kush', seq: '11', request_id: 'kush-turn', kind: 'message', content: 'Another question' }
    const otherReply = reply('other', '12', { request_id: 'kush-turn', content: 'Other answer' })
    const { delivered } = await run(async function* (signal) {
      yield* promptRun(signal)
      yield rows([other])
      yield live({ isRunning: true })
      yield rows([otherReply])
      yield live({ lastTurnSettlement: { turnId: 'kush-turn', outcome: 'success' } })
    }, [40_000])
    const result = delivered.mock.calls[0]?.[0] as { messages?: Array<{ messageId: string }> } | undefined
    expect(result?.messages?.map((m) => m.messageId) ?? []).not.toContain('grok_other')
  })
})

describe('team turn resumed by a continuation that writes no row (live round 77)', () => {
  // Round 77 on b434c8d: prompt run 'turn' settles with subagents; continuation 'cont' writes
  // the answer and settles still flagging a running subagent; a third run 'cont2' (the last
  // subagent's result) only thinks and settles without a row. Its id was never learned from a
  // row, so its settlement was not taken as this turn's and the watch hung (no-progress cap).
  const live = (fields: Record<string, unknown>) => ({
    agentState: { live: [{ agentId: scope.agentId, updatedAtMs: '1', staleAfterMs: '30000', ...fields }] }
  })
  const wait = (ms: number, signal: AbortSignal) => new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms)
    signal.addEventListener('abort', () => { clearTimeout(timer); resolve() }, { once: true })
  })

  it('completes on the row-less continuation settlement with the earlier answer', async () => {
    vi.useFakeTimers()
    const controller = new AbortController()
    const delivered = vi.fn()
    const watchTranscripts = async function* (_params: unknown, signal: AbortSignal) {
      yield live({ isRunning: true, lastTurnSettlement: { turnId: 'before', outcome: 'success' } })
      yield rows([user])
      if (!signal.aborted) await wait(5_000, signal)
      yield rows([reply('ack', '9', { request_id: 'turn', content: 'Running both checks in parallel now.' })])
      yield live({ isRunning: true, activity: { kind: 'tool' } })
      if (!signal.aborted) await wait(10_000, signal)
      yield live({ activity: { kind: 'tool' }, hasRunningSubagents: true, lastTurnSettlement: { turnId: 'turn', outcome: 'success' } })
      if (!signal.aborted) await wait(3_000, signal)
      yield live({ isRunning: true, activity: { kind: 'tool' } })
      if (!signal.aborted) await wait(30_000, signal)
      yield rows([reply('answer', '10', { request_id: 'cont', content: 'Example Domain | sub-77' })])
      yield live({ hasRunningSubagents: true, lastTurnSettlement: { turnId: 'cont', outcome: 'success' } })
      if (!signal.aborted) await wait(1_500, signal)
      yield live({ isRunning: true })
      yield live({ isRunning: true, activity: { kind: 'thinking' } })
      if (!signal.aborted) await wait(7_000, signal)
      yield live({ lastTurnSettlement: { turnId: 'cont2', outcome: 'success' } })
      await wait(600_000, signal)
    }
    const pending = watchUntilReply({ watchTranscripts } as unknown as GrokConnectClient, {
      ...scope, conversationId: 'team-turn-subagents-rowless', afterMessageId: 'nonce', timeoutMs: 600_000, signal: controller.signal
    }).then(delivered, () => undefined)
    try {
      await vi.advanceTimersByTimeAsync(56_000)
      expect(delivered).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(4_000)
      expect(delivered).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        terminalIdle: true,
        messages: [expect.objectContaining({ messageId: 'grok_ack' }), expect.objectContaining({ messageId: 'grok_answer' })]
      }))
    } finally {
      controller.abort()
      await pending
      vi.useRealTimers()
    }
  })
})
