import { afterEach, expect, it, vi } from 'vitest'
import type { HarkMainEvent } from '@shared/ipc'
import type { HarkRequest } from './harkRequests'
import { HARK_REPLY_TIMEOUT_MS, HarkAdapter } from './HarkAdapter'

afterEach(() => vi.unstubAllGlobals())
it('reads, sends and watches the explicitly selected conversation', async () => {
  const rpc = vi.fn(async (req: HarkRequest) => ({
    ok: true, data: req.op === 'conversationSnapshot'
      ? { conversationId: req.conversationId, messages: [{ id: 'old' }] } : {}
  }))
  vi.stubGlobal('window', { electron: { hark: { onEvent: () => () => {}, rpc } } })
  await new HarkAdapter().sendMessage({ accountId: 'account', conversationId: 'bot', sessionId: 'project', text: 'Hi' })
  expect(rpc.mock.calls.map(([r]) => r.op)).toEqual(['conversationSnapshot', 'sendMessage', 'pollReply'])
  for (const [request] of rpc.mock.calls) expect(request).toMatchObject({ conversationId: 'project' })
  expect(rpc.mock.calls[2]?.[0]).toMatchObject({ afterMessageIds: ['old'] })
})

it('does not send a stopped turn after the conversation lookup completes', async () => {
  const controller = new AbortController()
  let finish!: () => void
  const snapshot = new Promise<void>((resolve) => { finish = resolve })
  const rpc = vi.fn(async (req: HarkRequest) => {
    if (req.op === 'conversationSnapshot') await snapshot
    return { ok: true, data: { conversationId: 'project', messages: [] } }
  })
  vi.stubGlobal('window', { electron: { hark: { onEvent: () => () => {}, rpc } } })
  const turn = new HarkAdapter().sendMessage({
    accountId: 'account', conversationId: 'room-turn-1', sessionId: 'project', text: 'Hi', signal: controller.signal
  })
  controller.abort()
  finish()
  await expect(turn).rejects.toMatchObject({ name: 'AbortError' })
  expect(rpc.mock.calls.map(([req]) => req.op)).toEqual(['conversationSnapshot'])
})

it('acknowledges a send completed during Stop and does not start polling', async () => {
  const controller = new AbortController()
  const onAccepted = vi.fn()
  const rpc = vi.fn(async (req: HarkRequest) => {
    if (req.op === 'sendMessage') controller.abort()
    return { ok: true, data: { conversationId: 'project', messages: [] } }
  })
  vi.stubGlobal('window', { electron: { hark: { onEvent: () => () => {}, rpc } } })
  await expect(new HarkAdapter().sendMessage({
    accountId: 'account', conversationId: 'room-turn-1', sessionId: 'project', text: 'Hi', signal: controller.signal, onAccepted
  })).rejects.toMatchObject({ code: 'no-reply' })
  expect(onAccepted).toHaveBeenCalledOnce()
  expect(rpc.mock.calls.map(([req]) => req.op)).toEqual(['conversationSnapshot', 'sendMessage'])
})

function setupHarkAdapter(rpc: (request: HarkRequest) => Promise<unknown>) {
  let emit: (event: HarkMainEvent) => void = () => undefined
  vi.stubGlobal('window', { electron: { hark: {
    onEvent: (listener: typeof emit) => { emit = listener; return () => undefined }, rpc
  } } })
  const adapter = new HarkAdapter()
  const onMessage = vi.fn()
  adapter.onMessage(onMessage)
  return { adapter, onMessage, event: (event: HarkMainEvent) => emit(event) }
}

const turn = { accountId: 'account', conversationId: 'room-turn-test', sessionId: 'project', text: 'Hello' }
const completed: HarkMainEvent = {
  type: 'stream', accountId: 'account', conversationId: turn.conversationId, sessionId: 'project',
  messageId: 'hark_answer', text: 'Hello there', done: true
}

it.each([true, false])('publishes the terminal reply once and uses the send acknowledgement (event first: %s)', async (eventFirst) => {
  const fixture = setupHarkAdapter(async (req) => {
    if (req.op === 'conversationSnapshot') return { ok: true, data: { conversationId: 'project', messages: [] } }
    if (req.op === 'sendMessage') return { ok: true, data: { responseMessageId: 'answer', idempotencyKey: 'sent-id' } }
    if (eventFirst) {
      fixture.event(completed)
      fixture.event(completed)
    }
    return { ok: true, data: { outcome: 'completed', reply: { id: 'hark_answer', role: 'assistant', content: 'Hello there' } } }
  })
  await expect(fixture.adapter.sendMessage(turn)).resolves.toMatchObject({ messageId: 'sent-id', sessionId: 'project' })
  fixture.event(completed)
  expect(fixture.onMessage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: 'hark_answer', text: 'Hello there' }))
})

it('cancels the exact main-process watch when the room aborts', async () => {
  const controller = new AbortController()
  const rpc = vi.fn(async (req: HarkRequest) => {
    if (req.op === 'pollReply') return new Promise(() => undefined)
    return { ok: true, data: { conversationId: 'project', messages: [] } }
  })
  const { adapter } = setupHarkAdapter(rpc)
  const pending = adapter.sendMessage({ ...turn, signal: controller.signal })
  const rejected = expect(pending).rejects.toMatchObject({ name: 'AbortError', code: 'no-reply' })
  await vi.waitFor(() => expect(rpc.mock.calls.at(-1)?.[0].op).toBe('pollReply'))
  const requestId = rpc.mock.calls.at(-1)?.[0].requestId
  controller.abort()
  await rejected
  expect(requestId).toEqual(expect.any(String))
  expect(rpc.mock.calls.at(-1)?.[0]).toEqual({ accountId: 'account', op: 'cancelRequest', requestId })
})

it.each([undefined, '', '   '])('refuses room sends without a valid project ID (%s)', async (sessionId) => {
  const rpc = vi.fn()
  const { adapter } = setupHarkAdapter(rpc)
  await expect(adapter.sendMessage({ ...turn, sessionId })).rejects.toThrow('No Hark project ID')
  expect(rpc).not.toHaveBeenCalled()
})

it.each([
  ['/api/messages/send', 'no-reply'],
  ['/api/files/upload/project/presign', 'network'],
  ['/api/files/project/file/finalize', 'network']
])('classifies a timeout from %s as %s', async (path, code) => {
  const { adapter } = setupHarkAdapter(async (req) => req.op === 'conversationSnapshot'
    ? { ok: true, data: { conversationId: 'project', messages: [] } }
    : { ok: false, status: 0, message: `Hark POST ${path} timed out` })
  await expect(adapter.sendMessage(turn)).rejects.toMatchObject({ code })
})

it('cancels an in-flight snapshot recovery via cancelRequest when the room aborts', async () => {
  const controller = new AbortController()
  let snapshots = 0
  const rpc = vi.fn(async (req: HarkRequest) => {
    if (req.op === 'conversationSnapshot') {
      snapshots += 1
      if (snapshots === 1) return { ok: true, data: { conversationId: 'project', messages: [{ id: 'old' }] } }
      return new Promise(() => undefined)
    }
    if (req.op === 'sendMessage') return { ok: true, data: { responseMessageId: 'answer', idempotencyKey: 'sent-id' } }
    if (req.op === 'pollReply') return { ok: true, data: { outcome: 'timed-out', reply: null } }
    return { ok: true, data: null }
  })
  const { adapter, onMessage } = setupHarkAdapter(rpc)
  const pending = adapter.sendMessage({ ...turn, signal: controller.signal })
  await vi.waitFor(() => expect(snapshots).toBe(2))
  const recovery = rpc.mock.calls[3]?.[0]
  controller.abort()
  const outcome = await Promise.race([
    pending.then(() => 'resolved', (error: unknown) => error),
    new Promise((resolve) => setTimeout(() => resolve('not-cancelled'), 50))
  ])
  expect(recovery?.op).toBe('conversationSnapshot')
  expect(recovery?.requestId).toEqual(expect.any(String))
  expect(outcome).toMatchObject({ name: 'AbortError', code: 'no-reply' })
  expect(rpc.mock.calls.at(-1)?.[0]).toEqual({ accountId: 'account', op: 'cancelRequest', requestId: recovery?.requestId })
  expect(onMessage).not.toHaveBeenCalled()
})

it('does not publish a recovered snapshot reply when aborted before finishReply', async () => {
  const controller = new AbortController()
  let snapshots = 0
  const { adapter, onMessage } = setupHarkAdapter(async (req) => {
    if (req.op === 'conversationSnapshot') {
      snapshots += 1
      if (snapshots === 1) return { ok: true, data: { conversationId: 'project', messages: [{ id: 'old' }] } }
      controller.abort()
      return {
        ok: true,
        data: {
          conversationId: 'project',
          messages: [
            { id: 'old', role: 'assistant', content: 'Old' },
            { id: 'new', role: 'assistant', content: 'Recovered too late', jobStatus: 'completed' }
          ]
        }
      }
    }
    if (req.op === 'sendMessage') return { ok: true, data: { responseMessageId: 'answer', idempotencyKey: 'sent-id' } }
    return { ok: true, data: { outcome: 'timed-out', reply: null } }
  })
  await expect(adapter.sendMessage({ ...turn, signal: controller.signal }))
    .rejects.toMatchObject({ name: 'AbortError', code: 'no-reply' })
  expect(onMessage).not.toHaveBeenCalled()
})

it.each([
  ['streaming flag', { isStreaming: true }],
  ['running job', { jobStatus: 'running' }],
  ['streaming job', { jobStatus: 'streaming' }],
  ['queued job', { jobStatus: 'queued' }],
  ['failed job', { jobStatus: 'failed' }],
  ['cancelled job', { jobStatus: 'cancelled' }],
  ['errored job', { jobStatus: 'errored' }],
  ['cost-capped job', { jobStatus: 'cost_capped' }],
  ['running tool', { toolCalls: [{ dispatchId: 't1', name: 'Browser', status: 'running' }] }],
  ['pending tool', { toolCalls: [{ id: 't1', name: 'Browser', status: 'pending' }] }]
  // Note: waiting_for_input / awaiting_input tools are paused waiting on the user's reply and must NOT
  // block turn completion (treating them as running deadlocks Hark turns until timeout).
])('does not treat a %s snapshot row as final after poll timeout', async (_label, patch) => {
  let snapshots = 0
  const { adapter, onMessage } = setupHarkAdapter(async (req) => {
    if (req.op === 'conversationSnapshot') {
      snapshots += 1
      if (snapshots === 1) return { ok: true, data: { conversationId: 'project', messages: [{ id: 'old' }] } }
      return {
        ok: true,
        data: {
          conversationId: 'project',
          messages: [{ id: 'old', role: 'assistant', content: 'Old' }, { id: 'partial', role: 'assistant', content: 'Partial answer', ...patch }]
        }
      }
    }
    if (req.op === 'sendMessage') return { ok: true, data: { responseMessageId: 'answer', idempotencyKey: 'sent-id' } }
    return { ok: true, data: { outcome: 'timed-out', reply: null } }
  })
  await expect(adapter.sendMessage(turn)).resolves.toMatchObject({ noReply: true })
  expect(onMessage).not.toHaveBeenCalled()
})

it('treats a waiting_for_input tool snapshot row as settled so Hark turns do not deadlock waiting on user input', async () => {
  let snapshots = 0
  const { adapter, onMessage } = setupHarkAdapter(async (req) => {
    if (req.op === 'conversationSnapshot') {
      snapshots += 1
      if (snapshots === 1) return { ok: true, data: { conversationId: 'project', messages: [{ id: 'old' }] } }
      return {
        ok: true,
        data: {
          conversationId: 'project',
          messages: [
            { id: 'old', role: 'assistant', content: 'Old' },
            {
              id: 'paused',
              role: 'assistant',
              content: 'Please confirm which branch to deploy.',
              toolCalls: [{ dispatchId: 't1', name: 'Browser', status: 'waiting_for_input' }]
            }
          ]
        }
      }
    }
    if (req.op === 'sendMessage') return { ok: true, data: { responseMessageId: 'answer', idempotencyKey: 'sent-id' } }
    return { ok: true, data: { outcome: 'timed-out', reply: null } }
  })
  const result = await adapter.sendMessage(turn)
  expect(result.noReply).toBeFalsy()
  expect(onMessage).toHaveBeenCalledWith(expect.objectContaining({
    id: 'hark_paused',
    text: 'Please confirm which branch to deploy.',
    tools: [expect.objectContaining({ id: 't1', name: 'Browser', status: 'completed' })]
  }))
})

it('recovers terminal media-only snapshot replies and maps raw Hark tools, media, and rich widgets', async () => {
  let snapshots = 0
  const media = [{ kind: 'image' as const, path: 'harkatt://s3/chart.png', name: 'chart.png', mimeType: 'image/png' }]
  const richWidgets = [{
    kind: 'text_with_button' as const, widgetId: 'hark_act_a2', text: '',
    buttons: [{ label: 'Connect GitHub', command: 'hark:connect:github' }]
  }]
  const { adapter, onMessage } = setupHarkAdapter(async (req) => {
    if (req.op === 'conversationSnapshot') {
      snapshots += 1
      if (snapshots === 1) return { ok: true, data: { conversationId: 'project', messages: [{ id: 'old' }] } }
      return {
        ok: true,
        data: {
          conversationId: 'project',
          messages: [
            { id: 'old', role: 'assistant', content: 'Earlier answer', jobStatus: 'completed' },
            { id: 'u2', role: 'user', content: 'Room prompt' },
            {
              id: 'a2', role: 'assistant', content: '', jobStatus: 'completed',
              toolCalls: [{ dispatchId: 'disp-1', name: 'Browser', status: 'completed', url: 'https://example.com/report' }],
              media,
              richWidgets
            }
          ]
        }
      }
    }
    if (req.op === 'sendMessage') return { ok: true, data: { responseMessageId: 'answer', idempotencyKey: 'sent-id' } }
    return { ok: true, data: { outcome: 'timed-out', reply: null } }
  })
  const receipt = await adapter.sendMessage(turn)
  expect(receipt.noReply).toBeUndefined()
  expect(onMessage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    id: 'hark_a2',
    text: '',
    tools: [{ id: 'disp-1', name: 'Browser', status: 'completed', summary: 'https://example.com/report' }],
    media,
    richWidgets
  }))
})

it('waits long enough for slow Hark work before giving up', async () => {
  const rpc = vi.fn(async (req: HarkRequest) => {
    if (req.op === 'conversationSnapshot') return { ok: true, data: { conversationId: 'project', messages: [] } }
    if (req.op === 'sendMessage') return { ok: true, data: { responseMessageId: 'answer', idempotencyKey: 'sent-id' } }
    if (req.op === 'pollReply') return { ok: true, data: { outcome: 'completed', reply: { id: 'answer', role: 'assistant', content: 'Done' } } }
    return { ok: true, data: null }
  })
  const { adapter } = setupHarkAdapter(rpc)
  await adapter.sendMessage(turn)
  const poll = rpc.mock.calls.find(([r]) => r.op === 'pollReply')?.[0] as { timeoutMs?: number }
  expect(poll.timeoutMs).toBe(HARK_REPLY_TIMEOUT_MS)
  expect(HARK_REPLY_TIMEOUT_MS).toBeGreaterThanOrEqual(600_000)
})

it('does not take a progress line as the answer while the turn still runs', async () => {
  let snapshots = 0
  const { adapter, onMessage } = setupHarkAdapter(async (req) => {
    if (req.op === 'conversationSnapshot') {
      snapshots += 1
      if (snapshots === 1) return { ok: true, data: { conversationId: 'project', messages: [{ id: 'old' }] } }
      return {
        ok: true,
        data: {
          conversationId: 'project',
          messages: [
            { id: 'old', role: 'assistant', content: 'Old' },
            { id: 'update', role: 'assistant', content: 'Checking the repo now.', jobStatus: 'completed' },
            { id: 'answer', role: 'assistant', content: '', isStreaming: true, jobStatus: 'running' }
          ]
        }
      }
    }
    if (req.op === 'sendMessage') return { ok: true, data: { responseMessageId: 'answer', idempotencyKey: 'sent-id' } }
    return { ok: true, data: { outcome: 'timed-out', reply: null } }
  })
  const receipt = await adapter.sendMessage(turn)
  expect(receipt.noReply).toBe(true)
  expect(onMessage).not.toHaveBeenCalled()
})

it('still recovers the final answer from the snapshot once the turn has finished', async () => {
  let snapshots = 0
  const { adapter, onMessage } = setupHarkAdapter(async (req) => {
    if (req.op === 'conversationSnapshot') {
      snapshots += 1
      if (snapshots === 1) return { ok: true, data: { conversationId: 'project', messages: [{ id: 'old' }] } }
      return {
        ok: true,
        data: {
          conversationId: 'project',
          messages: [
            { id: 'old', role: 'assistant', content: 'Old' },
            { id: 'update', role: 'assistant', content: 'Checking the repo now.', jobStatus: 'completed' },
            { id: 'answer', role: 'assistant', content: 'Here is the audit.', jobStatus: 'completed' }
          ]
        }
      }
    }
    if (req.op === 'sendMessage') return { ok: true, data: { responseMessageId: 'answer', idempotencyKey: 'sent-id' } }
    return { ok: true, data: { outcome: 'timed-out', reply: null } }
  })
  const receipt = await adapter.sendMessage(turn)
  expect(receipt.noReply).toBeUndefined()
  expect(onMessage).toHaveBeenCalledWith(expect.objectContaining({ text: 'Here is the audit.' }))
})

it('always passes afterMessageIds to pollReply even when responseMessageId is returned', async () => {
  const rpc = vi.fn(async (req: HarkRequest) => {
    if (req.op === 'conversationSnapshot') return { ok: true, data: { conversationId: 'project', messages: [{ id: 'old-1' }, { id: 'old-2' }] } }
    if (req.op === 'sendMessage') return { ok: true, data: { responseMessageId: 'resp-1', idempotencyKey: 'user-msg-1' } }
    if (req.op === 'pollReply') return { ok: true, data: { outcome: 'completed', reply: { id: 'resp-1', role: 'assistant', content: 'Done' } } }
    return { ok: true, data: null }
  })
  const { adapter } = setupHarkAdapter(rpc)
  await adapter.sendMessage(turn)
  const poll = rpc.mock.calls.find(([r]) => r.op === 'pollReply')?.[0]
  expect(poll).toMatchObject({
    responseMessageId: 'resp-1',
    afterMessageIds: ['old-1', 'old-2', 'user-msg-1']
  })
})

it('treats stream done: true with a running tool as progress and never emits turnLifecycle completed until tools finish', async () => {
  const deltas: unknown[] = []
  const fixture = setupHarkAdapter(async (req) => {
    if (req.op === 'conversationSnapshot') return { ok: true, data: { conversationId: 'project', messages: [] } }
    if (req.op === 'sendMessage') return { ok: true, data: { responseMessageId: 'answer', idempotencyKey: 'sent-id' } }
    // Premature done: true while browser tool is still running must be treated as delta progress only.
    fixture.event({
      type: 'stream',
      accountId: 'account',
      conversationId: turn.conversationId,
      sessionId: 'project',
      messageId: 'hark_answer',
      text: '',
      tools: [{ id: 'b1', name: 'browser', status: 'running' }],
      done: true
    })
    expect(fixture.onMessage).not.toHaveBeenCalled()
    // Final terminal event after browser finishes
    fixture.event({
      type: 'stream',
      accountId: 'account',
      conversationId: turn.conversationId,
      sessionId: 'project',
      messageId: 'hark_answer',
      text: 'Final browser result',
      tools: [{ id: 'b1', name: 'browser', status: 'completed' }],
      done: true
    })
    return {
      ok: true,
      data: {
        outcome: 'completed',
        reply: {
          id: 'hark_answer',
          role: 'assistant',
          content: 'Final browser result',
          tools: [{ id: 'b1', name: 'browser', status: 'completed' }]
        }
      }
    }
  })
  fixture.adapter.subscribe((ev) => {
    if (ev.type === 'message_delta') deltas.push(ev)
  })

  await expect(fixture.adapter.sendMessage(turn)).resolves.toMatchObject({ messageId: 'sent-id', sessionId: 'project' })
  expect(deltas).toHaveLength(1)
  expect(fixture.onMessage).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      id: 'hark_answer',
      text: 'Final browser result',
      turnLifecycle: 'completed'
    })
  )
})

it('refuses pollReply completion when reply still contains a running tool', async () => {
  let snapshots = 0
  const { adapter, onMessage } = setupHarkAdapter(async (req) => {
    if (req.op === 'conversationSnapshot') {
      snapshots += 1
      if (snapshots === 1) return { ok: true, data: { conversationId: 'project', messages: [{ id: 'old' }] } }
      return {
        ok: true,
        data: {
          conversationId: 'project',
          messages: [
            { id: 'old', role: 'assistant', content: 'Old', jobStatus: 'completed' },
            {
              id: 'answer',
              role: 'assistant',
              content: '',
              jobStatus: 'completed',
              toolCalls: [{ dispatchId: 'b1', name: 'browser', status: 'running' }]
            }
          ]
        }
      }
    }
    if (req.op === 'sendMessage') return { ok: true, data: { responseMessageId: 'answer', idempotencyKey: 'sent-id' } }
    return {
      ok: true,
      data: {
        outcome: 'completed',
        reply: {
          id: 'hark_answer',
          role: 'assistant',
          content: '',
          tools: [{ id: 'b1', name: 'browser', status: 'running' }]
        }
      }
    }
  })

  const receipt = await adapter.sendMessage(turn)
  expect(receipt.noReply).toBe(true)
  expect(onMessage).not.toHaveBeenCalled()
})
