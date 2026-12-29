import type { Session } from 'electron'
import { afterEach, expect, it, vi } from 'vitest'
import {
  HarkConversationSyncState,
  combineHarkContent,
  formatPresentationMarkdown,
  isHarkMemberBusy,
  readHarkStream,
  watchHarkConversationSync
} from './harkClient'

const { sessionFetch } = vi.hoisted(() => ({ sessionFetch: vi.fn<typeof fetch>() }))
vi.mock('electron', () => ({ session: { fromPartition: () => ({ fetch: sessionFetch }) } }))
vi.mock('../webContentsViewManager', () => ({ partitionForAccount: (id: string) => id }))
vi.mock('../muse/accountProxy', () => ({ applyProxyToPartition: vi.fn() }))
vi.mock('node:timers/promises', () => ({
  setTimeout: (ms: number, value?: unknown, opts?: { signal?: AbortSignal }) =>
    new Promise((resolve, reject) => {
      if (opts?.signal?.aborted) return reject(opts.signal.reason)
      const onAbort = () => {
        clearTimeout(timer)
        reject(opts?.signal?.reason)
      }
      const timer = setTimeout(() => {
        opts?.signal?.removeEventListener('abort', onAbort)
        resolve(value)
      }, ms)
      opts?.signal?.addEventListener('abort', onAbort, { once: true })
    })
}))

afterEach(() => sessionFetch.mockReset())

const snapshot = (messages: Array<Record<string, unknown>>) => JSON.stringify({ type: 'snapshot', data: { messages } })
const patch = (id: string, fields: Record<string, unknown>) => JSON.stringify({
  type: 'patches', data: [{ op: 'message_update', id, fields }]
})
const encodeEvent = (frame: string) => new TextEncoder().encode(`data: ${frame}\n\n`)

function openStream(frames: string[] = []) {
  let stream!: ReadableStreamDefaultController<Uint8Array>
  const cancel = vi.fn()
  const body = new ReadableStream<Uint8Array>({
    start(controller) { stream = controller; for (const frame of frames) stream.enqueue(encodeEvent(frame)) },
    cancel
  })
  return { stream, cancel, response: new Response(body, { headers: { 'content-type': 'text/event-stream' } }) }
}

it('decodes split SSE records for the selected conversation and ignores heartbeat events', async () => {
  const chunks = ['event: ping\r\ndata: beat\r\n\r\ndata: {"text":"', 'line"}\ndata: part two\n\n']
  const fetch = vi.fn(async () => new Response(new ReadableStream({
    start(controller) {
      for (const part of chunks) controller.enqueue(new TextEncoder().encode(part))
      controller.close()
    }
  }), { headers: { 'Content-Type': 'text/event-stream' } }))
  const frames: string[] = []
  await readHarkStream({ fetch } as unknown as Session, 'fixture/thread', 'manager', 'initial',
    new AbortController().signal, (frame) => frames.push(frame))
  expect(frames).toEqual(['{"text":"line"}\npart two'])
  const url = new URL((fetch.mock.calls as unknown as [string][])[0]![0])
  expect(url.searchParams.get('conversationId')).toBe('fixture/thread')
})

it('keeps the current browser frame in the selected conversation as Hark updates its activity window', async () => {
  const { currentHarkBrowser } = await import('@shared/harkBrowserPreview')
  const state = new HarkConversationSyncState()
  state.applyFrame(JSON.stringify({ type: 'snapshot', data: {
    windows: { w: { panels: [
      { dispatchId: 'browser', kind: 'browser', status: 'active', title: 'Schedule', screenshot: { key: 'frame1' } },
      { dispatchId: 'old', kind: 'browser', status: 'completed', screenshot: { key: 'old-frame' } }
    ] } }
  } }))
  expect(currentHarkBrowser(state.extractPanels())).toMatchObject({ label: 'Schedule', screenshotKey: 'frame1' })
  state.applyFrame(JSON.stringify({ type: 'patches', data: [{
    op: 'panel_update', id: 'w', dispatchId: 'browser', fields: { screenshot: { key: 'frame2' } }
  }] }))
  expect(currentHarkBrowser(state.extractPanels())?.screenshotKey).toBe('frame2')
  state.applyFrame(JSON.stringify({ type: 'snapshot', data: {} }))
  expect(currentHarkBrowser(state.extractPanels())).toBeNull()
})

it('uses only SSE while it is live and honours the exact response ID and explicit job status', async () => {
  const sse = openStream([snapshot([
    { id: 'other', role: 'assistant', content: 'other send', jobStatus: 'completed' },
    { id: 'target', role: 'assistant', content: 'partial', isStreaming: false, jobStatus: 'running' }
  ])])
  sessionFetch.mockResolvedValueOnce(sse.response)
  const onUpdate = vi.fn()
  const reply = watchHarkConversationSync('account', 'project', { responseMessageId: 'target', onUpdate })
  await vi.waitFor(() => expect(onUpdate).toHaveBeenCalledOnce())
  expect(onUpdate.mock.calls[0]?.[0]).toMatchObject({ id: 'target', content: 'partial' })
  expect(onUpdate.mock.calls[0]?.[2]).toBe(false)
  expect(sessionFetch).toHaveBeenCalledOnce()
  sse.stream.enqueue(encodeEvent(patch('target', { content: 'final reply', jobStatus: 'completed', isStreaming: true })))
  await expect(reply).resolves.toMatchObject({ outcome: 'completed', reply: { id: 'target', content: 'final reply' } })
  expect(onUpdate.mock.calls.filter((call) => call[2])).toHaveLength(1)
  expect(sse.cancel).toHaveBeenCalledOnce()
  expect(sessionFetch).toHaveBeenCalledOnce()
})

it('cancels idle SSE before polling and keeps a lagging poll snapshot from rolling back live text', async () => {
  const sse = openStream([snapshot([{ id: 'target', content: 'long live reply', jobStatus: 'running' }])])
  sessionFetch.mockResolvedValueOnce(sse.response).mockImplementationOnce(async () => {
    expect(sse.cancel).toHaveBeenCalledOnce()
    return Response.json({ frames: [
      snapshot([{ id: 'target', content: 'long live', jobStatus: 'running' }]),
      patch('target', { content: 'long live reply finished', jobStatus: 'completed' })
    ] })
  })
  const texts: string[] = []
  await expect(watchHarkConversationSync('account', 'project', {
    responseMessageId: 'target', idleTimeoutMs: 25, onUpdate: (message) => texts.push(message.content)
  })).resolves.toMatchObject({ outcome: 'completed' })
  expect(texts).toEqual(['long live reply', 'long live reply', 'long live reply finished'])
  expect(sessionFetch.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual(['/api/sync/conversation', '/api/sync/poll'])
})

it('returns timeout without taking another send’s completed reply', async () => {
  const sse = openStream([snapshot([{ id: 'other', content: 'wrong send', jobStatus: 'completed' }])])
  sessionFetch.mockResolvedValueOnce(sse.response)
  const onUpdate = vi.fn()
  await expect(watchHarkConversationSync('account', 'project', {
    responseMessageId: 'missing', timeoutMs: 30, onUpdate
  })).resolves.toEqual({ reply: null, outcome: 'timed-out', target: 'missing' })
  expect(onUpdate).not.toHaveBeenCalled()
  expect(sessionFetch).toHaveBeenCalledOnce()
})

it.each(['cancelled', 'failed'] as const)('does not publish partial text as done on %s jobs', async (jobStatus) => {
  sessionFetch.mockResolvedValueOnce(openStream([snapshot([{ id: 'target', content: 'partial', jobStatus }])]).response)
  const onUpdate = vi.fn()
  await expect(watchHarkConversationSync('account', 'project', { responseMessageId: 'target', onUpdate }))
    .resolves.toMatchObject({ reply: null, outcome: jobStatus })
  expect(onUpdate).not.toHaveBeenCalled()
})

it('cancels the fallback retry wait when the observer aborts', async () => {
  sessionFetch.mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
  const controller = new AbortController()
  const reply = watchHarkConversationSync('account', 'project', { signal: controller.signal })
  await vi.waitFor(() => expect(sessionFetch).toHaveBeenCalledTimes(2))
  const fallback = sessionFetch.mock.calls[1]?.[1]?.signal
  controller.abort()
  await expect(reply).resolves.toMatchObject({ outcome: 'cancelled', reply: null })
  expect(fallback?.aborted).toBe(true)
  expect(sessionFetch).toHaveBeenCalledTimes(2)
})

it('does not mutate the caller-supplied afterMessageIds set when skipping blank completed placeholders', async () => {
  const sse = openStream([snapshot([
    { id: 'seed', role: 'assistant', content: 'Earlier', jobStatus: 'completed' },
    { id: 'blank', role: 'assistant', content: '', jobStatus: 'completed' },
    { id: 'real', role: 'assistant', content: 'Actual reply', jobStatus: 'completed' }
  ])])
  sessionFetch.mockResolvedValueOnce(sse.response)
  const callerIds = new Set(['seed'])
  await expect(watchHarkConversationSync('account', 'project', { afterMessageIds: callerIds }))
    .resolves.toMatchObject({ outcome: 'completed', reply: { id: 'real', content: 'Actual reply' } })
  expect([...callerIds]).toEqual(['seed'])
})

it('does not invalidate project history for narration-only frames', () => {
  const state = new HarkConversationSyncState()
  state.applyFrame(snapshot([{ id: 'one', content: 'hello' }]))
  const before = state.historyRevision
  expect(state.applyFrame(patch('one', { narration: 'Thinking' }))).toBe(true)
  expect(state.applyFrame(JSON.stringify({ type: 'patches', data: [{ op: 'active_activity_set', value: 'Working' }] }))).toBe(true)
  expect(state.historyRevision).toBe(before)
  expect(state.activeActivity).toBe('Working')
})

it('advances the fallback poll cursor even when a poll response has no frames array', async () => {
  vi.useFakeTimers()
  try {
    const sse = openStream()
    sessionFetch.mockResolvedValueOnce(sse.response)
      .mockResolvedValueOnce(Response.json({ cursor: 'c1', floor: 'f1' }))
      .mockResolvedValueOnce(Response.json({
        cursor: 'c2',
        floor: 'f1',
        frames: [patch('target', { content: 'incremental done', jobStatus: 'completed' })]
      }))

    const watched = watchHarkConversationSync('account', 'project', {
      responseMessageId: 'target', idleTimeoutMs: 15
    })
    await vi.advanceTimersByTimeAsync(1_300)
    await expect(watched).resolves.toMatchObject({ outcome: 'completed', reply: { id: 'target', content: 'incremental done' } })

    const pollUrls = sessionFetch.mock.calls
      .map(([url]) => new URL(String(url)))
      .filter((url) => url.pathname === '/api/sync/poll')
    expect(pollUrls).toHaveLength(2)
    expect(pollUrls[0]!.searchParams.get('first')).toBe('1')
    expect(pollUrls[1]!.searchParams.get('first')).toBeNull()
    expect(pollUrls[1]!.searchParams.get('cursor')).toBe('c1')
    expect(pollUrls[1]!.searchParams.get('floor')).toBe('f1')
  } finally {
    vi.useRealTimers()
  }
})

it('backs off on transient poll failures and stops immediately on 401 instead of polling until timeout', async () => {
  vi.useFakeTimers()
  try {
    sessionFetch.mockResolvedValueOnce(new Response('unauthorized', { status: 401 }))
    await expect(watchHarkConversationSync('account', 'project', {
      responseMessageId: 'target', timeoutMs: 60_000
    })).rejects.toMatchObject({ name: 'HarkApiError', status: 401 })
    expect(sessionFetch).toHaveBeenCalledOnce()

    sessionFetch.mockReset()
    const controller = new AbortController()
    sessionFetch.mockImplementation(async () => new Response(null, { status: 503 }))
    const watched = watchHarkConversationSync('account', 'project', {
      responseMessageId: 'target', timeoutMs: 60_000, signal: controller.signal
    })
    const pollCalls = () => sessionFetch.mock.calls.filter(([url]) => String(url).includes('/api/sync/poll')).length
    // Each pollHarkConversation GET retries 503 twice inside harkFetch (350ms + 700ms = 1.05s).
    await vi.advanceTimersByTimeAsync(1_100)
    expect(pollCalls()).toBe(3)
    // Round 2 waits 1.2s after round 1 finished (starts at ~2.25s, finishes at ~3.3s).
    await vi.advanceTimersByTimeAsync(1_000)
    expect(pollCalls()).toBe(3)
    await vi.advanceTimersByTimeAsync(1_250)
    expect(pollCalls()).toBe(6)
    // Round 3 backs off to 2.4s: still waiting at +1.5s, fires by +2.5s.
    await vi.advanceTimersByTimeAsync(1_500)
    expect(pollCalls()).toBe(6)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(pollCalls()).toBeGreaterThan(6)
    controller.abort()
    await expect(watched).resolves.toMatchObject({ outcome: 'cancelled' })
  } finally {
    vi.useRealTimers()
  }
})

it('clears stale jobStatus when message_update sends null or empty string and completes cleanly', async () => {
  const state = new HarkConversationSyncState()
  state.applyFrame(snapshot([{ id: 'm1', role: 'assistant', content: 'working', isStreaming: true, jobStatus: 'running' }]))
  state.applyFrame(patch('m1', { jobStatus: '', isStreaming: false, content: 'Cleared via empty' }))
  expect(state.messages.get('m1')?.jobStatus).toBeUndefined()

  const sse = openStream([snapshot([
    { id: 'target', role: 'assistant', content: 'Working…', isStreaming: true, jobStatus: 'running' }
  ])])
  sessionFetch.mockResolvedValueOnce(sse.response)
  const onUpdate = vi.fn()
  const watched = watchHarkConversationSync('account', 'project', {
    responseMessageId: 'target',
    onUpdate
  })
  await vi.waitFor(() => expect(onUpdate).toHaveBeenCalledOnce())
  sse.stream.enqueue(encodeEvent(patch('target', { jobStatus: null, isStreaming: false, content: 'Done' })))
  await expect(watched).resolves.toMatchObject({
    outcome: 'completed',
    reply: { id: 'target', content: 'Done' }
  })
  expect(onUpdate.mock.calls.filter((call) => call[2])).toHaveLength(1)
})

it('re-syncs with a fresh first=1 snapshot after consecutive empty incremental polls', async () => {
  vi.useFakeTimers()
  try {
    const sse = openStream([snapshot([
      { id: 'target', role: 'assistant', content: 'Working…', isStreaming: true, jobStatus: 'running' }
    ])])
    sessionFetch.mockResolvedValueOnce(sse.response)
      // Poll 0: first=1 initial fallback snapshot (still running)
      .mockResolvedValueOnce(Response.json({
        cursor: 'c1',
        floor: 'f1',
        frames: [snapshot([{ id: 'target', role: 'assistant', content: 'Working…', isStreaming: true, jobStatus: 'running' }])]
      }))
      // Poll 1: empty incremental poll (idlePolls = 1)
      .mockResolvedValueOnce(Response.json({ cursor: 'c1', floor: 'f1', frames: [] }))
      // Poll 2: empty incremental poll (idlePolls = 2 -> triggers resync on next poll)
      .mockResolvedValueOnce(Response.json({ cursor: 'c1', floor: 'f1', frames: [] }))
      // Poll 3: fresh first=1 snapshot recovers completed reply
      .mockResolvedValueOnce(Response.json({
        cursor: 'c2',
        floor: 'f2',
        frames: [snapshot([{ id: 'target', role: 'assistant', content: 'Recovered reply', jobStatus: 'completed' }])]
      }))

    const watched = watchHarkConversationSync('account', 'project', {
      responseMessageId: 'target',
      idleTimeoutMs: 15,
      resyncAfterIdlePolls: 2,
      timeoutMs: 60_000
    })

    await vi.advanceTimersByTimeAsync(4_000)
    await expect(watched).resolves.toMatchObject({
      outcome: 'completed',
      reply: { id: 'target', content: 'Recovered reply' }
    })

    const pollUrls = sessionFetch.mock.calls
      .map(([url]) => new URL(String(url)))
      .filter((url) => url.pathname === '/api/sync/poll')
    expect(pollUrls).toHaveLength(4)
    expect(pollUrls[0]!.searchParams.get('first')).toBe('1')
    expect(pollUrls[1]!.searchParams.get('first')).toBeNull()
    expect(pollUrls[1]!.searchParams.get('cursor')).toBe('c1')
    expect(pollUrls[2]!.searchParams.get('first')).toBeNull()
    expect(pollUrls[3]!.searchParams.get('first')).toBe('1')
    expect(pollUrls[3]!.searchParams.get('cursor')).toBeNull()
    expect(pollUrls[3]!.searchParams.get('floor')).toBeNull()
    expect(pollUrls[3]!.searchParams.get('manager')).not.toBe(pollUrls[0]!.searchParams.get('manager'))
  } finally {
    vi.useRealTimers()
  }
})

it('recovers when Hark posts the final completed reply in a newer assistant message after responseMessageId', async () => {
  const sse = openStream([snapshot([
    { id: 'old', role: 'assistant', content: 'Old answer', jobStatus: 'completed' },
    { id: 'target', role: 'assistant', content: '', isStreaming: false },
    { id: 'progress', role: 'assistant', content: 'Checking repo…', jobStatus: 'completed' },
    { id: 'working', role: 'assistant', content: '', isStreaming: true, jobStatus: 'running' }
  ])])
  sessionFetch.mockResolvedValueOnce(sse.response)
  const onUpdate = vi.fn()
  const afterIds = new Set(['old'])
  const watched = watchHarkConversationSync('account', 'project', {
    responseMessageId: 'target',
    afterMessageIds: afterIds,
    onUpdate
  })

  // While 'working' is still running, do not complete on 'progress' or 'old'.
  await new Promise((resolve) => setTimeout(resolve, 20))
  expect(onUpdate.mock.calls.filter((call) => call[2])).toHaveLength(0)

  // Once the newer assistant message finishes, promote and complete cleanly.
  sse.stream.enqueue(encodeEvent(patch('working', { content: 'Final answer', isStreaming: false, jobStatus: 'completed' })))
  await expect(watched).resolves.toMatchObject({
    outcome: 'completed',
    reply: { id: 'working', content: 'Final answer' }
  })
  expect(onUpdate.mock.calls.filter((call) => call[2])).toHaveLength(1)
  expect([...afterIds]).toEqual(['old'])
})

it('does not promote an older reply or a running turn progress line when responseMessageId has not completed', async () => {
  const sse = openStream([snapshot([
    { id: 'old', role: 'assistant', content: 'Old answer', jobStatus: 'completed' },
    { id: 'progress', role: 'assistant', content: 'Still working on it', jobStatus: 'completed' },
    { id: 'target', role: 'assistant', content: 'Streaming…', isStreaming: true, jobStatus: 'running' }
  ])])
  sessionFetch.mockResolvedValueOnce(sse.response)
  const onUpdate = vi.fn()
  await expect(watchHarkConversationSync('account', 'project', {
    responseMessageId: 'target',
    afterMessageIds: new Set(['old']),
    timeoutMs: 30,
    onUpdate
  })).resolves.toEqual({ reply: null, outcome: 'timed-out', target: 'target' })
  expect(onUpdate.mock.calls.filter((call) => call[2])).toHaveLength(0)
})

it('preserves both framing content and text_template presentation in snapshot messages', () => {
  const framing = "Here it is in your usual short lines. Send it yourself, or say the word and I'll send it from your WhatsApp."
  const draftBody = 'hey\nyou free around 5?\nwant to catch up quickly'
  const state = new HarkConversationSyncState()
  state.applyFrame(snapshot([{
    id: 'm1',
    role: 'assistant',
    content: framing,
    presentation: {
      kind: 'text_template',
      text_template: {
        title: 'WhatsApp to Harshwardhan',
        body: draftBody
      }
    },
    jobStatus: 'completed'
  }]))

  const msg = state.messages.get('m1')
  expect(msg?.content).toBe(`${framing}\n\n**WhatsApp to Harshwardhan**\n\n${draftBody}`)
})

it('combines content and presentation across message_update patches in any order without overwriting or duplicating', () => {
  const framing = 'Here it is in your usual short lines.'
  const pres = {
    kind: 'text_template',
    text_template: { title: 'WhatsApp to Harshwardhan', body: 'hey\nfree at 5?' }
  }
  const expected = `${framing}\n\n**WhatsApp to Harshwardhan**\n\nhey\nfree at 5?`

  // 1) content first, then presentation, then repeated presentation patch
  const state1 = new HarkConversationSyncState()
  state1.applyFrame(snapshot([{ id: 'm1', role: 'assistant', content: framing, isStreaming: true }]))
  state1.applyFrame(patch('m1', { presentation: pres, isStreaming: false, jobStatus: 'completed' }))
  expect(state1.messages.get('m1')?.content).toBe(expected)
  state1.applyFrame(patch('m1', { presentation: pres }))
  expect(state1.messages.get('m1')?.content).toBe(expected)

  // 2) both content and presentation in the same message_update patch
  const state2 = new HarkConversationSyncState()
  state2.applyFrame(snapshot([{ id: 'm2', role: 'assistant', content: '', isStreaming: true }]))
  state2.applyFrame(patch('m2', { content: framing, presentation: pres, isStreaming: false, jobStatus: 'completed' }))
  expect(state2.messages.get('m2')?.content).toBe(expected)

  // 3) presentation arrives before content
  const state3 = new HarkConversationSyncState()
  state3.applyFrame(snapshot([{ id: 'm3', role: 'assistant', content: '', presentation: pres, isStreaming: true }]))
  expect(state3.messages.get('m3')?.content).toBe('**WhatsApp to Harshwardhan**\n\nhey\nfree at 5?')
  state3.applyFrame(patch('m3', { content: framing, isStreaming: false, jobStatus: 'completed' }))
  expect(state3.messages.get('m3')?.content).toBe(expected)

  // Pure helper idempotence
  expect(combineHarkContent(expected, '**WhatsApp to Harshwardhan**\n\nhey\nfree at 5?')).toBe(expected)
  expect(combineHarkContent('', '  **Draft**\n\nhi  ')).toBe('**Draft**\n\nhi')
  expect(combineHarkContent('only text', '   ')).toBe('only text')
})

it('formats multi-line text_template/draft messages, cards, generic fallbacks, and array presentations', () => {
  const state = new HarkConversationSyncState()
  state.applyFrame(snapshot([{
    id: 'm1',
    role: 'assistant',
    content: 'Two options for you:',
    presentations: [
      {
        kind: 'whatsapp',
        whatsapp: {
          title: 'WhatsApp',
          to: 'Harshwardhan',
          messages: ['hey', 'running 10 mins late', 'see you soon']
        }
      },
      {
        kind: 'draft',
        draft: {
          to: 'alex@example.com',
          subject: 'Quick check-in',
          lines: ['Hi Alex,', 'Are we still on for 3pm?']
        }
      }
    ]
  }]))

  expect(state.messages.get('m1')?.content).toBe(
    [
      'Two options for you:',
      '**WhatsApp** (To: Harshwardhan)\n\nhey\nrunning 10 mins late\nsee you soon',
      '**To: alex@example.com**\nSubject: Quick check-in\n\nHi Alex,\nAre we still on for 3pm?'
    ].join('\n\n')
  )

  expect(formatPresentationMarkdown({
    kind: 'cards',
    title: 'Options',
    cards: [
      { title: 'Option A', body: 'Ship today' },
      { title: 'Option B', text: 'Ship Monday' }
    ]
  })).toBe('### Options\n\n**Option A**\nShip today\n\n**Option B**\nShip Monday')

  expect(formatPresentationMarkdown({
    kind: 'custom_callout',
    custom_callout: { title: 'Note', text: 'Keep it concise' }
  })).toBe('**Note**\n\nKeep it concise')
})

it('keeps media presentations (image, gallery, artifact) in artifacts without polluting text content', () => {
  const state = new HarkConversationSyncState()
  state.applyFrame(snapshot([
    {
      id: 'img1',
      role: 'assistant',
      content: 'Rendered image',
      presentation: {
        kind: 'image',
        image: { url: 'https://cdn.example.com/pic.png', title: 'pic.png', text: 'do not append' }
      }
    },
    {
      id: 'gal1',
      role: 'assistant',
      content: '',
      presentation: {
        kind: 'gallery',
        gallery: {
          items: [
            { url: 'https://cdn.example.com/1.png', name: '1.png' },
            { url: 'https://cdn.example.com/2.png', name: '2.png' }
          ]
        }
      }
    },
    {
      id: 'art1',
      role: 'assistant',
      content: 'Attached report',
      presentation: {
        kind: 'artifact',
        artifact: { s3Key: 'files/report.pdf', name: 'report.pdf', body: 'ignore media body' }
      }
    }
  ]))

  const img = state.messages.get('img1')
  expect(img?.content).toBe('Rendered image')
  expect(img?.artifacts).toHaveLength(1)
  expect(img?.artifacts?.[0]).toMatchObject({ downloadUrl: 'https://cdn.example.com/pic.png' })

  const gal = state.messages.get('gal1')
  expect(gal?.content).toBe('')
  expect(gal?.artifacts).toHaveLength(2)

  const art = state.messages.get('art1')
  expect(art?.content).toBe('Attached report')
  expect(art?.artifacts).toHaveLength(1)
  expect(art?.artifacts?.[0]).toMatchObject({ s3Key: 'files/report.pdf', name: 'report.pdf' })
})

it('does not complete when a browser tool is running even if jobStatus is completed, keeps isHarkMemberBusy true, and emits one completion on final text', async () => {
  const sse = openStream([snapshot([
    { id: 'old', role: 'assistant', content: 'Previous turn', jobStatus: 'completed' },
    {
      id: 'target',
      role: 'assistant',
      content: '',
      isStreaming: false,
      jobStatus: 'completed',
      toolCalls: [{ dispatchId: 'b1', toolName: 'browser', status: 'running' }]
    }
  ])])
  sessionFetch.mockResolvedValueOnce(sse.response)
  const onUpdate = vi.fn()
  const watched = watchHarkConversationSync('acc_hark_tool', 'proj_browser', {
    responseMessageId: 'target',
    afterMessageIds: new Set(['old']),
    onUpdate
  })

  await vi.waitFor(() => expect(onUpdate).toHaveBeenCalled())
  expect(onUpdate.mock.calls.filter((call) => call[2])).toHaveLength(0)
  expect(isHarkMemberBusy('acc_hark_tool', 'proj_browser')).toBe(true)

  // Interim status text while browser tool is still pending must not complete the turn either.
  sse.stream.enqueue(encodeEvent(JSON.stringify({
    type: 'patches',
    data: [
      { op: 'tool_update', id: 'target', dispatchId: 'b1', fields: { status: 'pending' } },
      { op: 'message_update', id: 'target', fields: { content: 'Still loading page…', jobStatus: 'completed' } }
    ]
  })))
  await new Promise((resolve) => setTimeout(resolve, 20))
  expect(onUpdate.mock.calls.filter((call) => call[2])).toHaveLength(0)
  expect(isHarkMemberBusy('acc_hark_tool', 'proj_browser')).toBe(true)

  // Final terminal event: tool completes and final text lands -> exactly one completion.
  sse.stream.enqueue(encodeEvent(JSON.stringify({
    type: 'patches',
    data: [
      { op: 'tool_update', id: 'target', dispatchId: 'b1', fields: { status: 'completed' } },
      { op: 'message_update', id: 'target', fields: { content: 'Browser verified: eligible.', isStreaming: false, jobStatus: 'completed' } }
    ]
  })))

  await expect(watched).resolves.toMatchObject({
    outcome: 'completed',
    reply: { id: 'target', content: 'Browser verified: eligible.' }
  })
  const terminalCalls = onUpdate.mock.calls.filter((call) => call[2])
  expect(terminalCalls).toHaveLength(1)
  expect(terminalCalls[0]?.[0]).toMatchObject({ id: 'target', content: 'Browser verified: eligible.' })
  expect(isHarkMemberBusy('acc_hark_tool', 'proj_browser')).toBe(false)
})

it('does not complete on an interim message while a subsequent turn message is running a tool, then completes once with the final message', async () => {
  const sse = openStream([snapshot([
    { id: 'old', role: 'assistant', content: 'Old', jobStatus: 'completed' },
    { id: 'target', role: 'assistant', content: 'Opening browser…', isStreaming: false, jobStatus: 'completed' },
    {
      id: 'm2',
      role: 'assistant',
      content: '',
      isStreaming: true,
      jobStatus: 'running',
      toolCalls: [{ dispatchId: 'b2', toolName: 'browser', status: 'running' }]
    }
  ])])
  sessionFetch.mockResolvedValueOnce(sse.response)
  const onUpdate = vi.fn()
  const watched = watchHarkConversationSync('acc_hark_multi', 'proj_multi', {
    responseMessageId: 'target',
    afterMessageIds: new Set(['old']),
    onUpdate
  })

  await vi.waitFor(() => expect(onUpdate).toHaveBeenCalled())
  expect(onUpdate.mock.calls.filter((call) => call[2])).toHaveLength(0)
  expect(isHarkMemberBusy('acc_hark_multi', 'proj_multi')).toBe(true)

  sse.stream.enqueue(encodeEvent(JSON.stringify({
    type: 'patches',
    data: [
      { op: 'tool_update', id: 'm2', dispatchId: 'b2', fields: { status: 'completed' } },
      { op: 'message_update', id: 'm2', fields: { content: 'Final browser report.', isStreaming: false, jobStatus: 'completed' } }
    ]
  })))

  await expect(watched).resolves.toMatchObject({
    outcome: 'completed',
    reply: { id: 'm2', content: 'Final browser report.' }
  })
  const terminalCalls = onUpdate.mock.calls.filter((call) => call[2])
  expect(terminalCalls).toHaveLength(1)
  expect(terminalCalls[0]?.[0]).toMatchObject({ id: 'm2', content: 'Final browser report.' })
  expect(isHarkMemberBusy('acc_hark_multi', 'proj_multi')).toBe(false)
})

it('does not emit empty completion when a tool transitions to completed without text or terminal jobStatus', async () => {
  const sse = openStream([snapshot([
    {
      id: 'target',
      role: 'assistant',
      content: '',
      toolCalls: [{ dispatchId: 'b3', toolName: 'browser', status: 'running' }]
    }
  ])])
  sessionFetch.mockResolvedValueOnce(sse.response)
  const onUpdate = vi.fn()
  const watched = watchHarkConversationSync('acc_hark_toolonly', 'proj_toolonly', {
    responseMessageId: 'target',
    onUpdate
  })

  await vi.waitFor(() => expect(onUpdate).toHaveBeenCalled())
  sse.stream.enqueue(encodeEvent(JSON.stringify({
    type: 'patches',
    data: [{ op: 'tool_update', id: 'target', dispatchId: 'b3', fields: { status: 'completed' } }]
  })))
  await new Promise((resolve) => setTimeout(resolve, 20))
  expect(onUpdate.mock.calls.filter((call) => call[2])).toHaveLength(0)
  expect(isHarkMemberBusy('acc_hark_toolonly', 'proj_toolonly')).toBe(true)

  sse.stream.enqueue(encodeEvent(patch('target', { content: 'Synthesized final answer.', isStreaming: false, jobStatus: 'completed' })))
  await expect(watched).resolves.toMatchObject({
    outcome: 'completed',
    reply: { id: 'target', content: 'Synthesized final answer.' }
  })
  expect(onUpdate.mock.calls.filter((call) => call[2])).toHaveLength(1)
})

// --- Dec 27 real smoke regression: tool finished, final answer arrives later in a new message ---
const addMessage = (id: string, value: Record<string, unknown>) => JSON.stringify({
  type: 'patches', data: [{ op: 'message_add', id, value }]
})

it('real smoke repro: a terminal tool-only message never completes empty; the later final message completes once', async () => {
  const sse = openStream([snapshot([
    { id: 'old', role: 'assistant', content: 'Previous turn', jobStatus: 'completed' },
    {
      id: 'target', role: 'assistant', content: '', isStreaming: false, jobStatus: 'completed',
      toolCalls: [{ dispatchId: 'b9', toolName: 'browser', status: 'completed' }]
    }
  ])])
  sessionFetch.mockResolvedValueOnce(sse.response)
  const onUpdate = vi.fn()
  const watched = watchHarkConversationSync('acc_smoke', 'proj_smoke', {
    responseMessageId: 'target', afterMessageIds: new Set(['old']),
    settleWindowMs: 40, noTextSettleWindowMs: 400, onUpdate
  })
  // Well past the short window: still no completion, still busy (Hark is composing silently).
  await new Promise((resolve) => setTimeout(resolve, 150))
  expect(onUpdate.mock.calls.filter((call) => call[2])).toHaveLength(0)
  expect(isHarkMemberBusy('acc_smoke', 'proj_smoke')).toBe(true)

  sse.stream.enqueue(encodeEvent(addMessage('final', {
    role: 'assistant', content: 'The page title is Example Domain.', isStreaming: false, jobStatus: 'completed'
  })))
  await expect(watched).resolves.toMatchObject({
    outcome: 'completed', reply: { id: 'final', content: 'The page title is Example Domain.' }
  })
  const terminal = onUpdate.mock.calls.filter((call) => call[2])
  expect(terminal).toHaveLength(1)
  expect(terminal[0]?.[0]).toMatchObject({ id: 'final' })
  expect(isHarkMemberBusy('acc_smoke', 'proj_smoke')).toBe(false)
})

it('a final text without a terminal jobStatus completes after the short quiet window, with the text', async () => {
  const sse = openStream([snapshot([
    { id: 'target', role: 'assistant', content: '', toolCalls: [{ dispatchId: 'b10', toolName: 'browser', status: 'completed' }] }
  ])])
  sessionFetch.mockResolvedValueOnce(sse.response)
  const onUpdate = vi.fn()
  const watched = watchHarkConversationSync('acc_settle', 'proj_settle', {
    responseMessageId: 'target', settleWindowMs: 40, noTextSettleWindowMs: 5_000, onUpdate
  })
  await vi.waitFor(() => expect(onUpdate).toHaveBeenCalled())
  sse.stream.enqueue(encodeEvent(addMessage('m2', { role: 'assistant', content: 'Done: Example Domain', isStreaming: false })))
  await expect(watched).resolves.toMatchObject({ outcome: 'completed', reply: { id: 'm2', content: 'Done: Example Domain' } })
  expect(onUpdate.mock.calls.filter((call) => call[2])).toHaveLength(1)
})

it('text written before the last tool call is not treated as the final answer', async () => {
  const sse = openStream([snapshot([
    { id: 'target', role: 'assistant', content: 'Opening the browser now.', isStreaming: false, jobStatus: 'completed' },
    { id: 'm2', role: 'assistant', content: '', isStreaming: false, jobStatus: 'completed',
      toolCalls: [{ dispatchId: 'b11', toolName: 'browser', status: 'completed' }] }
  ])])
  sessionFetch.mockResolvedValueOnce(sse.response)
  const onUpdate = vi.fn()
  const watched = watchHarkConversationSync('acc_before', 'proj_before', {
    responseMessageId: 'target', settleWindowMs: 40, noTextSettleWindowMs: 400, onUpdate
  })
  await new Promise((resolve) => setTimeout(resolve, 150))
  expect(onUpdate.mock.calls.filter((call) => call[2])).toHaveLength(0)
  sse.stream.enqueue(encodeEvent(addMessage('m3', { role: 'assistant', content: 'Title: Example Domain', isStreaming: false, jobStatus: 'completed' })))
  await expect(watched).resolves.toMatchObject({ outcome: 'completed', reply: { id: 'm3', content: 'Title: Example Domain' } })
  expect(onUpdate.mock.calls.filter((call) => call[2])).toHaveLength(1)
})

it('an active Hark activity keeps a text reply from completing on the short window', async () => {
  const sse = openStream([JSON.stringify({ type: 'snapshot', data: {
    activeActivity: 'Running browser',
    messages: [
      { id: 'target', role: 'assistant', content: '', toolCalls: [{ dispatchId: 'b12', toolName: 'browser', status: 'completed' }] },
      { id: 'm2', role: 'assistant', content: 'Partial note', isStreaming: false }
    ]
  } })])
  sessionFetch.mockResolvedValueOnce(sse.response)
  const onUpdate = vi.fn()
  const watched = watchHarkConversationSync('acc_activity', 'proj_activity', {
    responseMessageId: 'target', settleWindowMs: 40, noTextSettleWindowMs: 5_000, onUpdate
  })
  await new Promise((resolve) => setTimeout(resolve, 150))
  expect(onUpdate.mock.calls.filter((call) => call[2])).toHaveLength(0)
  sse.stream.enqueue(encodeEvent(JSON.stringify({ type: 'patches', data: [
    { op: 'active_activity_set', value: null },
    { op: 'message_update', id: 'm2', fields: { content: 'Final: Example Domain', jobStatus: 'completed' } }
  ] })))
  await expect(watched).resolves.toMatchObject({ outcome: 'completed', reply: { id: 'm2', content: 'Final: Example Domain' } })
})

it('a tool turn where Hark never writes text ends after the long quiet window instead of hanging', async () => {
  const sse = openStream([snapshot([
    { id: 'target', role: 'assistant', content: '', jobStatus: 'completed', toolCalls: [{ dispatchId: 'b13', toolName: 'browser', status: 'completed' }] }
  ])])
  sessionFetch.mockResolvedValueOnce(sse.response)
  const onUpdate = vi.fn()
  const started = Date.now()
  await expect(watchHarkConversationSync('acc_notext', 'proj_notext', {
    responseMessageId: 'target', settleWindowMs: 20, noTextSettleWindowMs: 150, onUpdate
  })).resolves.toMatchObject({ outcome: 'completed', reply: { id: 'target' } })
  expect(Date.now() - started).toBeGreaterThanOrEqual(140)
  expect(onUpdate.mock.calls.filter((call) => call[2])).toHaveLength(1)
})

it('Dec 28 repro: a multi-bubble Hark reply publishes every bubble, not only the last', async () => {
  // Shape captured from Hark's sync stream on Dec 28 (hark-watch-trace): the response id is an
  // empty placeholder; each chat bubble is its own assistant message after it.
  const user = { id: 'u1', role: 'user', content: 'reply in two bubbles' }
  const sse = openStream([snapshot([user, { id: 'target', role: 'assistant', content: '', jobStatus: 'running', isStreaming: true }])])
  sessionFetch.mockResolvedValueOnce(sse.response)
  const seen: Array<[string, boolean]> = []
  const reply = watchHarkConversationSync('account', 'project', {
    responseMessageId: 'target',
    onUpdate: (message, _state, done) => seen.push([message.content, done])
  })
  await vi.waitFor(() => expect(seen.length).toBeGreaterThan(0))
  sse.stream.enqueue(encodeEvent(snapshot([
    user,
    { id: 'target', role: 'assistant', content: '', jobStatus: 'running', isStreaming: true },
    { id: 'b1', role: 'assistant', content: 'alpha' }
  ])))
  sse.stream.enqueue(encodeEvent(snapshot([
    user,
    { id: 'target', role: 'assistant', content: '', jobStatus: 'completed', isStreaming: false },
    { id: 'b1', role: 'assistant', content: 'alpha' },
    { id: 'b2', role: 'assistant', content: 'beta' }
  ])))
  await expect(reply).resolves.toMatchObject({ outcome: 'completed', reply: { id: 'b2', content: 'beta' } })
  const published = seen.filter(([content]) => content).map(([content]) => content)
  expect(published).toContain('alpha')
  expect(published.indexOf('alpha')).toBeLessThan(published.lastIndexOf('beta'))
  expect(seen.filter(([, done]) => done)).toEqual([['beta', true]])
})

// Live round 64/65 (matrix-4): Freeze a Hark sleep turn, then send the next prompt. Hark answers
// /messages/send with { messageId: <our user message>, redirected: true } and routes the message into
// the still-running job, so our responseMessageId never appears; the reply is a send_bubble whose
// triggeredByMessageId is our user message, while the old job keeps posting messages for its own user
// message. The watch follows triggeredByMessageId and ignores the old turn.
it('redirected send: completes with the bubble triggered by our user message, not the old turn', async () => {
  const sse = openStream([snapshot([
    { id: '17fc83f0', role: 'user', content: 'round 64 sleep', source: 'web' },
    { id: '241d6456', role: 'assistant', content: '', isStreaming: true, jobStatus: 'running', triggeredByMessageId: '17fc83f0' },
    { id: '1e016c34', role: 'user', content: 'round 65 fig', source: 'web' }
  ])])
  sessionFetch.mockResolvedValueOnce(sse.response)
  const onUpdate = vi.fn()
  const watched = watchHarkConversationSync('acc_redirect', 'proj_redirect', {
    responseMessageId: '88e61fd8',
    triggeredByMessageId: '1e016c34',
    settleWindowMs: 30,
    timeoutMs: 1_500,
    onUpdate
  } as Parameters<typeof watchHarkConversationSync>[2])
  sse.stream.enqueue(encodeEvent(JSON.stringify({ type: 'patches', data: [
    { op: 'message_update', id: '241d6456', fields: { isStreaming: false, jobStatus: 'completed' } },
    { op: 'message_add', id: '5b83e395', message: { id: '5b83e395', role: 'assistant', content: '', isStreaming: true, jobStatus: 'running', triggeredByMessageId: '17fc83f0' } }
  ] })))
  sse.stream.enqueue(encodeEvent(snapshot([
    { id: '17fc83f0', role: 'user', content: 'round 64 sleep', source: 'web' },
    { id: '241d6456', role: 'assistant', content: '', isStreaming: false, jobStatus: 'completed', triggeredByMessageId: '17fc83f0' },
    { id: '1e016c34', role: 'user', content: 'round 65 fig', source: 'web' },
    { id: '5b83e395', role: 'assistant', content: '', isStreaming: true, jobStatus: 'running', triggeredByMessageId: '17fc83f0' },
    { id: '4cecaf52', role: 'assistant', content: 'fig', isStreaming: false, source: 'send_bubble', triggeredByMessageId: '1e016c34' },
    { id: 'f4a4389e', role: 'assistant', content: 'Running the sleep now.', isStreaming: false, source: 'send_bubble', triggeredByMessageId: '17fc83f0' }
  ])))
  await expect(watched).resolves.toMatchObject({ outcome: 'completed', reply: { id: '4cecaf52', content: 'fig' } })
  const terminal = onUpdate.mock.calls.filter((call) => call[2])
  expect(terminal).toHaveLength(1)
  expect(onUpdate.mock.calls.every((call) => call[0].id === '4cecaf52')).toBe(true)
})

it('parses inputNeeded and input_needed from snapshots and message_update patches', () => {
  const state = new HarkConversationSyncState()
  state.applyFrame(snapshot([
    { id: 'm1', role: 'assistant', content: 'Which option?', isStreaming: false, inputNeeded: true },
    { id: 'm2', role: 'assistant', content: 'Snake case', isStreaming: false, input_needed: true },
    { id: 'm3', role: 'assistant', content: 'Pending', isStreaming: true }
  ]))
  expect(state.messages.get('m1')?.inputNeeded).toBe(true)
  expect(state.messages.get('m2')?.inputNeeded).toBe(true)
  expect(state.messages.get('m3')?.inputNeeded).toBeUndefined()

  state.applyFrame(patch('m3', { content: 'Need your OK', isStreaming: false, inputNeeded: true }))
  expect(state.messages.get('m3')?.inputNeeded).toBe(true)
})

it('Dec 29 live repro: waiting_for_input tool waits across the child_ag gap, then settles promptly on inputNeeded reply', async () => {
  const interimText = 'I opened the dashboard and started running the verification flow; one moment while I check.' // 91 chars
  const finalQuestion = 'I reached the confirmation step and need your input before continuing. ' + 'q'.repeat(415) // 486 chars

  const sse = openStream([snapshot([
    { id: '4073e51b', role: 'user', content: 'run the check', source: 'web' },
    {
      id: 'aaa53074',
      role: 'assistant',
      content: '',
      isStreaming: false,
      toolCalls: [{ dispatchId: 'tc_1', toolName: 'browser', status: 'running' }]
    },
    { id: 'ba4035e4', role: 'assistant', content: interimText, isStreaming: false, source: 'send_bubble', triggeredByMessageId: '4073e51b' },
    { id: 'ae6c2204', role: 'assistant', content: '', isStreaming: false }
  ])])
  sessionFetch.mockResolvedValueOnce(sse.response)

  const seen: Array<{ id: string; done: boolean; textLen: number; toolStatuses?: string[] }> = []
  const watched = watchHarkConversationSync('acc_dec29_watch', 'bda6c4eb', {
    responseMessageId: 'aaa53074',
    settleWindowMs: 250,
    noTextSettleWindowMs: 1_500,
    timeoutMs: 5_000,
    onUpdate: (msg, _state, done) => {
      seen.push({
        id: msg.id,
        done,
        textLen: msg.content.length,
        toolStatuses: msg.toolCalls?.map((t) => t.status)
      })
    }
  })

  await vi.waitFor(() => expect(seen.length).toBeGreaterThan(0))

  // 12:23:11.445: tool flips running -> waiting_for_input while only the stale 87-char ba4035e4 exists.
  sse.stream.enqueue(encodeEvent(JSON.stringify({
    type: 'patches',
    data: [{ op: 'tool_update', id: 'aaa53074', dispatchId: 'tc_1', fields: { status: 'waiting_for_input' } }]
  })))

  // Must NOT settle prematurely during the 2.6s (simulated 100ms < 250ms settle window) gap with only ba4035e4.
  await new Promise((r) => setTimeout(r, 100))
  expect(seen.filter((s) => s.done)).toHaveLength(0)
  expect(isHarkMemberBusy('acc_dec29_watch', 'bda6c4eb')).toBe(true)

  // 12:23:14.068: child agent 55b942b9 starts running -> cancels settle timer and follows active child run.
  sse.stream.enqueue(encodeEvent(addMessage('55b942b9', {
    role: 'assistant',
    content: '',
    isStreaming: true,
    jobStatus: 'running',
    source: 'child_ag',
    triggeredByMessageId: '4073e51b'
  })))

  // Wait past the original 250ms settle window to prove the settle timer was cancelled.
  await new Promise((r) => setTimeout(r, 220))
  expect(seen.filter((s) => s.done)).toHaveLength(0)

  // 12:23:23.766 -> 12:23:24.180: 57d6a0e3 (inputNeeded: true, 486 chars) arrives, 55b942b9 completes, 6a0b377e runs.
  sse.stream.enqueue(encodeEvent(JSON.stringify({
    type: 'patches',
    data: [
      {
        op: 'message_add',
        id: '57d6a0e3',
        value: {
          role: 'assistant',
          content: finalQuestion,
          isStreaming: false,
          inputNeeded: true,
          source: 'send_bubble',
          triggeredByMessageId: '4073e51b'
        }
      },
      { op: 'message_update', id: '55b942b9', fields: { isStreaming: false, jobStatus: 'completed' } },
      {
        op: 'message_add',
        id: '6a0b377e',
        value: {
          role: 'assistant',
          content: '',
          isStreaming: true,
          jobStatus: 'running',
          source: 'child_ag',
          triggeredByMessageId: '4073e51b'
        }
      }
    ]
  })))

  await new Promise((r) => setTimeout(r, 40))
  expect(seen.filter((s) => s.done)).toHaveLength(0)

  // 12:23:26.899: 6a0b377e completes -> settles immediately with 57d6a0e3 (no settle delay or timeout).
  const completedAt = Date.now()
  sse.stream.enqueue(encodeEvent(patch('6a0b377e', { isStreaming: false, jobStatus: 'completed' })))

  await expect(watched).resolves.toMatchObject({
    outcome: 'completed',
    reply: { id: '57d6a0e3', content: finalQuestion, inputNeeded: true }
  })
  expect(Date.now() - completedAt).toBeLessThan(150)
  expect(seen.filter((s) => s.done)).toHaveLength(1)
  expect(seen.some((s) => s.id === 'ba4035e4' && !s.done)).toBe(true)
  expect(isHarkMemberBusy('acc_dec29_watch', 'bda6c4eb')).toBe(false)
})

it('Dec 29 w41 fresh-snapshot repro: waiting_for_input tool + settled inputNeeded reply settles immediately', async () => {
  const interimText = 'Started the check; waiting on confirmation.'
  const finalQuestion = 'Please approve the next step: ' + 'a'.repeat(456)

  const sse = openStream([snapshot([
    { id: '4073e51b', role: 'user', content: 'run the check', source: 'web' },
    {
      id: 'aaa53074',
      role: 'assistant',
      content: '',
      isStreaming: false,
      toolCalls: [{ dispatchId: 'tc_1', toolName: 'browser', status: 'waiting_for_input' }]
    },
    { id: 'ba4035e4', role: 'assistant', content: interimText, isStreaming: false, source: 'send_bubble', triggeredByMessageId: '4073e51b' },
    { id: 'ae6c2204', role: 'assistant', content: '', isStreaming: false },
    { id: '55b942b9', role: 'assistant', content: '', isStreaming: false },
    { id: '57d6a0e3', role: 'assistant', content: finalQuestion, isStreaming: false, inputNeeded: true, source: 'send_bubble', triggeredByMessageId: '4073e51b' },
    { id: '6a0b377e', role: 'assistant', content: '', isStreaming: false }
  ])])
  sessionFetch.mockResolvedValueOnce(sse.response)

  const updates: Array<{ id: string; done: boolean }> = []
  const started = Date.now()
  const res = await watchHarkConversationSync('acc_dec29_w41', 'bda6c4eb', {
    responseMessageId: 'aaa53074',
    resumed: true,
    settleWindowMs: 8_000,
    timeoutMs: 90_000,
    onUpdate: (msg, _state, done) => updates.push({ id: msg.id, done })
  })

  expect(Date.now() - started).toBeLessThan(500)
  expect(res).toMatchObject({
    outcome: 'completed',
    reply: { id: '57d6a0e3', content: finalQuestion, inputNeeded: true }
  })
  expect(updates.some((u) => u.id === 'aaa53074' && !u.done)).toBe(true)
  expect(updates.some((u) => u.id === 'ba4035e4' && !u.done)).toBe(true)
  expect(updates.filter((u) => u.done)).toEqual([{ id: '57d6a0e3', done: true }])
})

