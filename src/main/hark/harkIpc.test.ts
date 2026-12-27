import { EventEmitter } from 'node:events'
import { afterEach, expect, it, vi } from 'vitest'
import { HARK_CHANNELS } from '@shared/ipc'
import type { HarkRequest } from '../../adapters/hark/harkRequests'

const { handle, send, fetch } = vi.hoisted(() => ({ handle: vi.fn(), send: vi.fn(), fetch: vi.fn<typeof globalThis.fetch>() }))
vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => [{ isDestroyed: () => false, webContents: { isDestroyed: () => false, send } }] },
  ipcMain: { handle },
  session: { fromPartition: () => ({ fetch }) }
}))
vi.mock('../webContentsViewManager', () => ({ partitionForAccount: (id: string) => id }))
vi.mock('../muse/accountProxy', () => ({ applyProxyToPartition: vi.fn(), loadAccountProxyUrl: vi.fn() }))
vi.mock('../webViewIpc', () => ({ reloadAccountWebViews: vi.fn() }))
vi.mock('./harkLogin', () => ({ onHarkLoginEvent: vi.fn() }))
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

import { registerHarkIpc } from './harkIpc'
import { clearHarkStyleSheetCache } from './harkPanelFetch'

const renderer = (id: number) => Object.assign(new EventEmitter(), { id })
registerHarkIpc()
const handler = handle.mock.calls.find(([channel]) => channel === HARK_CHANNELS.rpc)?.[1] as
  (event: { sender: ReturnType<typeof renderer> }, request: HarkRequest) => Promise<unknown>
const accountId = 'account'
const replyWatch = { accountId, op: 'pollReply', botId: 'bot', conversationId: 'project', responseMessageId: 'expected', requestId: 'watch' } as const

afterEach(() => {
  vi.useRealTimers()
  clearHarkStyleSheetCache()
  fetch.mockReset()
  send.mockClear()
})

it('keeps the reply watch active when stopping a tool and publishes exactly one terminal stream event', async () => {
  fetch.mockReset()
  send.mockClear()
  let stream!: ReadableStreamDefaultController<Uint8Array>
  const cancelled = vi.fn()
  const body = new ReadableStream<Uint8Array>({ start: (controller) => { stream = controller }, cancel: cancelled })
  fetch.mockResolvedValueOnce(new Response(body, { headers: { 'content-type': 'text/event-stream' } }))
    .mockResolvedValueOnce(Response.json({ success: true }))
  const event = { sender: renderer(1) }
  const pending = handler(event, replyWatch)
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce())
  await handler(event, { accountId, op: 'call', path: '/messages/stop-tool', body: { conversationId: 'project' } })
  expect(cancelled).not.toHaveBeenCalled()
  const frame = { type: 'snapshot', data: { messages: [{ id: 'expected', content: 'Complete', jobStatus: 'completed' }] } }
  stream.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(frame)}\n\n`))
  await expect(pending).resolves.toMatchObject({ ok: true, data: { outcome: 'completed', reply: { id: 'hark_expected' } } })
  const terminals = send.mock.calls.filter(([, payload]) => payload.type === 'stream' && payload.done)
  expect(terminals).toHaveLength(1)
  expect(terminals[0]?.[1]).toMatchObject({ messageId: 'hark_expected', text: 'Complete' })
})

it('only allows the owning renderer to cancel a watch request', async () => {
  fetch.mockReset()
  send.mockClear()
  const cancel = vi.fn()
  fetch.mockResolvedValueOnce(new Response(new ReadableStream({ cancel }), { headers: { 'content-type': 'text/event-stream' } }))
  const owner = { sender: renderer(1) }
  const pending = handler(owner, replyWatch)
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce())
  const request = { accountId, op: 'cancelRequest', requestId: 'watch' } as const
  await handler({ sender: renderer(2) }, request)
  expect(cancel).not.toHaveBeenCalled()
  await handler(owner, request)
  await expect(pending).resolves.toMatchObject({ data: { outcome: 'cancelled', reply: null } })
  expect(cancel).toHaveBeenCalledOnce()
  expect(send).not.toHaveBeenCalled()
})

it('rejects a malformed project response even when it contains main-conversation metadata', async () => {
  fetch.mockReset().mockResolvedValueOnce(Response.json({ conversationId: ' ', id: 'request-id', main: { id: 'main' } }))
  await expect(handler({ sender: renderer(1) }, { accountId, op: 'createConversation', title: 'Room' }))
    .resolves.toMatchObject({ ok: false, message: 'Hark returned no project ID' })
  expect(fetch).toHaveBeenCalledOnce()
})

it('gives connect actions a hark:connect command so the click asks for the auth link', async () => {
  const { mapHarkRichWidgets } = await import('./harkIpc')
  const widgets = mapHarkRichWidgets({
    id: 'm1', role: 'assistant', content: '',
    actions: [{ kind: 'connect_connector', connector: 'github', label: 'Connect GitHub' }, { kind: 'link', label: 'Open' }]
  } as Parameters<typeof mapHarkRichWidgets>[0])
  expect(widgets?.[0]).toMatchObject({
    kind: 'text_with_button',
    buttons: [
      { label: 'Connect GitHub', actionText: 'Connect github', command: 'hark:connect:github' },
      { label: 'Open', actionText: 'Open' }
    ]
  })
  expect(widgets?.[0]?.kind === 'text_with_button' && widgets[0].buttons[1]).not.toHaveProperty('command')
})

it('advances observeProject fallback poll cursor on frameless responses and stops on 401', async () => {
  vi.useFakeTimers()
  fetch.mockReset()
  send.mockClear()
  // SSE ends immediately -> observeProject enters its 5-poll fallback.
  fetch.mockResolvedValueOnce(new Response(new ReadableStream({ start(c) { c.close() } }), {
    headers: { 'content-type': 'text/event-stream' }
  }))
  fetch.mockResolvedValueOnce(Response.json({ cursor: 'c1', floor: 'f1' }))
  fetch.mockResolvedValueOnce(Response.json({ cursor: 'c2', floor: 'f1' }))
  fetch.mockResolvedValue(new Response('unauthorized', { status: 401 }))

  const sender = Object.assign(new EventEmitter(), { id: 99, isDestroyed: () => false })
  await handler({ sender }, { accountId, op: 'observeProject', conversationId: 'project', subscription: 'sub-obs' })
  await vi.advanceTimersByTimeAsync(50)
  const pollCalls = () => fetch.mock.calls.filter(([url]) => String(url).includes('/api/sync/poll'))
  expect(pollCalls()).toHaveLength(1)
  await vi.advanceTimersByTimeAsync(3_100)
  expect(pollCalls().length).toBeGreaterThanOrEqual(2)
  const secondPoll = new URL(String(pollCalls()[1]![0]))
  expect(secondPoll.searchParams.get('first')).toBeNull()
  expect(secondPoll.searchParams.get('cursor')).toBe('c1')
  expect(secondPoll.searchParams.get('floor')).toBe('f1')

  // All subsequent SSE/poll attempts return 401; the observer must stop rather than loop forever.
  await vi.advanceTimersByTimeAsync(60_000)
  const callsAfter401 = fetch.mock.calls.length
  await vi.advanceTimersByTimeAsync(120_000)
  expect(fetch.mock.calls.length).toBe(callsAfter401)
})

it('uses authenticated session fetch for hark.com/app.hark.com/api.hark.com/relative stylesheets and plain fetch for assets.hark.com', async () => {
  const globalFetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
    new Response('.assets-css {}', { status: 200, headers: { 'content-type': 'text/css' } })
  )
  fetch.mockResolvedValueOnce(
    new Response('.apex-css {}', { status: 200, headers: { 'content-type': 'text/css' } })
  )
  fetch.mockResolvedValueOnce(
    new Response('.app-css {}', { status: 200, headers: { 'content-type': 'text/css' } })
  )
  fetch.mockResolvedValueOnce(
    new Response('.api-css {}', { status: 200, headers: { 'content-type': 'text/css' } })
  )

  try {
    const sender = { sender: renderer(1) }

    // Apex https://hark.com/... uses authenticated session fetch
    const apexRes = await handler(sender, {
      accountId,
      op: 'fetchStyleSheet',
      url: 'https://hark.com/api/widget-styles/v3.json'
    })
    expect(apexRes).toEqual({ ok: true, data: { text: '.apex-css {}' } })
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(fetch.mock.calls[0]?.[0]).toBe('https://hark.com/api/widget-styles/v3.json')
    expect(globalFetchSpy).not.toHaveBeenCalled()

    // Relative path resolves to https://app.hark.com/... and uses authenticated session fetch
    const relRes = await handler(sender, {
      accountId,
      op: 'fetchStyleSheet',
      url: '/api/widget-styles/water.css'
    })
    expect(relRes).toEqual({ ok: true, data: { text: '.app-css {}' } })
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(fetch.mock.calls[1]?.[0]).toBe('https://app.hark.com/api/widget-styles/water.css')
    expect(globalFetchSpy).not.toHaveBeenCalled()

    // https://api.hark.com/... uses authenticated session fetch
    const apiRes = await handler(sender, {
      accountId,
      op: 'fetchStyleSheet',
      url: 'https://api.hark.com/v1/widget-styles/water.css'
    })
    expect(apiRes).toEqual({ ok: true, data: { text: '.api-css {}' } })
    expect(fetch).toHaveBeenCalledTimes(3)
    expect(fetch.mock.calls[2]?.[0]).toBe('https://api.hark.com/v1/widget-styles/water.css')
    expect(globalFetchSpy).not.toHaveBeenCalled()

    // https://assets.hark.com/... stays on plain global fetch
    const assetsRes = await handler(sender, {
      accountId,
      op: 'fetchStyleSheet',
      url: 'https://assets.hark.com/assets/water.css'
    })
    expect(assetsRes).toEqual({ ok: true, data: { text: '.assets-css {}' } })
    expect(fetch).toHaveBeenCalledTimes(3)
    expect(globalFetchSpy).toHaveBeenCalledTimes(1)
    expect(globalFetchSpy.mock.calls[0]?.[0]).toBe('https://assets.hark.com/assets/water.css')

    // Disallowed hosts and protocol-relative URLs are rejected
    for (const badUrl of [
      'https://evil.com/water.css',
      '//evil.com/water.css',
      'http://assets.hark.com/water.css'
    ]) {
      const badRes = await handler(sender, { accountId, op: 'fetchStyleSheet', url: badUrl })
      expect(badRes).toMatchObject({ ok: false, status: 400 })
    }
  } finally {
    globalFetchSpy.mockRestore()
  }
})

it('summarizes widget cards without leaking secrets and handles logPanelEvent', async () => {
  const { summarizeHarkWidgetCards } = await import('./harkIpc')
  const summaries = summarizeHarkWidgetCards({
    widgetStyleSheet: { sha: 'a'.repeat(71), url: 'https://hark.com/styles/v3.json' },
    cards: [
      { id: 'proact_1', kind: 'proactivity_card', payload: { action: 'Do', sentence: 'Secret task' } },
      {
        id: 'widget_water_1',
        kind: 'widget',
        presentation: {
          v: 1,
          header: { title: 'Water Secret Title' },
          body: 'export default function Water(){ return null }',
          requiredRuntimeVersion: 3,
          app: true,
          actions: [{ id: 'a1', label: 'Add cup', type: 'prompt', prompt: 'Secret prompt' }]
        }
      },
      {
        id: 'widget_err_2',
        kind: 'widget',
        payload: {
          v: 1,
          errorCard: { kind: 'runtime_mismatch', detail: 'Secret stack trace' }
        }
      }
    ]
  })

  expect(summaries).toHaveLength(2)
  expect(summaries[0]?.summary).toEqual({
    id_len: 'widget_water_1'.length,
    kind: 'widget',
    hasPresentation: true,
    v: 1,
    hasBody: true,
    bodyLen: 'export default function Water(){ return null }'.length,
    requiredRuntimeVersion: 3,
    app: true,
    hasErrorCard: false,
    hasFailureDetail: false,
    actionsCount: 1,
    styleSheetUrlValid: true
  })
  expect(summaries[1]?.summary).toEqual({
    id_len: 'widget_err_2'.length,
    kind: 'widget',
    hasPresentation: false,
    v: 1,
    hasBody: false,
    bodyLen: 0,
    app: false,
    hasErrorCard: true,
    errorCardKind: 'runtime_mismatch',
    hasFailureDetail: true,
    actionsCount: 0,
    styleSheetUrlValid: true
  })
  const serialized = JSON.stringify(summaries.map((s) => s.summary))
  expect(serialized).not.toContain('Water Secret Title')
  expect(serialized).not.toContain('Secret prompt')
  expect(serialized).not.toContain('Secret stack trace')

  const sender = { sender: renderer(1) }
  await expect(
    handler(sender, {
      accountId,
      op: 'logPanelEvent',
      event: 'layout',
      height: 220,
      useProtocolFrame: true,
      hasStyleSheet: true,
      bodyLen: 1024
    })
  ).resolves.toEqual({ ok: true, data: null })
})
