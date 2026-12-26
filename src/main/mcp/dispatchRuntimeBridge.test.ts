import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DISPATCH_MCP_RUN_EVENT_CHANNEL,
  DISPATCH_MCP_RUNTIME_REQUEST_CHANNEL,
  DISPATCH_MCP_RUNTIME_RESULT_CHANNEL,
  type DispatchRendererRuntimeRequest,
  type DispatchRendererRuntimeResponse
} from '@shared/dispatchMcp'

const mocks = vi.hoisted(() => ({
  listeners: new Map<string, (event: unknown, ...args: unknown[]) => void>(),
  windows: [] as Array<{ isDestroyed: () => boolean; webContents: unknown }>
}))

vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => mocks.windows },
  ipcMain: {
    on: (channel: string, fn: (event: unknown, ...args: unknown[]) => void) => {
      mocks.listeners.set(channel, fn)
    }
  },
  app: { getPath: () => '/tmp', getLocale: () => 'en-US' }
}))

import {
  clearDispatchRuntimeState,
  getActiveRunsRegistry,
  getRendererRoomMessages,
  listRendererBots,
  listRendererRooms,
  registerDispatchRuntimeIpc,
  resetDispatchRuntimeForTests,
  runRendererBotTask,
  sanitizeBotSnapshots,
  sanitizeRoomMessagesSnapshot,
  sanitizeRoomSnapshots,
  sanitizeRunLifecycleEvent,
  stopRendererRun
} from './dispatchRuntimeBridge'

class FakeWebContents extends EventEmitter {
  readonly mainFrame = { id: 1 }
  destroyed = false
  loadingMainFrame = true
  sent: Array<{ channel: string; requestId: string; request: DispatchRendererRuntimeRequest }> = []
  autoRespond?: (request: DispatchRendererRuntimeRequest) => DispatchRendererRuntimeResponse

  constructor(readonly id: number) {
    super()
  }

  isDestroyed(): boolean {
    return this.destroyed
  }

  isLoadingMainFrame(): boolean {
    return this.loadingMainFrame
  }

  send(channel: string, requestId: string, request: DispatchRendererRuntimeRequest): void {
    this.sent.push({ channel, requestId, request })
    if (this.autoRespond) {
      const response = this.autoRespond(request)
      queueMicrotask(() => {
        mocks.listeners.get(DISPATCH_MCP_RUNTIME_RESULT_CHANNEL)?.(
          { sender: this, senderFrame: this.mainFrame },
          requestId,
          response
        )
      })
    }
  }
}

function emitRunEvent(contents: FakeWebContents, payload: unknown, frame: unknown = contents.mainFrame): void {
  mocks.listeners.get(DISPATCH_MCP_RUN_EVENT_CHANNEL)?.({ sender: contents, senderFrame: frame }, payload)
}

describe('dispatchRuntimeBridge sanitizers', () => {
  it('accepts valid run events and rejects malformed ones', () => {
    expect(sanitizeRunLifecycleEvent({ op: 'end', runId: 'bot:1' })).toEqual({ op: 'end', runId: 'bot:1' })
    expect(sanitizeRunLifecycleEvent({ op: 'end', runId: '' })).toBeUndefined()
    expect(sanitizeRunLifecycleEvent(null)).toBeUndefined()
    expect(sanitizeRunLifecycleEvent({ op: 'upsert', run: { runId: 'bot:1', kind: 'bot', phase: 'bogus' } })).toBeUndefined()
    expect(
      sanitizeRunLifecycleEvent({
        op: 'upsert',
        run: { runId: 'room:1', kind: 'room', phase: 'streaming', botId: 'b', botName: 'B', platformId: 'grok', roomId: 'r' }
      })
    ).toMatchObject({ op: 'upsert', run: { runId: 'room:1', kind: 'room', phase: 'streaming', roomId: 'r' } })
  })

  it('sanitizes room snapshots and message windows defensively', () => {
    expect(sanitizeRoomSnapshots('nope')).toEqual([])
    const rooms = sanitizeRoomSnapshots([
      { roomId: '', members: [] },
      {
        roomId: 'room-1',
        name: 'Room',
        mode: 'weird',
        messageCount: -3,
        members: [{ botId: 'b1', name: 'B', platformId: 'grok', online: 'yes', accountId: 'acc-1', agentId: 'a1' }, { name: 'no-id' }]
      }
    ])
    expect(rooms).toEqual([
      {
        roomId: 'room-1',
        name: 'Room',
        mode: 'auto',
        messageCount: 0,
        members: [{ botId: 'b1', name: 'B', platformId: 'grok', online: false, accountId: 'acc-1', agentId: 'a1' }]
      }
    ])

    expect(sanitizeRoomMessagesSnapshot(null)).toBeNull()
    expect(sanitizeRoomMessagesSnapshot({ roomId: '' })).toBeUndefined()
    expect(
      sanitizeRoomMessagesSnapshot({
        roomId: 'room-1',
        hasMore: true,
        messages: [{ id: 'm1', author: 'A', text: 'hi', notice: true }, { id: '', text: 'dropped' }]
      })
    ).toEqual({
      roomId: 'room-1',
      hasMore: true,
      messages: [{ id: 'm1', author: 'A', role: 'user', text: 'hi', notice: true }]
    })
  })
})

describe('dispatchRuntimeBridge IPC', () => {
  let contents: FakeWebContents

  beforeEach(() => {
    resetDispatchRuntimeForTests()
    registerDispatchRuntimeIpc()
    contents = new FakeWebContents(42)
    mocks.windows = [{ isDestroyed: () => contents.destroyed, webContents: contents }]
  })

  afterEach(() => {
    clearDispatchRuntimeState()
    mocks.windows = []
  })

  it('ingests renderer run events, protects main-owned runs, and scopes end to the owner', () => {
    const registry = getActiveRunsRegistry()
    registry.upsert(
      { runId: 'dispatch:t1', kind: 'bot', botId: 'a', botName: 'A', platformId: 'grok', phase: 'connecting' },
      { source: 'main' }
    )

    emitRunEvent(contents, {
      op: 'upsert',
      run: { runId: 'bot:b1', kind: 'bot', botId: 'b1', botName: 'Bot 1', platformId: 'grok', accountId: 'acc-1', agentId: 'ag-1', phase: 'streaming' }
    })
    // Renderer cannot hijack a main-process-owned run id.
    emitRunEvent(contents, {
      op: 'upsert',
      run: { runId: 'dispatch:t1', kind: 'bot', botId: 'x', botName: 'Hijack', platformId: 'grok', phase: 'streaming' }
    })
    // Non-main-frame senders are ignored.
    emitRunEvent(contents, { op: 'upsert', run: { runId: 'bot:iframe', kind: 'bot', botId: 'i', botName: 'I', platformId: 'grok', phase: 'queued' } }, { id: 999 })

    expect(registry.get('bot:b1')?.phase).toBe('streaming')
    expect(registry.get('bot:iframe')).toBeUndefined()
    expect(registry.getRecord('dispatch:t1')?.source).toBe('main')
    expect(registry.get('dispatch:t1')?.botName).toBe('A')

    const other = new FakeWebContents(99)
    emitRunEvent(other, { op: 'end', runId: 'bot:b1' })
    expect(registry.get('bot:b1')).toBeDefined()

    emitRunEvent(contents, { op: 'end', runId: 'bot:b1' })
    expect(registry.get('bot:b1')).toBeUndefined()
    expect(registry.size).toBe(1)
  })

  it('rejects undefined-frame, non-primary-window, and destroyed-primary senders', () => {
    const registry = getActiveRunsRegistry()
    const payload = {
      op: 'upsert',
      run: { runId: 'bot:forged', kind: 'bot', botId: 'f', botName: 'Forged', platformId: 'grok', phase: 'streaming' }
    }

    // Missing senderFrame must not be treated as main frame.
    mocks.listeners.get(DISPATCH_MCP_RUN_EVENT_CHANNEL)?.({ sender: contents, senderFrame: undefined }, payload)
    expect(registry.get('bot:forged')).toBeUndefined()

    // A second, non-primary window must not be able to report runs.
    const secondary = new FakeWebContents(77)
    mocks.windows.push({ isDestroyed: () => secondary.destroyed, webContents: secondary })
    emitRunEvent(secondary, payload)
    expect(registry.get('bot:forged')).toBeUndefined()

    // A destroyed primary window rejects senders too.
    const original = contents
    original.destroyed = true
    emitRunEvent(original, payload)
    expect(registry.get('bot:forged')).toBeUndefined()

    // The live primary window main frame is accepted.
    original.destroyed = false
    emitRunEvent(original, payload)
    expect(registry.get('bot:forged')?.botName).toBe('Forged')
  })

  it('ignores subframe loads (e.g. blob: PDF iframes) and purges only on main-frame loads', () => {
    const registry = getActiveRunsRegistry()
    emitRunEvent(contents, {
      op: 'upsert',
      run: { runId: 'room:pdf', kind: 'room', botId: 'b1', botName: 'Bot', platformId: 'grok', roomId: 'pdf', phase: 'streaming' }
    })
    expect(registry.size).toBe(1)

    contents.loadingMainFrame = false
    contents.emit('did-start-loading')
    expect(registry.size).toBe(1)

    contents.loadingMainFrame = true
    contents.emit('did-start-loading')
    expect(registry.size).toBe(0)
  })

  it('purges renderer-owned runs when the WebContents reloads or is destroyed', () => {
    const registry = getActiveRunsRegistry()
    emitRunEvent(contents, {
      op: 'upsert',
      run: { runId: 'room:r1', kind: 'room', botId: 'b1', botName: 'Bot', platformId: 'grok', roomId: 'r1', phase: 'streaming' }
    })
    expect(registry.size).toBe(1)

    contents.emit('did-start-loading')
    expect(registry.size).toBe(0)

    emitRunEvent(contents, {
      op: 'upsert',
      run: { runId: 'room:r2', kind: 'room', botId: 'b1', botName: 'Bot', platformId: 'grok', roomId: 'r2', phase: 'streaming' }
    })
    expect(registry.size).toBe(1)
    contents.destroyed = true
    contents.emit('destroyed')
    expect(registry.size).toBe(0)
  })

  it('round-trips list_rooms, get_room_messages, and stop_run to the renderer', async () => {
    contents.autoRespond = (request) => {
      if (request.op === 'list_rooms') {
        return {
          op: 'list_rooms',
          ok: true,
          rooms: [
            {
              roomId: 'room-1',
              name: 'Room 1',
              mode: 'auto',
              messageCount: 2,
              members: [{ botId: 'b1', name: 'Bot', platformId: 'grok', online: true, accountId: 'acc-1', agentId: 'ag-1' }]
            }
          ]
        }
      }
      if (request.op === 'get_room_messages') {
        return request.roomId === 'room-1'
          ? { op: 'get_room_messages', ok: true, page: { roomId: 'room-1', hasMore: false, messages: [{ id: 'm1', author: 'User', role: 'user', text: 'hi' }] } }
          : { op: 'get_room_messages', ok: true, page: null }
      }
      return { op: 'stop_run', ok: true, stopped: true }
    }

    const rooms = await listRendererRooms()
    expect(rooms.map((r) => r.roomId)).toEqual(['room-1'])

    const page = await getRendererRoomMessages('room-1', { limit: 20 })
    expect(page?.messages).toHaveLength(1)
    expect(await getRendererRoomMessages('gone', { limit: 20 })).toBeNull()

    const stopped = await stopRendererRun({ runId: 'room:room-1', kind: 'room', roomId: 'room-1', botId: 'b1' })
    expect(stopped).toEqual({ ok: true, stopped: true })
    expect(contents.sent.map((s) => s.channel)).toEqual([
      DISPATCH_MCP_RUNTIME_REQUEST_CHANNEL,
      DISPATCH_MCP_RUNTIME_REQUEST_CHANNEL,
      DISPATCH_MCP_RUNTIME_REQUEST_CHANNEL,
      DISPATCH_MCP_RUNTIME_REQUEST_CHANNEL
    ])
    expect(contents.sent[3]!.request).toEqual({ op: 'stop_run', runId: 'room:room-1', kind: 'room', roomId: 'room-1', botId: 'b1' })
  })

  it('fails closed when no desktop renderer is available', async () => {
    mocks.windows = []
    expect(await listRendererRooms()).toEqual([])
    expect(await listRendererBots()).toEqual([])
    expect(await getRendererRoomMessages('room-1', { limit: 20 })).toBeUndefined()
    expect(await stopRendererRun({ runId: 'bot:1', kind: 'bot', botId: '1' })).toMatchObject({ ok: false, stopped: false })
    await expect(
      runRendererBotTask({ taskId: 't1', botId: 'b1', accountId: 'acc-1', task: 'hi' })
    ).rejects.toThrow(/unavailable/i)
  })

  it('sanitizes listRendererBots and round-trips runRendererBotTask with AbortSignal cancellation', async () => {
    expect(
      sanitizeBotSnapshots([
        { botId: 'h1', accountId: 'acc-h', name: 'Hermes', platformId: 'hermes', online: true, description: '', accountLabel: 'h' },
        { botId: 'g1', accountId: 'acc-g', name: 'Grok', platformId: 'grok', online: true, description: '', accountLabel: 'g' },
        { botId: 'a1', accountId: 'acc-a', name: 'Antigravity', platformId: 'antigravity', online: true, description: 'Coder', accountLabel: 'dev@example.com' }
      ])
    ).toEqual([
      { botId: 'a1', accountId: 'acc-a', name: 'Antigravity', platformId: 'antigravity', online: true, description: 'Coder', accountLabel: 'dev@example.com' }
    ])

    contents.autoRespond = (request) => {
      if (request.op === 'list_bots') {
        return {
          op: 'list_bots',
          ok: true,
          bots: [
            { botId: 'bot-hark', accountId: 'acc-hark', name: 'Hark', platformId: 'hark', online: true, description: 'Hark', accountLabel: 'hark@example.com' }
          ]
        }
      }
      if (request.op === 'run_bot_task') {
        return { op: 'run_bot_task', ok: true, reply: `done:${request.botId}:${request.task}` }
      }
      return { op: 'abort_bot_task', ok: true, aborted: true }
    }

    const bots = await listRendererBots()
    expect(bots).toHaveLength(1)
    expect(bots[0]).toMatchObject({ botId: 'bot-hark', platformId: 'hark', online: true })

    const reply = await runRendererBotTask({ taskId: 'task-ok', botId: 'bot-hark', accountId: 'acc-hark', task: 'hello' })
    expect(reply).toBe('done:bot-hark:hello')

    // Abort in-flight run_bot_task -> sends best-effort abort_bot_task and rejects with AbortError.
    contents.autoRespond = undefined
    const controller = new AbortController()
    const inFlight = runRendererBotTask(
      { taskId: 'task-cancel', botId: 'bot-hark', accountId: 'acc-hark', task: 'slow' },
      controller.signal
    )
    controller.abort()
    await expect(inFlight).rejects.toMatchObject({ name: 'AbortError' })
    expect(contents.sent.at(-1)?.request).toEqual({ op: 'abort_bot_task', taskId: 'task-cancel' })
  })
})
