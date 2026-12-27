import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DotTurnEvent, DotTurnRequest } from '@shared/dotTarget'
import { DotAdapter } from './DotAdapter'

function setupDot(rpc: (req: DotTurnRequest) => Promise<unknown>) {
  let emit: (event: DotTurnEvent) => void = () => undefined
  vi.stubGlobal('window', { electron: { dot: {
    onEvent: (listener: typeof emit) => { emit = listener; return () => undefined },
    rpc: vi.fn(rpc)
  } } })
  const adapter = new DotAdapter()
  return { adapter, emit: (event: DotTurnEvent) => emit(event) }
}

afterEach(() => vi.unstubAllGlobals())

describe('DotAdapter post-acceptance error classification', () => {
  it('classifies reply-wait failures after sent as no-reply so room turns do not double-send', async () => {
    let rejectRpc!: (error: Error) => void
    const { adapter, emit } = setupDot((req) => req.op === 'sendMessage'
      ? new Promise((_resolve, reject) => { rejectRpc = reject })
      : Promise.resolve({ ok: true, data: null }))
    const onAccepted = vi.fn()
    const sending = adapter.sendMessage({ accountId: 'acc', conversationId: 'room-turn-1', text: 'hi', onAccepted })
    await vi.waitFor(() => expect(rejectRpc).toBeTypeOf('function'))
    const turnId = (adapter as unknown as { pendingTurns: Map<string, { id: string }> }).pendingTurns.get('acc')!.id
    emit({ type: 'sent', accountId: 'acc', turnId })
    expect(onAccepted).toHaveBeenCalledOnce()
    rejectRpc(new Error('socket closed'))
    await expect(sending).rejects.toMatchObject({ code: 'no-reply' })
  })

  it('preserves AbortError name with no-reply code when aborted after acceptance, and network before acceptance', async () => {
    const controller = new AbortController()
    let rejectRpc!: (error: Error) => void
    const { adapter, emit } = setupDot((req) => req.op === 'sendMessage'
      ? new Promise((_resolve, reject) => { rejectRpc = reject })
      : Promise.resolve({ ok: true, data: null }))
    const sending = adapter.sendMessage({ accountId: 'acc', conversationId: 'room-turn-2', text: 'hi', signal: controller.signal })
    await vi.waitFor(() => expect(rejectRpc).toBeTypeOf('function'))
    const turnId = (adapter as unknown as { pendingTurns: Map<string, { id: string }> }).pendingTurns.get('acc')!.id
    emit({ type: 'sent', accountId: 'acc', turnId })
    controller.abort()
    await expect(sending).rejects.toMatchObject({ name: 'AbortError', code: 'no-reply' })

    const preAbort = new AbortController()
    const { adapter: early } = setupDot((req) => req.op === 'sendMessage'
      ? new Promise(() => undefined)
      : Promise.resolve({ ok: true, data: null }))
    const earlySend = early.sendMessage({ accountId: 'acc', conversationId: 'bot', text: 'hi', signal: preAbort.signal })
    preAbort.abort()
    await expect(earlySend).rejects.toMatchObject({ name: 'AbortError', code: 'network' })
  })
})

describe('DotAdapter openLogin status consistency (#269)', () => {
  it('keeps online status when a confirmed login event arrives before a late openLogin IPC rejection', async () => {
    let emit: (event: DotTurnEvent) => void = () => undefined
    const openLogin = vi.fn(async () => {
      emit({
        type: 'login',
        accountId: 'acc_269',
        signedIn: true,
        handle: 'dot@example.com',
        displayName: 'Dot'
      })
      throw new Error("Error invoking remote method 'bothub:dot:open-login': Error: ERR_FAILED (-2) loading 'https://chatgpt.com/dots'")
    })
    vi.stubGlobal('window', { electron: { dot: {
      onEvent: (listener: typeof emit) => { emit = listener; return () => undefined },
      openLogin
    } } })
    const adapter = new DotAdapter()

    await expect(adapter.openLogin('acc_269')).resolves.toBe('online')
    expect(adapter.getStatus('acc_269')).toBe('online')
  })
})

describe('DotAdapter running-tool lifecycle guard', () => {
  it('keeps turn interim and busy when a stream done event carries a running tool', () => {
    const { adapter, emit } = setupDot(async () => ({ ok: true, data: null }))
    const messages: unknown[] = []
    adapter.onMessage((msg) => messages.push(msg))

    emit({
      type: 'stream',
      accountId: 'acc',
      roomId: 'room_1',
      conversationId: 'team-turn-1',
      messageId: 'dot_m1',
      text: 'Working on task',
      done: true,
      tools: [{ id: 't1', name: 'shell', status: 'running' }]
    })

    expect(messages).toEqual([
      expect.objectContaining({ id: 'dot_m1', turnLifecycle: 'interim' })
    ])
  })
})

describe('DotAdapter terminal completion after interim (Dec 27 smoke regression)', () => {
  async function startTurn(conversationId: string) {
    let resolveRpc!: (value: unknown) => void
    const { adapter, emit } = setupDot((req) => req.op === 'sendMessage'
      ? new Promise((resolve) => { resolveRpc = resolve })
      : Promise.resolve({ ok: true, data: null }))
    const messages: Array<{ id: string; text?: string; turnLifecycle?: string }> = []
    adapter.onMessage((msg) => messages.push(msg as never))
    const sending = adapter.sendMessage({ accountId: 'acc', conversationId, text: 'hi' })
    await vi.waitFor(() => expect(resolveRpc).toBeTypeOf('function'))
    const turnId = (adapter as unknown as { pendingTurns: Map<string, { id: string }> }).pendingTurns.get('acc')!.id
    emit({ type: 'sent', accountId: 'acc', turnId })
    return { adapter, emit, messages, sending, turnId, resolve: (data: unknown) => resolveRpc({ ok: true, data }) }
  }

  it('re-emits an interim reply as completed (same id, once) when the Dot RPC resolves with the same reply', async () => {
    const t = await startTurn('team-turn-dot-1')
    t.emit({ type: 'stream', accountId: 'acc', turnId: t.turnId, roomId: 'room_1', conversationId: 'team-turn-dot-1',
      messageId: 'dot_m1', text: 'Dot here and responding', done: true, stillBusy: true } as never)
    expect(t.messages).toEqual([expect.objectContaining({ id: 'dot_m1', turnLifecycle: 'interim' })])
    t.resolve({ mode: 'dot', roomId: 'room_1', reply: { id: 'm1', text: 'Dot here and responding' } })
    await t.sending
    const completed = t.messages.filter((m) => m.turnLifecycle === 'completed')
    expect(completed).toHaveLength(1)
    expect(completed[0]).toMatchObject({ id: 'dot_m1', text: 'Dot here and responding' })
  })

  it('completes an interim reply when the RPC resolves without repeating it', async () => {
    const t = await startTurn('team-turn-dot-2')
    t.emit({ type: 'stream', accountId: 'acc', turnId: t.turnId, roomId: 'room_1', conversationId: 'team-turn-dot-2',
      messageId: 'dot_m2', text: 'Here you go', done: true, stillBusy: true } as never)
    t.resolve({ mode: 'dot', roomId: 'room_1', reply: null })
    await t.sending
    const completed = t.messages.filter((m) => m.turnLifecycle === 'completed')
    expect(completed).toHaveLength(1)
    expect(completed[0]).toMatchObject({ id: 'dot_m2', text: 'Here you go' })
  })

  it('completes interim replies from the replies[] form exactly once with the final text', async () => {
    const t = await startTurn('team-turn-dot-3')
    t.emit({ type: 'stream', accountId: 'acc', turnId: t.turnId, roomId: 'room_1', conversationId: 'team-turn-dot-3',
      messageId: 'dot_m3', text: 'draft', done: true, stillBusy: true } as never)
    t.resolve({ mode: 'dot', roomId: 'room_1', replies: [{ id: 'm3', text: 'final answer' }] })
    await t.sending
    const completed = t.messages.filter((m) => m.turnLifecycle === 'completed')
    expect(completed).toHaveLength(1)
    expect(completed[0]).toMatchObject({ id: 'dot_m3', text: 'final answer' })
  })

  it('does not complete while the RPC result still has a running tool', async () => {
    const t = await startTurn('team-turn-dot-4')
    t.emit({ type: 'stream', accountId: 'acc', turnId: t.turnId, roomId: 'room_1', conversationId: 'team-turn-dot-4',
      messageId: 'dot_m4', text: 'checking', done: true, stillBusy: true } as never)
    t.resolve({ mode: 'dot', roomId: 'room_1', reply: { id: 'm4', text: 'checking', tools: [{ id: 't', name: 'browser', status: 'running' }] } })
    await t.sending
    expect(t.messages.filter((m) => m.turnLifecycle === 'completed')).toHaveLength(0)
  })

  it('a stream reply already emitted as completed is not emitted again on RPC resolve', async () => {
    const t = await startTurn('team-turn-dot-5')
    t.emit({ type: 'stream', accountId: 'acc', turnId: t.turnId, roomId: 'room_1', conversationId: 'team-turn-dot-5',
      messageId: 'dot_m5', text: 'all set', done: true } as never)
    t.resolve({ mode: 'dot', roomId: 'room_1', replies: [{ id: 'm5', text: 'all set' }] })
    await t.sending
    expect(t.messages.filter((m) => m.turnLifecycle === 'completed')).toHaveLength(1)
  })
})
